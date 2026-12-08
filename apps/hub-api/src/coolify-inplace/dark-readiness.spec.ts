import {
  DARK_MISMATCH_ATTEMPTS,
  DARK_MISMATCH_GAP_MS,
  DARK_READY_BUDGET_MS,
  DARK_READY_INTERVAL_MS,
  DARK_READY_POLLS,
  compareWhenReady,
  isReady,
  type DarkProber,
  type ProbeBatch,
} from "./dark-readiness";
import type { ProbeResult } from "./inplace-scripts";

const HOST = "app.example.com";
const page = (hash: string, status = 200): ProbeResult => ({ status, hash, hash2: hash, size: 1000 });
const LIVE = page("live");
const SAME = page("live");
const OFF = page("half rendered");
const BAD_GATEWAY = page("bad gateway", 502);
const NO_ANSWER: ProbeResult = { status: null, hash: null, hash2: null };

/** A prober that answers from a script, one entry per look (the last entry repeats), and records every look and pause. */
function fake(script: ProbeResult[] | Array<Record<string, ProbeResult>>, baseline: ProbeResult = LIVE) {
  const looks: string[][] = [];
  const sleeps: number[] = [];
  let baselineReads = 0;
  const prober: DarkProber = {
    async candidate(hosts): Promise<ProbeBatch> {
      looks.push([...hosts]);
      const entry = script[Math.min(looks.length - 1, script.length - 1)];
      const hostsOut: Record<string, ProbeResult> = {};
      for (const h of hosts) hostsOut[h] = "status" in entry ? (entry as ProbeResult) : (entry as Record<string, ProbeResult>)[h];
      return { hosts: hostsOut };
    },
    async baseline(hosts): Promise<ProbeBatch> {
      baselineReads += 1;
      return { hosts: Object.fromEntries(hosts.map((h) => [h, baseline])) };
    },
    async sleep(ms) {
      sleeps.push(ms);
    },
  };
  return { prober, looks, sleeps, baselineReads: () => baselineReads };
}

describe("the budgets", () => {
  it("the copy is given 90 s to answer, looked at every 5 s; a difference is final after 3 mismatches 5 s and 10 s apart", () => {
    expect(DARK_READY_BUDGET_MS).toBe(90_000);
    expect(DARK_READY_INTERVAL_MS).toBe(5_000);
    expect(DARK_READY_POLLS * DARK_READY_INTERVAL_MS - DARK_READY_INTERVAL_MS).toBe(DARK_READY_BUDGET_MS); // the last look closes the 90 s
    expect(DARK_MISMATCH_ATTEMPTS).toBe(3);
    expect(DARK_MISMATCH_GAP_MS).toBe(5_000);
  });
});

describe("compareWhenReady", () => {
  it("not ready -> ready -> same: waits for the copy to answer and passes, never calling the early answers a difference", async () => {
    const f = fake([BAD_GATEWAY, NO_ANSWER, SAME]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", attempts: 1 }) } });
    expect(f.looks.length).toBe(3);
    expect(f.sleeps).toEqual([DARK_READY_INTERVAL_MS, DARK_READY_INTERVAL_MS]);
  });

  it("ready -> differs -> same: a first mismatch right after start is looked at again after a pause and passes", async () => {
    const f = fake([OFF, SAME]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", attempts: 2 }) } });
    expect(f.sleeps).toEqual([DARK_MISMATCH_GAP_MS]);
    expect(f.baselineReads()).toBe(1); // the live site is read again before the second look
  });

  it("always differs: fails as differs only after 3 mismatches in a row, with the attempts and the reason of the last", async () => {
    const f = fake([OFF]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", attempts: 3, reason: "content_differs" }) } });
    expect(f.looks.length).toBe(3);
    expect(f.sleeps).toEqual([5_000, 10_000]); // spaced, and growing
  });

  it("a different status is a genuine difference as well: the comparison itself is not loosened", async () => {
    const f = fake([page("live", 404)], page("live", 200));
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: page("live", 200) });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "status_differs", attempts: 3 }) } });
  });

  it("never ready: fails as not ready, not as differs, after the 90 s budget, keeping the last answer", async () => {
    const f = fake([BAD_GATEWAY]);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: { state: "not_ready", attempts: DARK_READY_POLLS, reason: "not_ready", baseline: LIVE, candidate: BAD_GATEWAY } } });
    expect(f.looks.length).toBe(DARK_READY_POLLS);
    expect(f.sleeps.reduce((a, b) => a + b, 0)).toBe(DARK_READY_BUDGET_MS);
  });

  it("an answer that never arrives at all is not ready either", async () => {
    const r = await compareWhenReady(fake([NO_ANSWER]).prober, [HOST], { [HOST]: LIVE });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "not_ready" }) } });
  });

  it("an app that already fails at the live site is ready when it answers (it only has to fail the same way)", async () => {
    const down = page("down", 503);
    const f = fake([down], down);
    const r = await compareWhenReady(f.prober, [HOST], { [HOST]: down });
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "same", reason: "preexisting", attempts: 1 }) } });
    expect(f.looks.length).toBe(1);
  });

  it("each host has its own verdict: one that is ready is not held back by one that is not, and a decided host is not looked at again", async () => {
    const f = fake([
      { "a.example.com": SAME, "b.example.com": BAD_GATEWAY },
      { "a.example.com": SAME, "b.example.com": SAME },
    ]);
    const r = await compareWhenReady(f.prober, ["a.example.com", "b.example.com"], { "a.example.com": LIVE, "b.example.com": LIVE });
    expect(r).toMatchObject({ hosts: { "a.example.com": { state: "same", attempts: 1 }, "b.example.com": { state: "same" } } });
    expect(f.looks).toEqual([["a.example.com", "b.example.com"], ["b.example.com"]]);
  });

  it("a probe that could not be read is looked at again; one that cannot be read three times in a row is a failure of the test itself", async () => {
    let n = 0;
    const flaky: DarkProber = {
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
    expect(r).toEqual({ hosts: { [HOST]: expect.objectContaining({ state: "differs", reason: "server_error", attempts: 3 }) } });
    expect(f.looks.length).toBe(3);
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
