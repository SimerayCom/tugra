import type { ProjectMovePitrReason } from "@tugra/shared";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { scrubRunOutput } from "../backups/backup-script";
import type { DbPostPitr } from "./project-move-state";

/**
 * Point-in-time recovery on a database copy (project move). A database copy is a NEW database: new id, new cluster. Its WAL goes to its own
 * storage prefix (`<copy id>/wal`, `<copy id>/base`), so the old database's timeline can never collide with the copy's, and the old chain
 * stays untouched under the old id for the safety-copy window. Recovery on the copy is switched on with the same flow a user would press
 * (PitrService.enable: recreate with archiving, verify, stamp), then anchored by a fresh base backup, and the source's base backup schedule
 * is carried over. None of it can fail a move whose data is already on the target: a step that cannot finish is recorded with its reason, and
 * the report says what to click.
 */

export interface PitrDeps {
  prisma: {
    database: {
      findUnique(args: { where: { id: string } }): Promise<DbRow | null>;
      update(args: { where: { id: string }; data: { backupDestinationId: string | null } }): Promise<unknown>;
    };
  };
  agentWs: { isOnline(serverId: string): boolean; isCapabilityGranted(serverId: string, cap: "database" | "backup"): Promise<boolean> };
  pitr: { enable(userId: string, id: string): Promise<unknown> };
  backups: {
    baseBackupNow(userId: string, id: string): Promise<{ status: string }>;
    setBaseBackupSchedule(userId: string, id: string, cfg: { enabled: boolean; intervalHours?: number; cron?: string | null }): Promise<unknown>;
  };
  audit: { log(e: { actor: string; action: string; target: string; meta?: Record<string, unknown> }): Promise<unknown> };
  /** The literal secrets of a database (its password): scrubbed out of any error words before they are stored. */
  secrets(databaseId: string): Promise<string[]>;
}

/** The columns of a Database row this module reads. */
export interface DbRow {
  engine: string;
  pitrEnabled: boolean;
  backupDestinationId: string | null;
  baseBackupEnabled: boolean;
  baseBackupIntervalHours: number | null;
  baseBackupCron: string | null;
}

export interface PitrCtx {
  moveId: string;
  actor: string;
  srcId: string;
  copyId: string;
  targetServerId: string;
}

/** One short, single line of an error's words, scrubbed (the enable flow's own messages are scrubbed already; this is the second net). */
export function oneScrubbedLine(e: unknown, secrets: string[] = []): string {
  const raw = e instanceof Error ? e.message : String(e);
  return scrubRunOutput(raw, secrets).replace(/\s+/g, " ").trim().slice(-300);
}

const notEnabled = (reason: ProjectMovePitrReason, detail?: string): DbPostPitr => ({ state: "not_enabled", reason, ...(detail ? { detail } : {}) });

/** Did the source database have point-in-time recovery on? Only Postgres has it. */
export const sourceHadPitr = (src: DbRow | null): boolean => !!src && src.engine === "POSTGRES" && src.pitrEnabled;

/**
 * Switch recovery on for the copy (it runs, holds the restored data, no app is connected yet). Returns what became of it, or null when the
 * source had none. Never throws: a failed enable is a recorded reason.
 */
export async function enablePitrOnCopy(d: PitrDeps, ctx: PitrCtx): Promise<DbPostPitr | null> {
  const src = await d.prisma.database.findUnique({ where: { id: ctx.srcId } });
  if (!sourceHadPitr(src)) return null;
  const done = async (r: DbPostPitr): Promise<DbPostPitr> => {
    await d.audit.log({ actor: ctx.actor, action: "project.move.pitr", target: ctx.copyId, meta: { moveId: ctx.moveId, state: r.state, ...(r.reason ? { reason: r.reason } : {}) } }).catch(() => undefined);
    return r;
  };
  // the same storage as the source: the copy archives into the bucket the owner already chose, under its own prefix
  if (!src!.backupDestinationId) return done(notEnabled("no_destination"));
  if (!d.agentWs.isOnline(ctx.targetServerId)) return done(notEnabled("agent_offline"));
  for (const cap of ["database", "backup"] as const) {
    if (!(await d.agentWs.isCapabilityGranted(ctx.targetServerId, cap).catch(() => false))) return done(notEnabled("capability_missing", cap));
  }
  try {
    await d.prisma.database.update({ where: { id: ctx.copyId }, data: { backupDestinationId: src!.backupDestinationId } });
    await d.pitr.enable(ctx.actor, ctx.copyId);
  } catch (e) {
    return done(e instanceof AgentOfflineException ? notEnabled("agent_offline") : notEnabled("enable_failed", oneScrubbedLine(e, await d.secrets(ctx.copyId).catch(() => []))));
  }
  return done({ state: "active" });
}

/**
 * After the apps are on the target: take the fresh base backup that anchors the copy's recovery, carry the source's base backup schedule,
 * and turn the source's schedule off (it is set aside and stopped; a schedule on it only fails every night). Idempotent through `anchored`.
 */
export async function anchorPitrOnCopy(d: PitrDeps, ctx: PitrCtx, cur: DbPostPitr): Promise<DbPostPitr> {
  if (cur.anchored) return cur;
  const src = await d.prisma.database.findUnique({ where: { id: ctx.srcId } });
  const hadSchedule = !!src && src.baseBackupEnabled && (!!src.baseBackupCron || !!src.baseBackupIntervalHours);
  const out: DbPostPitr = { ...cur, anchored: true, baseBackup: "skipped", baseSchedule: hadSchedule ? "not_set" : "none" };
  if (cur.state === "active") {
    try {
      const b = await d.backups.baseBackupNow(ctx.actor, ctx.copyId);
      out.baseBackup = b.status === "SUCCESS" ? "taken" : "failed";
    } catch {
      out.baseBackup = "failed";
    }
    if (hadSchedule) {
      try {
        await d.backups.setBaseBackupSchedule(ctx.actor, ctx.copyId, { enabled: true, ...(src!.baseBackupCron ? { cron: src!.baseBackupCron } : { intervalHours: src!.baseBackupIntervalHours! }) });
        out.baseSchedule = "carried";
      } catch {
        out.baseSchedule = "not_set";
      }
    }
  }
  if (hadSchedule) await d.backups.setBaseBackupSchedule(ctx.actor, ctx.srcId, { enabled: false }).catch(() => undefined);
  return out;
}
