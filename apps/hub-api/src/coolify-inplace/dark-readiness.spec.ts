import {
  DARK_FINAL_BUDGET_MS,
  DARK_MIN_LOOK_MS,
  DARK_MISMATCH_ATTEMPTS,
  DARK_MISMATCH_GAP_MS,
  DARK_READY_BUDGET_MS,
  DARK_READY_INTERVAL_MS,
  DARK_VERIFY_BUDGET_MS,
  compareWhenReady,
  conclusive,
  isHealthy,
  isReady,
  sumChecks,
  type DarkProber,
  type ProbeBatch,
} from "./dark-readiness";
import { judgeProbe, pairOk } from "./inplace-plan";
import type { ProbeResult } from "./inplace-scripts";

const HOST = "app.example.com";
const page = (hash: string, status = 200): ProbeResult => ({ status, hash, hash2: hash, size: 1000 });
const LIVE = page("live");
const SAME = page("live");
const OFF = page("half rendered");
const BAD_GATEWAY = page("bad gateway", 502);
const NO_ANSWER: ProbeResult = { status: null, hash: null, hash2: null };

type Entry = ProbeResult | Record<string, ProbeResult>;
const answerOf = (entry: Entry, h: string): ProbeResult => ("status" in entry ? (entry as ProbeResult) : (entry as Record<string, ProbeResult>)[h]);

/**
 * A prober that answers from a script, one entry per look of the copy (the last entry repeats), and one per read of the live site (default: `LIVE`).
 * A fake clock: it moves with every pause and every look (`probeMs` each), so the deadline of a call can be proved on it.
 */
function fake(script: Entry[], o: { baseline?: Entry[]; probeMs?: number } = {}) {
  const looks: string[][] = [];
  const sleeps: number[] = [];
  const limits: number[] = [];
  let t = 0;
  let baselineReads = 0;
  const prober: DarkProber = {
    now: () => t,
    async candidate(hosts, limitMs): Promise<ProbeBatch> {
      looks.push([...hosts]);
      limits.push(limitMs);
      t += Math.min(o.probeMs ?? 0, limitMs); // a real look ends at the limit it was given
      const entry = script[Math.min(looks.length - 1, script.length - 1)];
      return { hosts: Object.fromEntries(hosts.map((h) => [h, answerOf(entry, h)])) };
    },
    async baseline(hosts, limitMs): Promise<ProbeBatch> {
      limits.push(limitMs);
      t += Math.min(o.probeMs ?? 0, limitMs);
      const b = o.baseline ?? [LIVE];
      const entry = b[Math.min(baselineReads, b.length - 1)];
      baselineReads += 1;
      return { hosts: Object.fromEntries(hosts.map((h) => [h, answerOf(entry, h)])) };
    },
    async sleep(ms) {
      sleeps.push(ms);
      t += ms;
    },
  };
  return { prober, looks, sleeps, limits, elapsed: () => t, baselineReads: () => baselineReads };
}

describe("the budgets", () => {
  it("the copy is given 90 s before the switch (60 s right after it, 30 s on a later pass), probes and pauses included; a difference is final after 3 mismatches 5 s and 10 s apart", () => {
    expect(DARK_READY_BUDGET_MS).toBe(90_000);
    expect(DARK_FINAL_BUDGET_MS).toBe(60_000);
    expect(DARK_VERIFY_BUDGET_MS).toBe(30_000);
    expect(DARK_READY_INTERVAL_MS).toBe(5_000);
    expect(DARK_MIN_LOOK_MS).toBe(3_000);
    expect(DARK_MISMATCH_ATTEMPTS).toBe(3);
    expect(DARK_MISMATCH_GAP_MS).toBe(5_000);
  });
});

