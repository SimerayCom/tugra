import { ForbiddenException, Injectable, Logger, Optional } from "@nestjs/common";
import { destinationSecrets } from "./destination";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentOfflineException, AgentCommandTimeoutException } from "../agent-gateway/agent-offline.exception";
import { NotificationsService } from "../notifications/notifications.service";
import { BackupRunnerService } from "./backup-runner.service";
import { BackupAlertsService } from "./backup-alerts.service";
import { BaseBackupRunnerService } from "./base-backup-runner.service";
import {
  buildOplogShipScript,
  buildOplogStatusScript,
  compareTs,
  isOplogName,
  OPLOG_SLICE_SEC,
  oplogNamePrefix,
  oplogRanges,
  oplogResume,
  oplogSliceName,
  parseOplogStatus,
  parseSliceName,
  splitOplogAnchor,
  type OplogTs,
} from "./oplog";
import { buildWalObjectListScript, parseWalObjects } from "./pitr-restore-script";
import type { DestinationSpec } from "./destination";
import type { Database } from "@prisma/client";
import { scrubRunOutput } from "./backup-script";
import { BINLOG_SHIP_BATCH, binlogNumber, buildBinlogListScript, buildBinlogShipScript, isBinlogEngine, isBinlogName, parseBinlogActiveSize, PITR_ENGINES, supportsPitr } from "./binlog";
import { buildWalListScript, buildWalShipScript, isShippableWalName, parseWalList, parseWalShipped } from "./wal-ship-script";

const WALSHIP_TIMEOUT_MS = 300_000; // one tick's list + ship command budget
const WAL_SHIP_BATCH = 200; // segments shipped per tick (catch-up spans ticks; keeps output under the 64KB cap)
/** Backlog (segments still unshipped after a tick) above which we alert even when the tick itself did not fail —
 *  a destination/agent that is reachable but slow still risks filling the host disk. ~200 × 16MB ≈ 3 GiB. */
const WAL_BACKLOG_ALERT = 200;
/** How often a MySQL / MariaDB binary log that has grown is closed so it can be shipped (the counterpart of archive_timeout). */
const BINLOG_FLUSH_EVERY_MS = 300_000;
/** How often MongoDB oplog slices are stored, and the least time between two bases taken because the oplog rolled over. */
const OPLOG_SHIP_EVERY_MS = 300_000;
const OPLOG_REBASE_EVERY_MS = 60 * 60_000;

export interface ShipResult {
  shipped: number;
  failed: number;
  backlog: number;
  skipped?: boolean;
}

/**
 * Drains each PITR-enabled Postgres database's host WAL spool to its backup destination (PITR 5.5). Mirrors
 * BaseBackupRunnerService: injects BackupRunnerService for destination/credential resolution — never the
 * reverse — so the DI graph stays acyclic, and never touches prisma.backup/baseBackup. INERT until a database
 * is actually PITR-enabled: shipAll selects only rows with pitrEnabled && pitrEnabledAt set, and nothing stamps
 * pitrEnabledAt until the enable endpoint lands (next slice), so in production this is a no-op today.
 */
