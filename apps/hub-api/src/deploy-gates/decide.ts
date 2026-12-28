import type { GateSettings } from "./settings";

/** What a deployment waits for at the gate. */
export type GateWaitCode = "commit" | "tests" | "approval" | "freeze";
/** Why it was stopped there. */
export type GateStopCode = "tests_failed" | "no_test_result" | "commit_unknown" | "approval_expired";

/** `none`: the app is not built from a repository. */
export type CommitState = "none" | "looking" | "known" | "unknown";

export interface GateFacts {
  now: Date;
  /** When the deployment came to the gate. */
  since: Date;
  commit: CommitState;
  approved: boolean;
  /** The newest run of the chosen profile for exactly this commit, and what the tests of the commit say so far (see runOf). */
  run: { result: string | null; verdict: TestVerdict | null } | null;
  /** When the freeze that is on now ends. */
  frozenUntil: Date | null;
}

export interface GateWait {
  code: GateWaitCode;
  /** When this ends, or when the wait for it is given up; null = nobody knows. */
  until: Date | null;
}

export type GateDecision = { verdict: "pass" } | { verdict: "wait"; waits: GateWait[] } | { verdict: "stop"; code: GateStopCode };

export const APPROVAL_DAYS = 7;
const MIN = 60_000;

export type TestVerdict = "passed" | "failed";

/** What one run says about its commit; null = nothing (it goes on, broke, was cancelled, or its image was built from another commit). */
export function verdictOf(run: { result: string | null; revisionMatch: boolean | null }): TestVerdict | null {
  if (run.result === "FAILED" || run.result === "TIMED_OUT") return "failed";
  return run.result === "PASSED" && run.revisionMatch !== false ? "passed" : null;
}

type Tests = "ok" | GateWait | GateStopCode;

function testsOf(s: GateSettings, f: GateFacts): Tests {
  const until = new Date(f.since.getTime() + s.testWaitMin * MIN);
  const late = f.now >= until;
  if (f.commit === "looking" && !late) return { code: "commit", until };
  if (f.commit !== "known") return "commit_unknown";
  // a run that goes on has the last word, for as long as it is waited for
  if ((!f.run || !f.run.result) && !late) return { code: "tests", until };
  return f.run?.verdict === "passed" ? "ok" : f.run?.verdict === "failed" ? "tests_failed" : "no_test_result";
}

/**
 * PURE: may this deployment start? Everything the gate asks for goes through here. A failed test stops it whatever else is missing; what is
 * unknown stops it or not as the settings say; otherwise it waits for everything that is still missing, and passes when nothing is.
 * Rollbacks never come here: they do not go through the queue.
 */
export function decideGate(s: GateSettings, f: GateFacts): GateDecision {
  const waits: GateWait[] = [];
  if (s.testProfileId) {
    const tests = testsOf(s, f);
    if (tests === "tests_failed") return { verdict: "stop", code: tests };
    if (typeof tests === "object") waits.push(tests);
    else if (tests !== "ok" && s.whenUnknown === "stop") return { verdict: "stop", code: tests };
  }
  if (s.approval && !f.approved) {
    const until = new Date(f.since.getTime() + APPROVAL_DAYS * 24 * 60 * MIN);
    if (f.now >= until) return { verdict: "stop", code: "approval_expired" };
    // what is approved is a commit: it is read first
    if (f.commit === "looking" && !waits.some((w) => w.code === "commit")) waits.push({ code: "commit", until: null });
    waits.push({ code: "approval", until });
  }
  if (f.frozenUntil) waits.push({ code: "freeze", until: f.frozenUntil });
  return waits.length ? { verdict: "wait", waits } : { verdict: "pass" };
}
