import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { DnsLookupService } from "../dns/dns-lookup.service";
import { realTransport, type PageTransport } from "../migration-safety/preview-fetch";
import { runCertRound, type CertDeps, type CertHost } from "./move-domain-cert";
import { hostsOfApp, parseReport, serverIps, withDomain } from "./move-domain-plan";

export { buildAcmeNudgeScript } from "./move-domain-cert";
export { hostsOfApp } from "./move-domain-plan";

/**
 * After a move, the new server's proxy asks Let's Encrypt for each domain once, at the switch. When the DNS is repointed by hand later
 * (or a moment after), that one order fails and Traefik does not ask again until its configuration changes: the domain keeps Traefik's
 * default certificate (İşBul, 3 Dec 2026: fixed only by restarting the app). For a day after a move the certificate the new server really
 * serves for each of the app's domains is followed, name by name: while a name does not point at the new server yet nothing is asked of
 * Let's Encrypt (only DNS is looked at again), then the proxy is nudged (an empty file written to and removed from its dynamic directory,
 * which makes it look again at hosts it has no certificate for) with growing pauses (2, 5, 15, 60 minutes, then hours) and never more than
 * 4 times an hour per name, under Let's Encrypt's limit of 5 failed validations. The state of each name (waiting for DNS, issued, why not,
 * how many tries, when next) is kept on the move's `domainsReport`, where the report shows it. Nothing else is changed.
 */
export const FOLLOW_MS = 24 * 3600 * 1000;
/** The pass runs every minute; each name has its own schedule, so most passes read nothing from the servers. */
export const TICK_MS = 60 * 1000;
const CMD_TIMEOUT_MS = 30_000;

export type FollowOutcome = "ok" | "nudged" | "unreadable" | "skipped" | "waiting";

@Injectable()
export class MoveCertFollowup implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MoveCertFollowup.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly lookup: CertDeps["lookup"];
  /** Test seam: the challenge-address probe. */
  transport: PageTransport = realTransport;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    @Optional() lookup?: DnsLookupService,
  ) {
    this.lookup = lookup ?? new DnsLookupService();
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
    const moves = await this.prisma.appMove.findMany({
      where: { phase: "COMPLETED", finishedAt: { gt: new Date(now.getTime() - FOLLOW_MS) } },
      orderBy: { finishedAt: "desc" },
      select: { id: true, appId: true, targetServerId: true, domainsReport: true },
    });
    // the newest move of an app is the one whose names are followed
    const newest = new Map<string, (typeof moves)[number]>();
    for (const m of moves) if (!newest.has(m.appId)) newest.set(m.appId, m);
    const byServer = new Map<string, Array<(typeof moves)[number]>>();
    for (const m of newest.values()) byServer.set(m.targetServerId, [...(byServer.get(m.targetServerId) ?? []), m]);
    const out: Record<string, FollowOutcome> = {};
    const deps: CertDeps = {
      lookup: this.lookup,
      transport: this.transport,
      sendAgent: (serverId, script) => this.send(serverId, script),
      now: () => now,
      sleep: () => Promise.resolve(),
    };
    for (const [serverId, list] of byServer) {
      if (!this.agentWs.isOnline(serverId)) {
        out[serverId] = "skipped";
        continue;
      }
      // still on that server, and not in a cluster (a cluster's certificates are issued another way)
      const apps = await this.prisma.application.findMany({
        where: { id: { in: list.map((m) => m.appId) }, serverId, clusterId: null },
        select: { id: true, domain: true, domainKind: true, extraDomains: true, domainRedirect: true, https: true, certPem: true, dnsChallenge: true, domains: { select: { hostname: true } } },
      });
      const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { publicIp: true, publicIpv6: true } });
      const to = serverIps(server);
      // one nudge serves every name of the server, so the names are judged together
      const hosts: Array<{ moveId: string; h: CertHost }> = [];
      for (const app of apps) {
        const move = list.find((m) => m.appId === app.id)!;
        if (app.https === false) continue;
        const report = parseReport(move.domainsReport);
        const magic = app.domainKind === "magic" ? (app.domain ?? "").toLowerCase() : null;
        for (const host of hostsOfApp(app)) {
          const entry = report?.domains.find((x) => x.hostname === host);
          hosts.push({ moveId: move.id, h: { host, proxied: entry?.dns?.proxied ?? null, customCert: !!app.certPem, dnsChallenge: app.dnsChallenge, magic: host === magic, prior: entry?.cert } });
        }
      }
      if (hosts.length === 0) {
        out[serverId] = "ok";
        continue;
      }
      const round = await runCertRound(deps, serverId, to, hosts.map((x) => x.h));
      let nudged = false;
      let unreadable = false;
      let waiting = false;
      for (const { moveId, h } of hosts) {
        const cert = round.get(h.host)!;
        if (cert.attempts > (h.prior?.attempts ?? 0)) nudged = true;
        if (cert.reason === "agent_unreachable") unreadable = true;
        if (cert.state === "waiting_dns" || cert.state === "pending") waiting = true;
        if (JSON.stringify(cert) !== JSON.stringify(h.prior)) {
          const fresh = await this.prisma.appMove.findUnique({ where: { id: moveId }, select: { domainsReport: true } });
          const next = withDomain(parseReport(fresh?.domainsReport), h.host, { cert }, now);
          await this.prisma.appMove.update({ where: { id: moveId }, data: { domainsReport: next as unknown as Prisma.InputJsonValue } });
        }
      }
      if (nudged) this.logger.log(`asked the proxy on ${serverId} again for a certificate (a moved domain serves none yet)`);
      out[serverId] = unreadable ? "unreadable" : nudged ? "nudged" : waiting ? "waiting" : "ok";
    }
    return out;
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
