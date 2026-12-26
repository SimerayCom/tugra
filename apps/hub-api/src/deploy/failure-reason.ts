import { FAILURE_EVIDENCE, FAILURE_REASONS, isMarkNonce, type FailureEvidence, type FailureInfo, type FailureReason } from "./build-cap";

/**
 * Why a deploy failed, read from the step it stopped in.
 *
 * The deploy script says which step it is in with `TUGRA_STEP=<step>:<nonce>:<time>`. The nonce is the deploy's own, so nothing a build or an app
 * prints can move the step. What counts as proof depends on who writes in that step:
 *  - in `source`, `pull`, `push` and `start` only git, Docker and Tugra's own checks write: their error line IS the cause;
 *  - in `build` the output of the build's commands is mixed in. BuildKit starts each line of theirs with `#<step>`, and prints its own
 *    verdict (`ERROR: failed to solve: ...`) without one: only that verdict proves anything, the rest is evidence;
 *  - in `hook` and `health` the app itself writes (its lines carry a prefix, see {@link APP_LINE}): evidence only. What Tugra measured there
 *    (the container stopped, no listener on the port) arrives signed as `TUGRA_FAILURE=`.
 * A failure nothing here recognises has no reason: the panel then says so and shows the last lines.
 */
export const DEPLOY_STEPS = ["source", "pull", "build", "push", "hook", "start", "health"] as const;
export type DeployStep = (typeof DEPLOY_STEPS)[number];

/** Starts each line of the new container's own log that a failed health check copies into the deploy log. */
export const APP_LINE = "app | ";

/** Starts each line of what Swarm says about a service's tasks that a failed swarm deploy copies into its log. */
export const TASK_LINE = "task | ";

/** The script line that names the step which begins now. Nothing without a nonce: such a script stays as it was. */
export function stepMark(nonce: string | null | undefined, step: DeployStep): string[] {
  return isMarkNonce(nonce) ? [`echo "TUGRA_STEP=${step}:${nonce}:${HOST_TIME}"`] : [];
}

/** The server's clock at that line, in seconds: to the microsecond with bash 5, whole seconds with an older shell. */
export const HOST_TIME = "${EPOCHREALTIME:-$(date +%s)}";

/** Step, nonce and the server's time (absent in the output of an older script). */
export const STEP_LINE = /^TUGRA_STEP=([a-z]{1,16}):([0-9a-f]{16,64})(?::(\d{9,11}(?:[.,]\d{1,9})?)?)?\s*$/;

/** The step a line opens, when it is this deploy's own marker. */
export function parseStepLine(line: string, nonce: string | null | undefined): DeployStep | null {
  if (!isMarkNonce(nonce)) return null;
  const m = STEP_LINE.exec(line);
  return m && m[2] === nonce && (DEPLOY_STEPS as readonly string[]).includes(m[1]) ? (m[1] as DeployStep) : null;
}

/** The agent keeps the head of a long output and ends it with this line. */
export const AGENT_CUT_MARK = "…(truncated)";

export interface StepOutput {
  step: DeployStep | null;
  /** What was printed since the step began. */
  lines: string[];
  /** The output was cut after the step began: its end, where the error is, is missing. */
  cut: boolean;
}

