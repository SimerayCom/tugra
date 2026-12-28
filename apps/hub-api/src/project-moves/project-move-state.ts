import type { ProjectMoveConsistencyDb, ProjectMoveItemProgress, ProjectMoveItemView, ProjectMovePitrReason, ProjectMoveReport, RollbackRemainingItem } from "@tugra/shared";
import { parseRemaining } from "@tugra/shared";
import type { DbConsistencySummary } from "@tugra/shared";
import type { FenceState } from "./db-fence-other";
import type { MoveAckInput } from "../app-moves/dto";
import type { SourceJobs } from "./db-move-jobs";
import type { EnvPrint } from "./project-move-env";

/**
 * What a project move remembers between steps (`ProjectMove.plan`, JSON). Ids, names and fixed stages only: no env value, no credential, no
 * connection string. Every runner step reads its stage first and does only what is left, so a hub restart in the middle resumes instead of
 * repeating (a database is never copied twice, an app is never unlinked twice).
 */

export type DbStage = "pending" | "created" | "provisioned" | "backed_up" | "restored" | "source_stopped";
export interface StoredDb {
  stage: DbStage;
  configOnly: boolean;
  /** The copy on the target. */
  targetDbId?: string;
  backupId?: string;
  /** The source database's name before it was set aside as the safety copy. */
  oldName: string;
  /** The source database was renamed and stopped: it is now the safety copy. */
  setAside?: boolean;
  /** Names of the extra volumes already copied to the target (an interrupted copy resumes with the rest). */
  volumesDone?: string[];
  /** When the restore into the copy was first dispatched (recorded BEFORE it is): the restore is looked for by backup + target since then. */
  restoreSince?: string;
  /** The source database was stopped early so its extra volumes could be copied as they are: a rollback starts it again. */
  sourceStopped?: boolean;
  /** The host port the copy publishes on the target (the source's, one the owner chose, or null = internal only); absent = the database publishes none. */
  hostPort?: number | null;
  /** The source database's own published port, kept so an undo of a never-deployed database can put it back. */
  hostPortSrc?: number | null;
  /**
   * The write fence (see pg-fence-script.ts) on the source and on the copy. `pending` is recorded BEFORE the fence is raised or lifted, so a
   * crash in between still tells both rollbacks to lift it; `on` once it holds; `off` once it is lifted.
   */
  fence?: { source?: "pending" | "on" | "off"; target?: "pending" | "on" | "off" };
  /**
   * The copy was opened to its clients (or is about to be: this is recorded BEFORE its fence is lifted and its port published). From then on
   * it may hold commits the source does not, so neither rollback may discard it without a fenced reverse sync (see DbMoveService.reverseSync).
   */
  targetWritable?: boolean;
  /** The source's backup, drill and base-backup settings as they were before the move touched them: both rollbacks put them back. */
  jobs?: SourceJobs;
  /** How far the dump or restore this database is waiting on has come (bytes that moved); cleared when the step is done. */
  progress?: ProjectMoveItemProgress;
  /** What the copy needed beyond its data (see {@link DbPost}); each step records itself so a restart resumes where it stopped. */
  post?: DbPost;
  /** What the comparison of the restored copy with the source found (MySQL / MariaDB, MongoDB, Redis / KeyDB): counts and names only. */
  consistency?: { countsOk: boolean; schemaOk: boolean; usersOk: boolean; summary: DbConsistencySummary };
  /** The bytes the running dump or restore has moved so far (see db-transfer-progress.ts); gone once the stage is over. */
  transfer?: { stage: "backup" | "restore"; bytes: number };
  /** The write fence of an engine other than PostgreSQL (MySQL / MariaDB, MongoDB, Redis / KeyDB) on this database while its data is read and compared (db-fence-other.ts): what an undo or a rollback has to lift. */
  engineFence?: FenceState;
  /** An automatic rollback's fence on the COPY of another engine while it is compared with its source (see ProjectMoveRunnerService.copyHoldsNothingNew). */
  copyFence?: FenceState;
}

