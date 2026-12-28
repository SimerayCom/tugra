import { randomBytes } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { ErrorAlert, ErrorGroup, ObserveSource, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { settle, type Reason } from "./alerts/alerts";
import { ConnectorError, type Connector, type ConnectorErrorCode } from "./connector";
import { personKey } from "./core/privacy";
import { releaseName, type Kind } from "./core/sample";
import { decide, type GroupState, type Status } from "./core/state";
import type { CreateErrorSourceInput, ErrorGroupDetail, ErrorGroupList, ErrorSourceView, UpdateErrorGroupInput, UpdateErrorSourceInput } from "./dto";
import { ERROR_HOST, type ErrorHost } from "./host";
import { asDay, dayOf, stateOf } from "./ledger";
import { ErrorStore, unpackSample } from "./store";

export const CONNECTORS = Symbol("CONNECTORS");
const SWEEP_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const PAGE = 50;
const TREND_DAYS = 14;
const DETAIL_DAYS = 90;
/** Each one is asked for every 15 minutes. */
const MAX_SOURCES = 50;

export interface GroupFilter {
  sourceId?: string;
  /** Only what belongs to this team. */
  teamId?: string;
  status?: Status;
  kind?: Kind;
  q?: string;
  sort: "last" | "first" | "count";
  after?: string;
}
type Readable = Awaited<ReturnType<ErrorHost["readable"]>>;

/** What people see of errors and decide about them. store.ts writes the errors themselves. */
@Injectable()
export class ErrorsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ErrorsService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: ErrorStore,
    @Inject(ERROR_HOST) private readonly host: ErrorHost,
    @Inject(CONNECTORS) private readonly connectors: readonly Connector[],
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // specs call the store themselves
    this.timer = setInterval(() => void this.store.sweep().catch((e: Error) => this.logger.warn(`old errors could not be deleted: ${e.message}`)), SWEEP_MS);
    this.timer.unref();
  }
  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  // ---- sources ----

  /** The source, for who may read its errors or, with `change`, set it up. */
  private async source(userId: string, id: string, to: "read" | "change"): Promise<ObserveSource> {
    const row = await this.prisma.observeSource.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("source not found");
    await this.mayUse(userId, row, to);
    return row;
  }
  private async mayUse(userId: string, row: Pick<ObserveSource, "appId" | "teamId">, to: "read" | "change"): Promise<void> {
    if (row.appId !== null) return this.host.requireApp(userId, row.appId);
    if (row.teamId !== null) return this.host.requireTeam(userId, row.teamId, to);
    throw new NotFoundException("source not found");
  }

  private within(r: Readable, teamId?: string): Prisma.ObserveSourceWhereInput {
    const apps = [...r.apps].filter(([, a]) => teamId === undefined || a.teamId === teamId).map(([id]) => id);
    return { OR: [{ teamId: { in: r.teamIds.filter((id) => teamId === undefined || id === teamId) } }, { appId: { in: apps } }] };
  }

  async sources(userId: string): Promise<ErrorSourceView[]> {
    const readable = await this.host.readable(userId);
    const rows = await this.prisma.observeSource.findMany({ where: this.within(readable), orderBy: { createdAt: "asc" } });
    return this.views(rows, readable.apps);
  }

  private async views(rows: readonly ObserveSource[], names: Readable["apps"], now = Date.now()): Promise<ErrorSourceView[]> {
    const open = await this.prisma.errorGroup.groupBy({ by: ["sourceId"], where: { sourceId: { in: rows.map((r) => r.id) }, status: "open" }, _count: { _all: true } });
    const counts = new Map(open.map((o) => [o.sourceId, o._count._all]));
    const steps = await this.prisma.errorEscalation.findMany({ where: { sourceId: { in: rows.map((r) => r.id) } }, orderBy: [{ afterMin: "asc" }, { channelId: "asc" }] });
    return rows.map((r) => ({
      id: r.id, kind: r.kind, name: nameOf(r, names), teamId: r.teamId ?? names.get(r.appId!)?.teamId ?? null, appId: r.appId, app: r.externalApp, enabled: r.enabled, allowedKeys: r.allowedKeys, retentionDays: r.retentionDays,
      state: stateOf(r, now), failure: r.failure as ConnectorErrorCode | null, lastEventAt: iso(r.lastEventAt), syncedAt: iso(r.syncedAt), nextAt: iso(r.nextAt), dropped: r.dropped, open: counts.get(r.id) ?? 0,
      alertOn: r.alertOn as Reason[], escalation: steps.filter((s) => s.sourceId === r.id).map(({ channelId, afterMin }) => ({ channelId, afterMin })), createdAt: r.createdAt.toISOString(),
    }));
  }
  private async view(userId: string, id: string): Promise<ErrorSourceView> {
    const row = await this.prisma.observeSource.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("source not found");
    return (await this.views([row], (await this.host.readable(userId)).apps))[0]!;
  }

  async create(userId: string, dto: CreateErrorSourceInput): Promise<ErrorSourceView> {
    await this.host.requireTeam(userId, dto.teamId, "change");
    const connector = this.connectors.find((c) => c.kind === dto.kind);
    if (!connector) throw new BadRequestException(`unknown service; one of: ${this.connectors.map((c) => c.kind).join(", ")}`);
    const account = accountOf(connector, dto.app, dto.key);
    if ((await this.prisma.observeSource.count({ where: { teamId: dto.teamId } })) >= MAX_SOURCES) throw new ConflictException(`a team can connect ${MAX_SOURCES} apps`);
    const row = await this.prisma.observeSource
      .create({
        data: {
          kind: connector.kind, teamId: dto.teamId, name: dto.name, externalApp: account.app, keyEnc: this.host.encrypt(account.key), personKeyEnc: this.host.encrypt(newPersonKey()),
          allowedKeys: dto.allowedKeys, retentionDays: dto.retentionDays, nextAt: new Date(),
        },
      })
      .catch((e: { code?: string }) => {
        throw e.code === "P2002" ? new ConflictException("this app is already connected") : e;
      });
    await this.host.record({ actor: userId, action: "error_source.create", target: row.id, teamId: dto.teamId, meta: { kind: row.kind, name: row.name, app: row.externalApp } });
    return this.view(userId, row.id);
  }

  async update(userId: string, id: string, dto: UpdateErrorSourceInput): Promise<ErrorSourceView> {
    const row = await this.source(userId, id, "change");
    if (row.appId !== null && (dto.name !== undefined || dto.key !== undefined)) throw new BadRequestException("this source is an app of the hub: it has the app's name and needs no key");
    const connector = this.connectors.find((c) => c.kind === row.kind);
    if (dto.key !== undefined && !connector) throw new BadRequestException("this service is no longer known");
    const { key, escalation, ...values } = dto;
    if (escalation) await this.host.requireChannels(row, escalation.map((s) => s.channelId));
    // a new key, or turning it on again, is a reason to try at once; turning it off and on does not shorten a wait the service asked for
    const again = key !== undefined || (dto.enabled === true && !row.enabled && !askedToWait(row));
    const data = { ...values, ...(key === undefined ? {} : { keyEnc: this.host.encrypt(accountOf(connector!, row.externalApp ?? "", key).key) }), ...(again && row.appId === null ? { nextAt: new Date(), failure: null, failures: 0 } : {}) };
    await this.prisma.$transaction(async (tx) => {
      await tx.observeSource.update({ where: { id }, data });
      if (!escalation) return;
      await tx.errorEscalation.deleteMany({ where: { sourceId: id } });
      await tx.errorEscalation.createMany({ data: escalation.map((s) => ({ sourceId: id, channelId: s.channelId, afterMin: s.afterMin })) });
      // What was announced and is not taken yet follows the new list. In a minute: a message that is on its way now is noted by then.
      await tx.errorAlert.updateMany({ where: { group: { sourceId: id }, announcedAt: { not: null }, ackedAt: null, closing: null }, data: { nextAt: new Date(Date.now() + 60_000) } });
    });
    await this.recordFor(userId, row, "error_source.update", { ...values, ...(escalation ? { escalation } : {}), ...(key === undefined ? {} : { key: "replaced" }) });
    return this.view(userId, id);
  }

  /** With everything that was collected from it. */
  async remove(userId: string, id: string): Promise<void> {
    const row = await this.source(userId, id, "change");
    await this.prisma.observeSource.deleteMany({ where: { id } });
    await this.recordFor(userId, row, "error_source.delete", { kind: row.kind, name: row.name });
  }

  /** Reads the service at the next turn, within a minute, instead of when it is due. */
  async check(userId: string, id: string): Promise<ErrorSourceView> {
    const row = await this.source(userId, id, "change");
    if (row.appId !== null) throw new BadRequestException("this source sends by itself, there is nothing to read");
    if (!row.enabled) throw new ConflictException("this source is turned off");
    if (!askedToWait(row)) await this.prisma.observeSource.update({ where: { id }, data: { nextAt: new Date() } });
    return this.view(userId, id);
  }

  /** Deletes the examples one person left. The numbers stay: they say nothing about anybody. */
  async forget(userId: string, id: string, person: string): Promise<{ removed: number }> {
    const row = await this.source(userId, id, "change");
    const { count } = await this.prisma.errorSample.deleteMany({ where: { sourceId: id, person: personKey(this.host.decrypt(row.personKeyEnc), person) } });
    await this.recordFor(userId, row, "error_source.forget", { removed: count }); // not whom: that would keep what was to be forgotten
    return { removed: count };
  }

  private recordFor(actor: string, row: ObserveSource, action: string, meta: Record<string, unknown>): Promise<void> {
    return this.host.record({ actor, action, target: row.appId ?? row.id, ...(row.teamId ? { teamId: row.teamId } : {}), meta: row.appId ? { ...meta, source: row.id } : meta });
  }

  // ---- groups ----

  async groups(userId: string, f: GroupFilter, now = Date.now()): Promise<ErrorGroupList> {
    let sources: ObserveSource[];
    let names: Readable["apps"];
    if (f.sourceId) {
      sources = [await this.source(userId, f.sourceId, "read")];
      names = (await this.host.readable(userId)).apps;
    } else {
      const readable = await this.host.readable(userId);
      sources = await this.prisma.observeSource.findMany({ where: this.within(readable, f.teamId) });
      names = readable.apps;
    }
    const mine = { sourceId: { in: sources.map((s) => s.id) } };
    const after = f.after === undefined ? null : /^(\d{1,13})\.([\w-]{1,64})$/.exec(f.after);
    if (f.after !== undefined && !after) throw new BadRequestException("after: `next` of the page before");
    const text = f.q ? { contains: f.q, mode: "insensitive" as const } : null;
    const field = ({ last: "lastAt", first: "firstAt", count: "count" } as const)[f.sort];
    // where the last page ended, as it was then: the group that stood there may have moved since
    let rest: Prisma.ErrorGroupWhereInput = {};
    if (after) {
      const at = field === "count" ? Math.min(Number(after[1]), 2_147_483_647) : new Date(Number(after[1]));
      rest = { OR: [{ [field]: { lt: at } }, { [field]: at, id: { lt: after[2]! } }] };
    }
    const rows = await this.prisma.errorGroup.findMany({
      where: { AND: rest, ...mine, ...(f.status ? { status: f.status } : {}), ...(f.kind ? { kind: f.kind } : {}), ...(text ? { OR: [{ title: text }, { detail: text }, { culprit: text }] } : {}) },
      orderBy: [{ [field]: "desc" }, { id: "desc" }],
      take: PAGE + 1,
    });
    const page = rows.slice(0, PAGE);
    const ids = page.map((g) => g.id);
    const [trends, taken] = await Promise.all([this.trends(ids, now), this.prisma.errorAlert.findMany({ where: { groupId: { in: ids }, ackedAt: { not: null } }, select: { groupId: true, ackedAt: true } })]);
    const takenAt = new Map(taken.map((a) => [a.groupId, a.ackedAt]));
    const byId = new Map(sources.map((s) => [s.id, s]));
    return { groups: page.map((g) => summary(g, byId.get(g.sourceId)!, names, trends.get(g.id), takenAt.get(g.id) ?? null)), next: rows.length > PAGE ? `${Number(page.at(-1)![field])}.${page.at(-1)!.id}` : null };
  }

  private async trends(ids: string[], now: number): Promise<Map<string, number[]>> {
    const first = asDay(dayOf(now)).getTime() - (TREND_DAYS - 1) * DAY_MS;
    const out = new Map(ids.map((id) => [id, Array<number>(TREND_DAYS).fill(0)]));
    for (const d of await this.prisma.errorDay.findMany({ where: { groupId: { in: ids }, day: { gte: new Date(first) } } })) {
      const at = Math.round((d.day.getTime() - first) / DAY_MS);
      if (at < TREND_DAYS) out.get(d.groupId)![at] = d.count;
    }
    return out;
  }

  private async group(userId: string, id: string): Promise<{ row: ErrorGroup; source: ObserveSource }> {
    const found = await this.prisma.errorGroup.findUnique({ where: { id }, include: { source: true } });
    if (!found) throw new NotFoundException("error not found");
    await this.mayUse(userId, found.source, "read");
    const { source, ...row } = found;
    return { row, source };
  }

  async detail(userId: string, id: string, now = Date.now()): Promise<ErrorGroupDetail> {
    const { row, source } = await this.group(userId, id);
    const [readable, alert, trends, days, samples, deployments] = await Promise.all([
      this.host.readable(userId),
      row.status === "open" ? this.prisma.errorAlert.findUnique({ where: { groupId: id } }) : null,
      this.trends([id], now),
      this.prisma.errorDay.findMany({ where: { groupId: id, day: { gte: new Date(now - DETAIL_DAYS * DAY_MS) } }, orderBy: { day: "asc" } }),
      this.prisma.errorSample.findMany({ where: { groupId: id }, orderBy: [{ at: "desc" }, { id: "desc" }] }),
      source.appId === null ? new Map<string, { id: string; at: Date }>() : this.host.deployments(source.appId, [row.firstCommit, row.lastCommit].filter((c): c is string => c !== null)),
    ]);
    const brought = (commit: string | null) => (commit === null ? null : { commit, deploymentId: deployments.get(commit)?.id ?? null, at: iso(deployments.get(commit)?.at ?? null) });
    return {
      ...summary(row, source, readable.apps, trends.get(id), alert?.ackedAt ?? null),
      resolvedAt: iso(row.resolvedAt),
      resolvedIn: row.resolvedIn,
      link: row.link,
      alert: alert && (await this.alertView(alert, source, now)),
      first: brought(row.firstCommit),
      last: brought(row.lastCommit),
      days: days.map((d) => ({ day: dayOf(d.day.getTime()), count: d.count, people: d.people })),
      samples: samples.flatMap((s) => unpackSample(s.data) ?? []).map((s) => ({ ...s, context: s.context as Record<string, string> })),
    };
  }

  private async alertView(a: ErrorAlert, source: ObserveSource, now: number): Promise<ErrorGroupDetail["alert"]> {
    if (!a.announcedAt && !a.ackedAt && !(source.enabled && source.alertOn.includes(a.reason))) return null; // turned off meanwhile
    const [steps, people, waitsUntil] = await Promise.all([
      this.prisma.errorEscalation.findMany({ where: { sourceId: source.id } }),
      this.host.people(a.ackedBy ? [a.ackedBy] : []),
      a.announcedAt || a.ackedAt || !source.enabled ? null : this.host.waitsUntil(source),
    ]);
    const due = steps.filter((s) => a.announcedAt && a.announcedAt.getTime() + s.afterMin * 60_000 <= now && a.told.includes(s.channelId));
    return { reason: a.reason as Reason, startedAt: a.startedAt.toISOString(), announcedAt: iso(a.announcedAt), told: a.told.length, waitsUntil: iso(waitsUntil), acknowledgedBy: people.get(a.ackedBy ?? "") ?? null, escalated: due.length };
  }

  async setStatus(userId: string, id: string, dto: UpdateErrorGroupInput): Promise<ErrorGroupDetail> {
    const { row, source } = await this.group(userId, id);
    const release = dto.release === undefined ? null : releaseName(dto.release);
    if (dto.release !== undefined && (release === null || dto.status !== "resolved")) throw new BadRequestException("release: the name of a release, and only together with resolved");
    // only the decision is written: the numbers may have grown since the row was read
    const before: Pick<GroupState, "status" | "resolvedAt" | "resolvedIn"> = { status: row.status as Status, resolvedAt: null, resolvedIn: null };
    const now = Date.now();
    const { status, resolvedAt, resolvedIn } = decide(before, dto.status, now, release);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.errorGroup.updateMany({ where: { id }, data: { status, resolvedAt: resolvedAt === null ? null : new Date(resolvedAt), resolvedIn } });
      if (count) await settle(tx, [id], status, now);
    });
    await this.recordFor(userId, source, "error_group.status", { group: id, status, ...(release ? { release } : {}) });
    return this.detail(userId, id);
  }

  /** Somebody takes the error, or gives it back: then further channels are told again when it is time. */
  async acknowledge(userId: string, id: string, take: boolean): Promise<ErrorGroupDetail> {
    const { row, source } = await this.group(userId, id);
    if (take && row.status !== "open") throw new ConflictException("this error is not open");
    const { count } = await this.prisma.errorAlert.updateMany({
      where: { groupId: id, closing: null, ackedAt: take ? null : { not: null } },
      data: take ? { ackedAt: new Date(), ackedBy: userId, nextAt: null } : { ackedAt: null, ackedBy: null, nextAt: new Date() },
    });
    if (count) await this.recordFor(userId, source, take ? "error_group.acknowledge" : "error_group.acknowledge.undo", { group: id });
    else if (take && !(await this.prisma.errorAlert.count({ where: { groupId: id } }))) throw new ConflictException("nobody was told about this error, so there is nothing to take");
    return this.detail(userId, id);
  }
}

