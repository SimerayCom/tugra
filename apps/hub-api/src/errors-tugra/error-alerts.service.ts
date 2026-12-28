import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { Reason } from "../errors/alerts/alerts";
import { RISING, risingOver } from "../errors/core/rising";
import { asDay, dayOf } from "../errors/ledger";
import { MaintenanceService, type SilenceTarget } from "../maintenance/maintenance.service";
import { dueSteps, sending, toldChannels } from "../monitors/alerting/steps";
import { clamp } from "../notifications/event";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { LEASE_MS, planOf, RETRY_MS, type Plan } from "./alert-plan";

const EVERY_MS = 60_000;
/** Counting how often errors happen reads more than the rest, and a rise is not a matter of minutes. */
const RISE_EVERY_MS = 5 * 60_000;
/** More of one kind from one source than this, and they come in one message. */
export const SINGLE = 5;
const BATCH = 2_000;
const TITLES = 5;
const DAY_MS = 86_400_000;

const WITH = {
  group: {
    select: {
      id: true, title: true, named: true, culprit: true, kind: true, service: true, status: true, firstAt: true, lastRelease: true,
      source: { select: { id: true, name: true, teamId: true, appId: true, enabled: true, alertOn: true, escalations: { select: { channelId: true, afterMin: true } }, app: { select: { name: true, teamId: true } } } },
    },
  },
} satisfies Prisma.ErrorAlertInclude;
type Row = Prisma.ErrorAlertGetPayload<{ include: typeof WITH }>;
type Told = Extract<Plan, { do: "news" | "further" | "end" }>;
interface Batch {
  rows: Row[];
  plan: Told;
}

/**
 * Tells people about errors with what this hub has for it: its channels and their rules, planned maintenance, further channels when nobody
 * takes one. What there is to tell was written together with the errors (errors/alerts/alerts.ts), so a restart loses nothing.
 */