/** A Postgres copy's point-in-time recovery: switched on right after the data is restored, anchored once the apps are on the target. */
export interface DbPostPitr {
  state: "active" | "not_enabled";
  reason?: ProjectMovePitrReason;
  detail?: string;
  /** The fresh base backup and the carried schedule were handled (never repeated after a restart). */
  anchored?: boolean;
  baseBackup?: "taken" | "failed" | "skipped";
  baseSchedule?: "carried" | "not_set" | "none";
}

/** Everything a database copy gets after its data: one field per step, absent until the step ran. */
export interface DbPost {
  /** The source's extensions exist on the copy, created before its data came (set once, so a restart does not redo it). */
  extensionsReady?: boolean;
  /** The roles were applied and the copy was compared with its source. */
  verifyDone?: boolean;
  /** The steps after the restore are done (nothing runs twice after a restart). */
  restoreStepsDone?: boolean;
  /** The steps after the apps are on the target are done. */
  appsStepsDone?: boolean;
  /** The source had point-in-time recovery on: its fate on the copy. */
  pitr?: DbPostPitr;
  /** What became of the source's jobs at the handover (see db-move-jobs.ts): `moved` = the copy holds them and the source's are off. */
  jobsHandOver?: { moved: boolean; reasons: Array<"backup_not_set" | "verify_not_set" | "base_not_set"> };
  /** The copy's published port was written and its container recreated with it (while still fenced). */
  portPublished?: boolean;
  /** A rollback carried the copy's data back to the source under a fence (never repeated); the backup it used. */
  reversed?: boolean;
  /** A rollback put the source's jobs and fence back (never repeated). */
  sourceReleased?: boolean;
  /** The roles were applied to the copy BEFORE its data (what the source has besides the login, and how many statements failed). */
  rolesApplied?: { extra: string[]; errors: number; /** The stored globals were replayed on the copy (a backup without them is not a replay). */ replayed?: boolean };
  rolesAppliedDone?: boolean;
  /** The roles step ran (also when there was nothing to report). */
  rolesDone?: boolean;
  /** The cluster's roles on the copy (set when the source has roles besides the login). */
  roles?: { state: "applied" | "partial" | "none"; missing: string[]; errors: number };
  /** The copy's databases compared with the source's (every database of the cluster); set only when they all matched. */
  consistency?: ProjectMoveConsistencyDb[];
}

/**
 * The owner's undo of a move that ended FAILED. Each app and database has its own stage so an interrupted undo resumes where it stopped
 * (an app is never moved back twice, a database is never brought up to date twice).
 */
export type UndoAppStage = "pending" | "stopped" | "unlinked" | "moving" | "moved" | "relinked" | "done";
export type UndoDbStage = "pending" | "synced" | "unset" | "copy_removed";
export interface UndoState {
  apps: Record<string, { stage: UndoAppStage; moveId?: string }>;
  dbs: Record<string, { stage: UndoDbStage; backupId?: string; /** The fence on the COPY while its data goes back. */ engineFence?: FenceState; /** The undo is about to stop the fenced copy: `<container id>|<StartedAt>` of the run whose fence was proven live, written BEFORE the stop. A retry finishes the stop only for that same run; a copy that ran again since is not promoted. */ copyStopIntent?: string; /** The proof of a confirmed stop: `<container id>|<StartedAt>|<FinishedAt>` of the run that was fenced and then stopped. Nothing can write to a stopped container, so removal needs no live fence check, but ONLY while the copy is still exactly that stopped run (a copy that ran and stopped again has another StartedAt/FinishedAt). */ copyStopped?: string; /** When the restore back into the source was first dispatched (recorded BEFORE it is). */ restoreSince?: string; /** Names of the extra volumes already carried back to the source (an interrupted undo resumes with the rest). */ volumesBack?: string[] }>;
}

