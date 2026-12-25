import type { TestPlanShape, TestRunShape } from "../client";
import { exitCodeOf, formatPlan, formatRun, formatUsage, waitForResult } from "./test-runs";

const run = (over: Partial<TestRunShape> = {}): TestRunShape => ({
  id: "r1", profileName: "unit", commit: "0123456789abcdef0123456789abcdef01234567", state: "QUEUED", result: null, reason: "no_room", serverName: null, waits: [], cpuMilli: 1500, memMb: 512, cpuSec: null, memPeakMb: null, cleanup: "none", createdAt: "2026-01-01T00:00:00Z", startedAt: null, endedAt: null, ...over,
});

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
    const answers = [run(), run(), run({ state: "RUNNING", reason: null }), run({ state: "CLEANING", reason: null, result: "FAILED" })];
    const seen: string[] = [];
    const end = await waitForResult(async () => answers.shift()!, (r) => seen.push(r.result ?? r.state), async () => undefined);
    expect(end.result).toBe("FAILED");
    expect(seen).toEqual(["QUEUED", "RUNNING", "FAILED"]);
  });
  it("a plan names the command, the limits and why it would wait", () => {
    const plan: TestPlanShape = { profileName: "unit", image: "i@sha256:x", command: ["npm", "test"], cpuMilli: 1500, memMb: 512, timeoutSec: 60, wait: "no_room", queuedAhead: 2, workers: [{ name: "a", wait: "no_room" }], history: null, previous: { id: "r0", result: "PASSED", endedAt: "" } };
    expect(formatPlan(plan)).toEqual(["unit: npm test", "image: i@sha256:x", "limits: 1.5 CPU, 512 MB, 60s", "it would wait: no_room (2 ahead)", "  a: no_room", "these inputs already ran: PASSED (r0)"]);
    expect(formatPlan({ ...plan, wait: null, previous: null })).toContain("it would start now");
  });
});