describe("compareWhenReady", () => {
  it("not ready -> ready -> same: waits for the copy to answer and passes, never calling the early answers a difference", async () => {
    const f = fake([BAD_GATEWAY, NO_ANSWER, SAME]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", checks: { readyPolls: 2, comparisons: 1 } }) } });
    expect(f.looks.length).toBe(3);
    expect(f.sleeps).toEqual([DARK_READY_INTERVAL_MS, DARK_READY_INTERVAL_MS]);
  });

  it("ready -> differs -> same: a first mismatch right after start is looked at again after a pause and passes", async () => {
    const f = fake([OFF, SAME]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", checks: { readyPolls: 0, comparisons: 2 } }) } });
    expect(f.sleeps).toEqual([DARK_MISMATCH_GAP_MS]);
    expect(f.baselineReads()).toBe(1); // the live site is read again before the second look
  });

  it("always differs: fails as differs only after 3 mismatches in a row, with the counts and the reason of the last", async () => {
    const f = fake([OFF]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", checks: { readyPolls: 0, comparisons: 3 }, reason: "content_differs" }) } });
    expect(f.looks.length).toBe(3);
    expect(f.sleeps).toEqual([5_000, 10_000]); // spaced, and growing
  });

  it("a different status is a genuine difference as well: the comparison itself is not loosened", async () => {
    const f = fake([page("live", 404)]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: page("live", 200) });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "status_differs", checks: { readyPolls: 0, comparisons: 3 } }) } });
  });

  it("never ready: fails as not ready, not as differs, once the budget is used, keeping the last answer", async () => {
    const f = fake([BAD_GATEWAY]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: { state: "not_ready", checks: { readyPolls: 18, comparisons: 0 }, reason: "not_ready", baseline: LIVE, candidate: BAD_GATEWAY } } });
    expect(f.elapsed()).toBeLessThanOrEqual(DARK_READY_BUDGET_MS);
  });

  it("an answer that never arrives at all is not ready either", async () => {
    const r = await compareWhenReady(fake([NO_ANSWER]).prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "not_ready" }) } });
  });

  it("an app that already fails at the live site is ready when it answers (it only has to fail the same way)", async () => {
    const down = page("down", 503);
    const f = fake([down]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: down });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", reason: "preexisting", checks: { readyPolls: 0, comparisons: 1 } }) } });
    expect(f.looks.length).toBe(1);
  });

  it("each host has its own verdict: one that is ready is not held back by one that is not, and a decided host is not looked at again", async () => {
    const f = fake([
      { "a.example.com": SAME, "b.example.com": BAD_GATEWAY },
      { "a.example.com": SAME, "b.example.com": SAME },
    ]);
    const r = await compareWhenReady(f.prober, ["a.example.com", "b.example.com"], { "a.example.com": LIVE, "b.example.com": LIVE });
    expect(r).toMatchObject({ hosts: { "a.example.com": { state: "same", checks: { comparisons: 1 } }, "b.example.com": { state: "same" } } });
    expect(f.looks).toEqual([["a.example.com", "b.example.com"], ["b.example.com"]]);
  });

  it("a probe that could not be read is looked at again; one that cannot be read three times in a row is a failure of the test itself", async () => {
    let n = 0;
    const flaky: DarkProber = {
      now: () => 0,
      candidate: async () => (++n === 1 ? { fail: "unreadable" } : { hosts: { [HOST]: SAME } }),
      baseline: async () => ({ hosts: {} }),
      sleep: async () => undefined,
    };
    expect(await compareWhenReady(flaky, [HOST], { [HOST]: LIVE })).toMatchObject({ hosts: { [HOST]: { state: "same" } } });
    const broken: DarkProber = { ...flaky, candidate: async () => ({ fail: "unreadable" }) };
    expect(await compareWhenReady(broken, [HOST], { [HOST]: LIVE })).toEqual({ fail: "unreadable" });
    const noProxy: DarkProber = { ...flaky, candidate: async () => ({ fail: "noproxy" }) };
    expect(await compareWhenReady(noProxy, [HOST], { [HOST]: LIVE })).toEqual({ fail: "noproxy" });
  });

  it("waitReady: false skips the first stage (a copy that has been serving for a while) and only repeats a mismatch", async () => {
    const f = fake([BAD_GATEWAY]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE }, { waitReady: false });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "server_error", checks: { readyPolls: 0, comparisons: 3 } }) } });
    expect(f.looks.length).toBe(3);
  });
});

