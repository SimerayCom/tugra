import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { CLOUDFLARE_ALLOWLIST_ENTRY, CLOUDFLARE_RANGES_TAG } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";

/** How often the refresh looks for locked apps rendered with other Cloudflare ranges (the ranges change only with a hub release). */
export const ORIGIN_LOCK_REFRESH_MS = 6 * 3600 * 1000;
/** After a start (a hub upgrade is a restart): long enough for the agents to reconnect, short enough that a release's new ranges apply soon. */
export const ORIGIN_LOCK_BOOT_DELAY_MS = 3 * 60 * 1000;

/**
 * The ranges are baked into an app's proxy labels when it is deployed, so a release that refreshes cloudflare-ips.ts leaves locked apps
 * admitting the old ranges until their next deploy. This never restarts anything: the lock stays fail-closed, the panel shows the app's lock
 * as outdated (AppView.originLockOutdated, derived from the stored ranges tag, which does not depend on the order of the ranges) with an
 * "Apply now" button that runs a normal deploy (rolling when the app is eligible). Shortly after every start and then every 6 hours this
 * counts the stale apps and says so in the log. Disabled in tests (house convention); specs drive runOnce.
 */
@Injectable()
export class OriginLockRefreshService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OriginLockRefreshService.name);
  private bootTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ticks: TickSchedulerService,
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

  /** One pass: how many single-server locked apps still run with other Cloudflare ranges. Reads only. */
  async runOnce(): Promise<{ stale: number }> {
    const stale = await this.prisma.application.findMany({
      where: {
        ipAllowlist: { has: CLOUDFLARE_ALLOWLIST_ENTRY },
        clusterId: null,
        servingDeploymentId: { not: null },
        AND: [{ originLockRanges: { not: null } }, { originLockRanges: { not: CLOUDFLARE_RANGES_TAG } }],
      },
      select: { id: true, name: true },
      orderBy: { id: "asc" },
    });
    if (stale.length) this.logger.warn(`${stale.length} app(s) are locked to Cloudflare with older ranges (marked outdated in the panel; a deploy applies the current ones): ${stale.slice(0, 10).map((a) => a.name).join(", ")}${stale.length > 10 ? ", ..." : ""}`);
    return { stale: stale.length };
  }
}
