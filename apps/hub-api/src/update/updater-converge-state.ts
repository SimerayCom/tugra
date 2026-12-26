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
  | "not_running"
  | "recovery_required"
  | "half_update"
  | "stack_mismatch"
  | "refresh_running"
  | "lock_busy"
  | "waiting_for_old_updater"
  | "restore_running"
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
  "not_running",
  "recovery_required",
  "half_update",
  "stack_mismatch",
  "refresh_running",
  "lock_busy",
  "waiting_for_old_updater",
  "restore_running",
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
  /** The restart helper's trace as the last probe read it (kept here BEFORE the exited container is removed). */
  helper: HelperTrace | null;
  /** This attempt's id (also the helper container's label); a transition belongs to one attempt. */
  attemptId: string | null;
  /** The compose services this attempt recreates: what verification must see running the intended release. */
  services: string[];
  /** The helper container this attempt started. */
  containerId: string | null;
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

/** What the restart helper left behind, as the probe reads it. Never raw output: a fixed code and/or a redacted excerpt. */
export interface HelperTrace {
  /** The helper container's id (the one the probe saw; only an owned, labelled container is ever reaped by it). */
  id: string | null;
  /** The attempt it belongs to (its label). */
  attempt: string | null;
  status: string;
  exitCode: number | null;
  /** A fixed code the helper itself printed (`TUGRA_HELPER error=...`): lock-busy | no-flock | stack-mismatch | up-failed; else null. */
  code: string | null;
  /** In words, from the helper's fixed diagnostic class (never raw output). */
  log: string;
  /** The release and the exact services this helper was started for (its labels): adoption after a Redis loss uses these. */
  target?: string | null;
  services?: string[];
}

/** One compose service as the probe saw it. `present` false = no container; version null = unreadable/unlabelled. */
export interface ServiceObs {
  present: boolean;
  running: boolean;
  version: string | null;
}

/**
 * Remove what a diagnostic must never carry into Redis, the API or a log: credentials in URLs, KEY=value pairs,
 * bearer/basic tokens and long base64/hex-looking runs. What is left is a short, plain excerpt.
 */
export function redactDiagnostic(text: string): string {
  const SECRET_KEY = "(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|key|credential|authorization|auth|bearer|cookie|private)";
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b(proxy-authorization|authorization)\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|\S+)/gi, "$1=***")
    // `password: x`, `token = "two words"`, `SECRET_KEY: 'a b'`: the value goes, however short or quoted
    .replace(new RegExp(`\\b([A-Za-z0-9_.-]*${SECRET_KEY}[A-Za-z0-9_.-]*)\\s*[:=]\\s*(?:"[^"]*"|'[^']*'|\\S+(?:\\s+(?:bearer|basic)\\s+\\S+)?)`, "gi"), "$1=***")
    // command-line flags: `--password hunter2`, `-p secret` style
    .replace(/(--?[a-z-]*(?:pass(?:word|wd)?|token|secret|key|credential)[a-z-]*)\s+(?!-)\S+/gi, "$1 ***")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 ***")
    // any other KEY=value pair, quoted values (with spaces) included
    .replace(/\b[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(?:"[^"]*"|'[^']*'|\S+)/g, (m) => `${m.slice(0, m.indexOf("=")).trim()}=***`)
    .replace(/[A-Za-z0-9+_-]{24,}={0,2}/g, "***")
    .replace(/[A-Za-z0-9+/]{48,}={0,2}/g, "***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** What a fixed diagnostic class (printed by the scripts) means, in plain words. */
export const DIAG_TEXT: Record<string, string> = {
  disk_full: "no space left on the disk",
  registry_denied: "the registry refused the request (denied or unauthorized)",
  image_missing: "the image or tag was not found",
  network: "a network error (timeout, connection refused or DNS)",
  name_conflict: "a container name or resource conflict",
  port_in_use: "a port is already in use",
};

/** behind: a service runs an older release. current: nothing lags. inconclusive: an attempt is being verified and a target is stopped, absent or unreadable. */
export type ConvergeStatus = "behind" | "current" | "inconclusive";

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
  return { target, attempts: 0, phase: "idle", startedAt: iso(now), scheduledAt: null, lastAttemptAt: null, nextAttemptAt: null, reason: null, detail: null, helper: null, attemptId: null, services: [], containerId: null, manual };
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
    detail: detail ? redactDiagnostic(detail) || null : null,
    manual: false, // a manual refresh is one run; whatever follows is the automatic schedule
  };
}

/** A precondition is missing: shown, not counted, retried on the next pass. Pure. */
export function blockAttempt(rec: ConvergeRecord, reason: ConvergeReason, detail: string | null = null): ConvergeRecord {
  return { ...rec, phase: "blocked", reason, detail: detail ? redactDiagnostic(detail) || null : null };
}

/** The refresh script ran and the detached helper was started: the next probe has to confirm it. Pure. */
export function markRestarting(rec: ConvergeRecord, now: number, detail: string | null, started: { containerId?: string | null; services?: string[] } = {}): ConvergeRecord {
  return {
    ...rec,
    phase: "restarting",
    scheduledAt: iso(now),
    lastAttemptAt: iso(now),
    nextAttemptAt: null,
    reason: null,
    detail: detail ? redactDiagnostic(detail) || null : null,
    containerId: started.containerId ?? rec.containerId,
    services: started.services ?? rec.services,
  };
}

/**
 * Is each service the attempt recreated running the intended release? Stopped, absent, unreadable = inconclusive (never
 * success); an older release = behind. Pure.
 */
export function confirmTargets(services: readonly string[], obs: Record<string, ServiceObs | null | undefined>, own: string, isOlder: (own: string, other: string | null) => boolean): "confirmed" | "behind" | "inconclusive" {
  let inconclusive = false;
  for (const svc of services) {
    const o = obs[svc];
    if (!o || !o.present || !o.running || !o.version) {
      // an older release that is simply stopped is still behind
      if (o?.present && o.version && isOlder(own, o.version)) return "behind";
      inconclusive = true;
      continue;
    }
    if (isOlder(own, o.version)) return "behind";
  }
  return inconclusive ? "inconclusive" : "confirmed";
}

/** Why a helper that was scheduled did not bring the release: what it left behind, else an honest "no trace". */
export function helperFailure(helper: HelperTrace | null): { reason: ConvergeReason; detail: string | null } {
  if (helper?.code === "stack-mismatch") return { reason: "stack_mismatch", detail: null };
  if (helper?.code === "lock-busy" || helper?.code === "no-lock") return { reason: "lock_busy", detail: null };
  if (helper?.code === "no-flock") return { reason: "agent_error", detail: "flock is missing in the update helper image" };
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
  if (i.status === "inconclusive") {
    // Never a success: wait for a target that is not there yet, and past the window count the attempt as failed.
    const rec0 = i.record && i.record.target === i.own ? i.record : null;
    if (!rec0 || rec0.phase !== "restarting") return { action: "none", record: null };
    const sched = time(rec0.scheduledAt);
    const el = Number.isFinite(sched) ? i.now - sched : Infinity;
    if (el < VERIFY_WINDOW_MS) return { action: "wait", record: rec0, why: "verifying" };
    const f = helperFailure(i.helper);
    const failed = failAttempt(rec0, i.now, f.reason === "recreate_not_applied" ? "not_running" : f.reason, f.detail);
    return failed.phase === "gave_up" ? { action: "wait", record: failed, why: "gave-up" } : { action: "wait", record: failed, why: "backoff" };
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
