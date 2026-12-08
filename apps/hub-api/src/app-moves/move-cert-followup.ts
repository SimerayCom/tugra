import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { MoveDomainCert } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { DnsLookupService } from "../dns/dns-lookup.service";
import { realTransport, type PageTransport } from "../migration-safety/preview-fetch";
import type { AcmeStore } from "./acme-budget";
import { prismaAcmeStore } from "./acme-reservations";
import { runCertRound, type CertDeps, type CertHost } from "./move-domain-cert";
import { nextCertDue } from "./move-domains";
import { hostsOfApp, parseReport, serverIps, withDomain } from "./move-domain-plan";

export { buildAcmeNudgeScript } from "./move-domain-cert";
export { hostsOfApp } from "./move-domain-plan";

/**
 * After a move, the new server's proxy asks Let's Encrypt for each domain once, at the switch. When the DNS is repointed by hand later
 * (or a moment after), that one order fails and Traefik does not ask again until its configuration changes: the domain keeps Traefik's
 * default certificate (İşBul, 3 Dec 2026: fixed only by restarting the app). For a day after a move the certificate the new server really
 * serves for each of the app's domains is followed, name by name: while a name does not point at the new server yet nothing is asked of
 * Let's Encrypt (only DNS is looked at again), then the proxy is nudged (an empty file written to and removed from its dynamic directory,
 * which makes it look again at hosts it has no certificate for) with growing pauses (2, 5, 15, 60 minutes, then hours), inside the durable
 * Let's Encrypt budget (acme-budget.ts). The state of each name (waiting for DNS, issued, why not, how many tries, when next) is kept on the
 * move's `domainsReport`, where the report shows it. At 24 hours a final look (after the last nudge had time to settle) records `expired`.
 *
 * The work queue is `AppMove.certNextAt` (indexed): a pass reads only the moves that are due, for running apps only, handles a bounded
 * number of them, and writes one report per move.
 */
export const FOLLOW_MS = 24 * 3600 * 1000;
/** The pass runs every minute; each name has its own schedule, so most passes find nothing due. */
export const TICK_MS = 60 * 1000;
/** A pass reads at most this many due moves and, per server, looks at most at this many due names; the rest are due next minute. */
export const MAX_DUE_MOVES = 50;
export const MAX_DUE_NAMES_PER_SERVER = 40;
const CMD_TIMEOUT_MS = 30_000;
/** An offline agent: the due rows come back after this, and rows older than the window plus this grace are closed as expired. */
const OFFLINE_RETRY_MS = 5 * 60_000;
const OFFLINE_GRACE_MS = 6 * 3600 * 1000;

export type FollowOutcome = "ok" | "nudged" | "unreadable" | "skipped" | "waiting" | "expired";