@Injectable()
export class WalShipperRunnerService {
  private readonly logger = new Logger(WalShipperRunnerService.name);
  // Per-db overlap guard: a global sweep must never run two shipOnce for the same db concurrently (the second
  // would try to re-upload/delete a segment the first is mid-ship on).
  private readonly inflight = new Set<string>();
  /** MySQL / MariaDB: when the current binary log was last closed and how large the new one started. Empty after a hub restart. */
  private readonly binlogClosed = new Map<string, { at: number; size: number }>();
  /** MongoDB: where the stored chain ends. Empty after a hub restart, then read from the destination. */
  private readonly oplogState = new Map<string, { at: number; end: OplogTs | null; enabledAt: number; more: boolean }>();
  private readonly oplogRebased = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly runner: BackupRunnerService,
    private readonly alerts: BackupAlertsService,
    private readonly notifications: NotificationsService,
    /** Takes the new base after the oplog rolled over. */
    @Optional() private readonly bases?: BaseBackupRunnerService,
  ) {}

  /** Ship every enabled database once. Each db is isolated in its own try/catch so one offline agent or one
   *  bad spool never stalls the rest of the fleet. */
  async shipAll(): Promise<void> {
    const rows = await this.prisma.database.findMany({
      where: { engine: { in: [...PITR_ENGINES] }, pitrEnabled: true, pitrEnabledAt: { not: null } },
      select: { id: true },
    });
    for (const { id } of rows) {
      try {
        await this.shipOnce(id);
      } catch (e) {
        this.logger.warn(`wal ship for database ${id} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /**
   * List and drain one database's spool. Transient agent conditions (offline / capability not granted /
   * command timeout) are swallowed into {skipped} — the spool simply accumulates and the next tick retries —
   * so the scheduled job is never retry-spammed; any other error propagates to shipAll's per-db guard.
   */
  async shipOnce(databaseId: string): Promise<ShipResult> {
    const db = await this.prisma.database.findUnique({ where: { id: databaseId } });
    if (!db || !db.pitrEnabled || !db.pitrEnabledAt || !supportsPitr(db.engine)) {
      return { shipped: 0, failed: 0, backlog: 0, skipped: true };
    }
    if (this.inflight.has(databaseId)) return { shipped: 0, failed: 0, backlog: 0, skipped: true };
    this.inflight.add(databaseId);

    // Everything below runs inside the try so the finally ALWAYS releases the inflight lock — destinationSpecById
    // decrypts the destination's creds and can throw (a rotated/corrupt key), and a leaked lock would silently
    // stop this db from ever being shipped again until a hub restart.
    try {
      const dest = await this.runner.destinationSpecById(db.backupDestinationId);
      let dbPassword: string | undefined;
      try {
        dbPassword = this.runner.toSpec(db).credentials.password;
      } catch {
        /* undecryptable creds → nothing to redact; the ship below will surface its own error */
      }
      const secrets = [dbPassword, ...destinationSecrets(dest)];
      const ctx = {
        dbId: db.id,
        dbName: `${db.name} (${db.engine === "MONGO" ? "oplog" : isBinlogEngine(db.engine) ? "binary log" : "WAL"})`,
        engine: db.engine,
        version: db.version,
        destType: dest.type,
        bucket: dest.type === "S3" && dest.s3 ? dest.s3.bucket : "",
        region: dest.type === "S3" && dest.s3 ? dest.s3.region : "",
      };

      try {
        if (db.engine === "MONGO") return await this.shipOplog(db, dest, ctx, secrets);
        const binlog = isBinlogEngine(db.engine);
        const listOut = await this.agentWs.sendCommand(db.serverId, binlog ? this.binlogList(db.id) : buildWalListScript(db.id), "backup", WALSHIP_TIMEOUT_MS);
        if (binlog) {
          const size = parseBinlogActiveSize(listOut.output);
          if (size !== null) this.binlogClosed.set(db.id, { at: Date.now(), size });
        }
        const listed = parseWalList(listOut.output);
        // An unknown backlog (list command failed or its summary marker never arrived) must NEVER read as "empty":
        // the disable path purges the spool on backlog 0. Report unknown (-1) and let the next tick retry.
        if (listOut.exitCode !== 0 || listed.total == null) {
          this.logger.warn(`wal ship for database ${db.id}: spool list unreadable (exit ${listOut.exitCode}); backlog unknown`);
          return { shipped: 0, failed: 0, backlog: -1, skipped: true };
        }
        const total = listed.total;
        // Re-validate every name on the hub before it reaches a root shell (defence in depth with the agent-side
        // allow-list); anything that does not match a WAL-name shape is dropped and logged, never shipped.
        const valid = listed.entries.filter((e) => (binlog ? isBinlogName(e.name) : isShippableWalName(e.name)));
        const dropped = listed.entries.length - valid.length;
        if (dropped > 0) {
          this.logger.warn(`wal ship for database ${db.id}: dropped ${dropped} unshippable spool name(s)`);
        }
        if (valid.length === 0) {
          // An empty spool is a clean drain; a spool that holds ONLY foreign/invalid files is not — surface it
          // as backlog (and do not clear the alert state), so it does not read as healthy.
          if (total > 0) return { shipped: 0, failed: 0, backlog: total };
          await this.alerts.recover("walship", db.id, db.teamId, ctx).catch(() => undefined);
          return { shipped: 0, failed: 0, backlog: 0 };
        }
        // Ship in WAL order (sort hub-side so order never depends on the agent shell's locale).
        const batch = valid
          .slice(0, binlog ? BINLOG_SHIP_BATCH : WAL_SHIP_BATCH)
          .map((e) => e.name)
          .sort(binlog ? (a, b) => binlogNumber(a)! - binlogNumber(b)! : undefined);
        const shipOut = await this.agentWs.sendCommand(
          db.serverId,
          binlog ? buildBinlogShipScript(db, batch, dest) : buildWalShipScript(db.id, batch, dest),
          "backup",
          WALSHIP_TIMEOUT_MS,
        );
        const { shipped, failed } = parseWalShipped(shipOut.output);
        const backlog = Math.max(0, total - shipped.length);
        // A non-zero exit with no FAIL marker (the script was killed, hit a syntax error, or its output was
        // truncated past the agent's 64KB cap) is STILL a failure — never treat it as a clean partial tick.
        const scriptFailed = failed.length > 0 || shipOut.exitCode !== 0;

        if (scriptFailed || backlog > WAL_BACKLOG_ALERT) {
          if (await this.alerts.shouldNotifyFailure("walship", db.id)) {
            const tail = scriptFailed
              ? scrubRunOutput(shipOut.output, secrets)
              : `${binlog ? "Binary log" : "WAL"} backlog ${backlog} ${binlog ? "file(s)" : "segment(s)"} not yet shipped to ${dest.type}`;
            await this.notifications.fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail: tail }).catch(() => undefined);
          }
        } else if (backlog === 0) {
          await this.alerts.recover("walship", db.id, db.teamId, ctx).catch(() => undefined);
        }
        return { shipped: shipped.length, failed: failed.length, backlog };
      } catch (e) {
        // A clean offline / capability-not-granted is transient — skip and retry next tick (never retry-spam).
        if (e instanceof AgentOfflineException || e instanceof ForbiddenException) {
          this.logger.warn(`wal ship for database ${db.id} skipped: ${e.message}`);
          return { shipped: 0, failed: 0, backlog: 0, skipped: true };
        }
        // A TIMEOUT is a stuck/hung upload, not a clean offline: it would grow the spool silently, so raise the
        // throttled failure alert (≤1/24h) instead of skipping quietly.
        if (e instanceof AgentCommandTimeoutException) {
          this.logger.warn(`wal ship for database ${db.id} timed out`);
          if (await this.alerts.shouldNotifyFailure("walship", db.id)) {
            await this.notifications
              .fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail: `${db.engine === "MONGO" ? "Oplog" : isBinlogEngine(db.engine) ? "Binary log" : "WAL"} shipping to ${dest.type} timed out` })
              .catch(() => undefined);
          }
          return { shipped: 0, failed: 0, backlog: 0, skipped: true };
        }
        throw e;
      }
    } finally {
      this.inflight.delete(databaseId);
    }
  }

  /**
   * MongoDB: store the oplog written since the last slice. The chain only goes on while the oplog still holds its end; when it rolled
   * over first, the alert goes out and a new base is taken, from which the next chain starts.
   */
  private async shipOplog(db: Database, dest: DestinationSpec, ctx: Record<string, unknown>, secrets: ReadonlyArray<string | undefined>): Promise<ShipResult> {
    const enabledAt = db.pitrEnabledAt!;
    let state = this.oplogState.get(db.id);
    if (state && state.enabledAt !== enabledAt.getTime()) state = undefined;
    if (state && !state.more && Date.now() - state.at < OPLOG_SHIP_EVERY_MS) return { shipped: 0, failed: 0, backlog: 0, skipped: true };

    const rows = await this.prisma.baseBackup.findMany({
      where: { databaseId: db.id, status: "SUCCESS", createdAt: { gte: enabledAt }, destinationId: db.backupDestinationId },
      select: { startLsn: true },
    });
    const anchors = rows.flatMap((b) => splitOplogAnchor(b.startLsn) ?? []);
    // nothing can be restored without a base, so the chain starts with the first one
    if (anchors.length === 0) return { shipped: 0, failed: 0, backlog: 0 };
    const oldest = [...anchors].sort(compareTs)[0];
    const cursor = state ? state.end : await this.storedOplogEnd(db, dest, oldest);
    if (cursor === undefined) {
      // nothing is shipped while this lasts and the oplog keeps rolling, so it must not pass quietly
      if (await this.alerts.shouldNotifyFailure("walship", db.id)) {
        const errorTail = `The stored oplog slices could not be listed at the ${dest.type} backup destination, so no new ones are stored.`;
        await this.notifications.fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail }).catch(() => undefined);
      }
      return { shipped: 0, failed: 1, backlog: -1 };
    }

    const status = await this.agentWs.sendCommand(db.serverId, buildOplogStatusScript(db), "backup", WALSHIP_TIMEOUT_MS);
    const ends = status.exitCode === 0 ? parseOplogStatus(status.output) : null;
    if (!ends) {
      if (await this.alerts.shouldNotifyFailure("walship", db.id)) {
        await this.notifications.fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail: scrubRunOutput(status.output, [...secrets]) }).catch(() => undefined);
      }
      return { shipped: 0, failed: 1, backlog: -1 };
    }
    const resume = oplogResume(cursor, anchors, ends.first);
    const lost = resume.gap || (!!cursor && compareTs(cursor, oldest) >= 0 && compareTs(cursor, ends.first) < 0);
    // lost changes have their own throttle, one per range: an earlier shipping failure must not swallow this notice
    if (lost && (await this.alerts.shouldNotifyFailure("walship", `${db.id}:lost:${oplogNamePrefix(cursor ?? oldest)}`))) {
      const errorTail = "The MongoDB oplog rolled over before it was stored: the changes in between cannot be restored. A new base backup starts the next chain.";
      await this.notifications.fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail }).catch(() => undefined);
    }
    if (!resume.from) {
      this.rebase(db.id);
      return { shipped: 0, failed: 1, backlog: -1 };
    }

    const ranges = oplogRanges(resume.from, ends.last);
    if (ranges.length === 0) {
      this.oplogState.set(db.id, { at: Date.now(), end: cursor, enabledAt: enabledAt.getTime(), more: false });
      return { shipped: 0, failed: 0, backlog: 0 };
    }
    const out = await this.agentWs.sendCommand(db.serverId, buildOplogShipScript(db, ranges, dest), "backup", WALSHIP_TIMEOUT_MS);
    const { shipped, failed } = parseWalShipped(out.output);
    let end = cursor;
    for (const r of ranges) {
      if (!shipped.includes(oplogSliceName(r.from, r.to))) break;
      end = r.to;
    }
    const scriptFailed = failed.length > 0 || out.exitCode !== 0;
    const reached = end ?? resume.from;
    const backlog = Math.max(0, Math.ceil((ends.last.t - reached.t) / OPLOG_SLICE_SEC) - 1) + (scriptFailed ? ranges.length - shipped.length : 0);
    this.oplogState.set(db.id, { at: Date.now(), end, enabledAt: enabledAt.getTime(), more: scriptFailed || backlog > 0 });
    if (scriptFailed) {
      if (await this.alerts.shouldNotifyFailure("walship", db.id)) {
        await this.notifications.fireForEvent(db.teamId, "backup_failed", { ...ctx, errorTail: scrubRunOutput(out.output, [...secrets]) }).catch(() => undefined);
      }
    } else if (backlog === 0 && !lost) {
      await this.alerts.recover("walship", db.id, db.teamId, ctx).catch(() => undefined);
    }
    return { shipped: shipped.length, failed: failed.length, backlog };
  }

  /** Where the newest stored slice ends; null = none, undefined = the destination could not be listed. */
  private async storedOplogEnd(db: Database, dest: DestinationSpec, oldest: OplogTs): Promise<OplogTs | null | undefined> {
    let end: OplogTs | null = null;
    // a slice that reaches past the oldest base starts at most one slice length before it
    let after: string | undefined = oplogNamePrefix({ t: Math.max(0, oldest.t - OPLOG_SLICE_SEC - 1), i: 0 });
    // read to the last page however long the chain is; the names only ever go up
    for (;;) {
      const r = await this.agentWs.sendCommand(db.serverId, buildWalObjectListScript(db.id, dest, { after }), "backup", WALSHIP_TIMEOUT_MS);
      const parsed = r.exitCode === 0 ? parseWalObjects(r.output, dest, isOplogName) : null;
      if (!parsed) return undefined;
      for (const o of parsed.objects) {
        const to = parseSliceName(o.name)!.to;
        if (!end || compareTs(to, end) > 0) end = to;
      }
      if (!parsed.more) return end;
      if (after !== undefined && parsed.last <= after) return undefined;
      after = parsed.last;
    }
  }

  /** Start a new base in the background (it can take an hour), at most once an hour per database. */
  private rebase(databaseId: string): void {
    const last = this.oplogRebased.get(databaseId);
    if (!this.bases || (last && Date.now() - last < OPLOG_REBASE_EVERY_MS)) return;
    this.oplogRebased.set(databaseId, Date.now());
    void this.bases.runBaseBackup(databaseId, "scheduler").catch((e) => this.logger.warn(`new base backup for database ${databaseId} did not run: ${e instanceof Error ? e.message : e}`));
  }

  /** The list command, closing the current binary log first when its turn has come (at once on the first tick after a start). */
  private binlogList(databaseId: string): string {
    const last = this.binlogClosed.get(databaseId);
    const due = !last || Date.now() - last.at >= BINLOG_FLUSH_EVERY_MS;
    return buildBinlogListScript({ id: databaseId }, due ? { flushAbove: last?.size ?? null } : null);
  }
}
