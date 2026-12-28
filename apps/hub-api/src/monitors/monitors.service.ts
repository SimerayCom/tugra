import { repointTarget } from "./monitor-repoint";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import { z } from "zod";
import { type JobPing, Monitor, MonitorStatus, MonitorType, Role } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { TeamAccessService, canAccessResource, isScoped } from "../common/team-access.service";
import { loadProjectCtx, loadProjectCtxMany } from "../common/resource-project";
import { ConfigService } from "@nestjs/config";
import { scopeSatisfies } from "../api-tokens/scopes";
import { DEFAULT_GRACE_SEC, JOB_PING_METRIC, isJobPing, jobState, nextExpected } from "./job-ping";
import { JobPingService } from "./job-ping.service";
import { MonitorRunnerService } from "./runner.service";
import { MonitorSchedulerService } from "./scheduler.service";
import { uptimePercent } from "./transition";
import { planTargets } from "../bulk/bulk.service";
import { filterByQuery } from "../common/query-filter";
import { isPctMetric } from "./checkers";
import type { CreateMonitorInput, UpdateMonitorInput } from "./dto";
import { AlertingService } from "./alerting/alerting.service";
import { MonitorPointsService } from "./points/points.service";
import { UNKNOWN_REASONS } from "./points/target";

/** Default alarm threshold for the auto disk monitor created on server enroll (usage ≥ this % → DOWN). */
const DEFAULT_DISK_THRESHOLD_PCT = 90;
/** The auto disk monitor warns this early (its warnPct). */
const DEFAULT_DISK_WARN_PCT = 80;

/** A warning only makes sense on a percent metric and below the limit. */
function assertWarning(metric: string | null | undefined, warnPct: number | null | undefined, thresholdPct: number | null | undefined): void {
  if (warnPct == null) return;
  if (!isPctMetric(metric)) throw new BadRequestException("only a disk, CPU or memory monitor has a warning level");
  if (thresholdPct != null && warnPct >= thresholdPct) throw new BadRequestException("the warning level must be below the critical level");
}

const ESCALATION = { select: { channelId: true, afterMin: true }, orderBy: { afterMin: "asc" } } as const;

/** Every channel a create or update names, as a recipient or as a later step. */
const channelsOf = (dto: { channelIds?: string[]; escalation?: { channelId: string }[] }) => [...(dto.channelIds ?? []), ...(dto.escalation ?? []).map((s) => s.channelId)];

export const MonitorViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(["HTTP", "TCP", "METRIC", "KEYWORD", "PING", "DNS", "HEARTBEAT"]),
  target: z.string(),
  serverId: z.string().nullable(),
  metric: z.string().nullable(),
  thresholdPct: z.number().nullable(),
  warnPct: z.number().nullable(), // DISK/CPU/MEM: usage from which a warning is sent; the monitor stays UP until thresholdPct
  thresholdValue: z.number().nullable(),
  status: z.nativeEnum(MonitorStatus),
  intervalSec: z.number(),
  retries: z.number(),
  recoveryChecks: z.number(),
  timeoutMs: z.number(),
  resendEvery: z.number(),
  enabled: z.boolean(),
  method: z.string().nullable(),
  keyword: z.string().nullable(),
  keywordInvert: z.boolean(),
  acceptedStatus: z.array(z.string()),
  hasRequestOptions: z.boolean(), // headers / basic auth / body are set (their values are never returned)
  ignoreTls: z.boolean(),
  maxRedirects: z.number(),
  upsideDown: z.boolean(),
  dnsRecordType: z.string().nullable(),
  dnsServer: z.string().nullable(),
  dnsExpect: z.string().nullable(),
  auto: z.boolean(),
  appId: z.string().nullable(),
  channelIds: z.array(z.string()),
  teamId: z.string(),
  role: z.nativeEnum(Role),
  canWrite: z.boolean(),
  createdAt: z.date(),
  /** Who else is told while nobody acknowledges an outage, and how many minutes after it was announced. */
  escalation: z.array(z.object({ channelId: z.string(), afterMin: z.number() })),
  /** The outage it is in now; null while it is not down. */
  outage: z.object({ startedAt: z.date(), acknowledgedAt: z.date().nullable(), acknowledgedBy: z.string().nullable(), escalated: z.number() }).nullable(),
  /** Its alerts wait for the end of this maintenance. */
  silence: z.object({ until: z.date(), title: z.string() }).nullable(),
  /** The servers it is also checked from, and what each saw last. `unknown`: it could not look, and has no vote. Null: not for this member. */
  points: z.array(
    z.object({
      serverId: z.string(),
      name: z.string(),
      state: z.enum(["up", "down", "unknown"]),
      reason: z.enum(UNKNOWN_REASONS).nullable(),
      ms: z.number(),
      msg: z.string().nullable(),
      checkedAt: z.date().nullable(),
    }),
  ).nullable(),
  /** HEARTBEAT only: when the job is expected to ping, and what its pings say now. */
  job: z
    .object({
      everySec: z.number().nullable(),
      cron: z.string().nullable(),
      timezone: z.string().nullable(),
      graceSec: z.number(),
      lastPingAt: z.date().nullable(),
      nextExpectedAt: z.date().nullable(),
      /** waiting = no ping yet; late = the ping is overdue but still within the grace time. */
      state: z.enum(["waiting", "up", "late", "down"]),
      /** Down because the job itself reported a failure, not because it was silent. */
      failed: z.boolean(),
    })
    .nullable(),
});
export const PingUrlSchema = z.object({ url: z.string() });
export type MonitorView = z.infer<typeof MonitorViewSchema>;