describe("the yardstick is only replaced by a healthy answer", () => {
  it("healthy A, copy B, then the live site times out on every re-read: still differs, never a pass", async () => {
    const f = fake([OFF], { baseline: [NO_ANSWER] });
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "content_differs", baseline: LIVE }) } });
    expect(f.baselineReads()).toBeGreaterThan(0);
  });

  it("healthy A, copy B, then the live site answers 502 (and 502 with another body): still differs, not `ok` and not `preexisting`", async () => {
    const f = fake([OFF], { baseline: [BAD_GATEWAY, page("another bad gateway", 502)] });
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "content_differs", baseline: LIVE }) } });
  });

  it("a healthy re-read replaces it: the live site changed, the copy now matches", async () => {
    const fresh = page("fresh");
    const f = fake([OFF, fresh], { baseline: [fresh] });
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", baseline: fresh }) } });
  });

  it("a live site that was already broken on the first read keeps the `preexisting` path (the same failure passes) and the reason stays visible", async () => {
    const down = page("down", 503);
    const r = await compareWhenReady(fake([down]).prober, [HOST], { [HOST]: down });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "same", reason: "preexisting", baseline: down } } });
  });

  it("a host with no yardstick at all is read once and, with none, stays pending as not answered: never `ok` by default (requireBaseline)", async () => {
    const f = fake([SAME], { baseline: [NO_ANSWER] });
    const r = await compareWhenReady(f.prober, [HOST], {}, { requireBaseline: true });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "pending", reason: "no_answer", checks: { comparisons: 0 } } } });
    expect(f.looks.length).toBe(0);
  });

  it("a copy that had to be waited for is compared with the live site as it is after the wait, and that yardstick is returned for the check after the switch", async () => {
    const changed = page("changed at the live site");
    const f = fake([BAD_GATEWAY, BAD_GATEWAY, changed], { baseline: [changed] });
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", baseline: changed, checks: { readyPolls: 2, comparisons: 1 } }) } });
  });
});

describe("one deadline for the whole call, probe time included", () => {
  it("probes that take 10 s each still end the call inside the budget, and what is not finished is not ready: never `differs`", async () => {
    const f = fake([BAD_GATEWAY], { probeMs: 10_000 });
    const r = await compareWhenReady(f.prober, ["a.example.com", "b.example.com"], { "a.example.com": LIVE, "b.example.com": LIVE });
    expect(f.elapsed()).toBeLessThanOrEqual(DARK_READY_BUDGET_MS);
    expect(r).toMatchObject({ hosts: { "a.example.com": { state: "not_ready" }, "b.example.com": { state: "not_ready" } } });
    // counting polls only, 18 looks would have taken 18 x (10 + 5) s = 270 s
    expect(f.looks.length).toBeLessThan(10);
  });

  it("every look is given only the time that is left", async () => {
    const f = fake([BAD_GATEWAY], { probeMs: 10_000 });
    await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE }, { budgetMs: 40_000 });
    expect(f.limits[0]).toBe(40_000);
    expect(f.limits.every((l, i) => i === 0 || l < f.limits[i - 1])).toBe(true);
    expect(f.elapsed()).toBeLessThanOrEqual(40_000);
  });

  it("slow probes while the copy answers with a mismatch: out of time with fewer than 3 comparisons is pending, not differs", async () => {
    const f = fake([OFF], { probeMs: 12_000 });
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE }, { budgetMs: 40_000 });
    expect(f.elapsed()).toBeLessThanOrEqual(40_000);
    const o = (r as { hosts: Record<string, { state: string; checks: { comparisons: number } }> }).hosts[HOST];
    expect(o.state).toBe("pending");
    expect(o.checks.comparisons).toBeLessThan(DARK_MISMATCH_ATTEMPTS);
  });

  it("no look starts with less than a few seconds left", async () => {
    const f = fake([BAD_GATEWAY]);
    await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE }, { budgetMs: 2_000 });
    expect(f.looks.length).toBe(0);
  });

  it("the budget of the check right after the switch and of a later pass are shorter than the dark test's", async () => {
    const a = fake([BAD_GATEWAY]);
    await compareWhenReady(a.prober, [HOST], { [HOST]: LIVE }, { budgetMs: DARK_FINAL_BUDGET_MS });
    expect(a.elapsed()).toBeLessThanOrEqual(DARK_FINAL_BUDGET_MS);
    const b = fake([BAD_GATEWAY]);
    await compareWhenReady(b.prober, [HOST], { [HOST]: LIVE }, { waitReady: false, budgetMs: DARK_VERIFY_BUDGET_MS });
    expect(b.elapsed()).toBeLessThanOrEqual(DARK_VERIFY_BUDGET_MS);
  });
});