/** `unlinking`: the links and flags are recorded, removal is under way (a crash here still leaves what rollback needs). */
export type AppStage = "pending" | "unlinking" | "unlinked" | "moving" | "moved" | "relinked" | "redeployed";
export interface StoredApp {
  stage: AppStage;
  moveId?: string;
  /** How far the image this app waits on has travelled (parts and bytes); cleared when the image is on the target. */
  progress?: ProjectMoveItemProgress;
  /** The managed-database links the move removed and puts back on the copies: envVar and the SOURCE database id. */
  links: Array<{ envVar: string; databaseId: string; /** Redis: the logical database the app's connection string names. */ dbIndex?: number }>;
  hadDbNetwork: boolean;
  wasRunning: boolean;
  /** The project stopped this app before its own move: its domain work (probe, DNS) waits until the project has started it again on the target. */
  deferDomains?: boolean;
  /** The app's variables (count and a hash of the names, never a name or a value) before its first link was touched: the report compares them after the move. */
  env?: EnvPrint;
}

/** The outage a move measured, written as it happens (ISO times): see project-move-downtime.ts. */
export interface StoredDowntime {
  /** When the writers' freeze deadline was set (the database freeze starts); and when the apps were back. */
  freezeStartedAt?: string;
  freezeEndedAt?: string;
  /** Per app whose writers the move stopped: when it stopped, and when it ran again (on the target, or on the source after a rollback). */
  apps: Record<string, { stoppedAt: string; servedAt?: string }>;
}

export interface StoredPlan {
  v: 1;
  acks: MoveAckInput;
  repointDns: boolean;
  confirmName: string;
  /** The owner asked for a build of each app on the new server after the move (see app-moves/warm-build.ts). */
  warmBuild?: boolean;
  dbs: Record<string, StoredDb>;
  apps: Record<string, StoredApp>;
  /** Apps the move stopped so no write reaches a database while it is copied (they were running). */
  frozen: string[];
  targetIp: string | null;
  report?: ProjectMoveReport;
  /** The safety copy (set-aside databases) was removed. */
  safetyPurged?: boolean;
  /** The "your safety copy expires soon" notification went out (once). */
  safetyRemindedAt?: string;
  /** What a rollback or an undo that did not finish left to be done (kinds and names only); the owner's steps are made from it. Cleared when the move ends ROLLED_BACK. */
  rollbackRemaining?: RollbackRemainingItem[];
  /** Volume carries in flight: volume index -> the operation id of its apply (written before the first dispatch, dropped once recorded). */
  carryOps?: Record<string, string>;
  /** The ABSOLUTE moment (ISO) the writers' freeze must be over: every command, retry and reconnect of the copy runs inside it. */
  freezeUntil?: string;
  /** What the move measured of the outage (see {@link StoredDowntime}); absent until a writer is stopped or the freeze starts. */
  downtime?: StoredDowntime;
  /** The owner's undo has its own absolute deadline (ISO): set before the undo stops anything, renewed when the owner presses Undo again. */
  undoUntil?: string;
  /** The owner asked for the undo of a failed move (the runner then runs the full rollback, not the automatic one). */
  ownerRollback?: boolean;
  undo?: UndoState;
  warnings: string[];
  /** Every app's image was built (or found built) for the commit it runs, before anything was stopped. */
  prebuilt?: boolean;
  /** App id -> the move-owned image tags the staging step put on the target (what a rolled-back project move takes off again). */
  stagedCarry?: Record<string, string[]>;
  /** Why that build failed: the app and the last lines of its build (scrubbed), so the failure says more than its code. */
  prebuildFailure?: { app: string; detail: string };
  /** What stopped the move, in words: the item, the step and the error it gave (scrubbed, short). Shown with the failure code. */
  failureInfo?: { app: string; detail: string; /** How a dump or restore ended, as data (see db-transfer-progress.ts). */ reason?: { kind: "stalled"; idleSec: number } };
}

/** Something happened that an undo would have to put back: an app left its first step, or a database copy exists. */
export const hasUndoable = (p: StoredPlan): boolean => Object.values(p.apps).some((a) => a.stage !== "pending") || Object.values(p.dbs).some((d) => !!d.targetDbId);