@Injectable()
export class MonitorsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(MonitorsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly runner: MonitorRunnerService,
    private readonly scheduler: MonitorSchedulerService,
    private readonly crypto: CryptoService,
    private readonly jobs: JobPingService,
    private readonly config: ConfigService,
    private readonly alerting: AlertingService,
    private readonly points: MonitorPointsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Scheduling is disabled in tests; the reconcile is exercised directly via reconcileServerDiskMonitors.
    if (process.env.NODE_ENV === "test") return;
    await this.reconcileServerDiskMonitors().catch((e) =>
      this.logger.warn(`disk monitor backfill skipped: ${e instanceof Error ? e.message : e}`),
    );
    await this.reconcileAppMonitorTargets().catch((e) =>
      this.logger.warn(`app monitor health path backfill skipped: ${e instanceof Error ? e.message : e}`),
    );
  }

  /**
   * Ensure every server has its auto disk monitor. insertServer adds one on create, but the turnkey
   * "This machine" local server is provisioned on a different path (AuthService.provisionLocalServer) that
   * didn't, so a single-box install had no disk alarm. This backfills any server missing one at boot.
   * Idempotent (createForServer skips a server that already has one) and best-effort per server. Whether the
   * monitor scheduler's own bootstrap runs before or after this, the new monitor still gets scheduled —
   * either by createForServer's schedule() (queue ready) or by the scheduler's enabled-monitor sweep.
   */
  async reconcileServerDiskMonitors(): Promise<number> {
    const servers = await this.prisma.server.findMany({ select: { id: true, name: true, teamId: true } });
    const existing = await this.prisma.monitor.findMany({ where: { auto: true, metric: "DISK" }, select: { serverId: true } });
    const have = new Set(existing.map((m) => m.serverId));
    let created = 0;
    for (const s of servers) {
      if (have.has(s.id)) continue;
      try {
        await this.createForServer(s);
        created++;
      } catch (e) {
        this.logger.warn(`disk monitor backfill failed for server ${s.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (created) this.logger.log(`backfilled ${created} default disk monitor(s)`);
    return created;
  }

  /** A monitor may only reference a server and notification channels that belong to its OWN team.
   *  Without this guard, create/update would accept a foreign serverId (leaking another team's
   *  host metrics into this monitor and its alerts) or a foreign channelId (spamming another team's
   *  channel) supplied by raw id, since the caller only proves write access to its own team. */
  private async assertTeamOwnsTargets(
    teamId: string,
    serverId: string | null | undefined,
    channelIds: string[] | undefined,
  ): Promise<void> {
    if (serverId) {
      const srv = await this.prisma.server.findFirst({ where: { id: serverId, teamId }, select: { id: true } });
      if (!srv) throw new ForbiddenException("server does not belong to this team");
    }
    const ids = channelIds ? [...new Set(channelIds)] : [];
    if (ids.length) {
      const owned = await this.prisma.notificationChannel.findMany({ where: { id: { in: ids }, teamId }, select: { id: true } });
      if (owned.length !== ids.length) throw new ForbiddenException("notification channel does not belong to this team");
    }
  }

  /** Servers belong to the team as a whole. Who is limited to some of its projects does not see them, and chooses none. */
  private async assertSeesServers(userId: string, teamId: string): Promise<void> {
    if (isScoped(await this.access.membershipAccess(userId, teamId))) throw new ForbiddenException("your access is limited to some projects, so you cannot choose the servers of the team");
  }

  async create(userId: string, dto: CreateMonitorInput): Promise<MonitorView> {
    await this.access.requirePermission(userId, dto.teamId, 'monitors');
    const options = this.optionColumns(dto);
    const probeServerIds = dto.probeServerIds ?? [];
    if (probeServerIds.length) await this.assertSeesServers(userId, dto.teamId);
    await this.points.assertPossible(dto.teamId, { type: dto.type === "HEARTBEAT" ? MonitorType.METRIC : dto.type, target: dto.target ?? "", method: dto.method ?? null, httpOptionsEnc: options.httpOptionsEnc ?? null }, probeServerIds);
    if (dto.type === "HEARTBEAT") return this.createJob(userId, dto);
    await this.assertTeamOwnsTargets(dto.teamId, dto.serverId, channelsOf(dto));
    assertWarning(dto.metric, dto.warnPct, dto.thresholdPct);
    const m = await this.prisma.monitor.create({
      data: {
        name: dto.name,
        type: dto.type as MonitorType,
        target: dto.target ?? dto.metric ?? "",
        serverId: dto.serverId ?? null,
        metric: dto.metric ?? null,
        thresholdPct: dto.thresholdPct ?? null,
        warnPct: dto.warnPct ?? null,
        thresholdValue: dto.thresholdValue ?? null,
        teamId: dto.teamId,
        intervalSec: dto.intervalSec ?? 30,
        retries: dto.retries ?? 1,
        recoveryChecks: dto.recoveryChecks ?? 2,
        timeoutMs: dto.timeoutMs ?? 10000,
        resendEvery: dto.resendEvery ?? 0,
        enabled: dto.enabled ?? true,
        ...options,
      },
    });
    if (dto.channelIds?.length) {
      await this.prisma.monitorChannel.createMany({
        data: dto.channelIds.map((channelId) => ({ monitorId: m.id, channelId })),
        skipDuplicates: true,
      });
    }
    if (dto.escalation?.length) await this.alerting.setSteps(m.id, dto.escalation);
    if (probeServerIds.length) await this.points.set(m.id, probeServerIds);
    // A monitor created paused (e.g. a paused Uptime Kuma monitor) must not get a repeatable job. An enabled one exists only with its
    // job: when the job cannot be scheduled the row is removed again and the error surfaces (K07), so a retry (or the same import
    // applied again) creates and schedules it, instead of finding an "existing" monitor that never runs until the next restart.
    if (m.enabled) {
      try {
        await this.scheduler.schedule(m.id, m.intervalSec);
      } catch (e) {
        await this.prisma.monitor.delete({ where: { id: m.id } }).catch(() => undefined);
        throw e;
      }
    }
    await this.audit.log({ actor: userId, action: "monitor.create", target: m.id });
    return { ...this.view(m, Role.OWNER, true), escalation: dto.escalation ?? [], points: probeServerIds.length ? ((await this.points.views([m.id])).get(m.id) ?? []) : [] };
  }

  /**
   * A monitor that waits for a scheduled job. The previous version of the hub reads its row as a metric monitor of no server: `retries`
   * keeps that version from ever calling it down, since it cannot take pings.
   */
  private async createJob(userId: string, dto: CreateMonitorInput): Promise<MonitorView> {
    await this.assertTeamOwnsTargets(dto.teamId, undefined, channelsOf(dto));
    const { tokenHash, tokenEnc } = this.jobs.mint();
    const m = await this.prisma.monitor.create({
      data: {
        name: dto.name,
        type: MonitorType.METRIC,
        metric: JOB_PING_METRIC,
        target: "",
        teamId: dto.teamId,
        intervalSec: 60,
        retries: 2_000_000_000,
        enabled: dto.enabled ?? true,
        channels: { create: [...new Set(dto.channelIds ?? [])].map((channelId) => ({ channelId })) },
        jobPing: {
          create: { tokenHash, tokenEnc, everySec: dto.everySec ?? null, cron: dto.cron ?? null, timezone: dto.cron ? (dto.timezone ?? "UTC") : null, graceSec: dto.graceSec ?? DEFAULT_GRACE_SEC },
        },
      },
      include: { jobPing: true },
    });
    if (dto.escalation?.length) await this.alerting.setSteps(m.id, dto.escalation);
    await this.audit.log({ actor: userId, action: "monitor.create", target: m.id });
    return { ...this.view(m, Role.OWNER, true, dto.channelIds), escalation: dto.escalation ?? [] };
  }

  /** The address the job pings. It is a password for the job's state, so only who may change the monitor sees it. */
  async pingUrl(userId: string, id: string): Promise<{ url: string }> {
    const job = await this.writableJob(userId, id);
    return { url: this.urlOf(this.crypto.decrypt(job.tokenEnc)) };
  }

  /** A new address; the old one stops working at once. */
  async replacePingUrl(userId: string, id: string): Promise<{ url: string }> {
    await this.writableJob(userId, id);
    const { token, tokenHash, tokenEnc } = this.jobs.mint();
    await this.prisma.jobPing.update({ where: { monitorId: id }, data: { tokenHash, tokenEnc } });
    await this.audit.log({ actor: userId, action: "monitor.ping_url.replace", target: id });
    return { url: this.urlOf(token) };
  }

  private urlOf(token: string): string {
    const base = this.config.get<string>("HUB_PUBLIC_URL") || this.config.get<string>("WEB_PUBLIC_URL") || "http://localhost:3000";
    return `${base.replace(/\/+$/, "")}/webhooks/heartbeat/${token}`;
  }

  private async writableJob(userId: string, id: string): Promise<JobPing> {
    const m = await this.require(userId, id);
    await this.access.requirePermission(userId, m.teamId, "monitors");
    if (!m.jobPing) throw new BadRequestException("this monitor does not wait for pings");
    return m.jobPing;
  }

  /** The columns for the check options in a create/update body. Request headers, basic auth and the body are
   *  packed into one encrypted blob (they carry credentials). On update, the provided fields are merged over the
   *  stored blob (`existingEnc`), so editing one of them never wipes the others; send `{}` / `""` to clear one. */
  private optionColumns(dto: {
    method?: string;
    keyword?: string;
    keywordInvert?: boolean;
    acceptedStatus?: string[];
    headers?: Record<string, string>;
    basicAuth?: { user: string; pass: string };
    body?: string;
    ignoreTls?: boolean;
    maxRedirects?: number;
    upsideDown?: boolean;
    dnsRecordType?: string;
    dnsServer?: string;
    dnsExpect?: string;
  }, existingEnc?: string | null) {
    const hasRequest = dto.headers !== undefined || dto.basicAuth !== undefined || dto.body !== undefined;
    let request: string | undefined;
    if (hasRequest) {
      let prev: { headers?: Record<string, string>; basicAuth?: { user: string; pass: string }; body?: string } = {};
      if (existingEnc) {
        try {
          prev = JSON.parse(this.crypto.decrypt(existingEnc));
        } catch {
          prev = {};
        }
      }
      request = JSON.stringify({
        headers: dto.headers ?? prev.headers,
        basicAuth: dto.basicAuth ?? prev.basicAuth,
        body: dto.body ?? prev.body,
      });
    }
    // everything cleared again: a monitor without options, not one with empty ones
    const left = request === undefined ? null : (JSON.parse(request) as { headers?: object; basicAuth?: { user: string; pass: string }; body?: string });
    const none = !!left && !Object.keys(left.headers ?? {}).length && !left.basicAuth?.user && !left.basicAuth?.pass && !left.body;
    return {
      method: dto.method,
      keyword: dto.keyword,
      keywordInvert: dto.keywordInvert,
      acceptedStatus: dto.acceptedStatus,
      httpOptionsEnc: request === undefined ? undefined : none ? null : this.crypto.encrypt(request),
      ignoreTls: dto.ignoreTls,
      maxRedirects: dto.maxRedirects,
      upsideDown: dto.upsideDown,
      dnsRecordType: dto.dnsRecordType,
      dnsServer: dto.dnsServer,
      dnsExpect: dto.dnsExpect,
    };
  }

  async list(userId: string, q?: string): Promise<MonitorView[]> {
    const access = await this.access.accessByTeam(userId);
    const perms = await this.access.permissionsByTeam(userId);
    const ids = [...access.keys()];
    if (!ids.length) return [];
    const rows = await this.prisma.monitor.findMany({
      where: { teamId: { in: ids } },
      orderBy: { createdAt: "desc" },
      include: { jobPing: true, channels: { select: { channelId: true } }, escalations: ESCALATION },
    });
    // Per-resource scoping: a monitor's project is its app's project. A restricted member only sees
    // monitors for apps in their granted projects; standalone monitors (no app) are hidden from them.
    const projectByApp = await this.projectIdsForApps(rows.map((m) => m.appId));
    const seen = rows.filter((m) => canAccessResource(access.get(m.teamId), m.appId ?? m.id, m.appId ? projectByApp.get(m.appId) ?? null : null));
    const alerts = await this.alertViews(seen);
    const views = seen.map((m) => ({ ...this.view(m, access.get(m.teamId)!.role, perms.get(m.teamId)?.has('monitors') ?? false, m.channels.map((c) => c.channelId), !!access.get(m.teamId)!.teamRole?.portal), ...alerts(m, !!access.get(m.teamId)!.teamRole?.portal, isScoped(access.get(m.teamId))) }));
    return filterByQuery(views, q, (m) => [m.name, m.type]);
  }

  /** Owning project id per app id, for monitor scoping (batched, no N+1). */
  private async projectIdsForApps(appIds: (string | null)[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(appIds.filter(Boolean))] as string[];
    if (!ids.length) return new Map();
    const apps = await this.prisma.application.findMany({ where: { id: { in: ids } }, select: { id: true, environmentId: true } });
    const ctxByEnv = await loadProjectCtxMany(this.prisma, apps.map((a) => a.environmentId));
    return new Map(apps.map((a) => [a.id, ctxByEnv.get(a.environmentId)?.projectId ?? null]));
  }

  private async monitorProjectId(appId: string | null): Promise<string | null> {
    if (!appId) return null;
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { environmentId: true } });
    return app ? (await loadProjectCtx(this.prisma, app.environmentId)).projectId : null;
  }

  async get(userId: string, id: string): Promise<MonitorView> {
    const m = await this.require(userId, id);
    const role = (await this.access.teamRole(userId, m.teamId))!;
    const perms = await this.access.permissionsByTeam(userId);
    const canWrite = perms.get(m.teamId)?.has('monitors') ?? false;
    const channels = await this.prisma.monitorChannel.findMany({
      where: { monitorId: id },
      select: { channelId: true },
    });
    const portal = await this.access.isPortalMember(userId, m.teamId);
    return { ...this.view(m, role, canWrite, channels.map((c) => c.channelId), portal), ...(await this.alertsOf(userId, m, portal)) };
  }

  /** Take an outage: no reminder and no escalation until it is over. */
  async acknowledge(userId: string, id: string): Promise<MonitorView> {
    const m = await this.require(userId, id);
    await this.access.requirePermission(userId, m.teamId, "monitors");
    await this.alerting.acknowledge(userId, m);
    return this.get(userId, id);
  }

  async unacknowledge(userId: string, id: string): Promise<MonitorView> {
    const m = await this.require(userId, id);
    await this.access.requirePermission(userId, m.teamId, "monitors");
    await this.alerting.release(userId, id);
    return this.get(userId, id);
  }

  /** What a monitor's view says about its alerts. A customer sees that it is down and since when, not who works on it. */
  private async alertViews(rows: (Monitor & { escalations: { channelId: string; afterMin: number }[] })[]) {
    const [outages, silences, points] = await Promise.all([this.alerting.views(rows.filter((m) => m.status === "DOWN").map((m) => m.id)), this.alerting.silences(rows), this.points.views(rows.map((m) => m.id))]);
    return (m: { id: string; escalations: { channelId: string; afterMin: number }[] }, portal: boolean, limited: boolean): Pick<MonitorView, "escalation" | "outage" | "silence" | "points"> => {
      const outage = outages.get(m.id) ?? null;
      const silence = silences.get(m.id) ?? null;
      return { escalation: portal ? [] : m.escalations, outage: outage && portal ? { ...outage, acknowledgedBy: null, escalated: 0 } : outage, silence: silence && (portal || limited) ? { until: silence.until, title: "" } : silence, points: portal || limited ? null : (points.get(m.id) ?? []) }; // the title and the servers' names may speak of what they cannot see
    };
  }

  private async alertsOf(userId: string, m: Monitor, portal = false) {
    const row = { ...m, escalations: await this.prisma.monitorEscalation.findMany({ where: { monitorId: m.id }, ...ESCALATION }) };
    const views = await this.alertViews([row]);
    const view = views(row, portal, false);
    return (view.silence?.title || view.points) && isScoped(await this.access.membershipAccess(userId, m.teamId)) ? views(row, portal, true) : view;
  }

  /** Edit an existing monitor; re-schedules when the cadence/enabled changes. */
  async update(userId: string, id: string, dto: UpdateMonitorInput): Promise<MonitorView> {
    const m = await this.require(userId, id);
    await this.access.requirePermission(userId, m.teamId, 'monitors');
    await this.assertTeamOwnsTargets(m.teamId, undefined, channelsOf(dto));
    if (m.jobPing) return this.updateJob(userId, m, m.jobPing, dto);
    if (dto.everySec !== undefined || dto.cron !== undefined || dto.graceSec !== undefined || dto.timezone !== undefined) {
      throw new BadRequestException("only a monitor that waits for pings has a schedule");
    }
    // The limit is the one that fits the monitor's own metric; anything else is a mistake worth saying out loud.
    if (dto.thresholdPct !== undefined || dto.thresholdValue !== undefined) {
      if (m.type !== "METRIC") throw new BadRequestException("only metric monitors have a limit");
      if (dto.thresholdPct !== undefined && !isPctMetric(m.metric)) throw new BadRequestException("this metric uses thresholdValue");
      if (dto.thresholdValue !== undefined && isPctMetric(m.metric)) throw new BadRequestException("this metric uses thresholdPct");
    }
    const thresholdPct = dto.thresholdPct ?? m.thresholdPct;
    assertWarning(m.metric, dto.warnPct, thresholdPct);
    // a limit moved to or below the warning by someone who did not speak of the warning leaves no room for it
    const kept = m.warnPct != null && thresholdPct != null && m.warnPct >= thresholdPct ? null : m.warnPct;
    const warnPct = dto.warnPct === undefined ? kept : dto.warnPct;
    // A new level starts over: a disk that is already past it is said at the next check.
    const warnAgain = (warnPct ?? null) !== (m.warnPct ?? null);
    if (dto.target !== undefined) {
      if (m.type === "METRIC") throw new BadRequestException("a metric monitor has no address; it watches its server");
      if (m.auto && m.appId) {
        throw new BadRequestException("this monitor follows its app's domain and HTTP health check path; change the app's health check instead");
      }
    }

    const options = this.optionColumns(dto, m.httpOptionsEnc);
    // what the servers may look at is asked again whenever it changes, not only when they are chosen
    const asksAgain = (dto.target !== undefined && dto.target !== m.target) || (dto.method !== undefined && dto.method !== (m.method ?? "GET")) || !!options.httpOptionsEnc;
    if (dto.probeServerIds !== undefined) await this.assertSeesServers(userId, m.teamId);
    const probeServerIds = dto.probeServerIds ?? (asksAgain ? await this.points.chosen(id) : []);
    await this.points.assertPossible(m.teamId, { type: m.type, target: dto.target ?? m.target, method: dto.method ?? m.method, httpOptionsEnc: options.httpOptionsEnc === undefined ? m.httpOptionsEnc : options.httpOptionsEnc }, probeServerIds);

    const updated = await this.prisma.monitor.update({
      where: { id },
      data: {
        name: dto.name ?? undefined,
        target: dto.target ?? undefined,
        intervalSec: dto.intervalSec ?? undefined,
        retries: dto.retries ?? undefined,
        recoveryChecks: dto.recoveryChecks ?? undefined,
        timeoutMs: dto.timeoutMs ?? undefined,
        resendEvery: dto.resendEvery ?? undefined,
        thresholdPct: dto.thresholdPct ?? undefined,
        warnPct,
        ...(warnAgain ? { warnedAt: null } : {}),
        thresholdValue: dto.thresholdValue ?? undefined,
        enabled: dto.enabled ?? undefined,
        ...options,
      },
    });
    if (dto.channelIds !== undefined) {
      await this.prisma.monitorChannel.deleteMany({ where: { monitorId: id } });
      if (dto.channelIds.length) {
        await this.prisma.monitorChannel.createMany({
          data: dto.channelIds.map((channelId) => ({ monitorId: id, channelId })),
          skipDuplicates: true,
        });
      }
    }
    if (dto.escalation !== undefined) await this.alerting.setSteps(id, dto.escalation);
    if (dto.probeServerIds !== undefined) await this.points.set(id, dto.probeServerIds);
    // Cadence/enabled affect the BullMQ repeatable job → re-schedule.
    if (dto.intervalSec !== undefined || dto.enabled !== undefined) {
      await this.scheduler.unschedule(id);
      if (updated.enabled) await this.scheduler.schedule(id, updated.intervalSec);
    }
    await this.audit.log({ actor: userId, action: "monitor.update", target: id });
    const role = (await this.access.teamRole(userId, m.teamId))!;
    return { ...this.view(updated, role, true, dto.channelIds), ...(await this.alertsOf(userId, updated)) };
  }

  /** Edit a job monitor. A new schedule, like a pause that ended, starts a new window from now: the old one was never announced to the job. */
  private async updateJob(userId: string, m: Monitor, job: JobPing, dto: UpdateMonitorInput): Promise<MonitorView> {
    await this.points.assertPossible(m.teamId, m, dto.probeServerIds ?? []);
    if (dto.everySec !== undefined && dto.cron !== undefined) throw new BadRequestException("use everySec or cron, not both");
    const byCron = dto.cron !== undefined || (dto.everySec === undefined && job.cron !== null);
    const next = {
      everySec: byCron ? null : (dto.everySec ?? job.everySec),
      cron: byCron ? (dto.cron ?? job.cron) : null,
      timezone: byCron ? (dto.timezone ?? job.timezone ?? "UTC") : null,
      graceSec: dto.graceSec ?? job.graceSec,
    };
    const moved = next.everySec !== job.everySec || next.cron !== job.cron || next.timezone !== job.timezone;
    const resumed = dto.enabled === true && !m.enabled;
    const now = new Date();
    const updated = await this.prisma.monitor.update({
      where: { id: m.id },
      data: {
        name: dto.name ?? undefined,
        enabled: dto.enabled ?? undefined,
        ...(dto.channelIds === undefined ? {} : { channels: { deleteMany: {}, create: [...new Set(dto.channelIds)].map((channelId) => ({ channelId })) } }),
        jobPing: { update: { ...next, ...((moved || resumed) && job.nextExpectedAt ? { nextExpectedAt: nextExpected(next, now), watchedAt: now } : {}) } },
      },
      include: { jobPing: true },
    });
    if (dto.escalation !== undefined) await this.alerting.setSteps(m.id, dto.escalation);
    await this.audit.log({ actor: userId, action: "monitor.update", target: m.id });
    const role = (await this.access.teamRole(userId, m.teamId))!;
    return { ...this.view(updated, role, true, dto.channelIds), ...(await this.alertsOf(userId, updated)) };
  }

  /**
   * Set the same notification channels on many monitors (fleet alert op). Each
   * monitor is gated by role and by the member's own scope; channels are team-scoped, so a monitor only receives
   * the picked channels that belong to ITS team. A writable monitor with no
   * matching-team channel is SKIPPED (its existing channels are left intact).
   */
  async setChannelsBulk(
    userId: string,
    monitorIds: string[],
    channelIds: string[],
  ): Promise<{ applied: string[]; skipped: string[] }> {
    const monitors = await this.prisma.monitor.findMany({
      where: { id: { in: monitorIds } },
      select: { id: true, teamId: true, appId: true },
    });
    const channels = await this.prisma.notificationChannel.findMany({
      where: { id: { in: channelIds } },
      select: { id: true, teamId: true },
    });
    const permsByTeam = await this.access.permissionsByTeam(userId);
    const access = await this.access.accessByTeam(userId);
    const projectByApp = await this.projectIdsForApps(monitors.map((m) => m.appId));
    const reachable = monitors.filter((m) => canAccessResource(access.get(m.teamId), m.appId ?? m.id, m.appId ? projectByApp.get(m.appId) ?? null : null));
    const plan = planTargets(monitorIds, reachable, permsByTeam, "monitors");

    const applied: string[] = [];
    const skipped: string[] = [];
    for (const target of plan) {
      const mon = monitors.find((x) => x.id === target.serverId);
      const matching = mon ? channels.filter((c) => c.teamId === mon.teamId).map((c) => c.id) : [];
      if (!target.run || matching.length === 0) {
        skipped.push(target.serverId);
        continue;
      }
      await this.prisma.$transaction([
        this.prisma.monitorChannel.deleteMany({ where: { monitorId: target.serverId } }),
        this.prisma.monitorChannel.createMany({
          data: matching.map((channelId) => ({ monitorId: target.serverId, channelId })),
          skipDuplicates: true,
        }),
      ]);
      applied.push(target.serverId);
    }
    if (applied.length > 0) {
      await this.audit.log({
        actor: userId,
        action: "monitor.channels.bulk",
        target: applied.join(","),
        meta: { count: applied.length },
      });
    }
    return { applied, skipped };
  }

  /** Auto-create an uptime monitor for an app's domain (system; no RBAC). It asks the app's HTTP health path when there is one. */
  async createForApp(app: AppMonitorFacts): Promise<void> {
    if (!app.domain || app.isPreview) return;
    const { target, acceptedStatus } = appMonitorTarget(app);
    const m = await this.prisma.monitor.create({
      data: {
        name: app.name,
        type: MonitorType.HTTP,
        target,
        acceptedStatus,
        teamId: app.teamId,
        appId: app.id,
        auto: true,
      },
    });
    await this.audit.log({ actor: "system", action: "monitor.auto.create", target: m.id });
    await this.scheduler.schedule(m.id, m.intervalSec);
  }

  /**
   * Keep an app's auto monitor in step with the app (system; no RBAC): created when the app gained a domain, removed when it lost it,
   * and otherwise only its address changed IN PLACE, so the owner's channels, cadence and settings on it stay.
   */
  async syncForApp(app: AppMonitorFacts): Promise<void> {
    if (!app.domain || app.isPreview) return this.removeForApp(app.id);
    const rows = await this.prisma.monitor.findMany({
      where: { appId: app.id, auto: true, type: MonitorType.HTTP },
      select: { id: true, target: true, acceptedStatus: true },
    });
    if (rows.length === 0) return this.createForApp(app);
    for (const row of rows) {
      const data = appMonitorChange(row, app);
      if (data) await this.prisma.monitor.update({ where: { id: row.id }, data });
    }
  }

  /**
   * At boot: point the auto monitors made before they followed the health path (they all ask the site root) at it. Only the address
   * and the 2xx/3xx rule that goes with it change; best-effort. Returns how many changed.
   */
  async reconcileAppMonitorTargets(): Promise<number> {
    const rows = await this.prisma.monitor.findMany({
      where: { auto: true, type: MonitorType.HTTP, appId: { not: null } },
      select: { id: true, appId: true, target: true, acceptedStatus: true },
    });
    if (rows.length === 0) return 0;
    const apps = await this.prisma.application.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.appId!))] } },
      select: {
        id: true,
        domain: true,
        https: true,
        isPreview: true,
        healthCheckType: true,
        healthCheckPath: true,
        healthExpectedStatus: true,
        basicAuthUsers: true,
        forwardAuth: true,
        ipAllowlist: true,
      },
    });
    const byId = new Map(apps.map((a) => [a.id, a]));
    let changed = 0;
    for (const row of rows) {
      const app = byId.get(row.appId!);
      if (!app?.domain || app.isPreview) continue;
      const data = appMonitorChange(row, app);
      if (!data) continue;
      try {
        await this.prisma.monitor.update({ where: { id: row.id }, data });
        changed++;
      } catch (e) {
        this.logger.warn(`auto monitor ${row.id} not moved to the health path: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (changed) this.logger.log(`pointed ${changed} app monitor(s) at their health path`);
    return changed;
  }

  /**
   * After an app moved: its own (non-auto) monitors that name the old server's address are pointed at the new one. System call (no RBAC):
   * the app move already authorised the move. Returns how many monitors changed. The auto monitor follows the app's domain instead.
   */
  async repointForApp(appId: string, fromAddresses: string[], toAddress: string): Promise<number> {
    if (!toAddress || fromAddresses.length === 0) return 0;
    const mons = await this.prisma.monitor.findMany({ where: { appId, auto: false }, select: { id: true, type: true, target: true } });
    let n = 0;
    for (const m of mons) {
      const next = repointTarget(m.type, m.target, fromAddresses, toAddress);
      if (next === null || next === m.target) continue;
      await this.prisma.monitor.update({ where: { id: m.id }, data: { target: next } });
      n++;
    }
    if (n > 0) await this.audit.log({ actor: "system", action: "monitor.repoint", target: appId, meta: { count: n } });
    return n;
  }

  /** Remove the auto monitor(s) for an app (system; called on app delete). */
  async removeForApp(appId: string): Promise<void> {
    const autos = await this.prisma.monitor.findMany({
      where: { appId, auto: true },
      select: { id: true },
    });
    for (const a of autos) await this.scheduler.unschedule(a.id);
    if (autos.length) {
      await this.prisma.monitor.deleteMany({ where: { appId, auto: true } });
      await this.audit.log({ actor: "system", action: "monitor.auto.remove", target: appId });
    }
  }

  /** Auto-create a default disk-usage monitor for a newly created server (system; no RBAC — the caller
   *  already checked servers:manage). Idempotent: skips if an auto disk monitor already exists. The METRIC
   *  check reads "no metrics yet" as UP (checkers.metricCheckResult), so a PENDING server whose agent is
   *  not reporting yet never false-alarms. */
  async createForServer(server: { id: string; name: string; teamId: string }): Promise<void> {
    const existing = await this.prisma.monitor.findFirst({
      where: { serverId: server.id, auto: true, metric: "DISK" },
      select: { id: true },
    });
    if (existing) return;
    const m = await this.prisma.monitor.create({
      data: {
        name: server.name,
        type: MonitorType.METRIC,
        target: "DISK", // a label for METRIC monitors
        serverId: server.id,
        metric: "DISK",
        thresholdPct: DEFAULT_DISK_THRESHOLD_PCT,
        warnPct: DEFAULT_DISK_WARN_PCT,
        teamId: server.teamId,
        auto: true,
      },
    });
    await this.audit.log({ actor: "system", action: "monitor.auto.create", target: m.id });
    await this.scheduler.schedule(m.id, m.intervalSec);
  }

  /** Remove every monitor scoped to a server (system; called on server delete). A server-scoped METRIC
   *  monitor is meaningless once the server is gone — this unschedules each so no timer leaks, then deletes
   *  them (there is no FK cascade on Monitor.serverId, so this cleanup must be explicit). */
  async removeForServer(serverId: string): Promise<void> {
    const monitors = await this.prisma.monitor.findMany({
      where: { serverId },
      select: { id: true },
    });
    for (const m of monitors) await this.scheduler.unschedule(m.id);
    if (monitors.length) {
      await this.prisma.monitor.deleteMany({ where: { serverId } });
      await this.audit.log({ actor: "system", action: "monitor.auto.remove", target: serverId });
    }
  }

  async remove(userId: string, id: string): Promise<void> {
    const m = await this.require(userId, id);
    await this.access.requirePermission(userId, m.teamId, 'monitors');
    await this.scheduler.unschedule(id);
    await this.prisma.monitor.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "monitor.delete", target: id });
  }

  /** `scopes`: those of the caller's token, `*` in a session. */
  async heartbeats(userId: string, id: string, limit: number, scopes: readonly string[]) {
    const mon = await this.require(userId, id);
    // A customer-portal (Client) account sees states and timings, never the checker's error text (it can carry hosts / IPs).
    const portal = await this.access.isPortalMember(userId, mon.teamId);
    const withText = !portal && (!isJobPing(mon) || (await this.readsJobOutput(userId, mon, scopes)));
    const rows = await this.prisma.heartbeat.findMany({
      where: { monitorId: id },
      orderBy: { ts: "desc" },
      take: Math.min(Math.max(limit, 1), 500),
    });
    return rows.reverse().map((h) => ({
      ts: h.ts.getTime(),
      status: h.status,
      ms: h.ms,
      msg: withText ? h.msg : null,
      cause: h.cause ?? null,
      important: h.important,
    }));
  }

  async uptime(userId: string, id: string) {
    await this.require(userId, id);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const total = await this.prisma.heartbeat.count({
      where: { monitorId: id, ts: { gte: since } },
    });
    const up = await this.prisma.heartbeat.count({
      where: { monitorId: id, ts: { gte: since }, status: MonitorStatus.UP },
    });
    return { percent: uptimePercent(up, total), total };
  }

  check(userId: string, id: string) {
    return this.require(userId, id).then(() => this.runner.runCheck(id, { manual: true }));
  }

  /** What a job printed is a log: for whoever sets up monitors or apps there, and for a token that reads logs. The others see when it ran and how it ended. */
  private async readsJobOutput(userId: string, m: Monitor, scopes: readonly string[]): Promise<boolean> {
    if (!scopeSatisfies(scopes, "read:logs")) return false;
    const perms = await this.access.membershipPermissions(userId, m.teamId, { resourceId: m.appId ?? m.id, resolveProjectId: () => this.monitorProjectId(m.appId) });
    return !!perms && (perms.has("monitors") || perms.has("apps:config"));
  }

  private async require(userId: string, id: string): Promise<Monitor & { jobPing?: JobPing | null }> {
    const m = await this.prisma.monitor.findUnique({ where: { id }, include: { jobPing: true } });
    if (!m) throw new NotFoundException("monitor not found");
    if (!(await this.access.teamRole(userId, m.teamId))) {
      throw new ForbiddenException("not a member of this team");
    }
    // Per-resource scoping: a restricted member only reaches monitors for apps they can access.
    await this.access.requireResourceAccess(userId, m.teamId, {
      resourceId: m.appId ?? m.id,
      resolveProjectId: () => this.monitorProjectId(m.appId),
    });
    return m;
  }

  private view(m: Monitor & { jobPing?: JobPing | null }, role: Role, canWrite: boolean, channelIds: string[] = [], portal = false): MonitorView {
    const j = m.jobPing ?? null;
    return {
      id: m.id,
      name: m.name,
      type: isJobPing(m) ? "HEARTBEAT" : m.type,
      // A customer-portal (Client) account never sees the raw target (internal URL / host / IP) or DNS server.
      target: portal ? "" : m.target,
      serverId: m.serverId,
      metric: isJobPing(m) ? null : m.metric,
      thresholdPct: m.thresholdPct,
      warnPct: m.warnPct ?? null,
      thresholdValue: m.thresholdValue,
      status: m.status,
      intervalSec: m.intervalSec,
      retries: j ? 0 : m.retries,
      recoveryChecks: j ? 1 : m.recoveryChecks,
      timeoutMs: m.timeoutMs,
      resendEvery: m.resendEvery,
      enabled: m.enabled,
      method: m.method ?? null,
      keyword: m.keyword ?? null,
      keywordInvert: m.keywordInvert ?? false,
      acceptedStatus: m.acceptedStatus ?? [],
      hasRequestOptions: !!m.httpOptionsEnc,
      ignoreTls: m.ignoreTls ?? false,
      maxRedirects: m.maxRedirects ?? 10,
      upsideDown: m.upsideDown ?? false,
      dnsRecordType: m.dnsRecordType ?? null,
      dnsServer: portal ? null : m.dnsServer ?? null,
      dnsExpect: m.dnsExpect ?? null,
      auto: m.auto,
      appId: m.appId,
      channelIds,
      teamId: m.teamId,
      role,
      canWrite,
      createdAt: m.createdAt,
      escalation: [],
      outage: null,
      silence: null,
      points: [],
      job: j && {
        everySec: j.everySec,
        cron: j.cron,
        timezone: j.timezone,
        graceSec: j.graceSec,
        lastPingAt: j.lastPingAt,
        nextExpectedAt: j.nextExpectedAt,
        state: jobState(m.status, j.nextExpectedAt, new Date()),
        failed: m.status === "DOWN" && j.lastFailed,
      },
    };
  }
}

