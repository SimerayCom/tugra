import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { CLOUDFLARE_RANGES_TAG } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { buildOriginLockFilesScript } from "../deploy/deploy-script";
import { originLockFilesFor, originLockStaleWhere } from "./origin-lock-guard";

/** How often the refresh looks for locked apps still admitting other Cloudflare ranges (the ranges change only with a hub release). */
export const ORIGIN_LOCK_REFRESH_MS = 6 * 3600 * 1000;
/** After a start (a hub upgrade is a restart): long enough for the agents to reconnect, short enough that a release's new ranges apply soon. */
export const ORIGIN_LOCK_BOOT_DELAY_MS = 3 * 60 * 1000;

/**
 * A locked app's proxy labels name the Cloudflare lock's file middlewares (origin-lock-labels.ts); the ranges themselves live in one file
 * per server, which the proxy watches. A release that refreshes cloudflare-ips.ts therefore applies by rewriting that file: shortly after
 * every start and then every 6 hours this writes the current files to each server that still has a locked app on other ranges and records
 * the new tag on those apps. Nothing is restarted or redeployed, and the proxy container is not touched. A server that cannot be reached
 * keeps the old ranges (fail-closed; the panel shows its apps' lock as outdated) and is tried again on the next pass. Disabled in tests
 * (house convention); specs drive runOnce.
 */
@Injectable()
export class OriginLockRefreshService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OriginLockRefreshService.name);
  private bootTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ticks: TickSchedulerService,
    private readonly agentWs: AgentWsServer,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    await this.ticks.register({ name: "origin-lock-refresh", every: ORIGIN_LOCK_REFRESH_MS, run: () => this.runOnce() });
    this.bootTimer = setTimeout(() => void this.runOnce().catch((e) => this.logger.warn(`origin-lock refresh failed: ${String(e)}`)), ORIGIN_LOCK_BOOT_DELAY_MS);
    this.bootTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
  }

  /** One pass: rewrite the origin-lock files of every server with a serving locked app on other ranges. Never restarts an app. */
  async runOnce(): Promise<{ stale: number; refreshed: number; failedServers: number }> {
    const stale = await this.prisma.application.findMany({
      where: { ...originLockStaleWhere(), servingDeploymentId: { not: null } },
      select: { id: true, name: true, serverId: true },
      orderBy: { id: "asc" },
    });
    let refreshed = 0;
    let failedServers = 0;
    for (const serverId of [...new Set(stale.map((a) => a.serverId))]) {
      try {
        const r = await this.agentWs.sendCommand(serverId, buildOriginLockFilesScript(await originLockFilesFor(this.prisma, serverId)), "deploy", 60_000);
        if (r.exitCode !== 0) throw new Error(r.output.trim().slice(-300) || `exit ${r.exitCode}`);
        refreshed += (await this.prisma.application.updateMany({ where: originLockStaleWhere(serverId), data: { originLockRanges: CLOUDFLARE_RANGES_TAG } })).count;
      } catch (e) {
        failedServers++;
        this.logger.warn(`origin-lock files of server ${serverId} could not be refreshed (its locked apps keep the previous ranges): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (stale.length) this.logger.log(`origin-lock refresh: ${refreshed} of ${stale.length} locked app(s) now admit the current Cloudflare ranges`);
    return { stale: stale.length, refreshed, failedServers };
  }
}
