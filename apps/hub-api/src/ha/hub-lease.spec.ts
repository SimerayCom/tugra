import { HubLease, leaseTiming, type LeaseStore } from "./hub-lease";
import { LeaseLine, MemoryLeaseStore } from "./testing/memory-lease-store";

const T = leaseTiming(30_000); // renewed every 6 s, given up at 24 s, free at 30 s

beforeEach(() => jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"], now: 1_000_000 }));
afterEach(() => jest.useRealTimers());

describe("HubLease", () => {
  it("lets one of two copies in and the other one after the first gave it back", async () => {
    const shared = new MemoryLeaseStore();
    const a = new HubLease(shared, T, "a:1");
    const b = new HubLease(shared, T, "b:1");
    await expect(a.waitForTurn()).resolves.toBe(1);
    a.keep(() => undefined);

    const waiting: unknown[] = [];
    let epochB: number | null = null;
    void b.waitForTurn((l) => waiting.push(l)).then((e) => (epochB = e));
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(epochB).toBeNull();
    expect(a.isValid()).toBe(true);
    expect(waiting.at(-1)).toEqual({ holder: a.holder, address: "a:1", epoch: 1 });

    await a.release();
    expect(a.isValid()).toBe(false);
    await jest.advanceTimersByTimeAsync(T.renewMs);
    expect(epochB).toBe(2);
    b.stop();
  });

  it("gives up before the store would let another copy in when it cannot renew", async () => {
    const shared = new MemoryLeaseStore();
    const line = new LeaseLine(shared);
    const a = new HubLease(line, T, "a:1");
    await a.waitForTurn();
    const lost = jest.fn();
    a.keep(lost);
    await jest.advanceTimersByTimeAsync(T.renewMs); // renewed once
    const free = shared.row!.expiresAt;
    line.cut = true;
    await jest.advanceTimersByTimeAsync(T.ttlMs - T.marginMs - 1);
    expect(lost).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBeLessThan(free);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("survives a short outage of the database", async () => {
    const line = new LeaseLine(new MemoryLeaseStore());
    const a = new HubLease(line, T, "a:1");
    await a.waitForTurn();
    const lost = jest.fn();
    a.keep(lost);
    line.cut = true;
    await jest.advanceTimersByTimeAsync(15_000);
    line.cut = false;
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(lost).not.toHaveBeenCalled();
    expect(a.isValid()).toBe(true);
    a.stop();
  });

  it("is invalid the moment a paused process wakes up, before any timer ran", async () => {
    const a = new HubLease(new MemoryLeaseStore(), T, "a:1");
    await a.waitForTurn();
    a.keep(() => undefined);
    jest.setSystemTime(Date.now() + T.ttlMs); // only the wall clock moved, as after a suspended machine
    expect(a.isValid()).toBe(false);
    a.stop();
  });

  it("does not live longer when the wall clock is set back", async () => {
    const line = new LeaseLine(new MemoryLeaseStore());
    const a = new HubLease(line, T, "a:1");
    await a.waitForTurn();
    line.cut = true;
    jest.setSystemTime(Date.now() - 3_600_000);
    await jest.advanceTimersByTimeAsync(T.ttlMs - T.marginMs);
    expect(a.isValid()).toBe(false);
  });

  it("counts from before the question, not from the answer", async () => {
    const slow: LeaseStore = {
      claim: () => new Promise((r) => setTimeout(() => r({ won: true, epoch: 1 }), 5_000)),
      renew: () => new Promise(() => undefined), // never answers
      release: async () => undefined,
    };
    const a = new HubLease(slow, T, "a:1");
    const got = a.waitForTurn();
    await jest.advanceTimersByTimeAsync(5_000);
    await expect(got).resolves.toBe(1);
    const lost = jest.fn();
    a.keep(lost);
    await jest.advanceTimersByTimeAsync(T.ttlMs - T.marginMs - 5_000 - 1);
    expect(lost).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(lost).toHaveBeenCalledTimes(1); // 24 s after it asked
  });

  it("stops when the store says the lease belongs to another epoch", async () => {
    const shared = new MemoryLeaseStore();
    const a = new HubLease(shared, T, "a:1");
    await a.waitForTurn();
    const lost = jest.fn();
    a.keep(lost);
    shared.row!.epoch = 7;
    await jest.advanceTimersByTimeAsync(T.renewMs);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(a.isValid()).toBe(false);
  });

  it("gives back a lease that it won while it was already stopping", async () => {
    const shared = new MemoryLeaseStore();
    const slow: LeaseStore = {
      claim: (...a) => new Promise((r) => setTimeout(() => r(shared.claim(...a)), 1_000)),
      renew: (...a) => shared.renew(...a),
      release: (...a) => shared.release(...a),
    };
    const a = new HubLease(slow, T, "a:1");
    const got = a.waitForTurn();
    const released = a.release();
    await jest.advanceTimersByTimeAsync(1_000);
    await released;
    await expect(got).resolves.toBeNull();
    await expect(shared.claim({ holder: "b", address: "b:1" }, 1_000)).resolves.toEqual({ won: true, epoch: 2 });
  });

  it("stop() ends the waiting", async () => {
    const shared = new MemoryLeaseStore();
    await shared.claim({ holder: "x", address: "x:1" }, 3_600_000);
    const b = new HubLease(shared, T, "b:1");
    const got = b.waitForTurn();
    await jest.advanceTimersByTimeAsync(T.renewMs * 2);
    b.stop();
    await expect(got).resolves.toBeNull();
  });
});