export const newPersonKey = (): string => randomBytes(32).toString("base64url");
/** The service said how long it wants to be left alone. */
const askedToWait = (row: ObserveSource): boolean => row.failure === "quota" && row.nextAt !== null && row.nextAt > new Date();
const iso = (d: Date | null): string | null => d?.toISOString() ?? null;
const nameOf = (s: ObserveSource, apps: Readable["apps"]): string => (s.appId === null ? s.name : (apps.get(s.appId)?.name ?? s.name));

function accountOf(connector: Connector, app: string, key: string): { app: string; key: string } {
  try {
    return connector.account({ app, key });
  } catch (e) {
    if (e instanceof ConnectorError) throw new BadRequestException(e.message);
    throw e;
  }
}

function summary(g: ErrorGroup, source: ObserveSource, names: Readable["apps"], trend: number[] | undefined, acknowledgedAt: Date | null): ErrorGroupList["groups"][number] {
  return {
    id: g.id, sourceId: g.sourceId, sourceName: nameOf(source, names), appId: source.appId, kind: g.kind as Kind, service: g.service, title: g.title, detail: g.detail, culprit: g.culprit, status: g.status as Status, count: g.count,
    firstAt: g.firstAt.toISOString(), lastAt: g.lastAt.toISOString(), firstRelease: g.firstRelease, lastRelease: g.lastRelease, returnedAt: iso(g.returnedAt), acknowledgedAt: iso(acknowledgedAt), trend: trend ?? [],
  };
}
