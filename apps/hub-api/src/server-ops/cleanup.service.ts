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
import { CleanupRunnerService, type CleanupRun } from "./cleanup-runner.service";
import { CleanupSchedulerService } from "./cleanup.scheduler.service";
import { buildDiskUsageScript, parseDiskUsage, parseLogsUsage, type DiskUsage } from "./cleanup-script";
import { CleanupBlocked, cleanupRefusal, takeCleanupHold, type CleanupHold } from "../common/cleanup-hold";
import type { CleanupVolume } from "./cleanup-volumes";
import { sendFixed } from "./fixed-ops";
import { planTargets } from "../bulk/bulk.service";
import type { CleanupConfigInput } from "./dto";
import { CleanupPendingSchema, waitingPreview, type CleanupPreview, type CleanupState } from "./cleanup-preview";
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

  async cleanupNow(userId: string, serverId: string): Promise<CleanupRun> {
    await this.requireWrite(userId, serverId);
    // A manual "Clean now" passes no opts: no threshold, and a server where a deploy runs refuses it. Forward the outcome.
    // Nobody saw a list for it, so no volume goes: those need a preview and its approval.
    return this.clean(serverId, userId);
  }

  /** The server's cleanup mode and the preview that waits for approval, for any team member. */
  async state(userId: string, serverId: string): Promise<CleanupState> {
    const server = await this.requireRead(userId, serverId);
    const askFirst = !!server.cleanupAskFirst;
    const waiting = waitingPreview(server);
    const deferred = server.cleanupDeferredAt ? { at: server.cleanupDeferredAt.toISOString(), reason: server.cleanupDeferredReason === "busy" ? ("busy" as const) : ("unknown" as const) } : null;
    if (!waiting?.volumes) return { askFirst, waiting, deferred };
    // which volumes: for those who may approve; any other member sees how many
    if (await this.access.requirePermission(userId, server.teamId, "servers:ops").then(() => true, () => false)) return { askFirst, waiting, deferred };
    const { volumes: _hidden, ...rest } = waiting;
    return { askFirst, waiting: rest, deferred };
  }

  /**
   * What "Clean now" would remove. Read-only on the server. A preview that names volumes is kept, so that the run which follows (with its
   * `preparedAt`) removes those and no others; it takes the place of one that waits, and is then the one that waits.
   */
  async preview(userId: string, serverId: string): Promise<CleanupPreview> {
    const server = await this.requireWrite(userId, serverId);
    let preview: CleanupPreview;
    try {
      preview = await this.runner.preview(server);
    } catch (e) {
      throw new ServiceUnavailableException(e instanceof Error ? e.message : "agent unreachable");
    }
    if (!preview.volumes?.candidates.length) return preview;
    // the look takes a while: meanwhile the schedule can have prepared one, somebody can have dismissed it, or a setting can have changed
    const now = await this.prisma.server.findUnique({ where: { id: serverId } });
    const kept = await this.prisma.server.updateMany({
      where: { id: serverId, cleanupVolumes: true, cleanupCacheKeepGb: server.cleanupCacheKeepGb, cleanupJournalKeepMb: server.cleanupJournalKeepMb },
      data: { cleanupPending: now && waitingPreview(now) ? preview : { ...preview, manual: true } },
    });
    if (kept.count !== 1) throw new ConflictException("the cleanup settings changed meanwhile; look again");
    return preview;
  }

  /** Run the cleanup that waits for approval. `preparedAt` names the preview the person saw: a newer one needs a new look. */
  async approve(userId: string, serverId: string, preparedAt: string): Promise<CleanupRun> {
    const hold = await this.take(userId, serverId);
    return this.clean(serverId, userId, { ...(await this.claimHeld(hold, userId, serverId, preparedAt)), hold });
  }

  /**
   * "Clean now", or the approval of the waiting one, for a caller that does not wait for the end: everything that can refuse it is asked here,
   * and the cleanup itself is what the returned function runs. The server is held from here on, for a short time until that function is called.
   */
  async prepareRun(userId: string, serverId: string, preparedAt?: string): Promise<(onOutput: (chunk: string) => void) => Promise<CleanupRun>> {
    const hold = await this.take(userId, serverId);
    const approved = preparedAt ? await this.claimHeld(hold, userId, serverId, preparedAt) : {};
    return (onOutput) => this.clean(serverId, userId, { ...approved, hold, onOutput });
  }

  /** The server for a cleanup of this caller's. Before the approval is used up: a refusal leaves it waiting. */
  private async take(userId: string, serverId: string): Promise<CleanupHold> {
    await this.requireWrite(userId, serverId);
    try {
      return await takeCleanupHold(this.prisma, serverId);
    } catch (e) {
      throw e instanceof CleanupBlocked ? cleanupRefusal(e.block) : e;
    }
  }

  private async claimHeld(hold: CleanupHold, userId: string, serverId: string, preparedAt: string): Promise<{ approvedVolumes: CleanupVolume[] }> {
    try {
      return await this.claim(userId, serverId, preparedAt);
    } catch (e) {
      await hold.release();
      throw e;
    }
  }

  private async clean(serverId: string, ...args: [actor: string, opts?: { onOutput?: (chunk: string) => void; approvedVolumes?: CleanupVolume[]; hold?: CleanupHold }]) {
    try {
      return await this.runner.runCleanup(serverId, ...args);
    } finally {
      setBounded(this.cleaned, serverId, (this.cleaned.get(serverId) ?? 0) + 1, 1000);
    }
  }

  /** Takes the preview a person saw off the server and gives the volumes it names. */
  private async claim(userId: string, serverId: string, preparedAt: string): Promise<{ approvedVolumes: CleanupVolume[] }> {
    const server = await this.requireWrite(userId, serverId);
    // checked before the preview is taken off the server, so an offline agent does not lose it
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("the server's agent is offline");
    // one approval runs once: the preview is taken off the server in the same step that checks it
    const kept = CleanupPendingSchema.safeParse(server.cleanupPending);
    const seen = kept.success && kept.data.preparedAt === preparedAt ? kept.data : null;
    // one a person asked for is theirs to run on any server; one the schedule prepared only while the server still asks first
    const claimed = await this.prisma.server.updateMany({
      where: { id: serverId, ...(seen?.manual ? {} : { cleanupAskFirst: true, bulkProtected: false }), cleanupPending: { path: ["preparedAt"], equals: preparedAt } },
      data: { cleanupPending: Prisma.DbNull },
    });
    if (claimed.count !== 1) throw new ConflictException("no cleanup with this preview is waiting for approval; reload and look again");
    const approvedVolumes = seen?.volumes?.candidates ?? [];
    await this.audit.log({ actor: userId, action: "server.cleanup.approve", target: serverId, ...(approvedVolumes.length ? { meta: { volumes: approvedVolumes.length } } : {}) });
    return { approvedVolumes };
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
