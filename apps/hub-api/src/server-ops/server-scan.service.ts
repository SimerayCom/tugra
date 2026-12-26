import { panelIdsOf } from "./server-scan-software";
import { ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from "@nestjs/common";
import { sendFixed } from "./fixed-ops";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService, isScoped } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentCommandTimeoutException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { CLOUDFLARE_ALLOWLIST_ENTRY } from "@tugra/shared";
import { isPublicIp } from "../common/observed-ip";
import { checkOrigin, OriginExposureProbe, type OriginReport } from "./origin-exposure";
import {
  buildScanReport,
  parseDockerScan,
  parseHostScan,
  parseStoredReport,
  type DockerScan,
  type HostScanResult,
  type ScanView,
} from "./server-scan";

/** A scan within this window of the last one returns the stored report (no agent traffic). */
export const SCAN_MIN_INTERVAL_SEC = 10;
/** A stored report older than this is refreshed by the hub (ServerScanSchedulerService); a few servers per pass. */
export const SCAN_REFRESH_HOURS = 6;
const SCAN_REFRESH_BATCH = 10;
const DOCKER_TIMEOUT_MS = 30_000;
const HOST_TIMEOUT_MS = 60_000;

/**
 * "Scan this server": a read-only inventory of what runs on a host (containers and compose projects, PM2, CloudPanel /
 * nginx / apache sites, systemd services, listening ports). Never changes the host and never stores env values.
 * Viewing the stored report needs team membership; running a scan needs `servers:ops` (it starts a short-lived
 * helper container), like the GPU probe.
 */
