import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ApplicationsService } from "../applications/applications.service";
import { BackupHealthService } from "../backups/backup-health.service";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { ckey, ReadCoalescer } from "../common/read-coalescer";
import { TeamAccessService } from "../common/team-access.service";
import { teamConfinement } from "../common/team-confinement";
import { CryptoService } from "../crypto/crypto.service";
import { HubHealthService } from "../hub-health/hub-health.service";
import { MonitorsService } from "../monitors/monitors.service";
import { PrismaService } from "../prisma/prisma.service";
import { ServersService } from "../servers/servers.service";
import { nextDeployReport } from "../update/next-deploy";
import { UpdateRunsService } from "../update/update-runs.service";
import { buildAttention, diskItems, monitorItems, pingItems } from "./attention";
import { DashboardService } from "./dashboard.service";
import { ATTENTION_SOURCES, type Attention, type AttentionItem, type AttentionSnoozeInput, type AttentionSource } from "./dto";

const DAY_MS = 86_400_000;
/** A source that takes longer is named as not read; the rest of the list does not wait for it. */
const SOURCE_TIMEOUT_MS = 15_000;
/** Every certificate is asked for over the network, and every app is judged by the deploy's own rules: neither is done on each poll. */
const CERTIFICATES_TTL_MS = 2 * 60_000;
const NEXT_DEPLOY_TTL_MS = 5 * 60_000;
/** What one person can have put off at a time. */
const SNOOZE_MAX = 5_000;

/** `miss` says that a part of the source could not be read: what was found is listed, and the source is named as well. */
type ReadSource = (miss: () => void) => Promise<AttentionItem[]>;

const once = <T>(read: () => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => (p ??= read());
};

/**
 * The dashboard's "Needs attention" list: one answer from everything that watches something. Each source is read with the service its own
 * page uses, so the caller sees here what they see there and nothing else.
 */
