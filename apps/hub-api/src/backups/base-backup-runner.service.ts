import { ConflictException, Injectable, Logger } from "@nestjs/common";
import { destinationSecrets } from "./destination";
import { sftpNotSupported } from "./destination-key-error";
import { BaseBackup, Database, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { BackupRunnerService } from "./backup-runner.service";
import { newSizeNonce, resolveRunSize } from "./backup-size";
import { BackupAlertsService } from "./backup-alerts.service";
import { baseBackupFilename, baseNs, buildBaseBackupScript, parseBaseMeta, SUPPORTED_WAL_SEGMENT_SIZE } from "./base-backup-script";
import { backupPath, buildDeleteBackupScript, scrubRunOutput } from "./backup-script";
import { objectKey, type DestinationSpec } from "./destination";
import { PitrClaimsService } from "./pitr-claims.service";
import { binlogBaseFilename, binlogGcCandidates, buildBinlogBaseScript, buildBinlogCloseScript, isBinlogEngine, isBinlogName, parseBinlogAnchor, supportsPitr } from "./binlog";
import { buildMongoBaseScript, isOplogName, mongoBaseFilename, oplogGcPlan, parseOplogAnchor } from "./oplog";
import {
  buildWalDeleteScript,
  buildWalObjectListScript,
  parseWalDeleted,
  parseWalObjects,
  walGcCandidates,
  walSegmentName,
  type WalObject,
} from "./pitr-restore-script";

const BASE_BACKUP_TIMEOUT_MS = 3_600_000; // a full-cluster physical copy can be large/slow
const FAILED_HISTORY_CAP = 20; // keep the table bounded (FAILED rows are never pruned by retention)
/** Newest SUCCESS bases kept per database. The WAL chain is reclaimed only BEHIND the oldest kept base. */
export const BASE_RETENTION = 3;
/** WAL GC bounds: objects deleted per agent command (one marker line each, well under the 64KB output cap) and a
 *  wall-clock budget per prune run (a huge backlog is drained across runs, never in one multi-hour pass — the
 *  prune runs inline at the end of a base backup, including the synchronous "base backup now" request). */
export const WAL_GC_BATCH = 200;
export const WAL_GC_BUDGET_MS = 5 * 60_000;
/** Pages listed before GC gives up for this run. The listing is name-sorted and stops at the cutoff, so this only
 *  bites when the reclaimable backlog itself exceeds 64 × 400 objects (400 GiB) — drained over later runs. */
export const WAL_GC_LIST_PAGES = 64;
const WAL_GC_LIST_TIMEOUT_MS = 120_000;
const WAL_GC_DELETE_TIMEOUT_MS = 300_000;
/** A RUNNING point-in-time replay older than this is a hub-restart orphan (the PITR sweep resolves it) and must
 *  never block retention forever; a real replay is bounded well below it. */
const REPLAY_GUARD_MS = 14 * 3_600_000;

/**
 * Runs a PHYSICAL base backup (pg_basebackup) of a managed Postgres database and records it in BaseBackup.
 * Mirrors BackupRunnerService.runBackup / HubBackupRunnerService.runBackup but for the sibling physical-base
 * family. It NEVER touches prisma.backup, so the logical backup / verify / prune / watchdog paths are
 * byte-identical. Injects BackupRunnerService (for destinationSpecById/toSpec) — never the
 * reverse — so the DI graph stays acyclic.
 */
@Injectable()
export class BaseBackupRunnerService {
  private readonly logger = new Logger(BaseBackupRunnerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly notifications: NotificationsService,
    private readonly runner: BackupRunnerService,
    private readonly alerts: BackupAlertsService,
    private readonly claims: PitrClaimsService,
  ) {}

  /** Overridable clock (specs pin the GC budget without real time). */
  private now(): number {
    return Date.now();
  }

  /**
   * Scheduler tick (`base:<id>`). Re-checks the stored switches — a stale repeatable after a disable, or a
   * database whose PITR is no longer ACTIVE (the schedule is owned by PITR), must not run a full-cluster copy —
   * and never throws: an offline server / failed run is already recorded + alerted by runBaseBackup, and a
   * throwing tick would only make BullMQ retry a heavy job.
   */
  async runBaseBackupScheduled(databaseId: string, retry?: { retryInMin?: number | null; retried?: number }): Promise<BaseBackup | null> {
    const db = await this.prisma.database.findUnique({
      where: { id: databaseId },
      select: { baseBackupEnabled: true, engine: true, pitrEnabled: true, pitrEnabledAt: true, status: true },
    });
    if (!db || !db.baseBackupEnabled || !supportsPitr(db.engine)) return null;
    if (!db.pitrEnabled || !db.pitrEnabledAt || db.status !== "RUNNING") return null;
    try {
      return await this.runBaseBackup(databaseId, "scheduler", retry);
    } catch (e) {
      this.logger.warn(`scheduled base backup for database ${databaseId} did not run: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  async runBaseBackup(databaseId: string, actor = "scheduler", retry?: { retryInMin?: number | null; retried?: number }): Promise<BaseBackup> {
    const db = await this.prisma.database.findUnique({ where: { id: databaseId } });
    if (!db) throw new Error("database not found");
    if (!supportsPitr(db.engine)) {
      throw new ConflictException("base backups are supported only for Postgres, MySQL, MariaDB and MongoDB");
    }
    const binlog = isBinlogEngine(db.engine);
    const mongo = db.engine === "MONGO";
    // without PITR a MySQL / MariaDB server has no binary log position the dump could record, and a MongoDB server no oplog
    if ((binlog || mongo) && (!db.pitrEnabled || !db.pitrEnabledAt)) {
      throw new ConflictException("enable PITR on this database before taking a base backup");
    }

    // Reap stale RUNNING rows (a base in flight during a hub crash otherwise stays RUNNING forever), then a
    // one-at-a-time guard: a base is heavy (full-cluster checkpoint + IO), so never start a second in parallel.
    await this.closeStale(databaseId);
    const inflight = await this.prisma.baseBackup.findFirst({ where: { databaseId, status: "RUNNING" } });
    if (inflight) return inflight;

    const dest = await this.runner.destinationSpecById(db.backupDestinationId);
    if (dest.type === "SFTP") throw sftpNotSupported("a base backup"); // before anything is recorded or sent
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = mongo ? mongoBaseFilename(ts, dest) : binlog ? binlogBaseFilename(ts, dest) : baseBackupFilename(ts, dest);
    const ns = baseNs(db.id);
    const key = dest.type === "S3" && dest.s3 ? objectKey(dest.s3, ns, filename) : null;

    let row: BaseBackup;
    try {
      row = await this.prisma.baseBackup.create({
        data: {
          databaseId: db.id,
          status: "RUNNING",
          filename,
          path: backupPath(ns, filename),
          destinationId: db.backupDestinationId,
          objectKey: key,
          pgVersion: db.version,
          createdBy: actor,
        },
      });
    } catch (e) {
      // Lost the create race: the partial unique index (one RUNNING per db) rejected a concurrent second
      // start. Return the winner instead of launching a parallel (heavy) base — the atomic half of the guard.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const winner = await this.prisma.baseBackup.findFirst({ where: { databaseId, status: "RUNNING" } });
        if (winner) return winner;
      }
      throw e;
    }

    // Everything the run was handed that must never reach the persisted/notified output.
    let dbPassword: string | undefined;
    try {
      dbPassword = this.runner.toSpec(db).credentials.password;
    } catch {
      /* undecryptable creds → the backup below fails and is recorded; nothing to redact */
    }
    const secrets = [dbPassword, ...destinationSecrets(dest)];
    const startedAt = Date.now();
    let succeeded = false;
    let errorText = "";
    let exitCode: number | null = null;
    let sizeBytes: bigint | null = null;
    let sizeNote: string | null = null;
    let anchorNote: string | null = null;
    const sizeNonce = newSizeNonce();
    let meta: { startLsn: string | null; timeline: number | null; walSegmentSize: string | null } = { startLsn: null, timeline: null, walSegmentSize: null };
    try {
      const r = await this.agentWs.sendCommand(
        db.serverId,
        mongo
          ? buildMongoBaseScript(this.runner.toSpec(db), filename, dest, sizeNonce)
          : binlog
            ? buildBinlogBaseScript(this.runner.toSpec(db), filename, dest, sizeNonce)
            : buildBaseBackupScript(this.runner.toSpec(db), filename, dest, ts, sizeNonce),
        "backup",
        BASE_BACKUP_TIMEOUT_MS,
      );
      succeeded = r.exitCode === 0;
      exitCode = r.exitCode;
      if (!succeeded) errorText = r.output;
      if (binlog || mongo) {
        const startLsn = mongo ? parseOplogAnchor(r.output) : parseBinlogAnchor(r.output);
        meta = { startLsn, timeline: startLsn ? 1 : null, walSegmentSize: null };
      } else {
        meta = parseBaseMeta(r.output);
      }
      // The anchor (start LSN → segment name) is only trusted for the default segment size: the window, the
      // replay seed and the WAL retention cutoff all derive segment names from it. Anything else (or an unknown
      // size from an older agent script) keeps the base as a plain physical snapshot with no anchor — never a
      // wrong one that could mis-place the retention cutoff.
      if (succeeded && db.engine === "POSTGRES" && meta.walSegmentSize !== SUPPORTED_WAL_SEGMENT_SIZE && (meta.startLsn || meta.timeline != null)) {
        this.logger.warn(`base backup for database ${db.id}: wal_segment_size ${meta.walSegmentSize ?? "unknown"} is not ${SUPPORTED_WAL_SEGMENT_SIZE}; recorded without a PITR anchor`);
        meta = { ...meta, startLsn: null, timeline: null };
        anchorNote = "wal_segment_size";
      }
      // A base without a parsable start point and timeline cannot seed a point-in-time restore. It stays a plain physical snapshot, SUCCESS (the
      // data is stored), and says why on its row, so it is never mistaken for a usable PITR base (restore and WAL retention only look at anchored ones).
      if (succeeded && !anchorNote && (!meta.startLsn || meta.timeline == null)) {
        this.logger.warn(`base backup for database ${db.id}: no start point or timeline in the output; recorded without a PITR anchor`);
        meta = { ...meta, startLsn: null, timeline: null };
        anchorNote = "no_start_point";
      }
      // the size comes from the run's own marker line; a run whose output was cut (or said nothing) is measured again from the stored base, and
      // a size that cannot be had either way is recorded as such
      if (succeeded) {
        const size = await resolveRunSize(r.output, {
          nsId: ns,
          filename,
          dest,
          nonce: sizeNonce,
          cluster: false, // a physical base is one object
          run: (script) => this.agentWs.sendCommand(db.serverId, script, "backup", 120_000),
        });
        sizeBytes = size.sizeBytes;
        sizeNote = size.sizeNote;
      }
      const completedAt = new Date();
      await this.prisma.baseBackup.update({
        where: { id: row.id },
        data: {
          status: succeeded ? "SUCCESS" : "FAILED",
          sizeBytes,
          sizeNote,
          exitCode,
          startLsn: meta.startLsn,
          timeline: meta.timeline,
          anchorNote,
          errorTail: succeeded ? null : scrubRunOutput(errorText, secrets),
          durationMs: completedAt.getTime() - startedAt,
          completedAt,
        },
      });
    } catch (e) {
      // The base may have run (exit 0) but persisting the SUCCESS row threw → the row is FAILED now, so force
      // succeeded=false to fire backup_failed (not a false success for a FAILED row).
      succeeded = false;
      errorText = e instanceof Error ? e.message : String(e);
      const completedAt = new Date();
      await this.prisma.baseBackup.update({
        where: { id: row.id },
        data: {
          status: "FAILED",
          exitCode,
          errorTail: scrubRunOutput(errorText, secrets),
          durationMs: completedAt.getTime() - startedAt,
          completedAt,
        },
      });
    }
    if (!succeeded) {
      // Best-effort cleanup of a partial LOCAL file / truncated object (the shared sink has no cleanup trap).
      await this.agentWs
        .sendCommand(db.serverId, buildDeleteBackupScript(ns, filename, dest), "backup")
        .catch(() => undefined);
    } else if (binlog && meta.startLsn) {
      // best-effort: a later write and the shipper close the file too
      await this.agentWs.sendCommand(db.serverId, buildBinlogCloseScript(db), "backup", 60_000).catch(() => undefined);
    }
    await this.audit.log({
      actor,
      action: "database.basebackup",
      target: db.id,
      meta: { baseBackupId: row.id, status: succeeded ? "SUCCESS" : "FAILED", anchored: !!(meta.startLsn && meta.timeline != null), walSegmentSize: meta.walSegmentSize },
    });
    const ctx = {
      dbId: db.id,
      dbName: `${db.name} (base backup)`,
      engine: db.engine,
      version: db.version,
      destType: dest.type,
      bucket: dest.type === "S3" && dest.s3 ? dest.s3.bucket : "",
      region: dest.type === "S3" && dest.s3 ? dest.s3.region : "",
    };
    if (!succeeded) {
      // Reuse the backup_failed event (no new template); its own 'basebackup' Redis namespace throttles it
      // and never clears/masks the logical backup alert state for the same db.
      if (await this.alerts.shouldNotifyFailure("basebackup", db.id)) {
        await this.notifications
          .fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail: scrubRunOutput(errorText, secrets), ...(retry?.retryInMin ? { retryInMin: retry.retryInMin } : {}) })
          .catch(() => undefined);
      }
    } else {
      await this.notifications
        .fireForEvent(db.teamId, "backup_success", { ...ctx, sizeBytes: sizeBytes != null ? sizeBytes.toString() : "" })
        .catch(() => undefined);
      await this.alerts
        .recover("basebackup", db.id, db.teamId, { dbId: db.id, dbName: ctx.dbName, engine: db.engine, version: db.version, ...(retry?.retried ? { retried: retry.retried } : {}) })
        .catch(() => undefined);
    }
    await this.pruneBase(db);
    return this.prisma.baseBackup.findUnique({ where: { id: row.id } }) as Promise<BaseBackup>;
  }

  /** Close the rows a hub left RUNNING when it ended, of one database or of all. The agent stops a base backup at its limit, so one twice as old is over. */
  async closeStale(databaseId?: string): Promise<void> {
    await this.prisma.baseBackup.updateMany({
      where: { ...(databaseId ? { databaseId } : {}), status: "RUNNING", createdAt: { lt: new Date(Date.now() - 2 * BASE_BACKUP_TIMEOUT_MS) } },
      data: { status: "FAILED", errorTail: "interrupted by a hub restart", completedAt: new Date() },
    });
  }

  /** Keep the newest BASE_RETENTION SUCCESS bases (delete older objects + rows from each row's OWN
   *  destination); cap FAILED history so the table stays bounded; then reclaim the archived WAL that no KEPT base
   *  can need (WAL-aware: every segment from the oldest kept base's start segment onwards stays — a base must
   *  outlive the WAL it anchors, and the WAL must outlive the base that anchors it). */
  async pruneBase(db: Database): Promise<void> {
    // Never prune while a point-in-time replay of this database is in flight: it may be streaming one of these
    // base objects right now (a deleted object mid-stream = a failed restore). The next base backup prunes.
    // Re-checked before EVERY destructive step below (not once up front): the count prune + WAL GC can take
    // minutes, and a replay that starts meanwhile claims first, then reads its base — so the side that goes
    // second always sees the other (the restore re-reads its base after writing its RUNNING row).
    if (await this.replaying(db.id)) return;
    const ns = baseNs(db.id);
    const stale = (
      await this.prisma.baseBackup.findMany({ where: { databaseId: db.id, status: "SUCCESS" }, orderBy: { createdAt: "desc" } })
    ).slice(BASE_RETENTION);
    for (const b of stale) {
      if (await this.replaying(db.id)) return;
      // Row first, then the object: a replay that picked this base re-reads the row after claiming and fails
      // fast ("just pruned; retry") instead of streaming a vanishing object.
      await this.prisma.baseBackup.delete({ where: { id: b.id } });
      const spec = await this.runner.destinationSpecById(b.destinationId);
      await this.agentWs.sendCommand(db.serverId, buildDeleteBackupScript(ns, b.filename, spec), "backup").catch(() => undefined);
    }
    const oldFailed = (
      await this.prisma.baseBackup.findMany({ where: { databaseId: db.id, status: "FAILED" }, orderBy: { createdAt: "desc" } })
    ).slice(FAILED_HISTORY_CAP);
    if (oldFailed.length) await this.prisma.baseBackup.deleteMany({ where: { id: { in: oldFailed.map((b) => b.id) } } });
    await this.pruneWal(db);
  }

  /** A point-in-time replay of `databaseId` is claimed in-process (start() before any row exists) or RUNNING in
   *  the DB (cross-restart; bounded by REPLAY_GUARD_MS so an orphan never blocks retention forever). */
  private async replaying(databaseId: string): Promise<boolean> {
    if (this.claims.has(databaseId)) return true;
    const running = await this.prisma.restore.findFirst({
      where: { databaseId, kind: "PITR", status: "RUNNING", createdAt: { gte: new Date(this.now() - REPLAY_GUARD_MS) } },
      select: { id: true },
    });
    return !!running;
  }

  /**
   * WAL-aware retention. Cutoff = the start segment of the OLDEST kept SUCCESS base (the minimum over the kept
   * set — never dependent on row order); only segments on that same timeline sorting strictly before it are
   * reclaimed (`walGcCandidates`). Refuses (keeps everything) whenever the cutoff cannot be established with
   * certainty: PITR not ACTIVE on this database, no kept base, a kept base without startLsn/timeline (a pre-5.3
   * row or a non-16MB cluster), kept bases on more than one timeline, or an untrusted listing. The objects live
   * under the database's CURRENT destination — the shipper's target — never a kept base's own destination.
   * Best-effort and budgeted: a failed delete is logged + audited and retried by the next prune; it never fails
   * the base backup that triggered it. Every outcome (reclaim or refusal) is audited so a stalled GC is visible.
   */
  private async pruneWal(db: Database): Promise<void> {
    if (!db.pitrEnabled || !db.pitrEnabledAt) return;
    if (isBinlogEngine(db.engine)) return this.pruneBinlogs(db, db.pitrEnabledAt);
    if (db.engine === "MONGO") return this.pruneOplog(db, db.pitrEnabledAt);
    const kept = await this.prisma.baseBackup.findMany({
      where: { databaseId: db.id, status: "SUCCESS" },
      orderBy: { createdAt: "desc" },
      take: BASE_RETENTION,
      select: { id: true, startLsn: true, timeline: true },
    });
    if (kept.length === 0) return;
    const segs: string[] = [];
    for (const b of kept) {
      const s = b.startLsn && b.timeline != null ? walSegmentName(b.startLsn, b.timeline) : null;
      if (!s) {
        this.logger.warn(`wal gc for database ${db.id}: a kept base has no start LSN; keeping all archived WAL`);
        await this.auditGc(db.id, { skipped: "no_start_lsn", baseBackupId: b.id });
        return;
      }
      segs.push(s);
    }
    if (new Set(segs.map((s) => s.slice(0, 8))).size !== 1) {
      this.logger.warn(`wal gc for database ${db.id}: kept bases span more than one timeline; keeping all archived WAL`);
      await this.auditGc(db.id, { skipped: "timelines" });
      return;
    }
    const cutoff = segs.slice().sort()[0];
    let dest: DestinationSpec;
    try {
      dest = await this.runner.destinationSpecById(db.backupDestinationId);
    } catch (e) {
      this.logger.warn(`wal gc for database ${db.id}: destination unavailable: ${e instanceof Error ? e.message : e}`);
      await this.auditGc(db.id, { skipped: "destination", cutoff });
      return;
    }
    const listed = await this.listWal(db, dest, cutoff);
    if (!listed.objects) {
      await this.auditGc(db.id, { skipped: listed.reason, cutoff });
      return;
    }
    await this.deleteArchived(db, dest, cutoff, walGcCandidates(listed.objects, cutoff));
  }

  /**
   * The binary log counterpart: files numbered before the first one the oldest kept base needs. Only bases taken since PITR was
   * enabled count (an older one can never be restored from), and one without a recorded position keeps everything.
   */
  private async pruneBinlogs(db: Database, enabledAt: Date): Promise<void> {
    const kept = await this.prisma.baseBackup.findMany({
      where: { databaseId: db.id, status: "SUCCESS", createdAt: { gte: enabledAt } },
      orderBy: { createdAt: "desc" },
      take: BASE_RETENTION,
      select: { id: true, startLsn: true, timeline: true },
    });
    if (kept.length === 0) return;
    const anchors = kept.map((b) => b.startLsn);
    if (!binlogGcCandidates([], anchors)) {
      await this.auditGc(db.id, { skipped: "no_start_lsn" });
      return;
    }
    const cutoff = anchors.join(",");
    let dest: DestinationSpec;
    try {
      dest = await this.runner.destinationSpecById(db.backupDestinationId);
    } catch (e) {
      this.logger.warn(`wal gc for database ${db.id}: destination unavailable: ${e instanceof Error ? e.message : e}`);
      await this.auditGc(db.id, { skipped: "destination", cutoff });
      return;
    }
    // no early stop: names of different lengths do not sort by number. Past the page cap, what was read is still pruned.
    const listed = await this.listWal(db, dest, null);
    if (!listed.objects) {
      await this.auditGc(db.id, { skipped: listed.reason, cutoff });
      return;
    }
    await this.deleteArchived(db, dest, cutoff, binlogGcCandidates(listed.objects, anchors) ?? [], isBinlogName);
  }

  /** The oplog counterpart: slices that end at or before the anchor of the oldest base kept since PITR was enabled. */
  private async pruneOplog(db: Database, enabledAt: Date): Promise<void> {
    const kept = await this.prisma.baseBackup.findMany({
      where: { databaseId: db.id, status: "SUCCESS", createdAt: { gte: enabledAt } },
      orderBy: { createdAt: "desc" },
      take: BASE_RETENTION,
      select: { id: true, startLsn: true, timeline: true },
    });
    if (kept.length === 0) return;
    const plan = oplogGcPlan(kept.map((b) => b.startLsn));
    if (!plan) {
      await this.auditGc(db.id, { skipped: "no_start_lsn" });
      return;
    }
    let dest: DestinationSpec;
    try {
      dest = await this.runner.destinationSpecById(db.backupDestinationId);
    } catch (e) {
      this.logger.warn(`wal gc for database ${db.id}: destination unavailable: ${e instanceof Error ? e.message : e}`);
      await this.auditGc(db.id, { skipped: "destination", cutoff: plan.cutoff });
      return;
    }
    const listed = await this.listWal(db, dest, plan.cutoff, isOplogName);
    if (!listed.objects) {
      await this.auditGc(db.id, { skipped: listed.reason, cutoff: plan.cutoff });
      return;
    }
    await this.deleteArchived(db, dest, plan.cutoff, plan.candidates(listed.objects), isOplogName);
  }

  private async deleteArchived(db: Database, dest: DestinationSpec, cutoff: string, candidates: string[], valid?: (name: string) => boolean): Promise<void> {
    if (candidates.length === 0) return;
    const started = this.now();
    let deleted = 0;
    let kept2 = 0;
    let attempted = 0;
    let stopped: "budget" | "died" | "error" | "replay" | null = null;
    for (let i = 0; i < candidates.length; i += WAL_GC_BATCH) {
      if (this.now() - started > WAL_GC_BUDGET_MS) {
        stopped = "budget";
        break;
      }
      if (await this.replaying(db.id)) {
        stopped = "replay";
        break;
      }
      const batch = candidates.slice(i, i + WAL_GC_BATCH);
      attempted += batch.length;
      try {
        const r = await this.agentWs.sendCommand(db.serverId, buildWalDeleteScript(db.id, batch, dest, valid), "backup", WAL_GC_DELETE_TIMEOUT_MS);
        const parsed = parseWalDeleted(r.output);
        deleted += parsed.deleted.length;
        kept2 += parsed.kept.length;
        // No trailer = the command died mid-way (output cap / agent drop): stop here, the next prune resumes.
        if (parsed.total == null) {
          stopped = "died";
          break;
        }
      } catch (e) {
        this.logger.warn(`wal gc for database ${db.id}: delete batch failed: ${e instanceof Error ? e.message : e}`);
        stopped = "error";
        break;
      }
    }
    const deferred = candidates.length - attempted + kept2;
    this.logger.log(
      `wal gc for database ${db.id}: cutoff ${cutoff}, ${candidates.length} reclaimable, ${deleted} deleted, ${kept2} kept` +
        (deferred > 0 ? `, ${deferred} deferred to the next run${stopped ? ` (${stopped})` : ""}` : ""),
    );
    await this.auditGc(db.id, { cutoff, reclaimable: candidates.length, deleted, kept: kept2, deferred, stopped });
  }

  private async auditGc(databaseId: string, meta: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.log({ actor: "system", action: "database.pitr.wal_gc", target: databaseId, meta });
    } catch {
      /* best-effort */
    }
  }

  /** The shipped WAL objects up to (and a little past) `cutoff`, cursor-paged in name order — paging stops once a
   *  page's last name sorts at/after the cutoff, since nothing after it can be a candidate. `objects: null` = the
   *  listing could not be trusted (never "empty"), with the reason. */
  private async listWal(db: Database, dest: DestinationSpec, cutoff: string | null, valid?: (name: string) => boolean): Promise<{ objects: WalObject[] | null; reason?: "list_failed" | "list_exceeded" }> {
    const all: WalObject[] = [];
    let after: string | undefined;
    for (let page = 0; page < WAL_GC_LIST_PAGES; page++) {
      let output: string;
      try {
        const r = await this.agentWs.sendCommand(db.serverId, buildWalObjectListScript(db.id, dest, { after }), "backup", WAL_GC_LIST_TIMEOUT_MS);
        if (r.exitCode !== 0) return { objects: null, reason: "list_failed" };
        output = r.output;
      } catch (e) {
        this.logger.warn(`wal gc for database ${db.id}: listing failed: ${e instanceof Error ? e.message : e}`);
        return { objects: null, reason: "list_failed" };
      }
      const parsed = parseWalObjects(output, dest, valid ?? (cutoff === null ? isBinlogName : undefined));
      if (!parsed) return { objects: null, reason: "list_failed" };
      all.push(...parsed.objects);
      // `last` is the raw stored name (with its .gz[.gpg] suffix); a suffix never changes how it sorts against a
      // bare segment name, so "last ≥ cutoff" means every later page sorts past the cutoff too.
      if (!parsed.more || (cutoff !== null && parsed.last >= cutoff)) return { objects: all };
      after = parsed.last;
    }
    // Binary logs are picked by number against the kept bases, so whatever was read can be judged on its own: reclaiming it
    // lets the next run read further.
    if (cutoff === null) return { objects: all };
    this.logger.warn(`wal gc for database ${db.id}: WAL listing exceeded ${WAL_GC_LIST_PAGES} pages before the cutoff; skipping this run`);
    return { objects: null, reason: "list_exceeded" };
  }
}