/** What an app's auto monitor is derived from (an Application row carries all of it). */
export interface AppMonitorFacts {
  id: string;
  name: string;
  teamId: string;
  domain: string | null;
  https: boolean;
  isPreview: boolean;
  healthCheckType?: string | null;
  healthCheckPath?: string | null;
  healthExpectedStatus?: number | null;
  /** What puts a login or an address check in front of the app at the proxy (it answers 401/403 itself): basic auth users, a forward-auth URL, an IP allowlist (the Cloudflare lock is one). */
  basicAuthUsers?: unknown;
  forwardAuth?: string | null;
  ipAllowlist?: readonly string[] | null;
}

type AppMonitorSource = Pick<AppMonitorFacts, "domain" | "https" | "healthCheckType" | "healthCheckPath" | "healthExpectedStatus" | "basicAuthUsers" | "forwardAuth" | "ipAllowlist">;

/** Does the proxy gate the app (basic auth, forward auth, IP allowlist)? Its 401/403 then means "up, but not for an anonymous probe". */
function proxyGated(app: Pick<AppMonitorSource, "basicAuthUsers" | "forwardAuth" | "ipAllowlist">): boolean {
  return (Array.isArray(app.basicAuthUsers) && app.basicAuthUsers.length > 0) || !!app.forwardAuth?.trim() || (app.ipAllowlist?.length ?? 0) > 0;
}

