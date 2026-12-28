import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import type { Application, VolumeBackup } from "@prisma/client";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AuditService } from "../audit/audit.service";
import { findActiveMove } from "../common/app-move-guard";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { RESTART_OPEN, type AppRestart } from "./app-restart";
import { dataServerOf } from "./data-server";
import { QUIESCE_STALE_MIN, VOLUME_BUSY_EXIT, buildQuiesceForgetScript, buildQuiesceRecoverScript, parseQuiesce } from "./volume-backup-script";

const TICK = "volume-app-restart";
const EVERY_MS = 60_000;
/** Rows looked at in one round. */
const TAKE = 50;
const SCRIPT_TIMEOUT_MS = 120_000;
const CLAIM_LOST_MS = 5 * SCRIPT_TIMEOUT_MS;

type OpenRow = VolumeBackup & { app: Application };

/**
 * Looks after the apps a volume backup stopped and that are not known to be up again: the run was cut off, or a container did not start.
 * Once the server's agent is there, the containers of that run get one more attempt, by one hub. Only containers that run itself had stopped
 * are started, never while the volume is in use, and not at all once the app was stopped by hand, deployed again or moved: what the run left
 * behind is then forgotten on the server too. An app that still does not start is reported on its own, whatever the backup's own result was.
 */
@Injectable()
export class VolumeAppRestartService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VolumeAppRestartService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly ticks: TickSchedulerService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    await this.ticks.register({ name: TICK, every: EVERY_MS, run: () => this.look() });
  }

  async look(now = Date.now()): Promise<void> {
    const online = this.agentWs.connectedServerIds();
    if (!online.length) return;
    const rows = await this.prisma.volumeBackup.findMany({
      where: {
        appRestart: { in: RESTART_OPEN },
        runId: { not: null },
        runVolume: { not: null },
        runServerId: { in: online },
        // a run this hub still follows is not looked at; one whose hub went away is over once it is past the stale age
        AND: [
          { OR: [{ completedAt: { not: null } }, { createdAt: { lt: new Date(now - QUIESCE_STALE_MIN * 60_000) } }] },
          // one attempt; a claim still without an answer after this long belongs to a hub that went away in the middle of it
          { OR: [{ restartTriedAt: null }, { appRestart: "WAITING", restartTriedAt: { lt: new Date(now - CLAIM_LOST_MS) } }] },
        ],
      },
      include: { app: true },
      orderBy: { createdAt: "asc" },
      take: TAKE,
    });
    for (const row of rows) {
      await this.settle(row).catch((e) => this.logger.warn(`app ${row.appId}: could not look after the containers of backup ${row.id}: ${e instanceof Error ? e.message : e}`));
    }
  }

  private async settle(row: OpenRow): Promise<void> {
    const [serverId, volume, runId] = [row.runServerId!, row.runVolume!, row.runId!];
    // a move copies the volumes and a deployment replaces the containers: both are waited for
    if (await findActiveMove(this.prisma, row.appId)) return;
    if (await this.prisma.deployment.findFirst({ where: { appId: row.appId, status: "RUNNING" }, select: { id: true } })) return;
    const leave = await this.leftAlone(row);
    // the claim: of two hubs, or two looks at once, one goes on. WAITING until the server has answered
    const claimed = await this.prisma.volumeBackup.updateMany({ where: { id: row.id, restartTriedAt: row.restartTriedAt, appRestart: { in: RESTART_OPEN } }, data: { restartTriedAt: new Date(), appRestart: "WAITING" satisfies AppRestart } });
    if (claimed.count !== 1) return;
    let r: { exitCode: number; output: string } | null = null;
    try {
      r = await this.agentWs.sendCommand(serverId, leave ? buildQuiesceForgetScript(volume, runId) : buildQuiesceRecoverScript(volume, runId), "backup", SCRIPT_TIMEOUT_MS);
    } finally {
      // nobody answered, or the volume is in use: that was no attempt (starting a container twice does nothing the second time)
      if (!r || r.exitCode === VOLUME_BUSY_EXIT) await this.prisma.volumeBackup.updateMany({ where: { id: row.id, appRestart: { in: RESTART_OPEN } }, data: { restartTriedAt: null } });
    }
    if (r.exitCode === VOLUME_BUSY_EXIT) return;
    // not forgotten: the next backup of the volume would start them. The row stays claimed and is taken up again after CLAIM_LOST_MS
    if (leave && r.exitCode !== 0) return this.logger.warn(`app ${row.appId}: what backup ${row.id} left stopped could not be cleared (exit ${r.exitCode}); it is tried again`);
    const up = parseQuiesce(r.output).recovered.get(runId);
    const appRestart: AppRestart = leave ? "SKIPPED" : r.exitCode !== 0 ? "DOWN" : up === undefined ? "CLOSED" : up ? "STARTED" : "DOWN";
    await this.prisma.volumeBackup.updateMany({ where: { id: row.id, appRestart: { in: RESTART_OPEN } }, data: { appRestart } });
    await this.audit.log({ actor: "system", action: "app.volume_backup_restart", target: row.appId, meta: { backupId: row.id, volume: row.volumeName, result: appRestart, ...(leave ? { why: leave } : {}) } });
    if (appRestart === "DOWN") {
      await this.notifications
        .fireForEvent(row.app.teamId, "volume_backup_failed", { appId: row.appId, appName: row.app.name, volumes: "1", destType: "", bucket: "", sizeBytes: "", failedVolumes: "", notStarted: row.volumeName })
        .catch(() => undefined);
    }
  }

  /** Why the containers of this run are not to be started any more; null: they are. */
  private async leftAlone(row: OpenRow): Promise<"stopped" | "moved" | "deployed" | null> {
    if (row.app.status === "STOPPED") return "stopped";
    if (dataServerOf(row.app) !== row.runServerId) return "moved";
    const since = row.createdAt;
    const deployed = await this.prisma.deployment.findFirst({ where: { appId: row.appId, status: "SUCCESS", OR: [{ liveAt: { gt: since } }, { liveAt: null, createdAt: { gt: since } }] }, select: { id: true } });
    return deployed ? "deployed" : null;
  }
}
