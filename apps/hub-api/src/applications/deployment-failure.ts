import { z } from "zod";
import type { Deployment } from "@prisma/client";
import { FAILURE_REASONS, type FailureReason } from "../deploy/build-cap";
import { explainedCause, isAppLine, isBuildVerdict, lineOfCause, type FailureDetail } from "../deploy/failure-reason";
import { CONTAINER_STATE_MAX_AGE_MS } from "./container-health";
import { isRollbackable, predatesMove, rollbackSourceKind } from "./deployment-view";
import type { ConfigSnapshot } from "../deploy/config-snapshot";
import { SOAK_FAILED_NO_PREV } from "./deploy-outcome";

/**
 * What the panel's failure box says about one FAILED deployment: the cause, the log lines that show it, which version is serving now and
 * whether an earlier one can be put back. Built from the stored row, its (already masked) log and the last container states; pure, so the
 * box never says more than those hold.
 */

const EXCERPT_LINES = 3;
const EXCERPT_CHARS = 300;
const DETAILS = ["repository", "branch", "commit", "folder", "dockerfile", "file", "image", "port_taken", "port_local", "port_other", "rate_limit"] as const satisfies readonly FailureDetail[];
export const SERVING = ["previous", "newer", "this", "running", "down", "none", "offline", "unknown"] as const;
export type Serving = (typeof SERVING)[number];
export const NO_ROLLBACK = ["serving", "no_earlier", "other_server", "image_gone"] as const;
export type NoRollback = (typeof NO_ROLLBACK)[number];

