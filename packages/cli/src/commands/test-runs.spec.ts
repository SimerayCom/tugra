import { ApiError, type TestPlanShape, type TestRunShape } from "../client";
import type { Clock } from "./deploy-wait";
import { exitCodeOf, formatPlan, formatRun, formatUsage, followRun, verdictOf, workerRow } from "./test-runs";

const run = (over: Partial<TestRunShape> = {}): TestRunShape => ({
  id: "r1", profileName: "unit", commit: "0123456789abcdef0123456789abcdef01234567", state: "QUEUED", result: null, reason: "no_room", serverName: null, waits: [], cpuMilli: 1500, memMb: 512, cpuSec: null, memPeakMb: null, cleanup: "none", createdAt: "2026-01-01T00:00:00Z", startedAt: null, endedAt: null, ...over,
});

/** A clock that moves five seconds per sleep. */
const clock = (): Clock => {
  let t = 0;
  return { now: () => t, sleep: async () => void (t += 5_000) };
};

describe("tugra test", () => {
  it("the exit code is 0 only for a pass; no verdict is never a pass", () => {
    expect((["PASSED", "FAILED", "TIMED_OUT", "CANCELLED", "ERROR", null] as const).map((result) => exitCodeOf({ result }))).toEqual([0, 1, 2, 2, 2, 2]);
  });
  it("one line says the state or the verdict, the reason and an unverified cleanup", () => {
    expect(formatRun(run())).toBe("r1  unit  0123456789ab  QUEUED  no_room");
    expect(formatRun(run({ state: "CLEANING", result: "PASSED", reason: null, serverName: "s", cleanup: "unverified", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:05Z" }))).toBe("r1  unit  0123456789ab  PASSED  s  65s  cleanup not verified");
  });
  it("says how long a run waited for what, and what it used of its limits", () => {
    expect(formatUsage(run())).toEqual([]);
    expect(formatUsage(run({ waits: [{ reason: "no_room", seconds: 12.5 }], memPeakMb: 101.2, cpuSec: 3 }))).toEqual(["waited 12.5s: no_room", "memory peak 101.2 MB of 512 MB (sampled)", "CPU 3s (sampled), limit 1.5 CPU"]);
  });
  it("waits until there is a verdict and tells each change once", async () => {
    const answers = [run(), run({ state: "RUNNING", reason: null }), run({ state: "CLEANING", reason: null, result: "FAILED" })];
    const seen: string[] = [];
    const end = await followRun(async () => answers.shift()!, run(), Infinity, (r) => seen.push(r.result ?? r.state), clock());
    expect(end.result).toBe("FAILED");
    expect(seen).toEqual(["QUEUED", "RUNNING", "FAILED"]);
    expect(answers).toEqual([]);
  });
  describe("the exit code of a wait", () => {
    let err: string;
    beforeEach(() => {
      err = "";
      jest.spyOn(process.stdout, "write").mockImplementation(() => true);
      jest.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
    });
    afterEach(() => jest.restoreAllMocks());
    const passed = run({ state: "FINISHED", reason: null, result: "PASSED" });

    it("sits out a hub that restarts: the run goes on without it", async () => {
      let n = 0;
      expect(await verdictOf(async () => run(), async () => { if (++n < 5) throw new ApiError(502, "away"); return passed; }, {}, clock())).toBe(0);
    });
    it("is 2, not the 1 of a failed test, when the verdict is not known", async () => {
      expect(await verdictOf(async () => run(), async () => { throw new ApiError(0, "away"); }, {}, clock())).toBe(2);
      expect(await verdictOf(async () => { throw new ApiError(409, "the key was used for other inputs"); }, async () => passed, {}, clock())).toBe(2);
      expect(err).toContain("the key was used for other inputs");
      expect(await verdictOf(async () => run(), async () => run(), { timeout: 1 }, clock())).toBe(2);
      expect(err).toContain("run r1 has no verdict yet");
      expect(await verdictOf(async () => run(), async () => run({ result: "FAILED" }), {}, clock())).toBe(1);
    });
  });
  it("a worker that is turned off is not called ready", () => {
    const w = { serverId: "s", serverName: "one", enabled: true, cpuMilli: 4000, memMb: 8192, maxRuns: 2, usedCpuMilli: 1500, usedMemMb: 512, runs: 1, wait: null };
    expect(workerRow(w)).toEqual({ server: "one", runs: "1/2", cpu: "1.5/4", mem: "512/8192", state: "ready" });
    expect([workerRow({ ...w, enabled: false }).state, workerRow({ ...w, wait: "quarantined" }).state]).toEqual(["turned off", "quarantined"]);
  });
  it("a plan names the command, the limits and why it would wait", () => {
    const plan: TestPlanShape = { profileName: "unit", image: "i@sha256:x", command: ["npm", "test"], cpuMilli: 1500, memMb: 512, timeoutSec: 60, wait: "no_room", queuedAhead: 2, workers: [{ name: "a", wait: "no_room" }], history: null, previous: { id: "r0", result: "PASSED", endedAt: "" } };
    expect(formatPlan(plan)).toEqual(["unit: npm test", "image: i@sha256:x", "limits: 1.5 CPU, 512 MB, 60s", "it would wait: no_room (2 ahead)", "  a: no_room", "these inputs already ran: PASSED (r0)"]);
    expect(formatPlan({ ...plan, wait: null, previous: null })).toContain("it would start now");
  });
});