@Injectable()
export class ErrorAlerts implements OnApplicationBootstrap {
  private readonly logger = new Logger(ErrorAlerts.name);
  private lookedAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ticks: TickSchedulerService,
    private readonly notifications: NotificationsService,
    private readonly maintenance: MaintenanceService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return; // specs call tick() themselves
    await this.ticks.register({ name: "error-alerts", every: EVERY_MS, run: () => this.tick() }).catch((e: Error) => this.logger.warn(`error alerts not started: ${e.message}`));
  }

  async tick(now = new Date()): Promise<void> {
    if (now.getTime() - this.lookedAt >= RISE_EVERY_MS) {
      this.lookedAt = now.getTime();
      await this.rise(now).catch((e: Error) => this.logger.warn(`rising errors not looked for: ${e.message}`));
    }
    await this.send(now);
  }

  // ---- errors that happen more often -----------------------------------------------------------------------------

  /** Notes open errors that happen much more often than before, today or yesterday: a service tells of a day only when it is over. */
  async rise(now = new Date()): Promise<number> {
    const today = asDay(dayOf(now.getTime())).getTime();
    const again = new Date(now.getTime() - RISING.days * DAY_MS);
    const busy = await this.prisma.errorDay.findMany({
      where: {
        day: { in: [new Date(today), new Date(today - DAY_MS)] },
        count: { gte: RISING.atLeast },
        group: {
          status: "open",
          firstAt: { lt: new Date(today - (RISING.knownFor - 1) * DAY_MS) },
          source: { enabled: true, alertOn: { has: "rising" satisfies Reason } },
          // not what is still to be announced or was taken; and once a week at most: by then the new number is the usual one
          OR: [{ alert: { is: null } }, { alert: { is: { announcedAt: { not: null }, ackedAt: null, closing: null, OR: [{ risenAt: null }, { risenAt: { lt: again } }] } } }],
        },
      },
      select: { groupId: true },
      distinct: ["groupId"],
      take: BATCH,
    });
    const rising = await this.usual(busy.map((b) => b.groupId), today);
    let noted = 0;
    for (const groupId of rising.keys()) {
      const news = { reason: "rising" satisfies Reason, startedAt: now, risenAt: now, nextAt: now };
      const { count } = await this.prisma.errorAlert.createMany({ data: [{ groupId, ...news }], skipDuplicates: true });
      noted += count;
      if (count) continue;
      const old = await this.prisma.errorAlert.findUnique({ where: { groupId } });
      if (!old) continue;
      // only as it was read: somebody may take it, or resolve it, at this moment
      const where = { groupId, announcedAt: old.announcedAt ?? { not: null }, ackedAt: null, closing: null, told: { equals: old.told } };
      noted += (await this.prisma.errorAlert.updateMany({ where, data: { ...news, announcedAt: null, told: [], heard: [...new Set([...old.heard, ...old.told])] } })).count;
    }
    return noted;
  }

  /** Of these groups the ones that rise: how many on the day, and the usual number. */
  private async usual(groupIds: string[], today: number): Promise<Map<string, { inADay: number; usual: number }>> {
    const out = new Map<string, { inADay: number; usual: number }>();
    if (!groupIds.length) return out;
    const groups = await this.prisma.errorGroup.findMany({
      where: { id: { in: groupIds } },
      select: { id: true, firstAt: true, days: { where: { day: { gte: new Date(today - (RISING.days + 1) * DAY_MS) } }, select: { day: true, count: true } } },
    });
    for (const g of groups) {
      const on = new Map(g.days.map((d) => [d.day.getTime(), d.count]));
      const known = asDay(dayOf(g.firstAt.getTime())).getTime();
      for (const day of [today, today - DAY_MS]) {
        const before = Array.from({ length: RISING.days }, (_, i) => day - (i + 1) * DAY_MS).filter((d) => d >= known);
        const usual = risingOver(on.get(day) ?? 0, before.map((d) => on.get(d) ?? 0));
        if (usual === null) continue;
        out.set(g.id, { inADay: on.get(day)!, usual });
        break;
      }
    }
    return out;
  }

  // ---- telling ---------------------------------------------------------------------------------------------------

  /** Sends what is due. Returns how many messages were handed over. */
  async send(now = new Date()): Promise<number> {
    const rows = await this.prisma.errorAlert.findMany({ where: { nextAt: { lte: now } }, include: WITH, orderBy: [{ startedAt: "asc" }, { groupId: "asc" }], take: BATCH });
    if (!rows.length) return 0;
    const sources = new Map(rows.map((r) => [r.group.source.id, target(r)]));
    const quiet = await this.maintenance.ofMonitors([...sources.values()], now);
    const batches = new Map<string, Batch>();
    const waiting = new Map<string, { nextAt: Date | null; rows: Row[] }>();
    const gone: Row[] = [];
    for (const r of rows) {
      const { source } = r.group;
      const plan = planOf(r, { status: r.group.status, ...source }, quiet.get(source.id) ?? null, now);
      if (plan.do === "drop") gone.push(r);
      else if (plan.do === "wait") {
        const key = String(plan.nextAt?.getTime());
        waiting.set(key, { nextAt: plan.nextAt, rows: [...(waiting.get(key)?.rows ?? []), r] });
      } else {
        // only what is the same for all of them can be one message, and one state afterwards
        const key = JSON.stringify([source.id, plan.do, ...(plan.do === "end" ? [plan.how, plan.to] : [r.reason, r.told, plan.do === "further" ? plan.to : null])]);
        const batch = batches.get(key);
        if (batch) batch.rows.push(r);
        else batches.set(key, { rows: [r], plan });
      }
    }
    // each write holds only while the row is as it was read
    for (const r of gone) await this.prisma.errorAlert.deleteMany({ where: asRead(r) });
    for (const w of waiting.values()) for (const r of w.rows) await this.prisma.errorAlert.updateMany({ where: asRead(r), data: { nextAt: w.nextAt } });
    let sent = 0;
    for (const { rows: all, plan } of batches.values()) {
      for (const part of all.length > SINGLE ? [all] : all.map((r) => [r])) {
        try {
          sent += await this.tell(part, plan, now);
        } catch (e) {
          this.logger.warn(`alerts of error source ${part[0]!.group.source.id} not sent: ${(e as Error).name}`);
        }
      }
    }
    return sent;
  }

  private async tell(all: Row[], plan: Told, now: Date): Promise<number> {
    const first = all[0]!;
    const { teamId } = target(first);
    const type = plan.do === "end" ? "error_resolved" : `error_${first.reason}`;
    const to = plan.do === "news" ? (await this.notifications.subscribed(teamId, type, this.context(all, plan, now))).filter((c) => !first.told.includes(c)) : plan.to;
    // They are noted as being told before they are: when the error is resolved at this very moment they hear of that as well, and when this
    // hub stops now the next look tells them again.
    const lease = new Date(now.getTime() + LEASE_MS);
    const before = plan.do === "end" ? [] : toldChannels(first.told).filter((c) => !to.includes(c));
    const during = [...before, ...to.map(sending)];
    const rows: Row[] = [];
    for (const r of all) {
      const { count } = await this.prisma.errorAlert.updateMany({ where: asRead(r), data: { nextAt: lease, ...(plan.do === "end" ? { closing: plan.how } : { told: during }) } });
      if (count) rows.push(r);
    }
    if (!rows.length) return 0;
    const ctx = { ...this.context(rows, plan, now), ...(first.reason === "rising" && plan.do !== "end" && rows.length === 1 ? await this.numbers(first, now) : {}) };
    const failed: string[] = [];
    const say = async (channels: string[], what: Record<string, unknown>, opts: { closing?: boolean } = {}) => {
      if (channels.length) for (const c of await this.notifications.fireForEventFailed(teamId, type, what, { only: channels, further: channels, ...opts }).catch(() => channels)) if (!failed.includes(c)) failed.push(c);
    };
    const tools = plan.do === "end" && to.length ? await this.notifications.incidentTools(to) : [];
    await say(to.filter((c) => !tools.includes(c)), ctx);
    for (const tool of tools) for (const what of await this.incidentsOver(rows, plan, now, tool)) await say([tool], what, { closing: true });
    const mine = { groupId: { in: rows.map((r) => r.groupId) } };
    const retry = new Date(now.getTime() + RETRY_MS);
    if (plan.do === "end") {
      const still = { ...mine, nextAt: lease, closing: plan.how };
      if (failed.length) await this.prisma.errorAlert.updateMany({ where: still, data: { told: failed, heard: [], nextAt: retry } });
      else await this.prisma.errorAlert.deleteMany({ where: still });
      return to.length - failed.length;
    }
    // Who was told is kept whatever happened to the rows meanwhile (taken, or resolved); when to look again only when nothing did.
    const told = { told: [...before, ...to.filter((c) => !failed.includes(c))], ...(plan.do === "news" && !failed.length ? { announcedAt: now } : {}) };
    await this.prisma.errorAlert.updateMany({ where: { ...mine, told: { equals: during }, ...(to.length ? {} : { nextAt: lease }) }, data: told });
    const after = new Map<number | undefined, { nextAt: Date | null; ids: string[] }>();
    for (const r of rows) {
      const nextAt = failed.length ? retry : plan.do === "further" ? dueSteps(r.group.source.escalations, [...before, ...to], r.announcedAt, now).nextAt : firstStep(r, now);
      const same = after.get(nextAt?.getTime()) ?? { nextAt, ids: [] };
      same.ids.push(r.groupId);
      after.set(nextAt?.getTime(), same);
    }
    for (const { nextAt, ids } of after.values()) await this.prisma.errorAlert.updateMany({ where: { groupId: { in: ids }, ackedAt: null, closing: null, nextAt: lease }, data: { nextAt } });
    return to.length - failed.length;
  }

  /**
   * An incident tool closes what it opened by its key: that of the source for messages about many errors, and that of each error. The former is
   * over when the tool was told of nothing else of the source that is still open. Closing what was never opened does nothing there.
   */
  private async incidentsOver(rows: Row[], plan: Told, now: Date, tool: string): Promise<Record<string, unknown>[]> {
    const sourceId = rows[0]!.group.source.id;
    const left = await this.prisma.errorAlert.count({ where: { group: { sourceId }, groupId: { notIn: rows.map((r) => r.groupId) }, told: { hasSome: [tool, sending(tool)] } } });
    const each = rows.map((r) => this.context([r], plan, now));
    return left ? each : [{ ...this.context(rows, plan, now), errorGroupId: "", errorSourceId: sourceId }, ...each];
  }

  private async numbers(r: Row, now: Date): Promise<{ inADay?: number; usual?: number }> {
    return (await this.usual([r.groupId], asDay(dayOf(now.getTime())).getTime())).get(r.groupId) ?? {};
  }

  /** What a message may hold: names, never the text of an error, which can speak of a person. */
  private context(rows: Row[], plan: Told, now: Date): Record<string, unknown> {
    const { group: g, ...a } = rows[0]!;
    const kinds = rows.map((r) => r.group.kind);
    return {
      sourceName: g.source.app?.name ?? g.source.name,
      errorKind: kinds.find((k) => k !== "error") ?? "error",
      ...(plan.do === "end" ? { how: plan.how } : {}),
      ...(plan.do === "further" ? { unacknowledgedMin: Math.max(1, Math.round((now.getTime() - (a.announcedAt ?? a.startedAt).getTime()) / 60_000)) } : {}),
      ...(rows.length === 1
        ? { errorGroupId: g.id, errorTitle: nameOf(g), culprit: g.culprit, service: g.service, release: g.lastRelease ?? "" }
        : { errorSourceId: g.source.id, many: rows.length, errorTitles: clamp([...new Set(rows.map((r) => nameOf(r.group)).filter(Boolean))].slice(0, TITLES).join("\n")) }),
    };
  }
}

/** Empty for an error without a name of its own: it is listed by its text then, and that is not sent. */
const nameOf = ({ title, named }: Row["group"]): string => (named ? title : "");
const target = ({ group: { source } }: Row): SilenceTarget => ({ id: source.id, teamId: source.teamId ?? source.app?.teamId ?? "", appId: source.appId });
const asRead = (r: Row) => ({ groupId: r.groupId, startedAt: r.startedAt, nextAt: r.nextAt, announcedAt: r.announcedAt, ackedAt: r.ackedAt, closing: r.closing, told: { equals: r.told } });
const firstStep = (r: Row, now: Date): Date | null => {
  const steps = r.group.source.escalations;
  return steps.length ? new Date(now.getTime() + Math.min(...steps.map((s) => s.afterMin)) * 60_000) : null;
};