/** A stored outage record: only well-formed times survive. */
function parseDowntime(v: unknown): StoredDowntime | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Partial<StoredDowntime>;
  const apps: StoredDowntime["apps"] = {};
  for (const [id, a] of Object.entries(o.apps && typeof o.apps === "object" ? o.apps : {})) {
    if (!a || typeof a !== "object" || typeof a.stoppedAt !== "string") continue;
    apps[id] = { stoppedAt: a.stoppedAt, ...(typeof a.servedAt === "string" ? { servedAt: a.servedAt } : {}) };
  }
  return { ...(typeof o.freezeStartedAt === "string" ? { freezeStartedAt: o.freezeStartedAt } : {}), ...(typeof o.freezeEndedAt === "string" ? { freezeEndedAt: o.freezeEndedAt } : {}), apps };
}

export function parsePlan(v: unknown): StoredPlan {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Partial<StoredPlan>) : {};
  return {
    v: 1,
    acks: (o.acks ?? {}) as MoveAckInput,
    repointDns: o.repointDns === true,
    confirmName: typeof o.confirmName === "string" ? o.confirmName : "",
    ...(o.warmBuild === true ? { warmBuild: true } : {}),
    dbs: o.dbs && typeof o.dbs === "object" ? o.dbs : {},
    apps: o.apps && typeof o.apps === "object" ? o.apps : {},
    frozen: Array.isArray(o.frozen) ? o.frozen.filter((x): x is string => typeof x === "string") : [],
    targetIp: typeof o.targetIp === "string" ? o.targetIp : null,
    report: o.report,
    safetyPurged: o.safetyPurged === true,
    ...(typeof o.safetyRemindedAt === "string" ? { safetyRemindedAt: o.safetyRemindedAt } : {}),
    ...(o.carryOps && typeof o.carryOps === "object" ? { carryOps: o.carryOps } : {}),
    ...(typeof o.freezeUntil === "string" ? { freezeUntil: o.freezeUntil } : {}),
    ...(parseDowntime(o.downtime) ? { downtime: parseDowntime(o.downtime) } : {}),
    ...(typeof o.undoUntil === "string" ? { undoUntil: o.undoUntil } : {}),
    ...(Array.isArray(o.rollbackRemaining) ? { rollbackRemaining: parseRemaining(o.rollbackRemaining) } : {}),
    ownerRollback: o.ownerRollback === true,
    ...(o.undo && typeof o.undo === "object" ? { undo: { apps: o.undo.apps ?? {}, dbs: o.undo.dbs ?? {} } } : {}),
    warnings: Array.isArray(o.warnings) ? o.warnings.filter((x): x is string => typeof x === "string") : [],
    ...(o.prebuilt === true ? { prebuilt: true } : {}),
    ...(o.stagedCarry && typeof o.stagedCarry === "object" && !Array.isArray(o.stagedCarry)
      ? { stagedCarry: Object.fromEntries(Object.entries(o.stagedCarry).map(([k, v]) => [k, Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []])) }
      : {}),
    ...(o.failureInfo && typeof o.failureInfo === "object" && typeof o.failureInfo.app === "string" && typeof o.failureInfo.detail === "string"
      ? { failureInfo: { app: o.failureInfo.app, detail: o.failureInfo.detail, ...(o.failureInfo.reason?.kind === "stalled" && typeof o.failureInfo.reason.idleSec === "number" ? { reason: { kind: "stalled" as const, idleSec: o.failureInfo.reason.idleSec } } : {}) } }
      : {}),
    ...(o.prebuildFailure && typeof o.prebuildFailure === "object" && typeof o.prebuildFailure.app === "string" && typeof o.prebuildFailure.detail === "string"
      ? { prebuildFailure: { app: o.prebuildFailure.app, detail: o.prebuildFailure.detail } }
      : {}),
  };
}

export function parseItems(v: unknown): ProjectMoveItemView[] {
  return Array.isArray(v) ? (v as ProjectMoveItemView[]) : [];
}
