/**
 * The bookkeeping of "bring the update helper (and the bundled agent) onto the hub's release", kept apart from the
 * docker/Redis plumbing so every decision is a pure function of (record, probe, clock) and unit-tested directly.
 *
 * WHY A RECORD AND NOT A MARKER: the first version wrote one "attempted for release X" marker, and a refresh whose
 * detached helper was merely STARTED counted as a success for 30 days. A helper that then failed to recreate the
 * updater (nothing but the discarded output of a `--rm` container ever said why) left the install on the old helper
 * with no retry and no reason; only an operator running scripts/install.sh could fix it. Here a start is only a
 * claim: the next probe has to SEE the new release, otherwise the attempt is counted as failed with the reason the
 * helper left behind, retried with a growing wait, and given up (visibly) after MAX_ATTEMPTS. A manual refresh from
 * the panel resets the count.
 */

/** Why the helper is not on the hub's release (machine codes; the panel maps each to a sentence). */
export type ConvergeReason =
  | "checks_disabled"
  | "no_local_agent"
  | "agent_offline"
  | "no_capability"
  | "probe_failed"
  | "update_in_progress"
  | "no_digest"
  | "pull_failed"
  | "version_mismatch"
  | "no_updater_container"
  | "no_checkout_path"
  | "helper_start_failed"
  | "helper_failed"
  | "recreate_not_applied"
  | "agent_error";

export const CONVERGE_REASONS: readonly ConvergeReason[] = [
  "checks_disabled",
  "no_local_agent",
  "agent_offline",
  "no_capability",
  "probe_failed",
  "update_in_progress",
  "no_digest",
  "pull_failed",
  "version_mismatch",
  "no_updater_container",
  "no_checkout_path",
  "helper_start_failed",
  "helper_failed",
  "recreate_not_applied",
  "agent_error",
];

/**
 * idle: nothing in flight. running: the refresh script is executing on the local agent (pulling, applying host files).
 * restarting: the detached helper was scheduled; the next probe must see the new release. blocked: a precondition is
 * missing (agent offline, an update running...); not counted as an attempt, retried on every pass. failed: an attempt was
 * counted as failed; the next one waits until `nextAttemptAt`. gave_up: MAX_ATTEMPTS failed; only a manual refresh goes on.
 */
export type ConvergePhase = "idle" | "running" | "restarting" | "blocked" | "failed" | "gave_up";

export interface ConvergeRecord {
  /** The hub release this record is about; a record for another release is ignored (a new release starts afresh). */
  target: string;
  /** Failed attempts so far for `target`. */
  attempts: number;
  phase: ConvergePhase;
  startedAt: string | null;
  scheduledAt: string | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  reason: ConvergeReason | null;
  detail: string | null;
  /** The restart helper's trace as the last probe read it (the probe removes an exited helper, so it is kept here until judged). */
  helper: HelperTrace | null;
  manual: boolean;
}

/** Failed attempts after which the hub stops by itself (the panel's button still works). */
export const MAX_ATTEMPTS = 5;
/** Wait after the n-th failed attempt (n = 1..MAX_ATTEMPTS-1). */
export const BACKOFF_MS: readonly number[] = [10 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000];
/** The helper sleeps 5 s, then `compose up`: before this much time has passed "still behind" proves nothing. */
export const VERIFY_AFTER_MS = 90_000;
/** A helper that is still running (compose recreating, then pruning images) is waited for until here; then it is judged. */
export const VERIFY_WINDOW_MS = 5 * 60_000;
/** The refresh script is bounded by REFRESH_TIMEOUT (12 min); a record "running" for longer died with its hub. */
export const RUNNING_STALE_MS = 14 * 60_000;

/** What the restart helper left behind, as the probe reads it (null: no helper container at all). */
export interface HelperTrace {
  status: string;
  exitCode: number | null;
  log: string;
}

export type ConvergeStatus = "behind" | "current";

export interface PlanInput {
  own: string;
  status: ConvergeStatus;
  record: ConvergeRecord | null;
  helper: HelperTrace | null;
  now: number;
  /** The owner pressed "Refresh the update helper": start afresh, no waiting, no attempt limit. */
  manual: boolean;
}

export type PlanWait = "running" | "verifying" | "backoff" | "gave-up";

export type Plan =
  /** Nothing lags (the record, if any, is dropped). */
  | { action: "none"; record: null }
  /** Not now: an attempt is in flight, or the next one is not due, or the hub gave up. */
  | { action: "wait"; record: ConvergeRecord; why: PlanWait }
  /** Run the refresh now; `record` is the in-flight record to persist before it starts. */
  | { action: "attempt"; record: ConvergeRecord };

const iso = (ms: number) => new Date(ms).toISOString();
const time = (s: string | null): number => (s ? Date.parse(s) : NaN);