/** The last step an output reached and what it printed there. */
export function lastStepOf(output: string, nonce: string | null | undefined): StepOutput {
  const all = (output ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
  for (let i = all.length - 1; i >= 0; i--) {
    const step = parseStepLine(all[i], nonce);
    if (step) {
      const lines = all.slice(i + 1);
      return { step, lines, cut: lines.includes(AGENT_CUT_MARK) };
    }
  }
  return { step: null, lines: [], cut: all.includes(AGENT_CUT_MARK) };
}

/** What exactly was missing or wrong, for the sentence the panel shows. Worked out from the matching log line, never stored. */
export type FailureDetail = "repository" | "branch" | "commit" | "folder" | "dockerfile" | "file" | "image" | "port_taken" | "port_local" | "port_other" | "rate_limit";

interface Rule {
  re: RegExp;
  reason: FailureReason;
  /** The line does not say which of two causes it was: evidence even where the step's lines are proof. */
  weak?: boolean;
  detail?: FailureDetail;
}

const DISK: Rule = { re: /no space left on device|disk quota exceeded|TUGRA: not enough disk space/i, reason: "disk_full" };

const SOURCE: Rule[] = [
  DISK,
  { re: /^TUGRA: base directory not found/, reason: "source_not_found", detail: "folder" },
  { re: /^TUGRA: Dockerfile not found/, reason: "source_not_found", detail: "dockerfile" },
  { re: /^TUGRA: pinned commit not found/, reason: "source_not_found", detail: "commit" },
  { re: /^(?:fatal|warning): (?:Remote branch .+ not found|Could not find remote branch)/, reason: "source_not_found", detail: "branch" },
  { re: /^TUGRA: (?:this is an SSH repo but no deploy key|the git address must be)/, reason: "source_not_found", detail: "repository" },
  { re: /^(?:fatal: (?:Authentication failed|could not read (?:Username|Password)|repository '.*' not found|remote error: .*(?:not found|not exported|access denied))|remote: Repository not found|.*Permission denied \(publickey)/i, reason: "source_not_found", detail: "repository" },
  { re: /^fatal: (?:unable to access|Could not read from remote repository)/, reason: "source_not_found", weak: true, detail: "repository" },
  { re: /^TUGRA: .*(?:compose file|compose path).*(?:not found|does not exist)|^TUGRA: no compose file/i, reason: "source_not_found", detail: "file" },
];

const IMAGE: Rule[] = [
  DISK,
  { re: /toomanyrequests|pull rate limit/i, reason: "registry_login", weak: true, detail: "rate_limit" },
  { re: /pull access denied|repository does not exist or may require/i, reason: "registry_login", weak: true },
  { re: /unauthorized|authentication required|no basic auth credentials|incorrect username or password|requested access to the resource is denied|insufficient_scope|authorization failed|: denied: denied/i, reason: "registry_login" },
  { re: /manifest unknown|manifest for .+ not found|name unknown|no matching manifest|not found: manifest|failed to resolve reference .+: not found/i, reason: "source_not_found", detail: "image" },
];

const START: Rule[] = [
  { re: /port is already allocated|address already in use|ports are not available/i, reason: "port_problem", detail: "port_taken" },
  { re: /required variable \S+ is (?:not set|missing a value)/i, reason: "missing_env" },
  { re: /^.*env file .+ not found/i, reason: "source_not_found", detail: "file" },
  { re: /is unhealthy\s*$/i, reason: "health_check" },
  { re: /container \S+ exited \(\d+\)|OCI runtime create failed.{0,200}\bexec: |executable file not found|exec format error/i, reason: "app_exited" },
  ...IMAGE,
];

const TASKS: Rule[] = [
  { re: /unhealthy container/i, reason: "health_check" },
  { re: /non-zero exit|starting container failed/i, reason: "app_exited" },
  { re: /No such image/i, reason: "registry_login", weak: true }, // a node could not pull it: a missing login or a missing image
];

/** BuildKit's own last word on a build. A build command cannot print a line that starts like this: its lines are prefixed. */
const BUILD_VERDICT = /^(?:error: )?(?:target [^:]{1,80}: )?failed to (?:solve|build)\b/i;
/** The verdict on a failed RUN step quotes the whole command, so its words are the Dockerfile's and not BuildKit's: they prove nothing. */
const unquoted = (l: string): string => (BUILD_VERDICT.test(l) ? l.replace(/\bprocess ".*(?:" did not complete|$)/, "process did not complete") : l);
const VERDICT: Rule[] = [
  DISK,
  ...IMAGE,
  { re: /failed to read dockerfile/i, reason: "source_not_found", detail: "dockerfile" },
  { re: /failed to (?:compute cache key|calculate checksum).*(?:not found|no such file)/i, reason: "source_not_found", detail: "file" },
  { re: /(?:resolve source metadata|load metadata) for .*not found|: \S+: not found\s*$/i, reason: "source_not_found", detail: "image" },
];

/** What the app or a build command says when a setting is missing. Never more than evidence: any program can print it. */
const APP_HINTS: Rule[] = [
  { re: /(?:missing|undefined|required|not set|unset|must be set|is not defined|no value for|invalid)\b[^\n]{0,60}\b(?:env(?:ironment)?[ _-]?var(?:iable)?s?)\b|\b(?:env(?:ironment)?[ _-]?var(?:iable)?s?)\b[^\n]{0,80}\b(?:missing|required|not set|unset|undefined|not found|must be)\b/i, reason: "missing_env", weak: true },
  { re: /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b["'`]?\s+(?:is|was|must be|env(?:ironment)?)\s*(?:not set|not defined|missing|required|undefined|unset|set\b)/, reason: "missing_env", weak: true },
  // a bare "environment" is any sentence about a test or staging one: only next to a variable's name
  { re: /\b(?:[Mm]issing|[Rr]equired?s?|[Uu]ndefined|[Uu]nset|[Nn]o value for)\b[^\n]{0,60}\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b[^\n]{0,40}\benvironment\b/, reason: "missing_env", weak: true },
];
const BUILD_HINTS: Rule[] = [{ ...DISK, re: /ENOSPC|no space left on device/i, weak: true }, ...APP_HINTS];
const HEALTH_HINTS: Rule[] = [{ re: /EADDRINUSE|address already in use/i, reason: "port_problem", weak: true, detail: "port_taken" }, ...APP_HINTS];

interface Hit {
  rule: Rule;
  index: number;
}

/** The last line a rule matches (an error ends the step), rules in order for one line. */
function lastHit(lines: readonly string[], rules: readonly Rule[], only?: (l: string) => boolean): Hit | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (only && !only(lines[i])) continue;
    const line = unquoted(lines[i]);
    const rule = rules.find((r) => r.re.test(line));
    if (rule) return { rule, index: i };
  }
  return null;
}

const none: FailureInfo = { reason: null, evidence: null };
const infoOf = (h: Hit | null): FailureInfo => (h ? (h.rule.weak ? { reason: null, evidence: h.rule.reason } : { reason: h.rule.reason, evidence: null }) : none);

const isVerdict = (l: string): boolean => BUILD_VERDICT.test(l);
const isAppLine = (l: string): boolean => l.startsWith(APP_LINE);

/**
 * What a script that stopped on its own (a non-zero exit, not a timeout or a lost connection) says about why. Never guesses: a step whose
 * lines match nothing has no reason, except `build`, where the build itself failed whatever its commands printed.
 */
export function classifyFailure(at: Pick<StepOutput, "step" | "lines">): FailureInfo {
  switch (at.step) {
    case "source":
      return infoOf(lastHit(at.lines, SOURCE));
    case "pull":
    case "push":
    case "start":
      return infoOf(lastHit(at.lines, START));
    case "build": {
      const verdict = infoOf(lastHit(at.lines, VERDICT, isVerdict));
      if (verdict.reason) return verdict;
      return { reason: "build_failed", evidence: verdict.evidence ?? infoOf(lastHit(at.lines, BUILD_HINTS)).evidence };
    }
    case "hook":
      return infoOf(lastHit(at.lines, APP_HINTS));
    case "health": {
      const task = lastHit(at.lines, TASKS, (l) => l.startsWith(TASK_LINE));
      if (task) return infoOf(task);
      return infoOf(lastHit(at.lines, HEALTH_HINTS, isAppLine));
    }
    default:
      return none;
  }
}

/** Reasons that say what happened but not why: evidence that points at the why is kept next to them. */
const OPEN_ENDED: readonly FailureReason[] = ["build_failed", "app_exited", "health_check"];

/** Signed markers first, then what the last step's lines say; evidence stays only where it adds something to the reason. */
export function mergeFailure(signed: FailureInfo, read: FailureInfo): FailureInfo {
  const reason = signed.reason ?? read.reason;
  const evidence = signed.evidence ?? read.evidence;
  return { reason, evidence: reason && (!OPEN_ENDED.includes(reason) || evidence === reason) ? null : evidence };
}

/** The reason an error the hub itself threw before or instead of a script's own exit. */
export function failureOfError(e: unknown): FailureInfo {
  const m = e instanceof Error ? e.message : "";
  if (/^compose variable interpolation failed: required variable \S+ is not set/.test(m)) return { reason: "missing_env", evidence: null };
  return none;
}

/** The code the panel explains: the proven reason, or the evidence behind an open-ended or missing one ("probably"). */
export function explainedCause(reason: string | null, evidence: string | null): { code: FailureReason | null; certain: boolean } {
  const known = (v: string | null): FailureReason | null => (v === "oom_kill" ? "build_oom" : (FAILURE_REASONS as readonly string[]).includes(v ?? "") ? (v as FailureReason) : null);
  const r = known(reason);
  const e = (FAILURE_EVIDENCE as readonly string[]).includes(evidence ?? "") ? known(evidence as FailureEvidence) : null;
  if (r && (!e || !OPEN_ENDED.includes(r))) return { code: r, certain: true };
  return e ? { code: e, certain: false } : { code: null, certain: false };
}

/** What Tugra's own diagnosis of a container that did not pass its check says (health-diagnosis.ts), for the sentence the panel shows. */
const DIAGNOSED: Rule[] = [
  { re: /^TUGRA: the new version listens on port \d+ only inside its own container/, reason: "port_problem", detail: "port_local" },
  { re: /^TUGRA: nothing in the new version listens on port \d+/, reason: "port_problem", detail: "port_other" },
  { re: /^TUGRA: the new version (?:listens on port|is running|is running, but)/, reason: "health_check" },
  { re: /^TUGRA: the new version (?:stopped after|keeps stopping)/, reason: "app_exited" },
  { re: /^TUGRA: (?:the build ran out of memory|the build hit its memory limit|a process was killed for memory)/, reason: "build_oom" },
];
/** Lines only git, Docker or Tugra write: not a build command's (`#12 ...`) and not the app's own. */
const isTrusted = (l: string): boolean => !/^#\d+ /.test(l) && !isAppLine(l);

/** The line of a deploy log that shows `code`, newest first, and what exactly it says was wrong. null when no line does. */
export function lineOfCause(code: FailureReason, lines: readonly string[]): { index: number; detail: FailureDetail | null } | null {
  const of = (rules: readonly Rule[]) => rules.filter((r) => r.reason === code);
  const hit =
    lastHit(lines, of(DIAGNOSED), isTrusted) ??
    lastHit(lines, of([...SOURCE, ...START, ...TASKS]), isTrusted) ??
    lastHit(lines, of(VERDICT), isVerdict) ??
    lastHit(lines, of([...BUILD_HINTS, ...HEALTH_HINTS]));
  return hit ? { index: hit.index, detail: hit.rule.detail ?? null } : null;
}

export { isVerdict as isBuildVerdict, isAppLine };
