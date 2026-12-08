import { BASE_CURL_SEC, MAX_CURL_SEC, PART_ATTEMPTS, TRANSIENT_PART_ATTEMPTS, curlSecForAttempt, transferPartResilient, type PartRetryOptions } from "./part-retry";
import type { PartTransferResult } from "./part-transfer.service";

const req = { moveId: "m1", idx: 0, part: 2, size: 1000, sha256: "a".repeat(64), srcServerId: "s1", dstServerId: "s2" };
const bad = (extra: Record<string, unknown> = {}): PartTransferResult => ({ ok: false, sendExit: 1, recvExit: 1, detail: "boom", ...extra }) as PartTransferResult;
const busy: PartTransferResult = { ok: false, busy: true, sendExit: null, recvExit: null, detail: "relay busy" };
const good: PartTransferResult = { ok: true, bytes: 1000 };

function run(results: PartTransferResult[], over: Partial<PartRetryOptions> = {}) {
  const sleeps: number[] = [];
  const calls: { maxTimeSec?: number; timeoutMs?: number }[] = [];
  const queue = [...results];
  const transfers = {
    transfer: jest.fn(async (r: { maxTimeSec?: number; timeoutMs?: number }) => {
      calls.push({ maxTimeSec: r.maxTimeSec, timeoutMs: r.timeoutMs });
      return queue.shift() ?? good;
    }),
  };
  const opts: PartRetryOptions = { sleep: async (ms) => void sleeps.push(ms), backoffMs: 100, backoffMaxMs: 1000, busyBackoffMs: 10, busyBackoffMaxMs: 40, ...over };
  return { promise: transferPartResilient(transfers as never, req, opts), sleeps, calls, transfers };
}

