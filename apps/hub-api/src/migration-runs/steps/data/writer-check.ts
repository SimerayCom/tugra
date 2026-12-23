/**
 * R28: the freeze is held for the WHOLE window, not only at the moment FREEZE passed. Coolify keeps managing the frozen resources: a git
 * push with auto-deploy on, a Deploy / Restart click or an API call starts a NEW container (a new name and id), which writes into the source
 * after the final dump while the run reads "no data lost". So DATA_FINAL (before it moves data and again before it passes) and VERIFY re-read
 * every resource on the stop list with the same controller that froze it and block when one runs again, naming it:
 *  - `api`: the Coolify state of each resource the freeze stopped or found already stopped;
 *  - `agent`: on Dokploy every Swarm service of a stop-list item that wants a replica again; else every container whose NAME belongs to a stop-list item (so a redeploy's new container is found too), any state.
 * A `manual` or host-loop freeze has no hub-side reader: nothing is claimed for it. An unreadable state is `unknown`, never "stopped".
 */
import type { GateCheck } from "../../core/dto";
import { RunLeaseLostError, type StepContext, type StepKey } from "../../core/run-contract";
import type { DataSnapshot, FreezeRecord, SourceApiPort, SourceHostPort, VolumeDataItem } from "./data-contract";
import { agentRunnerHost } from "./data-logic";
import { buildStopList, findWriters, type StopItem } from "./freeze.handler";
import { isLiveState } from "./source-control/source-scripts";

export const WRITER_CODES = {
  restarted: "data.writers-restarted",
  /** A writer ran again after the final copy had started moving files that cannot be copied again in this move. */
  copiedStale: "data.writers-restarted-copied",
  /** A writer ran again after the final copy started: the database dumps are taken again once it is stopped. */
  recopy: "data.writers-restarted-recopy",
  /** A writer ran again after the final copy was done: what it wrote since is not in the target. */
  afterCopy: "data.writers-restarted-after-copy",
  unknown: "data.writers-unknown",
  /** The run's data could not be read, so the writers could not be named and read. */
  unreadable: "data.writers-unreadable",
  stopped: "data.writers-stopped",
} as const;