@Injectable()
export class MoveCertFollowup implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MoveCertFollowup.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly lookup: CertDeps["lookup"];
  private readonly store: AcmeStore;
  /** Test seam: the challenge-address probe. */
  transport: PageTransport = realTransport;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    @Optional() lookup?: DnsLookupService,
    @Optional() store?: AcmeStore,
  ) {
    this.lookup = lookup ?? new DnsLookupService();
    this.store = store ?? prismaAcmeStore(prisma);
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.tick()
        .catch((e: unknown) => this.logger.warn(`cert follow-up failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => (this.running = false));
    }, TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass (the timer, and tests): per target server, what was done. */
  async tick(now = new Date()): Promise<Record<string, FollowOutcome>> {
    // the indexed queue: moves with a name that is due
    const due = await this.prisma.appMove.findMany({
      where: { phase: "COMPLETED", certNextAt: { lte: now } },
      orderBy: { certNextAt: "asc" },
      take: MAX_DUE_MOVES,
      select: { targetServerId: true },
    });
    const servers = [...new Set(due.map((m) => m.targetServerId))];
    const out: Record<string, FollowOutcome> = {};
    const deps: CertDeps = {
      lookup: this.lookup,
      transport: this.transport,
      sendAgent: (serverId, script) => this.send(serverId, script),
      store: this.store,
      serverHosts: async (id) => {
        const apps = await this.prisma.application.findMany({
          where: { serverId: id, clusterId: null, https: true, certPem: null, dnsChallenge: false, status: "RUNNING" },
          select: { domain: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
        });
        return [...new Set(apps.flatMap((a) => hostsOfApp(a)))];
      },
      now: () => now,
      sleep: () => Promise.resolve(),
    };
    await Promise.all(servers.map(async (serverId) => void (out[serverId] = await this.serverPass(serverId, now, deps))));
    return out;
  }

  private async serverPass(serverId: string, now: Date, deps: CertDeps): Promise<FollowOutcome> {
    // one nudge reloads the whole server: every move with an open name on it takes part, due or not (the newest move of an app only)
    const moves = await this.prisma.appMove.findMany({
      where: { phase: "COMPLETED", targetServerId: serverId, certNextAt: { not: null } },
      orderBy: { finishedAt: "desc" },
      take: 200,
      select: { id: true, appId: true, finishedAt: true, domainsReport: true, certNextAt: true },
    });
    const newest = new Map<string, (typeof moves)[number]>();
    for (const m of moves) if (!newest.has(m.appId)) newest.set(m.appId, m);
    const list = [...newest.values()];
    if (!this.agentWs.isOnline(serverId)) return this.offlinePass(list, now);
    // running apps still on this server (not in a cluster); a stopped or moved-away app has nothing to follow any more
    const apps = await this.prisma.application.findMany({
      where: { id: { in: list.map((m) => m.appId) }, serverId, clusterId: null, status: "RUNNING" },
      select: { id: true, domain: true, domainKind: true, extraDomains: true, domainRedirect: true, https: true, certPem: true, dnsChallenge: true, domains: { select: { hostname: true } } },
    });
    const live = new Set(apps.map((a) => a.id));
    const gone = moves.filter((m) => !live.has(m.appId)).map((m) => m.id);
    if (gone.length) await this.prisma.appMove.updateMany({ where: { id: { in: gone } }, data: { certNextAt: null } });
    if (apps.length === 0) return "ok";
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { publicIp: true, publicIpv6: true, reportedIps: true } });
    const to = serverIps(server);

    type Entry = { moveId: string; h: CertHost; expired: boolean };
    const entries: Entry[] = [];
    for (const app of apps) {
      const move = newest.get(app.id)!;
      if (app.https === false) continue;
      const report = parseReport(move.domainsReport);
      const magic = app.domainKind === "magic" ? (app.domain ?? "").toLowerCase() : null;
      const expired = move.finishedAt ? now.getTime() - move.finishedAt.getTime() >= FOLLOW_MS : false;
      for (const host of hostsOfApp(app)) {
        const e = report?.domains.find((x) => x.hostname === host);
        const ok = e?.dns?.outcome === "repointed" || e?.dns?.outcome === "already_target" || e?.dns?.outcome === "repointed_back";
        entries.push({ moveId: move.id, expired, h: { host, proxied: e?.dns?.proxied ?? null, providerOk: ok, customCert: !!app.certPem, dnsChallenge: app.dnsChallenge, magic: host === magic, prior: e?.cert } });
      }
    }
    // a bounded number of due names per pass; open names that are not due still take part in the reload's accounting
    const isDue = (h: CertHost) => !h.prior?.nextAttemptAt || new Date(h.prior.nextAttemptAt).getTime() <= now.getTime();
    let budgetLeft = MAX_DUE_NAMES_PER_SERVER;
    const picked = entries.filter((e) => {
      if (!isDue(e.h) || e.h.prior?.state === "issued" || e.h.prior?.state === "failed" || e.h.prior?.state === "skipped" || e.h.prior?.state === "expired") return true;
      return budgetLeft-- > 0;
    });
    const live2 = picked.filter((e) => !e.expired);
    const lapsed = picked.filter((e) => e.expired);
    const round = new Map<string, MoveDomainCert>();
    if (live2.length) for (const [k, v] of await runCertRound(deps, serverId, to, live2.map((e) => e.h))) round.set(k, v);
    if (lapsed.length) for (const [k, v] of await runCertRound(deps, serverId, to, lapsed.map((e) => e.h), { final: true })) round.set(k, v);

    // one report write per move
    const reportOf = new Map(list.map((m) => [m.id, parseReport(m.domainsReport)]));
    const byMove = new Map<string, Entry[]>();
    for (const e of picked) byMove.set(e.moveId, [...(byMove.get(e.moveId) ?? []), e]);
    let nudged = false;
    let unreadable = false;
    let waiting = false;
    let expired = false;
    for (const [moveId, es] of byMove) {
      let report = reportOf.get(moveId) ?? null;
      let changed = false;
      for (const { h } of es) {
        const cert = round.get(h.host);
        if (!cert) continue;
        if (cert.attempts > (h.prior?.attempts ?? 0)) nudged = true;
        if (cert.reason === "agent_unreachable") unreadable = true;
        if (cert.state === "waiting_dns" || cert.state === "pending") waiting = true;
        if (cert.state === "expired") expired = true;
        if (JSON.stringify(cert) !== JSON.stringify(h.prior)) {
          report = withDomain(report, h.host, { cert }, now);
          changed = true;
        }
      }
      if (changed && report) await this.prisma.appMove.update({ where: { id: moveId }, data: { domainsReport: report as unknown as Prisma.InputJsonValue, certNextAt: nextCertDue(report, now) } });
    }
    if (nudged) this.logger.log(`asked the proxy on ${serverId} again for a certificate (a moved domain serves none yet)`);
    return unreadable ? "unreadable" : nudged ? "nudged" : expired ? "expired" : waiting ? "waiting" : "ok";
  }

  /**
   * The agent is offline: nothing can be read or asked, but the queue must not keep these rows due every minute for ever. A row is pushed back a few
   * minutes; one that is past the follow-up window plus a grace period is closed as `expired` (reason: the agent could not be reached), so the last
   * look is recorded as what it was: never made.
   */
  private async offlinePass(list: Array<{ id: string; finishedAt: Date | null; domainsReport: unknown; certNextAt: Date | null }>, now: Date): Promise<FollowOutcome> {
    let expired = false;
    for (const m of list) {
      if (m.certNextAt && m.certNextAt.getTime() > now.getTime() && !(m.finishedAt && now.getTime() - m.finishedAt.getTime() >= FOLLOW_MS + OFFLINE_GRACE_MS)) continue; // not due yet
      const lapsed = m.finishedAt ? now.getTime() - m.finishedAt.getTime() >= FOLLOW_MS + OFFLINE_GRACE_MS : false;
      let report = parseReport(m.domainsReport);
      if (lapsed && report) {
        for (const d of report.domains) if (d.cert && (d.cert.state === "pending" || d.cert.state === "waiting_dns")) report = withDomain(report, d.hostname, { cert: { ...d.cert, state: "expired", reason: "agent_unreachable", nextAttemptAt: null, lastCheckedAt: now.toISOString() } }, now);
        expired = true;
        await this.prisma.appMove.update({ where: { id: m.id }, data: { domainsReport: report as unknown as Prisma.InputJsonValue, certNextAt: null } });
      } else {
        await this.prisma.appMove.update({ where: { id: m.id }, data: { certNextAt: new Date(now.getTime() + OFFLINE_RETRY_MS) } });
      }
    }
    return expired ? "expired" : "skipped";
  }

  private async send(serverId: string, script: string): Promise<string | null> {
    try {
      const r = await this.agentWs.sendCommand(serverId, script, "deploy", CMD_TIMEOUT_MS);
      return r.output ?? "";
    } catch {
      return null;
    }
  }
}