export function freshRecord(target: string, now: number, manual: boolean): ConvergeRecord {
  return { target, attempts: 0, phase: "idle", startedAt: iso(now), scheduledAt: null, lastAttemptAt: null, nextAttemptAt: null, reason: null, detail: null, helper: null, manual };
}

/** Count one failed attempt: the wait before the next one grows; after MAX_ATTEMPTS the hub gives up. Pure. */
export function failAttempt(rec: ConvergeRecord, now: number, reason: ConvergeReason, detail: string | null): ConvergeRecord {
  const attempts = rec.attempts + 1;
  const gaveUp = attempts >= MAX_ATTEMPTS;
  const wait = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1];
  return {
    ...rec,
    attempts,
    phase: gaveUp ? "gave_up" : "failed",
    scheduledAt: null,
    lastAttemptAt: iso(now),
    nextAttemptAt: gaveUp ? null : iso(now + wait),
    reason,
    detail: detail ? detail.slice(0, 200) : null,
    manual: false, // a manual refresh is one run; whatever follows is the automatic schedule
  };
}

/** A precondition is missing: shown, not counted, retried on the next pass. Pure. */
export function blockAttempt(rec: ConvergeRecord, reason: ConvergeReason, detail: string | null = null): ConvergeRecord {
  return { ...rec, phase: "blocked", reason, detail: detail ? detail.slice(0, 200) : null };
}

/** The refresh script ran and the detached helper was started: the next probe has to confirm it. Pure. */
export function markRestarting(rec: ConvergeRecord, now: number, detail: string | null): ConvergeRecord {
  return { ...rec, phase: "restarting", scheduledAt: iso(now), lastAttemptAt: iso(now), nextAttemptAt: null, reason: null, detail: detail ? detail.slice(0, 200) : null };
}

/** Why a helper that was scheduled did not bring the release: what it left behind, else an honest "no trace". */
export function helperFailure(helper: HelperTrace | null): { reason: ConvergeReason; detail: string | null } {
  if (helper && helper.status === "exited" && helper.exitCode !== null && helper.exitCode !== 0) {
    return { reason: "helper_failed", detail: helper.log || `the restart helper exited with code ${helper.exitCode}` };
  }
  if (helper && helper.log) return { reason: "recreate_not_applied", detail: helper.log };
  return { reason: "recreate_not_applied", detail: null };
}

/**
 * One pass of the decision. Pure: the same inputs always give the same answer, the clock is an input.
 * - Nothing lags: drop the record.
 * - A manual refresh starts afresh (attempts 0) and always runs.
 * - An attempt in flight is waited for; a "restarting" one that the probe still shows behind after VERIFY_AFTER_MS (or
 *   past VERIFY_WINDOW_MS whatever the helper does) is a failed attempt, with the helper's own trace as the reason.
 * - After a failure the next attempt waits (BACKOFF_MS); after MAX_ATTEMPTS the hub gives up until a manual refresh.
 */
export function planConverge(i: PlanInput): Plan {
  if (i.status === "current") return { action: "none", record: null };
  if (i.manual) {
    const rec = { ...freshRecord(i.own, i.now, true), phase: "running" as const };
    return { action: "attempt", record: rec };
  }
  let rec = i.record && i.record.target === i.own ? i.record : freshRecord(i.own, i.now, false);

  if (rec.phase === "running") {
    const started = time(rec.startedAt);
    if (!Number.isFinite(started) || i.now - started > RUNNING_STALE_MS) {
      rec = failAttempt(rec, i.now, "agent_error", "the refresh did not finish in time");
    } else {
      return { action: "wait", record: rec, why: "running" };
    }
  } else if (rec.phase === "restarting") {
    const scheduled = time(rec.scheduledAt);
    const elapsed = Number.isFinite(scheduled) ? i.now - scheduled : Infinity;
    const helperBusy = i.helper?.status === "running" || i.helper?.status === "created";
    if (elapsed < VERIFY_AFTER_MS || (helperBusy && elapsed < VERIFY_WINDOW_MS)) {
      return { action: "wait", record: rec, why: "verifying" };
    }
    const f = helperFailure(i.helper);
    rec = failAttempt(rec, i.now, f.reason, f.detail);
  }

  if (rec.phase === "gave_up") return { action: "wait", record: rec, why: "gave-up" };
  if (rec.phase === "failed") {
    const next = time(rec.nextAttemptAt);
    if (Number.isFinite(next) && i.now < next) return { action: "wait", record: rec, why: "backoff" };
  }
  return { action: "attempt", record: { ...rec, phase: "running", startedAt: iso(i.now), reason: rec.phase === "failed" ? rec.reason : null } };
}
