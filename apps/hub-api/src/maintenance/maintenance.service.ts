import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { MaintenanceWindow } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService, isScoped } from "../common/team-access.service";
import type { CreateWindowInput, WindowView } from "./dto";
import { nextSpan, spanAt } from "./window";

/** Alerts wait until `until` because of the maintenance called `title`. */
export interface Silence {
  until: Date;
  title: string;
}
export interface SilenceTarget {
  id: string;
  teamId: string;
  serverId?: string | null;
  appId?: string | null;
}

const MAX_WINDOWS = 200;
/** A one-time window that is over stays in the list this long. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

/** Planned maintenance: who plans it, and whether an alert has to wait for its end. */
@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
  ) {}

  /** A member who may reach only some projects does not see it: a window names monitors and servers of the whole team. */
  async list(userId: string, teamId: string): Promise<WindowView[]> {
    const member = teamId ? await this.access.membershipAccess(userId, teamId) : null;
    if (!member) throw new NotFoundException("team not found");
    if (isScoped(member)) throw new ForbiddenException("your access is limited to some projects of this team");
    const now = new Date();
    const rows = await this.prisma.maintenanceWindow.findMany({ where: { teamId, OR: [{ endsAt: null }, { endsAt: { gt: new Date(now.getTime() - KEEP_MS) } }] }, orderBy: { startsAt: "desc" }, take: MAX_WINDOWS });
    const order = { active: 0, scheduled: 1, completed: 2 };
    return rows.map((w) => view(w, now)).sort((a, b) => order[a.state] - order[b.state] || (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0));
  }

  async create(userId: string, input: CreateWindowInput): Promise<WindowView> {
    await this.requireEditor(userId, input.teamId);
    const { teamId } = input;
    const monitorIds = input.everything ? [] : [...new Set(input.monitorIds)];
    const serverIds = input.everything ? [] : [...new Set(input.serverIds)];
    if (monitorIds.length && (await this.prisma.monitor.count({ where: { id: { in: monitorIds }, teamId } })) !== monitorIds.length) throw new BadRequestException("a chosen monitor does not belong to this team");
    if (serverIds.length && (await this.prisma.server.count({ where: { id: { in: serverIds }, teamId } })) !== serverIds.length) throw new BadRequestException("a chosen server does not belong to this team");
    const now = new Date();
    await this.prisma.maintenanceWindow.deleteMany({ where: { teamId, endsAt: { lt: new Date(now.getTime() - KEEP_MS) } } });
    if ((await this.prisma.maintenanceWindow.count({ where: { teamId } })) >= MAX_WINDOWS) throw new BadRequestException(`a team can plan ${MAX_WINDOWS} maintenance windows at most`);
    const times =
      input.repeat === "once"
        ? { startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt) }
        : // planned during its own hours it is on at once
          { startsAt: new Date(now.getTime() - input.durationMin * 60_000), endsAt: null, weekdays: [...new Set(input.weekdays)].sort(), startTime: input.startTime, durationMin: input.durationMin, timezone: input.timezone };
    if (input.repeat === "once" && new Date(input.endsAt) <= now) throw new BadRequestException("this maintenance is already over");
    const w = await this.prisma.maintenanceWindow.create({ data: { teamId, title: input.title, everything: input.everything, monitorIds, serverIds, createdBy: userId, ...times } });
    await this.audit.log({ actor: userId, action: "maintenance.create", target: teamId, meta: { id: w.id, repeat: input.repeat, everything: input.everything, monitors: monitorIds.length, servers: serverIds.length } });
    return view(w, now);
  }

  /** Also how a window that is on is ended early: what is still down is told at the next look, within a minute. */
  async remove(userId: string, id: string): Promise<void> {
    const w = await this.prisma.maintenanceWindow.findUnique({ where: { id }, select: { teamId: true } });
    if (!w || !(await this.access.membershipAccess(userId, w.teamId))) throw new NotFoundException("maintenance not found");
    await this.requireEditor(userId, w.teamId);
    await this.prisma.maintenanceWindow.deleteMany({ where: { id, teamId: w.teamId } });
    await this.audit.log({ actor: userId, action: "maintenance.delete", target: w.teamId, meta: { id } });
  }

  private async requireEditor(userId: string, teamId: string): Promise<void> {
    await this.access.requirePermission(userId, teamId, "monitors");
    if (isScoped(await this.access.membershipAccess(userId, teamId))) throw new ForbiddenException("your access is limited to some projects of this team");
  }

  /** Until when the alerts of this monitor wait, or null. When that cannot be found out they do not: an outage must not be hidden by a failure here. */
  async ofMonitor(m: SilenceTarget, now = new Date()): Promise<Silence | null> {
    return (await this.ofMonitors([m], now)).get(m.id) ?? null;
  }

  async ofMonitors(monitors: SilenceTarget[], now = new Date()): Promise<Map<string, Silence>> {
    const out = new Map<string, Silence>();
    if (!monitors.length) return out;
    const longest = (id: string, s: Silence) => {
      const had = out.get(id);
      if (!had || had.until < s.until) out.set(id, s);
    };
    try {
      const teamIds = [...new Set(monitors.map((m) => m.teamId))];
      const [active, notices] = await Promise.all([
        this.active(teamIds, now),
        // a notice on a status page that says it holds alerts back does so for the monitors of that page
        this.prisma.statusPageMonitor.findMany({
          where: { monitorId: { in: monitors.map((m) => m.id) }, page: { teamId: { in: teamIds }, maintenance: { some: { silence: true, startsAt: { lte: now }, endsAt: { gt: now } } } } },
          select: { monitorId: true, page: { select: { teamId: true, maintenance: { where: { silence: true, startsAt: { lte: now }, endsAt: { gt: now } }, orderBy: { endsAt: "desc" }, take: 1, select: { title: true, endsAt: true } } } } },
        }),
      ]);
      const teamOf = new Map(monitors.map((m) => [m.id, m.teamId]));
      for (const n of notices) for (const s of n.page.maintenance) if (teamOf.get(n.monitorId) === n.page.teamId) longest(n.monitorId, { until: s.endsAt, title: s.title });
      if (!active.length) return out;
      const appIds = active.some((a) => a.w.serverIds.length) ? [...new Set(monitors.flatMap((m) => m.appId ?? []))] : [];
      const apps = appIds.length ? await this.prisma.application.findMany({ where: { id: { in: appIds } }, select: { id: true, serverId: true } }) : [];
      const serverOfApp = new Map(apps.map((a) => [a.id, a.serverId]));
      for (const m of monitors) {
        const servers = [m.serverId, m.appId ? serverOfApp.get(m.appId) : null].filter((s): s is string => !!s);
        for (const { w, until } of active) {
          if (w.teamId === m.teamId && (w.everything || w.monitorIds.includes(m.id) || servers.some((s) => w.serverIds.includes(s)))) longest(m.id, { until, title: w.title });
        }
      }
    } catch (e) {
      this.logger.warn(`planned maintenance not read, alerts go out: ${e instanceof Error ? e.name : "error"}`);
    }
    return out;
  }

  /** The same for a server's offline alert. */
  async ofServer(s: { id: string; teamId: string }, now = new Date()): Promise<Silence | null> {
    try {
      const mine = (await this.active([s.teamId], now)).filter(({ w }) => w.everything || w.serverIds.includes(s.id)).sort((a, b) => b.until.getTime() - a.until.getTime());
      return mine[0] ? { until: mine[0].until, title: mine[0].w.title } : null;
    } catch (e) {
      this.logger.warn(`planned maintenance not read, alerts go out: ${e instanceof Error ? e.name : "error"}`);
      return null;
    }
  }

  private async active(teamIds: string[], now: Date): Promise<{ w: MaintenanceWindow; until: Date }[]> {
    const rows = await this.prisma.maintenanceWindow.findMany({ where: { teamId: { in: teamIds }, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] } });
    return rows.flatMap((w) => {
      const span = spanAt(w, now);
      return span ? [{ w, until: span.end }] : [];
    });
  }
}

function view(w: MaintenanceWindow, now: Date): WindowView {
  const on = spanAt(w, now);
  const next = on ?? nextSpan(w, now);
  return {
    id: w.id,
    title: w.title,
    everything: w.everything,
    monitorIds: w.monitorIds,
    serverIds: w.serverIds,
    repeat: w.weekdays.length ? "weekly" : "once",
    weekdays: w.weekdays,
    startTime: w.startTime,
    durationMin: w.durationMin,
    timezone: w.timezone,
    state: on ? "active" : next ? "scheduled" : "completed",
    startsAt: next?.start ?? (w.weekdays.length ? null : w.startsAt),
    endsAt: next?.end ?? (w.weekdays.length ? null : w.endsAt),
  };
}