describe("what a verdict rests on", () => {
  it("counts are added across calls, and only a settled outcome is final", () => {
    expect(sumChecks({ readyPolls: 2, comparisons: 1 }, { readyPolls: 1, comparisons: 2 })).toEqual({ readyPolls: 3, comparisons: 3 });
    expect(sumChecks(undefined, { readyPolls: 1, comparisons: 0 })).toEqual({ readyPolls: 1, comparisons: 0 });
    expect(conclusive({ state: "differs", reason: "content_differs" }, { readyPolls: 0, comparisons: 3 })).toBe(true);
    expect(conclusive({ state: "not_ready", reason: "not_ready" }, { readyPolls: 18, comparisons: 0 })).toBe(true);
    expect(conclusive({ state: "pending", reason: "content_differs" }, { readyPolls: 0, comparisons: 2 })).toBe(false);
    expect(conclusive({ state: "pending", reason: "content_differs" }, { readyPolls: 0, comparisons: 4 })).toBe(true); // the calls so far add up to enough mismatches
    expect(conclusive({ state: "pending", reason: "no_answer" }, { readyPolls: 0, comparisons: 0 })).toBe(false);
  });
});

describe("isReady", () => {
  it("answers without a server error", () => {
    expect(isReady(LIVE, SAME)).toBe(true);
    expect(isReady(LIVE, page("x", 404))).toBe(true); // a page that is not found is an answer; the comparison judges it
    expect(isReady(LIVE, BAD_GATEWAY)).toBe(false);
    expect(isReady(LIVE, NO_ANSWER)).toBe(false);
    expect(isReady(LIVE, undefined)).toBe(false);
    expect(isReady(page("down", 500), page("down", 500))).toBe(true);
  });
});

/** The live site fetched twice: the first fetch is fine (page A), the second one failed or was an error page. */
const MIXED: ProbeResult = { status: 200, status2: 502, hash: "live", hash2: "bad gateway", size: 1000 };
const MIXED_TIMEOUT: ProbeResult = { status: 200, status2: null, hash: "live", hash2: null, size: 1000 };

describe("a pair of two different fetches is not a reading of the page", () => {
  it("is not a healthy yardstick, and the unequal bodies it holds do not show that the page varies", () => {
    expect(pairOk(MIXED)).toBe(false);
    expect(pairOk({ ...LIVE, status2: 200 })).toBe(true);
    expect(pairOk(LIVE)).toBe(true); // a read of an older hub carries no second status
    expect(isHealthy(MIXED)).toBe(false);
    expect(isHealthy(MIXED_TIMEOUT)).toBe(false);
    // judged as if the page varied, Tugra's different page B would pass as `status_only`; it is no verdict at all
    expect(judgeProbe(MIXED, page("page B"))).toEqual({ ok: false, reason: "no_answer" });
  });

  it("a re-read of one good and one failed fetch does not replace a stable yardstick: the copy's other page still differs", async () => {
    const f = fake([page("page B")], { baseline: [MIXED, MIXED_TIMEOUT] });
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "content_differs", baseline: LIVE }) } });
  });

  it("a yardstick that was read as such a pair at the start is read again; with a good pair the copy is compared, with none it stays pending (never `same`)", async () => {
    const good = fake([SAME], { baseline: [LIVE] });
    expect(await compareWhenReady(good.prober, [HOST], { [HOST]: MIXED })).toMatchObject({ hosts: { [HOST]: { state: "same", baseline: LIVE } } });
    const none = fake([SAME], { baseline: [MIXED] });
    const r = await compareWhenReady(none.prober, [HOST], { [HOST]: MIXED });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "pending", reason: "no_answer", checks: { comparisons: 0 } } } });
  });
});