export interface WritersView {
  /** Display names of the stop-list resources that run again (never ids). */
  running: string[];
  /** The stop-list itemRefs behind {@link running} (internal: never shown). */
  runningRefs?: string[];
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
    // what was already stopped at the freeze counts while the move still wants it stopped (a database now dumped logically must run)
    const idle = (rec.idle ?? []).filter((i) => stop.some((s) => s.itemRef === i.itemRef));
    const out: WritersView = { running: [], unknown: 0, total: items.length + idle.length };
    let read = 0;
    let gone = 0;
    for (const it of [...items, ...idle]) {
      const s = await deps.api.state(ctx.run, it.kind, it.uuid).catch(() => ({ ok: false as const, reason: "unreachable" as const }));
      if (s.ok) read++;
      else if (s.reason === "not-found" && !items.some((i) => i === it)) {
        gone++;
        continue;
      }
      if (!s.ok || s.state === "unknown") out.unknown++;
      else if (s.state === "running") {
        out.running.push(nameOf(it.itemRef));
        (out.runningRefs ??= []).push(it.itemRef);
      }
    }
    // an already stopped resource that was deleted cannot write; but a session that finds nothing at all may just not see this Coolify's resources
    if (read > 0) out.total -= gone;
    else out.unknown += gone;
    return out;
  }
  if (!deps.host) return null;
  // every stop-list item (also one that was already stopped when the freeze began: running now, it writes in the window)
  const targets: StopItem[] = stop.filter((s) => s.kind !== "database" || [...(rec.containers ?? []), ...(rec.services ?? []), ...(rec.idle ?? [])].some((c) => c.itemRef === s.itemRef));
  if (targets.length === 0) return { running: [], unknown: 0, total: 0 };
  const runner = agentRunnerHost(ctx.run);
  if (!runner.ok) return { running: [], unknown: targets.length, total: targets.length };
  try {
    const found = await findWriters(ctx.run, deps.host, runner.serverId, targets, SCRIPT_TIMEOUT_MS);
    if (!found) return { running: [], unknown: targets.length, total: targets.length };
    const live = [...found.containers.filter((c) => isLiveState(c.state)), ...found.services.filter((s) => s.replicas > 0), ...found.unsupported.map((itemRef) => ({ itemRef }))];
    const running = [...new Set(live.map((c) => nameOf(c.itemRef)))];
    return { running, runningRefs: [...new Set(live.map((c) => c.itemRef))], unknown: 0, total: targets.length };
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

// ───────────────────────────── a writer that ran again AFTER the final copy started ─────────────────────────────

/**
 * What DATA_FINAL records (sticky, in its compensation) when a frozen writer is seen running after the final copy began. Stopping
 * the writer again does not undo it: what it wrote after the copy read the data is not in the target.
 *  - logical database dumps count as copied only when they finished after `clearedAt` (the first read that found every writer
 *    stopped again), so the migrator takes them again (`--resync`);
 *  - a volume or streamed-dump copy that had already started cannot be taken again within this move (a finished copy is the
 *    result of the migration and is never reset): those rows stay a blocking failure, the honest way out is to abort and start over.
 */
export interface WriterRestartRecord {
  /** The last time a frozen writer was seen running (ISO). */
  at: string;
  /** Display names of the writers seen running (never ids). */
  names: string[];
  /** Their stop-list itemRefs. */
  refs: string[];
  /** The volume rows whose copy had started when a writer ran again. */
  staleVolumes: string[];
  /** When every writer was read stopped again after `at` (ISO); absent while one still runs. */
  clearedAt?: string;
}

/** True when the final copy has begun moving data (a writer running before that only blocks the start). */
export function finalCopyStarted(snap: DataSnapshot, freezeAt: Date | null, launchedFinal: boolean): boolean {
  if (launchedFinal) return true;
  const since = freezeAt?.getTime() ?? 0;
  const dbStarted = snap.databases.some((d) => d.plane === "logical" && (d.task === "running" || (d.task !== "none" && d.finishedAt !== null && Date.parse(d.finishedAt) >= since)));
  return dbStarted || snap.volumes.some(volumeCopyStarted);
}

const volumeCopyStarted = (v: VolumeDataItem): boolean => !v.excluded && (["COPYING", "COPIED", "APPLYING", "DONE"].includes(v.state) || v.rawBytesDone > 0 || v.bytesDone > 0);

/** `<host>:<ref>` of an `app:` / `service:` / `volume:` itemRef. */
const ownerKey = (itemRef: string): string | null => {
  const p = itemRef.split(":");
  return p.length >= 3 ? `${p[1]}:${p[2]}` : null;
};

/**
 * The started volume rows a restarted writer may have written to: every database-owned row (an app writes into any database it
 * connects to; a database container writes into its own), and the app volumes of the writers seen running. Fail closed: a row
 * whose owner cannot be read counts.
 */
export function staleVolumeRefs(snap: DataSnapshot, writerRefs: readonly string[]): string[] {
  const writers = new Set(writerRefs.map(ownerKey).filter((k): k is string => k !== null));
  return snap.volumes
    .filter(volumeCopyStarted)
    .filter((v) => {
      if (v.destType !== "app-volume") return true;
      const k = ownerKey(v.itemRef);
      return k === null || writers.has(k);
    })
    .map((v) => v.itemRef);
}

/** Fold a fresh read of the writers into the sticky record (null = nothing to record). */
export function foldRestart(prev: WriterRestartRecord | null, w: WritersView | null | undefined, snap: DataSnapshot, started: boolean, now: Date): WriterRestartRecord | null {
  if (!w) return prev;
  if (w.running.length && (started || prev)) {
    const refs = [...new Set([...(prev?.refs ?? []), ...(w.runningRefs ?? [])])].sort();
    return {
      at: now.toISOString(),
      names: [...new Set([...(prev?.names ?? []), ...w.running])].slice(0, 20),
      refs,
      staleVolumes: [...new Set([...(prev?.staleVolumes ?? []), ...staleVolumeRefs(snap, refs)])].sort(),
    };
  }
  if (prev && !prev.clearedAt && w.running.length === 0 && w.unknown === 0) return { ...prev, clearedAt: now.toISOString() };
  return prev;
}

/** The moment a logical dump must have finished after to count as the final copy: the freeze, or the writers stopped again. */
export function copyFloor(freezeAt: Date | null, rec: WriterRestartRecord | null, now: Date): Date | null {
  if (!rec) return freezeAt;
  if (!rec.clearedAt) return now; // a writer still runs: nothing copied so far is final
  const cleared = new Date(rec.clearedAt);
  return !freezeAt || cleared > freezeAt ? cleared : freezeAt;
}

/** The blocking check for the copies a restarted writer made stale. Nobody can accept it: the move has to start again. */
export function staleCopyChecks(rec: WriterRestartRecord | null, snap: DataSnapshot): GateCheck[] {
  if (!rec || rec.staleVolumes.length === 0) return [];
  const names = [...new Set(rec.staleVolumes.map((r) => snap.volumes.find((v) => v.itemRef === r)?.ownerName ?? "a copied volume"))];
  return [{ id: "writers-restarted-copied", status: "fail", code: WRITER_CODES.copiedStale, params: { count: rec.staleVolumes.length, names: names.slice(0, 20), writers: rec.names }, evidence: "hub-verified" }];
}

// ───────────────────────────── a writer that ran again AFTER the final copy was done ─────────────────────────────

/** Sticky record (VERIFY / CUTOVER compensation) of a frozen writer seen running once DATA_FINAL had passed. */
export interface AfterCopyRecord {
  at: string;
  names: string[];
}

const AFTER_COPY_STEPS: readonly StepKey[] = ["VERIFY", "CUTOVER"];

/** Every after-copy sighting of the run (VERIFY's and CUTOVER's records plus this step's own, which may be newer than its snapshot). */
export function afterCopyRecord(ctx: StepContext): AfterCopyRecord | null {
  const names = new Set<string>();
  let at: string | null = null;
  const recs = AFTER_COPY_STEPS.map((k) => {
    try {
      return (ctx.stepState(k).compensation as { writersAfterCopy?: AfterCopyRecord } | null)?.writersAfterCopy;
    } catch {
      return undefined;
    }
  });
  recs.push((ctx.step.compensation as { writersAfterCopy?: AfterCopyRecord } | null)?.writersAfterCopy);
  for (const r of recs) {
    if (!r) continue;
    for (const n of r.names) names.add(n);
    if (!at || r.at > at) at = r.at;
  }
  return at ? { at, names: [...names].slice(0, 20) } : null;
}

/**
 * Record a frozen writer seen running after the final copy (VERIFY, CUTOVER before it commits). Stopping it again does not bring
 * back what it wrote in between, so the record stays. Best effort on a read-only view of the step (the running step records it).
 */
export async function recordAfterCopy(ctx: StepContext, w: WritersView | null | undefined): Promise<AfterCopyRecord | null> {
  const prev = afterCopyRecord(ctx);
  if (!w || w.running.length === 0) return prev;
  const names = [...new Set([...(prev?.names ?? []), ...w.running])].slice(0, 20);
  const next: AfterCopyRecord = { at: ctx.now().toISOString(), names };
  const own = (ctx.step.compensation as { writersAfterCopy?: AfterCopyRecord } | null)?.writersAfterCopy;
  try {
    await ctx.recordCompensation({ writersAfterCopy: next });
    if (!own || names.length !== own.names.length) await ctx.emit({ level: "warn", code: WRITER_CODES.afterCopy, params: { count: names.length, names } });
  } catch (e) {
    if (e instanceof RunLeaseLostError) throw e;
  }
  return next;
}

/** The blocking check of {@link AfterCopyRecord}: nobody can accept it, the move has to start again. */
export function afterCopyChecks(rec: AfterCopyRecord | null): GateCheck[] {
  if (!rec) return [];
  return [{ id: "writers-restarted-after-copy", status: "fail", code: WRITER_CODES.afterCopy, params: { count: rec.names.length, names: rec.names }, evidence: "hub-verified" }];
}
