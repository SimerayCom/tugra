import { ForbiddenException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import type { Backup, Database } from "@prisma/client";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentCatalogOnlyException } from "../agent-gateway/agent-offline.exception";
import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { dbContainerName, type DbEngine } from "../databases/database-script";
import { PrismaService } from "../prisma/prisma.service";
import { BACKUP_TIMEOUT_MS, BackupRunnerService, backupReqId } from "./backup-runner.service";
import { buildDumpAliveScript, dumpAlive } from "./backup-script";
import { BaseBackupRunnerService } from "./base-backup-runner.service";
import { RestoreCommandsService, type RestoreEnd } from "./restore-commands.service";
import { MIGRATION_SNAPSHOT_PREFIX } from "./retention";

const TICK_MS = 30_000;
/** The agent stops a dump at its own limit; the answer gets this long to arrive. */
const LATE_MS = 60_000;
const LOOKUP_MS = 10_000;
/** The agent keeps a result this long after the end: a server that stays away longer has nothing left to say. */
const KEEP_MS = 7 * 24 * 3_600_000;
/** A dump leaves its trace on the server only once its database has answered: a younger one without a trace may be about to begin. */
export const TRACE_GRACE_MS = 30 * 60_000;

type LeftBackup = Backup & { database: Database };

const lost = (output: string): RestoreEnd => ({ exitCode: null, output });

/**
 * Closes the database backups nobody waits for any more: the hub that started them ended, or another copy took over, and their row still says
 * RUNNING. Such a row would hold every change of point-in-time recovery for ever.
 *
 * The agent goes on with a dump when its hub is gone, so a row is never closed because of its age or of a restart alone. The agent is asked: a dump
 * that still runs is waited for, one that ended well gets its real outcome. It is recorded as failed only when nothing of the dump runs on the server
 * any more, because a failed one may be tried again. Nothing is started here and no stored backup is removed.
 */
@Injectable()
export class LeftBackupsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LeftBackupsService.name);
  private timer?: ReturnType<typeof setInterval>;
  /** Rows being asked about, and those whose running dump is waited for. */
  private readonly asking = new Set<string>();
  /** Rows whose server refuses the question. It refuses a new dump as well. */
  private readonly refused = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly runner: BackupRunnerService,
    private readonly bases: BaseBackupRunnerService,
    private readonly commands: RestoreCommandsService,
    private readonly inFlight: InFlightRegistry,
  ) {}

  /** A copy that takes over starts the application then, so this covers a restart and a change of the running copy. */
  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    const look = () => void this.look().catch((e) => this.logger.warn(`could not look for backups that were left running: ${e instanceof Error ? e.message : e}`));
    look();
    this.timer = setInterval(look, TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async look(): Promise<void> {
    await this.bases.closeStale();
    await Promise.all(
      (await this.left()).map(async (row) => {
        if (this.asking.has(row.id)) return;
        this.asking.add(row.id);
        try {
          const end = await this.ask(row);
          if (end) await this.runner.settleLeft(row, end);
        } catch (e) {
          this.logger.warn(`backup ${row.id} of ${row.database.name}: ${e instanceof Error ? e.message : e}`); // still RUNNING: the next look tries again
        } finally {
          this.asking.delete(row.id);
        }
      }),
    );
  }

  /** The backup of this database that an earlier hub started and that may still run on its server, or null. A server that is away takes no new dump either. */
  async stillOut(databaseId: string): Promise<string | null> {
    const row = (await this.left(databaseId)).find((r) => !this.refused.has(r.id) && this.agentWs.isOnline(r.database.serverId));
    return row?.id ?? null;
  }

  /** RUNNING rows no run of this process owns. A migration's safety copies are followed, and closed, by the snapshot service. */
  private async left(databaseId?: string): Promise<LeftBackup[]> {
    const rows = await this.prisma.backup.findMany({
      where: { ...(databaseId ? { databaseId } : {}), status: "RUNNING", NOT: { createdBy: { startsWith: MIGRATION_SNAPSHOT_PREFIX } } },
      include: { database: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.filter((r) => !this.runner.owns(r.path));
  }

  /** How it ended, or null while it runs or nobody can say yet. */
  private async ask(row: LeftBackup): Promise<RestoreEnd | null> {
    const { serverId } = row.database;
    const limit = row.createdAt.getTime() + BACKUP_TIMEOUT_MS + LATE_MS;
    if (!this.agentWs.isOnline(serverId)) return Date.now() > limit + KEEP_MS ? lost("the server did not come back in time to say how it ended") : null;
    let failed: RestoreEnd | null = null;
    if (this.commands.journals(serverId)) {
      const wait = Math.max(LOOKUP_MS, limit - Date.now());
      const db = row.database;
      // listed as running work while it is waited for, so an update does not cut it
      const r = await this.inFlight.track({ kind: "backup", id: db.id, label: db.name, serverIds: [serverId], teamId: db.teamId }, () =>
        this.agentWs.adoptCommand(serverId, backupReqId(row.id), () => undefined, wait),
      );
      if (r.kind === "result") {
        if (r.exitCode === 0) return { exitCode: 0, output: r.output };
        failed = { exitCode: r.exitCode, output: r.output };
      }
      if (r.kind === "interrupted") failed = lost("the agent restarted while it ran, which ended it");
      if (r.kind === "no_reply") return Date.now() > limit ? lost("the agent did not say how it ended") : null;
    }
    if (Date.now() > limit) return failed ?? lost("the hub restarted while it ran, and nobody can say how it ended");
    // Without a record (sent by a hub before this version, or to an agent without a journal) the dump itself is looked for. With one, its reader may
    // still be at work in the database's container after its script was killed.
    let r: { exitCode: number; output: string };
    try {
      r = await this.agentWs.sendCommand(serverId, buildDumpAliveScript(row.databaseId, row.filename, { container: dbContainerName(row.database), engine: row.database.engine as DbEngine }), "backup", 20_000);
      this.refused.delete(row.id);
    } catch (e) {
      if (!(e instanceof ForbiddenException || e instanceof AgentCatalogOnlyException)) throw e;
      if (failed) return failed;
      this.refused.add(row.id);
      return null;
    }
    if (r.exitCode !== 0 || dumpAlive(r.output) !== false) return null;
    if (failed) return failed;
    return Date.now() - row.createdAt.getTime() < TRACE_GRACE_MS ? null : lost("the hub restarted while it ran, and nobody can say how it ended");
  }
}