@Injectable()
export class AttentionService {
  private readonly logger = new Logger(AttentionService.name);
  /** Its own: the shared one is emptied by every write to the hub, and these two reads are too dear for that. */
  private readonly slow = new ReadCoalescer();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly crypto: CryptoService,
    private readonly catalog: TemplateCatalogService,
    private readonly coalescer: ReadCoalescer,
    private readonly dashboard: DashboardService,
    private readonly servers: ServersService,
    private readonly monitors: MonitorsService,
    private readonly apps: ApplicationsService,
    private readonly backupHealth: BackupHealthService,
    private readonly updateRuns: UpdateRunsService,
    private readonly hubHealth: HubHealthService,
  ) {}

  /** `session`: signed in to the panel. What only the hub's owner sees is not given to an API token, as on the owner's own pages. */
  list(userId: string, o: { teamId?: string; session: boolean }): Promise<Attention> {
    return this.coalescer.run(ckey("dash", "attention", userId, teamConfinement.getStore()?.teamId, o.teamId, o.session ? "session" : "token"), () => this.read(userId, o));
  }

  private async read(userId: string, o: { teamId?: string; session: boolean }): Promise<Attention> {
    const now = new Date();
    const [snoozes, user] = await Promise.all([
      this.prisma.attentionSnooze.findMany({ where: { userId, until: { gt: now } }, select: { key: true, until: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { isInstanceOwner: true } }),
    ]);
    const sources = this.sources(userId, o.teamId, o.session && !!user?.isInstanceOwner);
    const unread: AttentionSource[] = [];
    const found = await Promise.all(
      ATTENTION_SOURCES.map(async (name) => {
        const read = sources[name];
        if (!read) return [];
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([read(() => unread.push(name)), new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("too slow")), SOURCE_TIMEOUT_MS); })]);
        } catch (e) {
          this.logger.warn(`"needs attention" could not read ${name}: ${e instanceof Error ? e.message : e}`);
          unread.push(name);
          return [];
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return { ...buildAttention(found.flat(), new Map(snoozes.map((s) => [s.key, s.until])), now), unread: ATTENTION_SOURCES.filter((s) => unread.includes(s)) };
  }

  private sources(userId: string, teamId: string | undefined, owner: boolean): Partial<Record<AttentionSource, ReadSource>> {
    const inScope = (x: { teamId: string }) => !teamId || x.teamId === teamId;
    const perms = once(() => this.access.permissionsByTeam(userId));
    const servers = once(() => this.servers.listForUser(userId, { teamId }));
    const monitors = once(async () => (await this.monitors.list(userId)).filter(inScope));
    const downSince = once(async () => this.downSince((await monitors()).filter((m) => m.enabled && m.status === "DOWN").map((m) => m.id)));
    const visible = once(() => this.dashboard.visible(userId, teamId));
    const all: Partial<Record<AttentionSource, ReadSource>> = {
      servers: async () =>
        (await servers()).flatMap((s): AttentionItem[] => {
          const since = s.lastSeenAt?.toISOString() ?? null;
          return [
            ...(s.status === "OFFLINE" ? [{ key: `server_offline:${s.id}:${since ?? ""}`, kind: "server_offline" as const, id: s.id, name: s.name, since, canAct: s.canWrite }] : []),
            ...(s.exposedServices ? [{ key: `exposed_service:${s.id}:${s.exposedServices}`, kind: "exposed_service" as const, id: s.id, name: s.name, since: null, canAct: s.canOps, count: s.exposedServices }] : []),
          ];
        }),
      monitors: async () => monitorItems(await monitors(), await downSince()),
      pings: async () => pingItems(await monitors(), await downSince()),
      disks: async () => {
        const all = await servers();
        const [used, forecast, watched] = await Promise.all([this.dashboard.diskUsedPct(all.map((s) => s.id)), this.dashboard.diskForecast(userId, teamId), monitors()]);
        const days = new Map(forecast.map((f) => [f.serverId, f.daysToFull]));
        return diskItems([...used].map(([serverId, usedPct]) => ({ serverId, usedPct, daysToFull: days.get(serverId) ?? null })), watched, all);
      },
      deploys: async () => {
        const { apps } = await visible();
        const byId = new Map(apps.map((a) => [a.id, a]));
        const can = await perms();
        return (await this.failedDeploys([...byId.keys()])).map((d) => {
          const a = byId.get(d.appId)!;
          return { key: `deploy_failed:${a.id}:${d.id}`, kind: "deploy_failed", id: a.id, name: a.name, since: d.createdAt.toISOString(), canAct: !!can.get(a.teamId)?.has("apps:deploy"), ref: d.id };
        });
      },
      backups: async () =>
        (await this.backupHealth.health(userId)).databases.filter(inScope).flatMap((d): AttentionItem[] =>
          d.problems.flatMap((p): AttentionItem[] => {
            const at = { id: d.databaseId, name: d.name, canAct: d.canWrite };
            if (p === "test_failed") return [{ ...at, key: `restore_test_failed:${d.databaseId}:${d.failedTest?.id ?? ""}`, kind: "restore_test_failed", since: d.failedTest?.at ?? null, ...(d.failedTest ? { ref: d.failedTest.id } : {}) }];
            if (p === "no_schedule") return [{ ...at, key: `no_backup_schedule:${d.databaseId}`, kind: "no_backup_schedule", since: null }];
            if (p === "overdue") return [{ ...at, key: `backup_overdue:${d.databaseId}:${d.lastBackupAt ?? ""}`, kind: "backup_overdue", since: d.lastBackupAt }];
            return []; // the rest is on the Backup health page
          }),
        ),
      certificates: async () => {
        const can = await perms();
        const mine = new Set((await visible()).apps.map((a) => a.id));
        const domains = await this.slow.run(ckey("dash", "certificates", userId), () => this.apps.listDomains(userId), CERTIFICATES_TTL_MS);
        // the kept answers are shared by everything this person is signed in with, and may be older than a change of what they may see
        return domains.filter((d) => inScope(d) && mine.has(d.appId)).flatMap((d): AttentionItem[] => {
          const at = { id: d.appId, name: d.domain, since: null, canAct: !!can.get(d.teamId)?.has("apps:config") };
          if (d.ssl.state === "error") return [{ ...at, key: `certificate_error:${d.appId}:${d.domain}`, kind: "certificate_error" }];
          if (d.ssl.state !== "expiring") return [];
          const days = Math.max(0, d.ssl.daysRemaining ?? 0);
          return [{ ...at, key: `certificate_expiring:${d.appId}:${d.domain}:${d.ssl.validTo ?? ""}`, kind: "certificate_expiring", days }];
        });
      },
      apps: async (miss) => {
        const { apps } = await visible();
        const can = await perms();
        const deps = { prisma: this.prisma, crypto: this.crypto, catalog: this.catalog };
        const kept = await this.slow.run("next-deploy", () => nextDeployReport(deps), NEXT_DEPLOY_TTL_MS);
        // the few it names are judged again, so that an app that was put right is gone at once
        const mine = new Set(apps.map((a) => a.id));
        const named = [...kept.stopping, ...kept.unread.filter((u) => u.why === "error")].map((x) => x.appId).filter((id) => mine.has(id));
        const report = named.length ? await nextDeployReport(deps, named) : kept;
        // what only the deploy itself can find out (an adopted stack's files) is no failure to look
        if (report.unread.some((u) => u.why === "error" && mine.has(u.appId))) miss();
        const stopping = new Map(report.stopping.map((s) => [s.appId, s]));
        return apps.flatMap((a): AttentionItem[] => {
          const s = stopping.get(a.id);
          return s ? [{ key: `app_stopping:${a.id}:${s.setting}`, kind: "app_stopping", id: a.id, name: a.name, since: null, canAct: !!can.get(a.teamId)?.has("apps:config"), ref: s.setting }] : [];
        });
      },
    };
    if (owner) {
      all.updates = async () => {
        const r = await this.updateRuns.unresolved();
        return r ? [{ key: `update_failed:${r.id}`, kind: "update_failed", id: r.id, name: r.to, since: r.finishedAt ?? r.startedAt, canAct: true, outcome: r.status }] : [];
      };
      all.hub = async (miss) => {
        const h = await this.hubHealth.snapshot();
        if (!h.postgres || !h.redis) miss();
        return h.warnings.map((w) => ({ key: `hub_health:${w.code}:${w.detail ?? ""}`, kind: "hub_health", id: w.code, name: "", since: null, canAct: true, warning: w }));
      };
    }
    return all;
  }

  /** The newest deployment of each app when it failed. One that was cancelled says nothing about the app and is looked past. */
  private failedDeploys(appIds: string[]): Promise<{ id: string; appId: string; createdAt: Date }[]> {
    if (!appIds.length) return Promise.resolve([]);
    return this.prisma.$queryRaw(Prisma.sql`
      SELECT * FROM (
        SELECT DISTINCT ON ("appId") "id", "appId", "status"::text AS "status", "createdAt"
        FROM "Deployment"
        WHERE "appId" IN (${Prisma.join(appIds)}) AND "status" <> 'CANCELLED'
        ORDER BY "appId", "createdAt" DESC, "id" DESC
      ) newest WHERE "status" = 'FAILED'`);
  }

  /** When the current outage of each monitor began: its first alert after the last beat that was not down (reminders are alerts as well). */
  private async downSince(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.$queryRaw<{ monitorId: string; ts: Date }[]>(Prisma.sql`
      SELECT m.id AS "monitorId", d."ts"
      FROM unnest(${ids}::text[]) AS m(id)
      LEFT JOIN LATERAL (
        SELECT "ts" FROM "Heartbeat" WHERE "monitorId" = m.id AND "status" <> 'DOWN' ORDER BY "ts" DESC LIMIT 1
      ) ok ON true
      CROSS JOIN LATERAL (
        SELECT "ts" FROM "Heartbeat" WHERE "monitorId" = m.id AND "status" = 'DOWN' AND "important" AND (ok."ts" IS NULL OR "ts" > ok."ts") ORDER BY "ts" LIMIT 1
      ) d`);
    return new Map(rows.map((r) => [r.monitorId, new Date(r.ts).toISOString()]));
  }

  /** Put lines off for the caller alone, or (`days` 0) bring them back. */
  async snooze(userId: string, { keys, days }: AttentionSnoozeInput): Promise<void> {
    const now = new Date();
    const until = new Date(now.getTime() + days * DAY_MS);
    await this.prisma.$transaction(async (tx) => {
      await tx.attentionSnooze.deleteMany({ where: { userId, OR: [{ key: { in: keys } }, { until: { lte: now } }] } });
      if (!days) return;
      const extra = (await tx.attentionSnooze.count({ where: { userId } })) + keys.length - SNOOZE_MAX;
      if (extra > 0) {
        const oldest = await tx.attentionSnooze.findMany({ where: { userId }, orderBy: { createdAt: "asc" }, take: extra, select: { id: true } });
        await tx.attentionSnooze.deleteMany({ where: { id: { in: oldest.map((r) => r.id) } } });
      }
      await tx.attentionSnooze.createMany({ data: [...new Set(keys)].map((key) => ({ userId, key, until })), skipDuplicates: true });
    });
  }
}
