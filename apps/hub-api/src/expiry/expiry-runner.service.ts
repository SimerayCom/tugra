import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";
import { probeSsl, type SslStatus } from "../applications/ssl-probe";

/**
 * Daily check that proactively warns (via notification channels) when an SSL
 * certificate or an API token is about to expire. A warning fires when the remaining
 * days first reach a threshold (14/7/3/1), whichever day the check happens to run on; the
 * threshold already warned about is stored on the token / application, so a repeat run is
 * silent, a check that skipped days warns once for the nearest threshold, and a renewal
 * (remaining days back above the largest threshold) starts the count again.
 */
const NOTIFY_DAYS = [14, 7, 3, 1];

@Injectable()
export class ExpiryRunnerService {
  private readonly logger = new Logger(ExpiryRunnerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  daysUntil(date: Date): number {
    return Math.floor((date.getTime() - Date.now()) / 86_400_000);
  }

  /**
   * The threshold to warn about now: the nearest one the remaining days are at or under, when it is closer than the one already warned about
   * (`warned`, null = none yet); null = nothing to say. An expired item counts as under the last threshold.
   */
  crossedThreshold(days: number, warned: number | null): number | null {
    const crossed = Math.min(...NOTIFY_DAYS.filter((t) => days <= t));
    if (!Number.isFinite(crossed)) return null;
    return warned === null || crossed < warned ? crossed : null;
  }

  /** The remaining days are back above every threshold: whatever was warned before no longer holds (renewed). */
  private renewed(days: number, warned: number | null): boolean {
    return warned !== null && days > Math.max(...NOTIFY_DAYS);
  }

  /** Wrapper so tests can stub the outbound TLS probe. */
  probeDomain(host: string): Promise<SslStatus> {
    return probeSsl(host);
  }

  async runChecks(): Promise<void> {
    await this.checkSsl().catch((e) => this.logger.warn(`ssl check failed: ${e}`));
    await this.checkTokens().catch((e) => this.logger.warn(`token check failed: ${e}`));
  }

  async checkSsl(): Promise<void> {
    const apps = await this.prisma.application.findMany({ where: { domain: { not: null } } });
    for (const app of apps) {
      const ssl = await this.probeDomain(app.domain!);
      const days = ssl.daysRemaining;
      if (days == null) continue;
      const warned = app.sslWarnedDays ?? null;
      if (this.renewed(days, warned)) {
        await this.prisma.application.update({ where: { id: app.id }, data: { sslWarnedDays: null } });
        continue;
      }
      const threshold = this.crossedThreshold(days, warned);
      if (threshold === null) continue;
      await this.notifications
        .fireForEvent(app.teamId, "ssl_expiring", {
          appId: app.id,
          appName: app.name,
          domain: app.domain,
          days,
          validTo: ssl.validTo ?? "",
          issuer: ssl.issuer ?? "",
        })
        .catch(() => {});
      await this.prisma.application.update({ where: { id: app.id }, data: { sslWarnedDays: threshold } });
    }
  }

  async checkTokens(): Promise<void> {
    const tokens = await this.prisma.apiToken.findMany({ where: { expiresAt: { not: null } } });
    for (const token of tokens) {
      const days = this.daysUntil(token.expiresAt!);
      const warned = token.expiryWarnedDays ?? null;
      if (this.renewed(days, warned)) {
        await this.prisma.apiToken.update({ where: { id: token.id }, data: { expiryWarnedDays: null } });
        continue;
      }
      const threshold = this.crossedThreshold(days, warned);
      if (threshold === null) continue;
      const memberships = await this.prisma.membership.findMany({ where: { userId: token.userId } });
      for (const m of memberships) {
        await this.notifications
          .fireForEvent(m.teamId, "token_expiring", {
            tokenName: token.name,
            days,
            expiresAt: token.expiresAt?.toISOString() ?? "",
          })
          .catch(() => {});
      }
      await this.prisma.apiToken.update({ where: { id: token.id }, data: { expiryWarnedDays: threshold } });
    }
  }
}
