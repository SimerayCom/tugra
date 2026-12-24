/** Deploy only when the checks pass: the pure half (what GitHub reported for a commit -> what the held push does next). */

/** One check suite GitHub lists for the commit (a GitHub Actions workflow run, or another App's suite). */
export interface CheckSuite {
  name: string;
  /** queued | in_progress | completed | waiting | requested | pending */
  status: string;
  conclusion: string | null;
  /** How many check runs it has. An App that may write checks gets an empty suite on every push, whether it runs anything or not. */
  runs: number;
  /** It is a GitHub Actions workflow run: that suite is never an empty one, a queued run just has no check runs yet. */
  actions: boolean;
}

/** Where `head` stands from `base` in the history GitHub has; null when it does not know one of them. */
export type CommitOrder = "ahead" | "behind" | "identical" | "diverged" | null;

/** What GitHub reports for one commit: its check suites, and its commit statuses (the older API, still used by many CI services). */
export interface CommitChecks {
  suites: CheckSuite[];
  statuses: { context: string; state: string }[];
}

export type ChecksState = "waiting" | "failed" | "none" | "no_permission";
export interface ChecksVerdict {
  state: "passed" | "waiting" | "failed" | "none";
  /** The names behind the verdict: the failed checks, or the ones still running. */
  detail: string | null;
}

/** A verdict younger than this is not final: GitHub lists the suites of a push a moment after the push itself. */
export const SETTLE_MS = 30_000;
/** A commit with no check at all after this long is reported as such (and not deployed). */
export const NO_CHECKS_AFTER_MS = 10 * 60_000;
/** Tugra stops asking GitHub about a held push after this long; a check event from GitHub still counts. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;

const GOOD = new Set(["success", "neutral", "skipped"]);
const DETAIL_MAX = 300;

function names(list: string[]): string {
  const out = [...new Set(list.map((s) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()).filter(Boolean))].join(", ");
  return out.length > DETAIL_MAX ? `${out.slice(0, DETAIL_MAX - 1)}…` : out;
}

/** One failed check decides at once; otherwise every check must have finished, and there must be at least one. */
export function judgeChecks(checks: CommitChecks, ageMs: number): ChecksVerdict {
  const suites = checks.suites.filter((s) => s.runs > 0 || (s.actions && s.status !== "completed") || (s.status === "completed" && s.conclusion !== null && !GOOD.has(s.conclusion)));
  const failed = [
    ...suites.filter((s) => s.status === "completed" && !GOOD.has(s.conclusion ?? "")).map((s) => s.name),
    ...checks.statuses.filter((s) => s.state !== "success" && s.state !== "pending").map((s) => s.context),
  ];
  if (failed.length) return { state: "failed", detail: names(failed) || null };
  const open = [...suites.filter((s) => s.status !== "completed").map((s) => s.name), ...checks.statuses.filter((s) => s.state === "pending").map((s) => s.context)];
  if (open.length) return { state: "waiting", detail: names(open) || null };
  if (!suites.length && !checks.statuses.length) return { state: ageMs >= NO_CHECKS_AFTER_MS ? "none" : "waiting", detail: null };
  return ageMs >= SETTLE_MS ? { state: "passed", detail: null } : { state: "waiting", detail: null };
}

/** The commit a check_suite or status event is about, or null for any other event. */
export function checksEventSha(event: string | null | undefined, payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as { sha?: unknown; check_suite?: { head_sha?: unknown } | null };
  const sha = event === "check_suite" ? p.check_suite?.head_sha : event === "status" ? p.sha : null;
  return typeof sha === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha) ? sha.toLowerCase() : null;
}

/** The events that only report checks: they never fall through to the push path. */
export const isChecksEvent = (event: string | null | undefined): boolean => event === "check_suite" || event === "check_run" || event === "status";

/** First line of a commit message, bounded. */
export function commitTitle(message: string | null | undefined): string | null {
  const line = (message ?? "").split(/\r?\n/, 1)[0].replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return line ? line.slice(0, 200) : null;
}