/** A health path that is safe to append to the app's own origin: absolute, not protocol-relative, no space or control character. */
const PLAIN_PATH = /^\/(?!\/)[\x21-\x7e]*$/;

/**
 * Where the auto monitor of an app looks. With an HTTP health path (deploy-gate type auto or HTTP) it asks that path and wants a
 * 2xx/3xx there (or the app's expected status): a 404 on the health path is a broken app. Without one it asks the site root with
 * no status rule, where the checker counts any answer of the app below 500 as up (an API with no page at `/` answers 404). An app
 * behind basic auth, forward auth or an IP allowlist keeps that lenient rule on the health path too (its 401/403 is the proxy's answer).
 */
export function appMonitorTarget(app: AppMonitorSource): {
  target: string;
  acceptedStatus: string[];
} {
  const origin = `${app.https ? "https" : "http"}://${app.domain}`;
  const type = app.healthCheckType ?? null;
  const path = (app.healthCheckPath ?? "").trim();
  if ((type === null || type === "HTTP") && path !== "/" && PLAIN_PATH.test(path)) {
    const expected = app.healthExpectedStatus;
    // behind the proxy's own login or address check the health path answers 401/403 to the probe: no strict rule, so the checker keeps
    // counting any answer below 500 as up, as it did when the monitor asked the root
    if (proxyGated(app)) return { target: origin + path, acceptedStatus: [] };
    return { target: origin + path, acceptedStatus: expected && expected >= 100 && expected <= 599 ? [String(expected)] : ["200-399"] };
  }
  return { target: origin, acceptedStatus: [] };
}

