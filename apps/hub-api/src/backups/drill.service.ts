import { ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Backup, Database, Prisma, Restore } from "@prisma/client";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AuditService } from "../audit/audit.service";
import { type DbEngine } from "../databases/database-script";
import { InFlightService } from "../in-flight/in-flight.service";
import { PrismaService } from "../prisma/prisma.service";
import { BackupRunnerService } from "./backup-runner.service";
import { restoreTestOn } from "./restore-test-plan";
import { buildDrillRoomScript, judgeRoom, parseDrillRoom, ROOM_TIMEOUT_MS, type RoomReason } from "./drill-room";

/** Why a restore test did not start. A skipped test proved nothing: it is neither a pass nor a failure of the backup. */
export const DRILL_SKIP_REASONS = ["no_disk", "no_memory", "room_unknown", "server_offline", "server_busy", "destination_unusable", "start_failed"] as const;
export type DrillSkipReason = (typeof DRILL_SKIP_REASONS)[number];

/** Kept per database: enough to see a pattern, bounded for a schedule that never finds room. */
export const DRILL_SKIPS_KEPT = 50;

const MESSAGE: Record<DrillSkipReason, string> = {
  no_disk: "the server does not have enough free disk for a second copy of this database, so the restore test was not started",
  no_memory: "the server does not have enough free memory for a second copy of this database, so the restore test was not started",
  room_unknown: "the free disk and memory of the server could not be read, so the restore test was not started",
  server_offline: "the server is offline, so the restore test was not started",
  server_busy: "other work was running on the server, so the restore test was not started",
  destination_unusable: "the storage this backup is kept in could not be opened (its settings or encryption key are missing), so the backup was not tested",
  start_failed: "the temporary database could not be started, so the backup was not tested",
};

export class DrillSkippedException extends ConflictException {
  constructor(readonly reason: DrillSkipReason) {
    super({ message: MESSAGE[reason], code: `RESTORE_TEST_${reason.toUpperCase()}`, reason });
  }
}

export class DrillRunningException extends ConflictException {
  constructor() {
    super({ message: "a restore test is already running on this server: try again when it is done", code: "RESTORE_TEST_RUNNING" });
  }
}

/** What a scheduled test that came due should do: it is over (ran, skipped, or had nothing to test), or it waits and looks again. */
export type DrillTick = "done" | "wait";

/**
 * The gate every restore test goes through, scheduled or asked for: one test per server at a time, and none on a server without room for a second copy
 * of the database. A test that does not start leaves a RestoreSkip row, never a Restore row, and `lastVerifiedAt` stays as it was.
 */
