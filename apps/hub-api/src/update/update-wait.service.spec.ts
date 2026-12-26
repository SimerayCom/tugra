import { UPDATE_WAIT_KEY, UPDATE_WAIT_MAX_MS, UpdateWaitService } from "./update-wait.service";

const JOB = { kind: "backup", id: "b1", label: "db", serverIds: [], teamId: null, since: "2026-01-01T00:00:00.000Z" };
function rig(first: object) {
  const kv = new Map<string, string>();
  const redis = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => void kv.set(k, v), client: { del: async (k: string) => (kv.delete(k) ? 1 : 0) } };
  const list = jest.fn().mockResolvedValue([JOB]);
  const requestUpdate = jest.fn().mockResolvedValue(first);
  return { kv, list, requestUpdate, svc: new UpdateWaitService(redis as never, { list } as never, { requestUpdate } as never) };
}
const HELD = { status: "held", targetVersion: "0.2.0", inFlight: [JOB] };

describe("update when idle", () => {
  it("starts at once when nothing runs", async () => {
    const r = rig({ status: "started", targetVersion: "0.2.0", runId: "r1" });
    expect(await r.svc.request("u1")).toMatchObject({ status: "started", runId: "r1" });
    expect(await r.svc.view()).toBeNull();
  });
  it("waits while something runs, then starts the release that was agreed to, once", async () => {
    const r = rig(HELD);
    expect(await r.svc.request("u1")).toEqual({ status: "waiting", targetVersion: "0.2.0", inFlight: [JOB] });
    expect(await r.svc.view()).toMatchObject({ target: "0.2.0", ended: null });
    await r.svc.look();
    expect(r.requestUpdate).toHaveBeenCalledTimes(1); // still busy: nothing was asked
    r.list.mockResolvedValue([]);
    r.requestUpdate.mockImplementation(async (o: { claim: () => Promise<boolean> }) => ({ status: (await o.claim()) ? "started" : "superseded", targetVersion: "0.2.0" }));
    await r.svc.look();
    expect(r.requestUpdate).toHaveBeenLastCalledWith({ actor: "u1", auto: false, expect: "0.2.0", claim: expect.any(Function) });
    await r.svc.look();
    expect(r.requestUpdate).toHaveBeenCalledTimes(2);
    expect(await r.svc.view()).toBeNull();
  });
  it("taken back: nothing starts any more, also when it is taken back during a look", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockImplementation(async () => {
      await r.svc.cancel();
      return [];
    });
    await r.svc.look();
    expect(r.requestUpdate).toHaveBeenCalledTimes(1);
    expect(await r.svc.cancel()).toBe(false);
  });
  it("taken back while the update is being prepared: it does not start, and the wait does not come back", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockResolvedValue([]);
    let started = false;
    r.requestUpdate.mockImplementation(async (o: { claim: () => Promise<boolean> }) => {
      expect(await r.svc.cancel()).toBe(true);
      started = await o.claim();
      return { status: started ? "started" : "superseded", targetVersion: "0.2.0" };
    });
    await r.svc.look();
    expect(started).toBe(false);
    expect(await r.svc.view()).toBeNull();
  });
  it("the start breaks off after the wait was taken: the wait goes on, and the next look starts it", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockResolvedValue([]);
    r.requestUpdate.mockImplementationOnce(async (o: { claim: () => Promise<boolean> }) => {
      await o.claim();
      throw new Error("redis is away");
    });
    await r.svc.look();
    expect(await r.svc.view()).toMatchObject({ target: "0.2.0", ended: null });
    r.requestUpdate.mockImplementation(async (o: { claim: () => Promise<boolean> }) => ({ status: (await o.claim()) ? "started" : "superseded", targetVersion: "0.2.0" }));
    await r.svc.look();
    expect(await r.svc.view()).toBeNull();
  });
  it.each([[false], [true]])("work that started after the wait was taken: the wait goes on, unless it was taken back meanwhile (taken back: %s)", async (back) => {
    const r = rig(HELD);
    await r.svc.request("u1");
    const arm = jest.spyOn(r.svc as unknown as { arm: () => void }, "arm");
    r.list.mockResolvedValue([]);
    r.requestUpdate.mockImplementationOnce(async (o: { claim: () => Promise<boolean> }) => {
      await o.claim();
      if (back) await r.svc.cancel();
      return HELD;
    });
    await r.svc.look();
    expect(arm).toHaveBeenCalledTimes(back ? 0 : 1);
    if (back) expect(await r.svc.view()).toBeNull();
    else expect(await r.svc.view()).toMatchObject({ target: "0.2.0", ended: null });
    await r.svc.look();
    expect(r.requestUpdate).toHaveBeenCalledTimes(back ? 2 : 3);
  });
  it("taken back while the release turned out to be another one: nothing is said about the wait", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockResolvedValue([]);
    r.requestUpdate.mockImplementationOnce(async (o: { claim: () => Promise<boolean> }) => {
      await o.claim();
      await r.svc.cancel();
      return { status: "in-progress", targetVersion: "0.2.0" };
    });
    await r.svc.look();
    expect(await r.svc.view()).toBeNull();
  });
  it("taken back too late: the answer is no, because the update has started", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockResolvedValue([]);
    let late: boolean | null = null;
    r.requestUpdate.mockImplementation(async (o: { claim: () => Promise<boolean> }) => {
      await o.claim();
      late = await r.svc.cancel();
      return { status: "started", targetVersion: "0.2.0" };
    });
    await r.svc.look();
    expect(late).toBe(false);
  });
  it("only the release that was reviewed is asked for", async () => {
    const r = rig({ status: "superseded", targetVersion: "0.3.0" });
    expect(await r.svc.request("u1", "0.2.0")).toMatchObject({ status: "superseded" });
    expect(r.requestUpdate).toHaveBeenCalledWith({ actor: "u1", auto: false, expect: "0.2.0" });
    expect(await r.svc.view()).toBeNull();
  });
  it("ends after the longest wait, and says so", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    await r.svc.look(Date.now() + UPDATE_WAIT_MAX_MS + 1);
    expect(await r.svc.view()).toMatchObject({ ended: "expired" });
    r.list.mockResolvedValue([]);
    await r.svc.look();
    expect(r.requestUpdate).toHaveBeenCalledTimes(1);
  });
  it("another release came out meanwhile: it does not start by itself", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockResolvedValue([]);
    r.requestUpdate.mockResolvedValue({ status: "superseded", targetVersion: "0.3.0" });
    await r.svc.look();
    expect(await r.svc.view()).toMatchObject({ target: "0.2.0", ended: "superseded" });
  });
  it("work that starts in between, or an unreadable list, keeps it waiting", async () => {
    const r = rig(HELD);
    await r.svc.request("u1");
    r.list.mockResolvedValue([]);
    await r.svc.look();
    r.list.mockRejectedValue(new Error("db"));
    await r.svc.look();
    expect(await r.svc.view()).toMatchObject({ ended: null });
  });
  it("an unreadable note is no wait", async () => {
    const r = rig(HELD);
    r.kv.set(UPDATE_WAIT_KEY, "{");
    expect(await r.svc.view()).toBeNull();
  });
});
