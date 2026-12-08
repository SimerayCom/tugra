import {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  RUNNING_STALE_MS,
  VERIFY_AFTER_MS,
  VERIFY_WINDOW_MS,
  failAttempt,
  freshRecord,
  helperFailure,
  markRestarting,
  planConverge,
  type ConvergeRecord,
  type PlanInput,
} from "./updater-converge-state";

const OWN = "0.1.0-beta.89";
const T = Date.parse("2026-12-08T10:00:00Z");
const input = (o: Partial<PlanInput> = {}): PlanInput => ({ own: OWN, status: "behind", record: null, helper: null, now: T, manual: false, ...o });
const restarting = (ageMs: number): ConvergeRecord => markRestarting(freshRecord(OWN, T - ageMs - 5000, false), T - ageMs, null);

describe("planConverge (when does the hub refresh the update helper)", () => {
  it("nothing lags: nothing to do and the record is dropped", () => {
    expect(planConverge(input({ status: "current", record: restarting(1000) }))).toEqual({ action: "none", record: null });
  });

  it("a helper one release behind with no record yet: attempt now", () => {
    const p = planConverge(input());
    expect(p.action).toBe("attempt");
    expect(p.record).toMatchObject({ target: OWN, attempts: 0, phase: "running" });
  });

  it("a scheduled refresh is not a success: inside the verify window it waits, after it a probe that still sees the old helper counts it FAILED", () => {
    expect(planConverge(input({ record: restarting(VERIFY_AFTER_MS - 1) }))).toMatchObject({ action: "wait", why: "verifying" });
    const p = planConverge(input({ record: restarting(VERIFY_AFTER_MS + 1) }));
    expect(p).toMatchObject({ action: "wait", why: "backoff" });
    expect(p.record).toMatchObject({ phase: "failed", attempts: 1, reason: "recreate_not_applied" });
    expect(Date.parse(p.record!.nextAttemptAt as string)).toBe(T + BACKOFF_MS[0]);
  });

  it("a helper that is still running is waited for, but only until the verify window ends", () => {
    const busy = { status: "running", exitCode: null, log: "" };
    expect(planConverge(input({ record: restarting(VERIFY_WINDOW_MS - 1000), helper: busy }))).toMatchObject({ action: "wait", why: "verifying" });
    expect(planConverge(input({ record: restarting(VERIFY_WINDOW_MS + 1000), helper: busy })).record).toMatchObject({ phase: "failed", attempts: 1 });
  });

  it("the failure carries what the helper left behind", () => {
    const failed = planConverge(input({ record: restarting(VERIFY_AFTER_MS + 1), helper: { status: "exited", exitCode: 1, log: "Conflict. container name is already in use" } }));
    expect(failed.record).toMatchObject({ reason: "helper_failed", detail: "Conflict. container name is already in use" });
    expect(helperFailure(null)).toEqual({ reason: "recreate_not_applied", detail: null });
    expect(helperFailure({ status: "exited", exitCode: 0, log: "pruned" })).toEqual({ reason: "recreate_not_applied", detail: "pruned" });
  });

  it("retries after each backoff and gives up after MAX_ATTEMPTS", () => {
    let rec: ConvergeRecord = freshRecord(OWN, T, false);
    let now = T;
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      rec = failAttempt(rec, now, "pull_failed", "x");
      expect(rec).toMatchObject({ attempts: n, phase: "failed" });
      expect(planConverge(input({ record: rec, now: now + BACKOFF_MS[n - 1] - 1 }))).toMatchObject({ action: "wait", why: "backoff" });
      now += BACKOFF_MS[n - 1];
      const p = planConverge(input({ record: rec, now }));
      expect(p.action).toBe("attempt");
      rec = p.record!;
    }
    rec = failAttempt(rec, now, "pull_failed", "x");
    expect(rec).toMatchObject({ attempts: MAX_ATTEMPTS, phase: "gave_up", nextAttemptAt: null });
    expect(planConverge(input({ record: rec, now: now + 30 * 24 * 3600_000 }))).toMatchObject({ action: "wait", why: "gave-up" });
  });

  it("a manual refresh always runs, starts afresh and is one run only", () => {
    const given = failAttempt({ ...freshRecord(OWN, T, false), attempts: MAX_ATTEMPTS - 1 }, T, "pull_failed", null);
    expect(given.phase).toBe("gave_up");
    const p = planConverge(input({ record: given, manual: true }));
    expect(p.action).toBe("attempt");
    expect(p.record).toMatchObject({ attempts: 0, manual: true, phase: "running" });
    expect(failAttempt(p.record!, T, "pull_failed", null)).toMatchObject({ attempts: 1, manual: false, phase: "failed" });
  });

  it("a record for another release is ignored", () => {
    const old = failAttempt({ ...freshRecord("0.1.0-beta.88", T, false), attempts: MAX_ATTEMPTS - 1 }, T, "pull_failed", null);
    expect(planConverge(input({ record: old })).action).toBe("attempt");
  });

  it("a run that never reported back (the hub died) is judged by the clock", () => {
    const running = { ...freshRecord(OWN, T - 1000, false), phase: "running" as const, startedAt: new Date(T - 1000).toISOString() };
    expect(planConverge(input({ record: running }))).toMatchObject({ action: "wait", why: "running" });
    const stale = { ...running, startedAt: new Date(T - RUNNING_STALE_MS - 1000).toISOString() };
    expect(planConverge(input({ record: stale })).record).toMatchObject({ phase: "failed", reason: "agent_error", attempts: 1 });
  });

  it("a blocked precondition is retried on every pass and costs no attempt", () => {
    const blocked = { ...freshRecord(OWN, T, false), phase: "blocked" as const, reason: "agent_offline" as const };
    const p = planConverge(input({ record: blocked }));
    expect(p.action).toBe("attempt");
    expect(p.record!.attempts).toBe(0);
  });
});