@Injectable()
export class DrillService {
  private readonly logger = new Logger(DrillService.name);
  /** Servers with a test under way. The hub is one process, and it is the only one that starts tests. */
  private readonly testing = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly runner: BackupRunnerService,
    private readonly inFlight: InFlightService,
    private readonly audit: AuditService,
  ) {}

  /** Test one backup now. Throws a 409 when another test holds the server, or {@link DrillSkippedException} when the test cannot start. */
  async run(src: Database, backup: Backup, actor: string): Promise<Restore> {
    if (this.testing.has(src.serverId)) {
      throw new DrillRunningException();
    }
    this.testing.add(src.serverId);
    try {
      try {
        await this.runner.destinationSpecById(backup.destinationId);
      } catch (e) {
        this.logger.warn(`restore test of database ${src.id} cannot open its backup's storage: ${e instanceof Error ? e.message : e}`);
        return await this.skip(src, "destination_unusable", actor, backup.id);
      }
      const room = await this.lacksRoom(src, backup);
      if (room.reason) return await this.skip(src, room.reason, actor, backup.id, room.detail);
      let recorded = false;
      try {
        return await this.runner.verifyBackup(src, backup, actor, () => (recorded = true), room.sourceRunning);
      } catch (e) {
        // the test never reached the backup: the temporary database did not come up. Once a Restore row exists, that row tells what happened.
        if (recorded || e instanceof NotFoundException) throw e;
        this.logger.warn(`restore test of database ${src.id} could not start: ${e instanceof Error ? e.message : e}`);
        return await this.skip(src, this.agentWs.isOnline(src.serverId) ? "start_failed" : "server_offline", actor, backup.id);
      }
    } finally {
      this.testing.delete(src.serverId);
    }
  }

  /**
   * A scheduled test that came due: the newest successful backup is tested. A server that is away or at work is waited for; when `lastTry` says the
   * waiting is over, the test is recorded as skipped. Nothing is recorded for a database without a backup: there is nothing to test.
   */
  async verifyScheduled(databaseId: string, lastTry = true): Promise<DrillTick> {
    const src = await this.prisma.database.findUnique({ where: { id: databaseId } });
    const team = src && (await this.prisma.team.findUnique({ where: { id: src.teamId }, select: { restoreTestEnabled: true, restoreTestCron: true } }));
    if (!src || !team || !restoreTestOn(src, team)) return "done";
    const backup = await this.prisma.backup.findFirst({ where: { databaseId, status: "SUCCESS" }, orderBy: { createdAt: "desc" } });
    if (!backup) return "done";
    try {
      const hold = await this.holds(src.serverId);
      if (hold) {
        if (!lastTry) return "wait";
        await this.skip(src, hold, "scheduler", backup.id);
      }
      await this.run(src, backup, "scheduler");
    } catch (e) {
      // another test took the server between the look above and the start: this one waits its turn
      if (e instanceof DrillRunningException) {
        if (!lastTry) return "wait";
        await this.skip(src, "server_busy", "scheduler", backup.id).catch(() => undefined);
        return "done";
      }
      // recorded (a skip or a Restore row); a scheduled job has nobody to tell, and failing it would only repeat the noise
      if (!(e instanceof DrillSkippedException)) this.logger.warn(`scheduled restore test of database ${databaseId} could not run: ${e instanceof Error ? e.message : e}`);
    }
    return "done";
  }

  /**
   * At start: a test the last hub process was running is over, whatever its row says. Without an exit code and an end time it reads as "did not
   * finish", which says nothing about the backup, and the row no longer counts as work on that server.
   */
  async closeInterrupted(): Promise<void> {
    const { count } = await this.prisma.restore.updateMany({ where: { kind: "VERIFY", status: "RUNNING" }, data: { status: "FAILED" } });
    if (count) this.logger.warn(`${count} restore test(s) were cut off when the hub stopped`);
  }

  /** Whether a restore test is under way on this server. */
  isTesting(serverId: string): boolean {
    return this.testing.has(serverId);
  }

  /** What keeps a scheduled test from starting on this server right now. */
  private async holds(serverId: string): Promise<"server_offline" | "server_busy" | null> {
    if (!this.agentWs.isOnline(serverId)) return "server_offline";
    if (this.testing.has(serverId)) return "server_busy";
    return (await this.inFlight.listForServers([serverId])).length > 0 ? "server_busy" : null;
  }

  private async lacksRoom(src: Database, backup: Backup): Promise<{ reason: RoomReason | "server_offline" | null; detail?: Prisma.InputJsonObject; sourceRunning?: boolean }> {
    let output: string;
    try {
      output = (await this.agentWs.sendCommand(src.serverId, buildDrillRoomScript(src), "backup", ROOM_TIMEOUT_MS)).output;
    } catch {
      return { reason: this.agentWs.isOnline(src.serverId) ? "room_unknown" : "server_offline" };
    }
    const room = parseDrillRoom(output);
    const v = judgeRoom(src.engine as DbEngine, room, backup.sizeBytes === null ? null : Number(backup.sizeBytes));
    if (!v.reason) return { reason: null, sourceRunning: room.sourceRunning };
    return { reason: v.reason, detail: { needBytes: v.needBytes, freeBytes: v.freeBytes } };
  }

  private async skip(src: Database, reason: DrillSkipReason, actor: string, backupId: string, detail?: Prisma.InputJsonObject): Promise<never> {
    await this.prisma.restoreSkip.create({ data: { databaseId: src.id, backupId, reason, detail, createdBy: actor } });
    const old = await this.prisma.restoreSkip.findMany({ where: { databaseId: src.id }, orderBy: { createdAt: "desc" }, skip: DRILL_SKIPS_KEPT, select: { id: true } });
    if (old.length) await this.prisma.restoreSkip.deleteMany({ where: { id: { in: old.map((r) => r.id) } } });
    await this.audit.log({ actor, action: "database.verify.skipped", target: src.id, meta: { reason, backupId } });
    throw new DrillSkippedException(reason);
  }
}