export const DeploymentFailureSchema = z.object({
  /** Why it failed; null = not known. */
  code: z.enum(FAILURE_REASONS).nullable(),
  /** false = the log points at `code` but does not prove it. */
  certain: z.boolean(),
  /** What exactly was missing or wrong, when the log says so. */
  detail: z.enum(DETAILS).nullable(),
  /** The variable a `missing_env` line names. */
  variable: z.string().nullable(),
  /** Up to three lines of the log, secrets always hidden; `line` counts from 1 in the stored log (null when it cannot be told). */
  excerpt: z.array(z.object({ line: z.number().int().nullable(), text: z.string() })),
  /** What serves now: `previous` the version before this deploy, `newer` a later one, `this` the failed one itself, `running` containers run
   *  but which version is not certain, `down` nothing runs, `none` the app never had a running version, `offline` its server is not connected, so nobody can look, `unknown` not checked since. */
  serving: z.enum(SERVING),
  /** The earlier deployment that can be put back; null with the reason in `noRollback`. */
  rollback: z.object({ id: z.string(), commitSha: z.string().nullable(), createdAt: z.string().datetime() }).nullable(),
  noRollback: z.enum(NO_ROLLBACK).nullable(),
});
export type DeploymentFailure = z.infer<typeof DeploymentFailureSchema>;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const MARKER = /^TUGRA_[A-Z0-9_]+[=:]/;
/** The line a terminal would leave visible: after its last carriage return, without colours. */
export const visible = (l: string): string => {
  const one = l.endsWith("\r") ? l.slice(0, -1) : l;
  return one.slice(one.lastIndexOf("\r") + 1).replace(ANSI, "").trimEnd();
};
const says = (l: string): boolean => /[A-Za-z0-9]/.test(l) && !MARKER.test(l) && !/^[0-9a-f]{64}$/.test(l);
const ERRORISH = /\b(?:error|fatal|failed|failure|denied|refused|cannot|can't|unable|not found|exception|panic|traceback)\b/i;

/** The indexes of the lines the box quotes for `code`, oldest first. */
function quoted(code: FailureReason | null, lines: readonly string[]): { at: number[]; detail: FailureDetail | null } {
  const lastOf = (ok: (l: string) => boolean, n = EXCERPT_LINES, before = lines.length) => {
    const out: number[] = [];
    for (let i = before - 1; i >= 0 && out.length < n; i--) if (says(lines[i]) && ok(lines[i])) out.unshift(i);
    return out;
  };
  const cause = code ? lineOfCause(code, lines) : null;
  // nobody read its output: the log is the note, and under it what the hub knows of the loss
  if (code === "interrupted") return { at: lines.length > 1 && says(lines[1]) ? [1] : [], detail: null };
  if (code === "build_failed") {
    // BuildKit repeats the failed step's own last lines between two rules, right before its verdict
    const verdict = lines.reduce((at, l, i) => (isBuildVerdict(l) ? i : at), -1);
    const end = verdict < 0 ? -1 : lines.lastIndexOf("------", verdict);
    const start = end <= 0 ? -1 : lines.lastIndexOf("------", end - 1);
    const own = start >= 0 ? lastOf((l) => !/^ > \[/.test(l), 2, end).filter((i) => i > start) : [];
    if (own.length) return { at: [...own, verdict], detail: null };
    if (verdict >= 0) return { at: [verdict], detail: null };
  }
  if (cause) {
    // the app's own last words say more than the sentence that it stopped
    const own = code === "app_exited" || code === "health_check" ? lastOf(isAppLine, 2) : [];
    return { at: [...new Set([...own, cause.index])].sort((a, b) => a - b), detail: cause.detail };
  }
  const errors = lastOf((l) => ERRORISH.test(l));
  return { at: errors.length ? errors : lastOf(() => true), detail: null };
}

const VARIABLE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;

const CUT_LINE = "…(truncated)";
/**
 * The number each line of the masked log has in the stored one. Masking takes a line out in two places only: the half line before the
 * agent's cut mark (one line, so every later one moves up by one), and the lines of a private key, after which no number is certain.
 */
export function lineNumbers(raw: string, masked: string): (index: number) => number | null {
  const [a, b] = [raw.split("\n"), masked.split("\n")];
  const gone = a.length - b.length;
  if (gone === 0) return (i) => i + 1;
  const mark = b.lastIndexOf(CUT_LINE);
  if (gone !== 1 || mark < 0 || a.lastIndexOf(CUT_LINE) !== mark + 1) return () => null;
  return (i) => (i < mark ? i + 1 : i + 2);
}

/** The cause and its lines. `log` is the masked text, `numberOf` what a line of it is called in the stored log. */
export function explainFailure(row: { failureReason: string | null; failureEvidence: string | null }, log: string, numberOf: (index: number) => number | null): Pick<DeploymentFailure, "code" | "certain" | "detail" | "variable" | "excerpt"> {
  const { code, certain } = explainedCause(row.failureReason, row.failureEvidence);
  const lines = (log ?? "").split("\n").map(visible);
  const q = quoted(code, lines);
  const text = (i: number) => {
    const l = isAppLine(lines[i]) ? lines[i].slice("app | ".length) : lines[i];
    return l.length > EXCERPT_CHARS ? `${l.slice(0, EXCERPT_CHARS)}…` : l;
  };
  const excerpt = q.at.map((i) => ({ line: numberOf(i), text: text(i) }));
  const named = code === "missing_env" ? (/required variable ([A-Za-z_][A-Za-z0-9_]*)/.exec(excerpt.at(-1)?.text ?? "")?.[1] ?? VARIABLE.exec(excerpt.at(-1)?.text ?? "")?.[0]) : null;
  return { code, certain, detail: q.detail, variable: named ?? null, excerpt };
}

export interface ServingFacts {
  deploy: Pick<Deployment, "kind" | "exitCode"> & { startedAt: Date | null; createdAt: Date; finishedAt: Date | null; rollout: string | null };
  /** The app's live containers as the health poll last saw them (never the `__rollout` / `__prev` ones). */
  containers: readonly { status: string; startedAt: Date | null; updatedAt: Date }[];
  /** The poll has looked at the app's server since the deploy ended. */
  polledSince: boolean;
  /** A deployment succeeded after this one. */
  newer: boolean;
  /** One succeeded before it. */
  earlier: boolean;
  /** The app's server is connected (always true for a cluster, whose tasks can be on any node). */
  online: boolean;
}

/** Which version serves now. Says a version only when something proves it; otherwise `running` or `unknown`. */
export function servingNow(f: ServingFacts, now: number): Serving {
  const fresh = f.containers.filter((c) => now - c.updatedAt.getTime() <= CONTAINER_STATE_MAX_AGE_MS);
  const end = (f.deploy.finishedAt ?? f.deploy.startedAt ?? f.deploy.createdAt).getTime(); // an interrupted deploy has no end of its own
  const seen = fresh.filter((c) => c.updatedAt.getTime() > end);
  const running = seen.filter((c) => c.status === "running");
  if (running.length) {
    if (f.newer) return "newer";
    if (f.deploy.rollout === SOAK_FAILED_NO_PREV) return "this";
    const begun = (f.deploy.startedAt ?? f.deploy.createdAt).getTime();
    // a stack can keep the services that did not change while the changed one is down: then no single version is the one that runs
    if (f.earlier && running.length === seen.length && (f.deploy.kind === "AUTO_ROLLBACK" || running.every((c) => c.startedAt !== null && c.startedAt.getTime() < begun))) return "previous";
    return "running";
  }
  // every container the poll saw since is stopped, or it found none (a row goes away with its container)
  if (seen.length ? seen.length === fresh.length : f.polledSince && f.containers.length === 0) return f.earlier || f.newer ? "down" : "none";
  // not looked at since: only the script's own word is left (it put the previous version back, or never took it away)
  if (f.deploy.kind === "AUTO_ROLLBACK" && f.earlier && !f.newer && !fresh.some((c) => c.status !== "running")) return "previous";
  return f.online ? "unknown" : "offline";
}

export type RollbackRow = Pick<Deployment, "id" | "status" | "commitSha" | "createdAt" | "imageTag" | "registryImage" | "imageDigest" | "runServerId" | "configSnapshot">;

/** The newest earlier deployment that can be put back, else why there is none. `earlier`: the SUCCESS rows before the failed one, newest first. */
export function rollbackChoice(earlier: readonly RollbackRow[], serving: Serving, app: { isCompose: boolean; serverId: string; hasRegistry: boolean }): Pick<DeploymentFailure, "rollback" | "noRollback"> {
  if (serving === "previous" || serving === "newer") return { rollback: null, noRollback: "serving" };
  if (!earlier.length) return { rollback: null, noRollback: "no_earlier" };
  const hit = earlier.find((d) => isRollbackable(d, (d.configSnapshot as ConfigSnapshot | null) ?? null, app.isCompose, app.serverId) && (app.isCompose || rollbackSourceKind(d, app.serverId, app.hasRegistry) !== null));
  if (hit) return { rollback: { id: hit.id, commitSha: hit.commitSha, createdAt: hit.createdAt.toISOString() }, noRollback: null };
  return { rollback: null, noRollback: !app.isCompose && earlier.some((d) => predatesMove(d, app.serverId)) ? "other_server" : "image_gone" };
}
