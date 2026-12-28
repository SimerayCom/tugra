import { ConflictException, Injectable, Logger } from "@nestjs/common";
import type { Monitor, MonitorOutage, Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { NotificationsService } from "../../notifications/notifications.service";
import { MaintenanceService, type Silence, type SilenceTarget } from "../../maintenance/maintenance.service";
import { JOB_FAILED, JOB_MISSED, isJobPing } from "../job-ping";
import { dueSteps, sending, toldChannels } from "./steps";

type Tx = Pick<Prisma.TransactionClient, "monitorOutage" | "monitorEscalation">;

/** While a step is being sent no other look takes it; a hub that stopped in the middle leaves it for the next look after this. */
const LEASE_MS = 5 * 60_000;
/** A channel that could not be handed the alert is tried again after this. Maintenance is asked for again as often: it can be ended early. */
const RETRY_MS = 60_000;
const BATCH = 200;

export interface OutageView {
  startedAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  /** How many further channels were told because nobody acknowledged it. */
  escalated: number;
}

/**
 * What happens to an outage between its first alert and its recovery: it waits while maintenance is planned, somebody acknowledges it, or it is
 * told to further channels. The runner makes and removes the MonitorOutage row in the same transaction as the state change.
 */
@Injectable()
export class AlertingService {
  private readonly logger = new Logger(AlertingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly maintenance: MaintenanceService,
    private readonly audit: AuditService,
  ) {}

  silence(m: SilenceTarget, now?: Date): Promise<Silence | null> {
    return this.maintenance.ofMonitor(m, now);
  }

  silences(monitors: SilenceTarget[], now?: Date): Promise<Map<string, Silence>> {
    return this.maintenance.ofMonitors(monitors, now);
  }

  // ---- for the runner, inside its transaction --------------------------------------------------------------------

  outage(tx: Tx, monitorId: string): Promise<MonitorOutage | null> {
    return tx.monitorOutage.findUnique({ where: { monitorId } });
  }

  /** The monitor went down. `told`: channels that still think of an outage before this one, because the news of its end was held back. */
  async open(tx: Tx, monitorId: string, o: { announced: boolean; told?: string[] }, now = new Date()): Promise<void> {
    const steps = o.announced ? await tx.monitorEscalation.findMany({ where: { monitorId } }) : [];
    const data = { startedAt: now, announcedAt: o.announced ? now : null, ackedAt: null, ackedBy: null, told: o.told ?? [], nextAt: firstLook(steps, now) };
    await tx.monitorOutage.upsert({ where: { monitorId }, create: { monitorId, ...data }, update: data });
  }

  async close(tx: Tx, monitorId: string): Promise<void> {
    await tx.monitorOutage.deleteMany({ where: { monitorId } });
  }

  /** The alert that waited for the end of maintenance goes out now: the time to acknowledge it begins here. */
  async announced(monitorId: string, now = new Date()): Promise<void> {
    const steps = await this.prisma.monitorEscalation.findMany({ where: { monitorId } });
    await this.prisma.monitorOutage.updateMany({ where: { monitorId, announcedAt: null }, data: { announcedAt: now } });
    await this.prisma.monitorOutage.updateMany({ where: { monitorId, ackedAt: null }, data: { nextAt: firstLook(steps, now) } });
  }

  // ---- for people ------------------------------------------------------------------------------------------------

  /** Somebody takes the outage: reminders and escalation stop until it is over. */
  async acknowledge(userId: string, m: Pick<Monitor, "id" | "status">, now = new Date()): Promise<void> {
    if (m.status !== "DOWN") throw new ConflictException("this monitor is not down");
    const { count } = await this.prisma.monitorOutage.updateMany({ where: { monitorId: m.id, ackedAt: null }, data: { ackedAt: now, ackedBy: userId, nextAt: null } });
    if (!count) {
      // taken by somebody else a moment ago, or an outage from before there were rows for them
      const made = await this.prisma.monitorOutage.createMany({ data: [{ monitorId: m.id, announcedAt: now, ackedAt: now, ackedBy: userId }], skipDuplicates: true });
      if (!made.count) return;
    }
    await this.audit.log({ actor: userId, action: "monitor.acknowledge", target: m.id });
  }

  async release(userId: string, monitorId: string, now = new Date()): Promise<void> {
    const { count } = await this.prisma.monitorOutage.updateMany({ where: { monitorId, ackedAt: { not: null } }, data: { ackedAt: null, ackedBy: null, nextAt: now } });
    if (count) await this.audit.log({ actor: userId, action: "monitor.acknowledge.undo", target: monitorId });
  }

  /** Who is told later was changed: an outage that is going on follows the new list. */
  async setSteps(monitorId: string, steps: { channelId: string; afterMin: number }[], now = new Date()): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.monitorEscalation.deleteMany({ where: { monitorId } }),
      this.prisma.monitorEscalation.createMany({ data: steps.map((s) => ({ monitorId, channelId: s.channelId, afterMin: s.afterMin })) }),
      this.prisma.monitorOutage.updateMany({ where: { monitorId, ackedAt: null }, data: { nextAt: now } }),
    ]);
  }

  /** The outages of these monitors, with the name of whoever took them. */
  async views(monitorIds: string[]): Promise<Map<string, OutageView>> {
    if (!monitorIds.length) return new Map();
    const rows = await this.prisma.monitorOutage.findMany({ where: { monitorId: { in: monitorIds } } });
    const ids = [...new Set(rows.flatMap((r) => r.ackedBy ?? []))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } }) : [];
    const nameOf = new Map(users.map((u) => [u.id, u.email]));
    return new Map(rows.map((r) => [r.monitorId, { startedAt: r.startedAt, acknowledgedAt: r.ackedAt, acknowledgedBy: r.ackedBy ? (nameOf.get(r.ackedBy) ?? null) : null, escalated: toldChannels(r.told).length }]));
  }

  // ---- the clock -------------------------------------------------------------------------------------------------

  /** Tells the next channels of every outage nobody acknowledged in time. Returns how many alerts were handed over. */
  async escalate(now = new Date()): Promise<number> {
    const rows = await this.prisma.monitorOutage.findMany({
      where: { ackedAt: null, nextAt: { lte: now } },
      include: { monitor: { include: { escalations: true, jobPing: true } } },
      orderBy: { nextAt: "asc" },
      take: BATCH,
    });
    let sent = 0;
    for (const o of rows) {
      try {
        sent += await this.next(o, now);
      } catch (e) {
        this.logger.warn(`monitor ${o.monitorId}: next step not sent: ${e instanceof Error ? e.message : e}`);
      }
    }
    return sent;
  }

  private async next(o: MonitorOutage & { monitor: Monitor & { escalations: { channelId: string; afterMin: number }[]; jobPing: { lastFailed: boolean; lastPingAt: Date | null } | null } }, now: Date): Promise<number> {
    const m = o.monitor;
    // Every write here holds only while the row is as it was read: an acknowledgement, a recovery or another look in between wins.
    const mine = { monitorId: o.monitorId, ackedAt: null, nextAt: o.nextAt };
    const later = async (nextAt: Date | null): Promise<number> => {
      await this.prisma.monitorOutage.updateMany({ where: mine, data: { nextAt } });
      return 0;
    };
    if (m.status !== "DOWN") return later(null); // a row an older hub left behind
    if (!m.enabled) return later(new Date(now.getTime() + LEASE_MS)); // paused: nothing is sent, looked at again
    const silence = await this.silence(m, now);
    if (silence) return later(new Date(Math.min(silence.until.getTime(), now.getTime() + RETRY_MS)));
    const { due, nextAt } = dueSteps(m.escalations, o.told, o.announcedAt, now);
    if (!due.length) return later(nextAt);
    // They are noted as being told before they are: a recovery at this very moment then goes to them as well, and when this hub stops now the
    // next look tells them again.
    const lease = new Date(now.getTime() + LEASE_MS);
    const before = toldChannels(o.told).filter((c) => !due.includes(c));
    const during = [...before, ...due.map(sending)];
    const won = await this.prisma.monitorOutage.updateMany({ where: mine, data: { told: during, nextAt: lease } });
    if (!won.count) return 0;
    const failed = await this.notifications.fireForMonitorAccepted(m.id, this.context(o, now), { only: due, further: due }).catch(() => due);
    // Who was told is kept whatever happened to the row meanwhile (acknowledged, or its steps were changed); the next look only when nothing did.
    await this.prisma.monitorOutage.updateMany({ where: { monitorId: m.id, startedAt: o.startedAt, told: { equals: during } }, data: { told: [...before, ...due.filter((c) => !failed.includes(c))] } });
    await this.prisma.monitorOutage.updateMany({ where: { monitorId: m.id, ackedAt: null, nextAt: lease }, data: { nextAt: failed.length ? new Date(now.getTime() + RETRY_MS) : nextAt } });
    return due.length - failed.length;
  }

  private context(o: MonitorOutage & { monitor: Monitor & { jobPing: { lastFailed: boolean; lastPingAt: Date | null } | null } }, now: Date): Record<string, unknown> {
    const m = o.monitor;
    const job = isJobPing(m);
    return {
      status: "DOWN",
      monitorId: m.id,
      monitorName: m.name,
      target: job ? "" : m.target,
      monitorType: job ? "HEARTBEAT" : m.type,
      teamId: m.teamId,
      unacknowledgedMin: Math.max(1, Math.round((now.getTime() - (o.announcedAt ?? o.startedAt).getTime()) / 60_000)),
      ...(job ? { cause: m.jobPing?.lastFailed ? JOB_FAILED : JOB_MISSED, lastPingAt: m.jobPing?.lastPingAt?.toISOString() } : {}),
    };
  }
}

const firstLook = (steps: { afterMin: number }[], now: Date): Date | null => (steps.length ? new Date(now.getTime() + Math.min(...steps.map((s) => s.afterMin)) * 60_000) : null);