describe("transferPartResilient", () => {
  it("backs off exponentially between attempts, up to the ceiling", async () => {
    const t = run([bad({ stalled: true }), bad({ stalled: true }), bad({ stalled: true }), bad({ stalled: true }), bad({ stalled: true }), good], { backoffMs: 100, backoffMaxMs: 500 });
    expect(await t.promise).toEqual({ ok: true, attempts: 6 });
    expect(t.sleeps).toEqual([100, 200, 400, 500, 500]);
  });

  it("every attempt gets a bigger time budget than the one before (a slow link needs minutes), capped at what the scripts accept", async () => {
    const t = run([bad({ timedOut: true }), bad({ timedOut: true }), bad({ timedOut: true }), bad({ timedOut: true }), good]);
    await t.promise;
    expect(t.calls.map((c) => c.maxTimeSec)).toEqual([undefined, BASE_CURL_SEC * 2, BASE_CURL_SEC * 4, MAX_CURL_SEC, MAX_CURL_SEC]); // the first attempt runs on the defaults
    expect(t.calls[1].timeoutMs).toBe(BASE_CURL_SEC * 2 * 1000 + 60_000);
    expect(curlSecForAttempt(1)).toBe(BASE_CURL_SEC);
  });

  it("a stalled or timed-out link gets more attempts than a corrupted part, and ends with the reason `stalled`", async () => {
    const stalled = run(Array(10).fill(bad({ stalled: true, detail: "stalled: no bytes" })));
    expect(await stalled.promise).toEqual({ ok: false, reason: "stalled", detail: "stalled: no bytes", attempts: TRANSIENT_PART_ATTEMPTS });
    const sha = run(Array(10).fill(bad({ recvExit: 66 })));
    expect(await sha.promise).toMatchObject({ ok: false, reason: "sha_mismatch", attempts: PART_ATTEMPTS });
    const size = run(Array(10).fill(bad({ recvExit: 65 })));
    expect(await size.promise).toMatchObject({ ok: false, reason: "size_mismatch", attempts: PART_ATTEMPTS });
    const plain = run(Array(10).fill(bad()));
    expect(await plain.promise).toMatchObject({ ok: false, reason: "transfer_failed", attempts: PART_ATTEMPTS });
  });

  it("a busy relay seat waits (doubling to a ceiling) and costs no attempt", async () => {
    const t = run([busy, busy, busy, busy, good]);
    expect(await t.promise).toEqual({ ok: true, attempts: 1 });
    expect(t.sleeps).toEqual([10, 20, 40, 40]);
  });

  it("a seat that never frees fails the part at the wait's bound instead of waiting for ever", async () => {
    const t = run(Array(1000).fill(busy), { busyMaxWaitMs: 100 });
    expect(await t.promise).toMatchObject({ ok: false, reason: "transfer_failed", detail: expect.stringContaining("busy") });
  });

  it("beforeAttempt runs before every attempt (a cancel or deadline stops the loop there) and a cancelled move makes no further attempt", async () => {
    let n = 0;
    const t = run([bad({ stalled: true }), bad({ stalled: true }), good], {
      beforeAttempt: () => {
        if (++n === 2) throw new Error("move cancelled");
      },
    });
    await expect(t.promise).rejects.toThrow("move cancelled");
    expect(t.transfers.transfer).toHaveBeenCalledTimes(1);

    const c = run([bad({ stalled: true }), good], { isCancelled: () => true });
    expect(await c.promise).toMatchObject({ ok: false, attempts: 1 });
    expect(c.transfers.transfer).toHaveBeenCalledTimes(1);
  });

  it("reports every failed attempt (with whether another follows)", async () => {
    const seen: unknown[] = [];
    const t = run([bad({ detail: "one" }), bad({ detail: "two" }), good], { onFailure: (f) => void seen.push(f) });
    await t.promise;
    expect(seen).toEqual([
      { attempt: 1, detail: "one", stalled: false, willRetry: true },
      { attempt: 2, detail: "two", stalled: false, willRetry: true },
    ]);
  });

  it("a stalled link and a corrupt part spend SEPARATE budgets: three stalls then two bad checksums still get through (the stalls did not use up the checksum tries)", async () => {
    const t = run([bad({ stalled: true }), bad({ stalled: true }), bad({ stalled: true }), bad({ recvExit: 66 }), bad({ recvExit: 66 }), good]);
    expect(await t.promise).toEqual({ ok: true, attempts: 6 });
    const three = run([bad({ recvExit: 66 }), bad({ recvExit: 66 }), bad({ recvExit: 66 }), good]);
    expect(await three.promise).toMatchObject({ ok: false, reason: "sha_mismatch" }); // but the integrity budget is still three
  });

  it("curl's own timeout (exit 28, flagged timedOut by the transfer) counts as a transient failure like a stall", async () => {
    const t = run(Array(10).fill(bad({ sendExit: 28, recvExit: 28, timedOut: true })));
    expect(await t.promise).toMatchObject({ ok: false, attempts: TRANSIENT_PART_ATTEMPTS });
  });

  describe("one absolute deadline (the writers are frozen the whole time)", () => {
    it("every attempt's time budget is cut to what is left before the deadline, the first attempt included", async () => {
      const t = run([bad({ timedOut: true }), good], { deadlineMs: Date.now() + 120_000 });
      await t.promise;
      // 120 s left, minus the agent's margin: ~60 s of curl; the default 840 s would have outlived the deadline
      expect(t.calls[0].maxTimeSec).toBeLessThanOrEqual(60);
      expect(t.calls[0].maxTimeSec).toBeGreaterThanOrEqual(30);
      expect(t.calls[0].timeoutMs).toBeLessThanOrEqual(120_000);
      expect(t.calls[1].timeoutMs).toBeLessThanOrEqual(120_000);
    });

    it("no attempt starts that cannot finish in what is left: the part fails with the reason `deadline`, nothing is sent", async () => {
      const t = run([good], { deadlineMs: Date.now() + 80_000 }); // less than the margin + the shortest curl budget
      expect(await t.promise).toMatchObject({ ok: false, reason: "deadline" });
      expect(t.transfers.transfer).not.toHaveBeenCalled();
    });

    it("a retry that would run past the deadline is not made", async () => {
      let nowOffset = 0;
      const realNow = Date.now;
      jest.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffset);
      try {
        const t = run([bad({ timedOut: true }), good], { deadlineMs: realNow() + 200_000, sleep: async () => void (nowOffset += 150_000) });
        expect(await t.promise).toMatchObject({ ok: false, reason: "deadline" });
        expect(t.transfers.transfer).toHaveBeenCalledTimes(1);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it("a part may not take longer in all than its own total budget, whatever the number of attempts left", async () => {
      let nowOffset = 0;
      const realNow = Date.now;
      jest.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffset);
      try {
        const t = run([bad({ stalled: true }), bad({ stalled: true }), good], { maxTotalMs: 300_000, sleep: async () => void (nowOffset += 280_000) });
        expect(await t.promise).toMatchObject({ ok: false, reason: "stalled" });
        expect(t.transfers.transfer).toHaveBeenCalledTimes(1);
      } finally {
        jest.restoreAllMocks();
      }
    });
  });
});

