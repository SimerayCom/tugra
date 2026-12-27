import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { setBounded } from "../common/bounded-map";
import { ReadCoalescer, ckey } from "../common/read-coalescer";
import { CleanupRunnerService } from "./cleanup-runner.service";
import { CleanupSchedulerService } from "./cleanup.scheduler.service";
import { buildDiskUsageScript, parseDiskUsage, parseLogsUsage, type DiskUsage } from "./cleanup-script";
import { sendFixed } from "./fixed-ops";
import { planTargets } from "../bulk/bulk.service";
import type { CleanupConfigInput } from "./dto";
import { CleanupPreviewSchema, type CleanupPreview, type CleanupState } from "./cleanup-preview";
import { DEFAULT_CLEANUP_CRON } from "./cleanup-defaults";

/** How long one disk-usage measurement of a server is shared: each one starts helpers on the host and walks its disk. */
export const DISK_USAGE_TTL_MS = 30_000;

@Injectable()
export class CleanupService {
  // its own instance: the shared one is emptied by every mutating request
  private readonly usage = new ReadCoalescer();
  /** Cleanups asked for here, per server: one that ended, however it ended, makes the next read measure again. */
  private readonly cleaned = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly runner: CleanupRunnerService,
    private readonly scheduler: CleanupSchedulerService,
    private readonly agentWs: AgentWsServer,
  ) {}

  /** Read-only disk-usage breakdown (`docker system df`) for the CleanupCard. Any team member may read it;
   *  reuses the "cleanup" capability (same docker-housekeeping surface, no new capability). An offline agent
   *  or a non-zero exit surfaces as 503 so the UI shows "unavailable" rather than a 500. */
  async diskUsage(userId: string, serverId: string): Promise<DiskUsage> {
    const server = await this.requireRead(userId, serverId); // asked on every call, before anything shared is handed out
    // lastCleanupAt covers the cleanups the schedule runs
    const key = ckey(serverId, server.lastCleanupAt?.getTime(), this.cleaned.get(serverId));
    return this.usage.run(key, () => this.measureDisk(serverId), DISK_USAGE_TTL_MS);
  }

  private async measureDisk(serverId: string): Promise<DiskUsage> {
    let r: { exitCode: number; output: string };
    try {
      // from the agent's own operation catalog when it has it (protocol v3), else the signed script: the same command either way
      r = this.agentWs.supportsOp(serverId, "docker.disk-usage")
        ? await this.agentWs.sendOp(serverId, "docker.disk-usage", {}, "cleanup", 60_000)
        : await this.agentWs.sendCommand(serverId, buildDiskUsageScript(), "cleanup", 60_000);
    } catch (e) {
      throw new ServiceUnavailableException(e instanceof Error ? e.message : "agent unreachable");
    }
    if (r.exitCode !== 0) throw new ServiceUnavailableException("could not read disk usage");
    const logs = await sendFixed(this.agentWs, serverId, "cleanup.logs-usage", 45_000).catch(() => null); // not measured
    return { ...parseDiskUsage(r.output), logsBytes: logs?.exitCode === 0 ? parseLogsUsage(logs.output) : null };
  }

  async cleanupNow(userId: string, serverId: string): Promise<{ ok: boolean; reclaimed: string; output: string }> {
    await this.requireWrite(userId, serverId);
    // A manual "Clean now" passes no opts → it always runs (no threshold / deploy skip). Forward the outcome.
    return this.clean(serverId, userId);
  }

  /** The server's cleanup mode and the preview that waits for approval, for any team member. */
  async state(userId: string, serverId: string): Promise<CleanupState> {
    const server = await this.requireRead(userId, serverId);
    const askFirst = !!server.cleanupAskFirst;
    // a protected server is left alone by the schedule, so nothing of it waits
    const pending = askFirst && !server.bulkProtected ? CleanupPreviewSchema.safeParse(server.cleanupPending) : null;
    return { askFirst, waiting: pending?.success ? pending.data : null };
  }

  /** What "Clean now" would remove. Read-only on the server. */
  async preview(userId: string, serverId: string): Promise<CleanupPreview> {
    const server = await this.requireWrite(userId, serverId);
    try {
      return await this.runner.preview(server);
    } catch (e) {
      throw new ServiceUnavailableException(e instanceof Error ? e.message : "agent unreachable");
    }
  }

  /** Run the cleanup that waits for approval. `preparedAt` names the preview the person saw: a newer one needs a new look. */
  async approve(userId: string, serverId: string, preparedAt: string): Promise<{ ok: boolean; reclaimed: string; output: string }> {
    await this.claim(userId, serverId, preparedAt);
    return this.clean(serverId, userId);
  }

  /**
   * "Clean now", or the approval of the waiting one, for a caller that does not wait for the end: everything that can refuse it is asked here,
   * and the cleanup itself is what the returned function runs.
   */
  async prepareRun(userId: string, serverId: string, preparedAt?: string): Promise<(onOutput: (chunk: string) => void) => Promise<{ ok: boolean; reclaimed: string; output: string }>> {
    if (preparedAt) await this.claim(userId, serverId, preparedAt);
    else await this.requireWrite(userId, serverId);
    return (onOutput) => this.clean(serverId, userId, { onOutput });
  }

  private async clean(serverId: string, ...args: [actor: string, opts?: { onOutput: (chunk: string) => void }]) {
    try {
      return await this.runner.runCleanup(serverId, ...args);
    } finally {
      setBounded(this.cleaned, serverId, (this.cleaned.get(serverId) ?? 0) + 1, 1000);
    }
  }

  private async claim(userId: string, serverId: string, preparedAt: string): Promise<void> {
    await this.requireWrite(userId, serverId);
    // checked before the preview is taken off the server, so an offline agent does not lose it
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("the server's agent is offline");
    // one approval runs once: the preview is taken off the server in the same step that checks it
    const claimed = await this.prisma.server.updateMany({
      where: { id: serverId, cleanupAskFirst: true, bulkProtected: false, cleanupPending: { path: ["preparedAt"], equals: preparedAt } },
      data: { cleanupPending: Prisma.DbNull },
    });
    if (claimed.count !== 1) throw new ConflictException("no cleanup with this preview is waiting for approval; reload and look again");
    await this.audit.log({ actor: userId, action: "server.cleanup.approve", target: serverId });
  }

  /** Drop the waiting preview; nothing is removed. The next scheduled run prepares a new one. */
  async dismiss(userId: string, serverId: string): Promise<void> {
    await this.requireWrite(userId, serverId);
    await this.prisma.server.update({ where: { id: serverId }, data: { cleanupPending: Prisma.DbNull } });
    await this.audit.log({ actor: userId, action: "server.cleanup.dismiss", target: serverId });
  }

  async setConfig(userId: string, serverId: string, cfg: CleanupConfigInput): Promise<void> {
    await this.requireWrite(userId, serverId);
    await this.apply(serverId, cfg);
    await this.audit.log({ actor: userId, action: "server.cleanup.config", target: serverId });
  }

  /**
   * Apply the same cleanup schedule to many servers (fleet bulk op). Each server
   * is gated by the caller's role in its team — non-writable / cross-team / unknown
   * servers are SKIPPED (not an error), so partial success is reported cleanly.
   */
  async setConfigBulk(
    userId: string,
    serverIds: string[],
    cfg: CleanupConfigInput,
  ): Promise<{ applied: string[]; skipped: string[] }> {
    const servers = await this.prisma.server.findMany({
      where: { id: { in: serverIds } },
      select: { id: true, teamId: true },
    });
    const permsByTeam = await this.access.permissionsByTeam(userId);
    const plan = planTargets(serverIds, servers, permsByTeam, "servers:ops");
    const applied: string[] = [];
    for (const target of plan) {
      if (!target.run) continue;
      await this.apply(target.serverId, cfg);
      applied.push(target.serverId);
    }
    const skipped = plan.filter((p) => !p.run).map((p) => p.serverId);
    if (applied.length > 0) {
      await this.audit.log({
        actor: userId,
        action: "server.cleanup.config.bulk",
        target: applied.join(","),
        meta: { count: applied.length },
      });
    }
    return { applied, skipped };
  }

  /** Persist the cleanup config + (re)schedule. Caller is responsible for authz.
   *
   *  Every optional field is undefined-means-keep (only an explicitly-sent value is written), so a partial
   *  update that toggles one field no longer wipes the others — intervalHours in particular used to be
   *  cleared on any update that omitted it. And enabling with no schedule at all (no cron, no interval) used
   *  to fall through to unschedule, leaving the server "enabled" but never running; it now gets a default
   *  daily cron so enabled always means it actually runs. */
  private async apply(serverId: string, cfg: CleanupConfigInput): Promise<void> {
    let server = await this.prisma.server.update({
      where: { id: serverId },
      data: {
        cleanupEnabled: cfg.enabled,
        // An operator made this choice (UI, API or fleet bulk): never let a default-on backfill override it.
        cleanupExplicit: true,
        ...(cfg.askFirst !== undefined ? { cleanupAskFirst: cfg.askFirst } : {}),
        // a changed setting makes a waiting preview stale (it may now remove more than it showed): the next run prepares it again
        cleanupPending: Prisma.DbNull,
        ...(cfg.intervalHours !== undefined ? { cleanupIntervalHours: cfg.intervalHours } : {}),
        ...(cfg.cron !== undefined ? { cleanupCron: cfg.cron } : {}),
        ...(cfg.thresholdPct !== undefined ? { cleanupThresholdPct: cfg.thresholdPct } : {}),
        ...(cfg.volumes !== undefined ? { cleanupVolumes: cfg.volumes } : {}),
        ...(cfg.cacheKeepGb !== undefined ? { cleanupCacheKeepGb: cfg.cacheKeepGb } : {}),
        ...(cfg.journalKeepMb !== undefined ? { cleanupJournalKeepMb: cfg.journalKeepMb } : {}),
        ...(cfg.imagesKeep !== undefined ? { cleanupImagesKeep: cfg.imagesKeep } : {}),
      },
    });
    if (server.cleanupEnabled && !server.cleanupCron && !server.cleanupIntervalHours) {
      server = await this.prisma.server.update({ where: { id: serverId }, data: { cleanupCron: DEFAULT_CLEANUP_CRON } });
    }
    // A cron expression drives the schedule when set; otherwise fall back to the plain interval.
    if (server.cleanupEnabled && server.cleanupCron) {
      await this.scheduler.scheduleCron(serverId, server.cleanupCron, server.timezone ?? undefined);
    } else if (server.cleanupEnabled && server.cleanupIntervalHours) {
      await this.scheduler.schedule(serverId, server.cleanupIntervalHours * 3600);
    } else {
      await this.scheduler.unschedule(serverId);
    }
  }

  private async requireWrite(userId: string, serverId: string) {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    return server;
  }

  private async requireRead(userId: string, serverId: string) {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    if (!(await this.access.teamRole(userId, server.teamId))) {
      throw new ForbiddenException("not a member of this team");
    }
    return server;
  }
}
