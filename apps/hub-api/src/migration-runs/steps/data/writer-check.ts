/**
 * R28: the freeze is held for the WHOLE window, not only at the moment FREEZE passed. Coolify keeps managing the frozen resources: a git
 * push with auto-deploy on, a Deploy / Restart click or an API call starts a NEW container (a new name and id), which writes into the source
 * after the final dump while the run reads "no data lost". So DATA_FINAL (before it moves data and again before it passes) and VERIFY re-read
 * every resource on the stop list with the same controller that froze it and block when one runs again, naming it:
 *  - `api`: the Coolify state of each resource the freeze stopped;
 *  - `agent`: every container whose NAME belongs to a stop-list item (so a redeploy's new container is found too), any state.
 * A `manual` or host-loop freeze has no hub-side reader: nothing is claimed for it. An unreadable state is `unknown`, never "stopped".
 */
import type { GateCheck } from "../../core/dto";
import type { StepContext } from "../../core/run-contract";
import type { DataSnapshot, FreezeRecord, SourceApiPort, SourceHostPort } from "./data-contract";
import { agentRunnerHost } from "./data-logic";
import { buildStopList, type StopItem } from "./freeze.handler";
import { buildSourceInspectScript, parseSourceInspect } from "./source-control/source-scripts";

export const WRITER_CODES = {
  restarted: "data.writers-restarted",
  unknown: "data.writers-unknown",
  stopped: "data.writers-stopped",
} as const;

export interface WritersView {
  /** Display names of the stop-list resources that run again (never ids). */
  running: string[];
  /** How many could not be read. */
  unknown: number;
  total: number;
}

const SCRIPT_TIMEOUT_MS = 120_000;

/** The freeze record of the run, when FREEZE passed with a hub-side controller. */
function freezeRecordOf(ctx: StepContext): FreezeRecord | null {
  const st = ctx.stepState("FREEZE");
  if (st.status !== "PASSED") return null;
  const rec = (st.compensation as { freeze?: FreezeRecord } | null)?.freeze;
  return rec && (rec.controller === "api" || rec.controller === "agent") ? rec : null;
}

/** Re-read the writers the freeze stopped. Null when the run has no hub-side reader for them. Never throws. */
export async function readFrozenWriters(ctx: StepContext, snap: DataSnapshot, deps: { api?: SourceApiPort; host?: SourceHostPort }): Promise<WritersView | null> {
  const rec = freezeRecordOf(ctx);
  if (!rec) return null;
  const stop = buildStopList(snap);
  const nameOf = (itemRef: string): string => stop.find((s) => s.itemRef === itemRef)?.name ?? "a source resource";
  if (rec.controller === "api") {
    if (!deps.api) return null;
    const items = rec.api ?? [];
    const out: WritersView = { running: [], unknown: 0, total: items.length };
    for (const it of items) {
      const s = await deps.api.state(ctx.run, it.kind, it.uuid).catch(() => ({ ok: false as const }));
      if (!s.ok || s.state === "unknown") out.unknown++;
      else if (s.state === "running") out.running.push(nameOf(it.itemRef));
    }
    return out;
  }
  if (!deps.host) return null;
  // every stop-list item (also one that was already stopped when the freeze began: running now, it writes in the window)
  const targets: StopItem[] = stop.filter((s) => s.kind !== "database" || (rec.containers ?? []).some((c) => c.itemRef === s.itemRef));
  if (targets.length === 0) return { running: [], unknown: 0, total: 0 };
  const runner = agentRunnerHost(ctx.run);
  if (!runner.ok) return { running: [], unknown: targets.length, total: targets.length };
  try {
    const t = targets.map((s) => ({ itemRef: s.itemRef, ...(s.containerPrefix ? { containerPrefix: s.containerPrefix } : {}) }));
    const res = await deps.host.run(runner.serverId, buildSourceInspectScript(t), "migrate", SCRIPT_TIMEOUT_MS);
    if (res.exitCode !== 0) return { running: [], unknown: targets.length, total: targets.length };
    const found = parseSourceInspect(res.output, t);
    const running = [...new Set(found.filter((c) => c.state === "running" || c.state === "restarting").map((c) => nameOf(c.itemRef)))];
    return { running, unknown: 0, total: targets.length };
  } catch {
    return { running: [], unknown: targets.length, total: targets.length };
  }
}

/** The gate check of {@link readFrozenWriters}: one per step, naming what runs again. */
export function writerChecks(w: WritersView | null): GateCheck[] {
  if (!w || w.total === 0) return [];
  if (w.running.length) return [{ id: "writers-stopped", status: "fail", code: WRITER_CODES.restarted, params: { count: w.running.length, names: w.running.slice(0, 20) }, evidence: "hub-verified" }];
  if (w.unknown) return [{ id: "writers-stopped", status: "unknown", code: WRITER_CODES.unknown, params: { count: w.unknown }, evidence: "hub-verified" }];
  return [{ id: "writers-stopped", status: "pass", code: WRITER_CODES.stopped, params: { count: w.total }, evidence: "hub-verified" }];
}