@Injectable()
export class ServerScanService {
  private readonly logger = new Logger(ServerScanService.name);
  /** In-process single-flight per server. */
  private readonly inflight = new Map<string, Promise<ScanView>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    @Optional() private readonly origin?: OriginExposureProbe,
  ) {}

  /** The stored report: everything on the host, so for a member who may reach the whole team. Never talks to the agent. A malformed stored row is "never scanned". */
  async getView(userId: string, serverId: string): Promise<ScanView> {
    const server = await this.load(serverId);
    const member = await this.access.membershipAccess(userId, server.teamId);
    if (!member) throw new ForbiddenException("not a member of this team");
    if (isScoped(member)) throw new ForbiddenException("your access is limited to some projects of this team");
    return this.view(server.scanReport, server.scannedAt);
  }

  async run(userId: string, serverId: string): Promise<ScanView> {
    const server = await this.load(serverId);
    await this.access.requirePermission(userId, server.teamId, "servers:ops");

    if (server.scannedAt && Date.now() - server.scannedAt.getTime() < SCAN_MIN_INTERVAL_SEC * 1000) {
      return this.view(server.scanReport, server.scannedAt);
    }
    const running = this.inflight.get(serverId);
    if (running) return running;
    const p = this.scan(userId, serverId);
    this.inflight.set(serverId, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(serverId);
    }
  }

  /**
   * The hub's own refresh of a server's stored scan (system actor, no member's permission): after a Coolify cleanup or retire
   * changed what runs there, and every SCAN_REFRESH_HOURS for a server that has a report. Single-flight with a member's scan;
   * a failure (agent away, the bulk capability revoked) is logged and reported as false, never thrown.
   */
  async refresh(serverId: string, reason: "schedule" | "cleanup" | "retire"): Promise<boolean> {
    const running = this.inflight.get(serverId);
    if (running) return running.then(() => true, () => false);
    const p = this.scan("system", serverId, reason);
    this.inflight.set(serverId, p);
    try {
      await p;
      return true;
    } catch (e) {
      this.logger.warn(`server scan refresh ${serverId} (${reason}) skipped: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      this.inflight.delete(serverId);
    }
  }

  /** Refresh the online servers whose stored report is older than SCAN_REFRESH_HOURS (a few per pass; never one never scanned). */
  async refreshStale(now = Date.now()): Promise<void> {
    const stale = await this.prisma.server.findMany({
      where: { status: "ONLINE", scannedAt: { not: null, lt: new Date(now - SCAN_REFRESH_HOURS * 3_600_000) } },
      select: { id: true },
      orderBy: { scannedAt: "asc" },
      take: SCAN_REFRESH_BATCH,
    });
    for (const s of stale) await this.refresh(s.id, "schedule");
  }

  private async scan(userId: string, serverId: string, reason?: "schedule" | "cleanup" | "retire"): Promise<ScanView> {
    // Capability "bulk" (revocable per server): no new capability. A revoked grant is a 403 before anything is signed.
    const [dockerRes, hostRes] = await Promise.allSettled([
      sendFixed(this.agentWs, serverId, "scan.docker", DOCKER_TIMEOUT_MS),
      sendFixed(this.agentWs, serverId, "scan.host", HOST_TIMEOUT_MS),
    ]);
    for (const r of [dockerRes, hostRes]) {
      if (r.status === "rejected" && (r.reason instanceof AgentOfflineException || r.reason instanceof ForbiddenException)) throw r.reason;
    }

    const docker: DockerScan | null = dockerRes.status === "fulfilled" && dockerRes.value.exitCode === 0 ? parseDockerScan(dockerRes.value.output) : null;
    const host: HostScanResult =
      hostRes.status === "fulfilled" && hostRes.value.exitCode === 0 ? parseHostScan(hostRes.value.output) : { status: "unavailable", reason: "failed" };
    // Neither probe produced anything usable: say so instead of storing an empty report that reads as "nothing runs here".
    if (docker === null && host.status !== "ok") throw new ServiceUnavailableException(`server scan failed: ${failureReason(dockerRes, hostRes)}`);

    // From here on only the hub's own work is left (assembling + storing the report). Whatever goes wrong in it is a
    // transient/server-side condition the operator can retry, not a bare 500: surface a 503 with a reason, log the cause.
    try {
      const scannedAt = new Date();
      const report = { ...buildScanReport({ docker, host, now: scannedAt }), origin: await this.originOf(serverId) };
      await this.prisma.server.update({
        where: { id: serverId },
        data: {
          scanReport: report as unknown as Prisma.InputJsonValue,
          scannedAt,
          scanExposedCount: report.host.status === "ok" ? report.exposed.length : null,
          // Half a scan, or a cut list, cannot say that a panel is gone.
          ...(docker !== null && !report.docker.truncated && report.host.status === "ok" ? { scanPanels: panelIdsOf(report) } : {}),
        },
      });
      // Counts only: names, images and domains stay out of the audit trail.
      await this.audit.log({
        actor: userId,
        action: "server.scan",
        target: serverId,
        meta: { containers: report.containers.length, software: report.software.length, host: report.host.status, ...(report.origin ? { originOpen: report.origin.checks.filter((c) => c.outcome === "open").length } : {}), ...(reason ? { reason } : {}) },
      });
      return { report };
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.logger.error(`server scan ${serverId}: could not store the report: ${e instanceof Error ? e.message : String(e)}`);
      throw new ServiceUnavailableException("server scan failed: the report could not be assembled or saved");
    }
  }

  /**
   * Ask the server's public address directly for its apps' domains (origin-exposure.ts). Null when there is nothing to ask with (no prober, no
   * public IPv4) or the look itself failed: a scan never fails because of it.
   */
  private async originOf(serverId: string): Promise<OriginReport | null> {
    if (!this.origin) return null;
    try {
      const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { publicIp: true } });
      const address = server?.publicIp ?? null;
      if (!address || !isPublicIp(address)) return null;
      const apps = await this.prisma.application.findMany({ where: { serverId }, select: { name: true, domain: true, extraDomains: true, ipAllowlist: true } });
      const domains = apps.flatMap((a) => {
        const locked = a.ipAllowlist.includes(CLOUDFLARE_ALLOWLIST_ENTRY);
        return [a.domain, ...a.extraDomains].filter((h): h is string => !!h).map((host) => ({ host, app: a.name, locked }));
      });
      if (domains.length === 0) return { address, checks: [], skipped: 0 };
      return await checkOrigin(this.origin, address, domains);
    } catch (e) {
      this.logger.warn(`server scan ${serverId}: the origin check could not run: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  private view(stored: unknown, scannedAt: Date | null): ScanView {
    return { report: scannedAt ? parseStoredReport(stored) : null };
  }

  private async load(serverId: string) {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    return server;
  }
}

/** A short, non-sensitive reason for a scan where neither probe produced anything usable. */
function failureReason(...results: PromiseSettledResult<{ exitCode: number; output: string }>[]): string {
  for (const r of results) {
    if (r.status === "rejected" && r.reason instanceof AgentCommandTimeoutException) return "the agent did not answer in time";
  }
  if (results.some((r) => r.status === "rejected")) return "the agent connection dropped or refused the probe";
  return "the probes returned no usable output";
}