describe("a row that did not come is no evidence", () => {
  it("two looks without the host's row, then one real mismatch: one comparison, one mismatch, never `differs`", async () => {
    const f = fake([{}, {}, OFF, SAME]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE }, { waitReady: false });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "same", checks: { readyPolls: 0, comparisons: 2 } } } });
    const g = fake([{}, {}, OFF], { probeMs: 0 });
    const d = await compareWhenReady(g.prober, [HOST], { [HOST]: LIVE }, { waitReady: false, budgetMs: 12_000 });
    const o = (d as { hosts: Record<string, { state: string; checks: { comparisons: number } }> }).hosts[HOST];
    expect(o.state).not.toBe("differs");
    expect(o.checks.comparisons).toBeLessThanOrEqual(1);
  });

  it("a copy that is waited for and whose row never comes is not 'not ready' on that evidence: nothing was seen", async () => {
    const r = await compareWhenReady(fake([{}]).prober, [HOST], { [HOST]: LIVE });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "pending", reason: "no_answer", checks: { readyPolls: 0, comparisons: 0 } } } });
  });
});

describe("a probe that runs past its limit", () => {
  /** A prober like production's: the look may take longer than it was given (a command that is slow to stop), and the clock shows it. */
  function overrunning(answer: ProbeResult, takesMs: number) {
    let t = 0;
    const prober: DarkProber = {
      now: () => t,
      async candidate(hosts): Promise<ProbeBatch> {
        t += takesMs;
        return { hosts: Object.fromEntries(hosts.map((h) => [h, answer])) };
      },
      async baseline(hosts): Promise<ProbeBatch> {
        t += takesMs;
        return { hosts: Object.fromEntries(hosts.map((h) => [h, LIVE])) };
      },
      async sleep(ms) {
        t += ms;
      },
    };
    return { prober, elapsed: () => t };
  }

  it("a verdict that arrives after the deadline is not taken: the copy is not called the same", async () => {
    const f = overrunning(SAME, 200_000);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "pending" } } });
    expect(f.elapsed()).toBe(200_000); // one overrun and the call ends: no second look is started
  });

  it("an overrun does not turn a mismatch into a difference either", async () => {
    const f = overrunning(OFF, 100_000);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: expect.stringMatching(/pending|not_ready/) } } });
  });
});

describe("a read that comes after the deadline is never used", () => {
  it("a just-ready refresh that arrives late is not applied: it cannot turn a mismatch into a pass", async () => {
    const pageB = page("page B");
    let t = 0;
    let looks = 0;
    const prober: DarkProber = {
      now: () => t,
      async candidate(hosts): Promise<ProbeBatch> {
        looks += 1;
        t += 1_000;
        return { hosts: Object.fromEntries(hosts.map((h) => [h, looks === 1 ? BAD_GATEWAY : pageB])) };
      },
      async baseline(hosts): Promise<ProbeBatch> {
        t += 500_000; // the live site was read, but long after the call's time was up
        return { hosts: Object.fromEntries(hosts.map((h) => [h, pageB])) };
      },
      async sleep(ms) {
        t += ms;
      },
    };
    // the yardstick before was page A; the copy answers page B once it is up; only a refresh that came too late says the live site is B too
    const r = await compareWhenReady(prober, [HOST], { [HOST]: LIVE });
    expect(r).toMatchObject({ hosts: { [HOST]: { state: "pending" } } });
    expect(JSON.stringify(r)).not.toContain('"state":"same"');
  });
});
