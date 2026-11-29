/**
 * An in-place run of a server that an earlier run already imported (the owner gave the server back to Coolify and started a new campaign).
 * The Tugra apps and databases the first import made are still there and their volumes alias the data Coolify runs on, so the new run takes
 * THOSE over: it never imports them again and never deletes or recreates them. Pure rules: the importer's port reads, these judge.
 * Codes, ids and counts only.
 */
import { StepFailure } from "../../core/run-contract";
import type { PriorOp } from "./import-ports";

/** The run codes of a refused reuse (the web has a sentence for each). All of them can be tried again once the owner has acted on the sentence. */
export const REUSE_CODES = ["import.reuse-several-ops", "import.reuse-running", "import.reuse-live-run", "import.reuse-other-owner", "import.reuse-no-run", "import.reuse-extra-items", "import.reuse-failed"] as const;
export type ReuseCode = (typeof REUSE_CODES)[number];

/** The gate code while the run still has to take the earlier records over. */
export const REUSE_PENDING_CODE = "import.reuse-pending";
/** The code of the event that says which earlier import a run took over. */
export const REUSED_EVENT_CODE = "import.reused";
/** The failure DEPLOY_DARK gives when it finds the run has an empty import of a server that was imported before: Try again lets IMPORT use that one. */
export const REUSE_READY_CODE = "deploy-dark.inplace-reuse-ready";

export type ReuseDecision = { kind: "none" } | { kind: "use"; op: PriorOp } | { kind: "refuse"; code: ReuseCode; params: Record<string, string | number> };

/** A run that let go of an operation by being given back. Anything else (a run still moving, one that was completed or reversed) keeps its records. */
const GIVEN_BACK = "ABORTED";

/**
 * What a run does with the earlier imports of its items. None = nothing was imported before (the import goes on as usual). Several operations,
 * an operation still running, one a live run holds, one of another user, one no run ever held, or one that also holds records of items this run
 * leaves out = a refusal that changes nothing, naming the server.
 */
export function decideReuse(ops: readonly PriorOp[], server: string): ReuseDecision {
  const hit = ops.filter((o) => o.refs.length > 0);
  if (hit.length === 0) return { kind: "none" };
  const name = server.slice(0, 80) || "-";
  if (hit.length > 1) return { kind: "refuse", code: "import.reuse-several-ops", params: { server: name, count: hit.length } };
  const op = hit[0];
  if (op.running) return { kind: "refuse", code: "import.reuse-running", params: { server: name } };
  const current = op.runs.find((r) => r.current);
  if (current && current.status !== GIVEN_BACK) return { kind: "refuse", code: "import.reuse-live-run", params: { server: name, run: current.id, status: current.status.toLowerCase() } };
  if (op.runs.length === 0) return { kind: "refuse", code: "import.reuse-no-run", params: { server: name } };
  if (op.extra > 0) return { kind: "refuse", code: "import.reuse-extra-items", params: { server: name, count: op.extra } };
  return { kind: "use", op };
}

/** The refusal as the failure of a step. */
export const reuseFailure = (d: Extract<ReuseDecision, { kind: "refuse" }>): StepFailure => new StepFailure(d.code, d.params, true);

/** The run that held the operation before (for the event); null when none holds it now. */
export const previousRunOf = (op: PriorOp): string | null => op.runs.find((r) => r.current)?.id ?? op.runs[0]?.id ?? null;

/** Items of a task list a repeat import would skip: no record of their own, not one that failed. */
export const skippedRefs = (tasks: ReadonlyArray<{ itemRef: string | null; kind: string; status: string; resourceId: string | null }>): string[] =>
  [...new Set(tasks.filter((t) => !!t.itemRef && (t.kind === "app" || t.kind === "database" || t.kind === "service") && t.status === "SKIPPED" && !t.resourceId).map((t) => t.itemRef as string))];

/** The refusal of an adoption the port could not make (the world changed since the decision). */
export function adoptRefusal(r: { reason: "gone" | "running" | "live-run" | "not-yours"; run?: string; status?: string }, server: string): { code: ReuseCode; params: Record<string, string | number> } {
  const name = server.slice(0, 80) || "-";
  if (r.reason === "running") return { code: "import.reuse-running", params: { server: name } };
  if (r.reason === "live-run") return { code: "import.reuse-live-run", params: { server: name, run: r.run ?? "-", status: (r.status ?? "open").toLowerCase() } };
  if (r.reason === "not-yours") return { code: "import.reuse-other-owner", params: { server: name } };
  return { code: "import.reuse-failed", params: { server: name } };
}