/**
 * The columns to change on an existing auto monitor, or null when it already matches. The status rule is written only when Tugra
 * owns it: set where the monitor had none, and cleared again only when the health path goes away and the rule is the one Tugra set.
 * A rule the owner chose stays.
 */
function appMonitorChange(
  row: { target: string; acceptedStatus: string[] },
  app: AppMonitorSource,
): { target?: string; acceptedStatus?: string[] } | null {
  const want = appMonitorTarget(app);
  const sameTarget = row.target === want.target;
  const data: { target?: string; acceptedStatus?: string[] } = sameTarget ? {} : { target: want.target };
  const had = row.acceptedStatus ?? [];
  if (!sameTarget && want.acceptedStatus.length > 0 && had.length === 0) data.acceptedStatus = want.acceptedStatus;
  if (want.acceptedStatus.length === 0 && had.length > 0) {
    let fromPath = false;
    try {
      fromPath = new URL(row.target).pathname !== "/";
    } catch {
      fromPath = false;
    }
    const tugraRule = (had.length === 1 && had[0] === "200-399") || (had.length === 1 && /^\d{3}$/.test(had[0]) && had[0] === String(app.healthExpectedStatus ?? ""));
    if (fromPath && tugraRule) data.acceptedStatus = [];
  }
  return Object.keys(data).length > 0 ? data : null;
}
