import { checksEventSha, commitTitle, isChecksEvent, judgeChecks, NO_CHECKS_AFTER_MS, SETTLE_MS, type CheckSuite } from "./deploy-checks";

const suite = (over: Partial<CheckSuite> = {}): CheckSuite => ({ name: "GitHub Actions", status: "completed", conclusion: "success", runs: 2, actions: false, ...over });
const LATE = SETTLE_MS + 1;

describe("judgeChecks", () => {
  it("passes when every check finished well: success, neutral and skipped count", () => {
    expect(judgeChecks({ suites: [suite(), suite({ conclusion: "neutral" }), suite({ conclusion: "skipped" })], statuses: [{ context: "ci/x", state: "success" }] }, LATE)).toEqual({ state: "passed", detail: null });
    expect(judgeChecks({ suites: [], statuses: [{ context: "ci/x", state: "success" }] }, LATE).state).toBe("passed");
  });

  it("is not final right after the push, when GitHub may not list every suite yet", () => {
    expect(judgeChecks({ suites: [suite()], statuses: [] }, SETTLE_MS - 1).state).toBe("waiting");
  });

  it("waits for one unfinished check and names it", () => {
    expect(judgeChecks({ suites: [suite(), suite({ name: "Lint", status: "in_progress", conclusion: null })], statuses: [{ context: "ci/slow", state: "pending" }] }, LATE)).toEqual({ state: "waiting", detail: "Lint, ci/slow" });
  });

  it.each(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"])("a suite that ended in %s fails the commit, even while others run", (conclusion) => {
    expect(judgeChecks({ suites: [suite({ name: "E2E", conclusion }), suite({ status: "queued", conclusion: null })], statuses: [] }, 0)).toEqual({ state: "failed", detail: "E2E" });
  });

  it("a failed or errored commit status fails the commit; a completed suite with no conclusion too", () => {
    expect(judgeChecks({ suites: [suite()], statuses: [{ context: "ci/a", state: "failure" }, { context: "ci/b", state: "error" }] }, LATE)).toEqual({ state: "failed", detail: "ci/a, ci/b" });
    expect(judgeChecks({ suites: [suite({ conclusion: null })], statuses: [] }, LATE).state).toBe("failed");
  });

  it("an App's empty suite is no check: it neither holds the push for ever nor passes it", () => {
    const empty = suite({ name: "Some App", status: "queued", conclusion: null, runs: 0 });
    expect(judgeChecks({ suites: [empty, suite()], statuses: [] }, LATE).state).toBe("passed");
    expect(judgeChecks({ suites: [empty], statuses: [] }, LATE).state).toBe("waiting");
    expect(judgeChecks({ suites: [empty], statuses: [] }, NO_CHECKS_AFTER_MS).state).toBe("none");
    expect(judgeChecks({ suites: [suite({ name: "Actions", conclusion: "startup_failure", runs: 0 })], statuses: [] }, LATE).state).toBe("failed"); // a broken workflow file has no runs
  });

  it("a queued GitHub Actions run has no check runs yet and is still waited for", () => {
    const queued = suite({ name: "GitHub Actions", status: "queued", conclusion: null, runs: 0, actions: true });
    expect(judgeChecks({ suites: [suite({ name: "Lint", actions: true }), queued], statuses: [] }, NO_CHECKS_AFTER_MS)).toEqual({ state: "waiting", detail: "GitHub Actions" });
  });

  it("bounds and cleans the names", () => {
    const r = judgeChecks({ suites: Array.from({ length: 80 }, (_, i) => suite({ name: `check\n${i}`, conclusion: "failure" })), statuses: [] }, LATE);
    expect(r.detail!.length).toBeLessThanOrEqual(300);
    expect(r.detail).not.toMatch(/\n/);
  });
});

describe("check events", () => {
  const sha = "A".repeat(40);
  it("reads the commit of a check_suite and a status event only", () => {
    expect(checksEventSha("check_suite", { check_suite: { head_sha: sha } })).toBe("a".repeat(40));
    expect(checksEventSha("status", { sha })).toBe("a".repeat(40));
    expect(checksEventSha("push", { sha })).toBeNull();
    expect(checksEventSha("status", { sha: "main" })).toBeNull();
    expect(checksEventSha("check_suite", { check_suite: null })).toBeNull();
    expect(checksEventSha("status", null)).toBeNull();
  });
  it("knows which events are reports", () => {
    expect(["check_suite", "check_run", "status", "push", "pull_request", null].map(isChecksEvent)).toEqual([true, true, true, false, false, false]);
  });
});

it("commitTitle keeps the first line", () => {
  expect(commitTitle("fix: a thing\n\nbody")).toBe("fix: a thing");
  expect(commitTitle("")).toBeNull();
  expect(commitTitle(undefined)).toBeNull();
});
