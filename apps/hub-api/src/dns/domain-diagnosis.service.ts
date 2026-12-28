import { isIPv4 } from "node:net";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { isCloudflareEdgeIp } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { loadProjectCtx } from "../common/resource-project";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { canProbeIp, NetProbe } from "../cutover/net-probe";
import { realTransport, type PageTransport } from "../migration-safety/preview-fetch";
import { assertNoActiveMove } from "../common/app-move-guard";
import { hostRoutes } from "../applications/hostname-claims";
import { budgetVerdict, parseRetryAfter, type AcmeStore, type Reservation } from "../app-moves/acme-budget";
import { prismaAcmeStore } from "../app-moves/acme-reservations";
import { buildAcmeLogScript, runCertRound, type CertDeps } from "../app-moves/move-domain-cert";
import { LAST_ASK_SETTLE_MS, MAX_CERT_ATTEMPTS } from "../app-moves/move-domain-plan";
import { DnsAutomationService } from "./dns-automation.service";
import { DnsCredentialsService } from "./dns-credentials.service";
import { DnsLookupService } from "./dns-lookup.service";
import { diagnoseDomain, type DiagnosisContext } from "./domain-diagnosis";
import type { DomainDiagnosisView, RetryCertificateResult } from "./domain-diagnosis.dto";

const AGENT_TIMEOUT_MS = 30_000;
const APP = {
  id: true,
  teamId: true,
  environmentId: true,
  serverId: true,
  clusterId: true,
  status: true,
  domain: true,
  domainKind: true,
  extraDomains: true,
  domainRedirect: true,
  pathPrefix: true,
  https: true,
  certType: true,
  certPem: true,
  dnsChallenge: true,
  tunnelExposed: true,
  originLockRanges: true,
  serviceDomains: { select: { hostname: true } },
} as const;

type AppRow = Prisma.ApplicationGetPayload<{ select: typeof APP }>;
interface NameFacts {
  https: boolean;
  path: string;
  /** Tugra's own proxy orders this name's certificate with the HTTP challenge. */
  orders: boolean;
}

const openAsks = (history: Reservation[], hostname: string): Reservation[] => history.filter((r) => r.hostname === hostname && (r.outcome === "reserved" || r.outcome === "unknown"));

/** An order takes a few minutes: until the last one has had them, another could only spend the limit. */
function settlesAt(history: Reservation[], hostname: string, now: Date): Date | null {
  const last = Math.max(0, ...openAsks(history, hostname).map((r) => r.reservedAt.getTime()));
  return last + LAST_ASK_SETTLE_MS > now.getTime() ? new Date(last + LAST_ASK_SETTLE_MS) : null;
}

/** Where a visitor's request for an app's domain stops, and asking for its certificate again. */
@Injectable()
export class DomainDiagnosisService {
  private readonly store: AcmeStore;
  /** Test seam: the challenge-address probe. */
  transport: PageTransport = realTransport;
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly dns: DnsAutomationService,
    private readonly creds: DnsCredentialsService,
    private readonly lookup: DnsLookupService,
    private readonly probe: NetProbe,
    @Optional() store?: AcmeStore,
  ) {
    this.store = store ?? prismaAcmeStore(prisma);
  }

  /** Read-only: anyone who can open the app. */
  async diagnose(userId: string, appId: string, name?: string): Promise<DomainDiagnosisView> {
    const { app, hostname, hostnames } = await this.load(userId, appId, name);
    const now = this.now();
    const [server, expected, credentials, allCredentials] = await Promise.all([
      this.prisma.server.findUnique({ where: { id: app.serverId }, select: { isLocal: true, proxyBind: true } }),
      this.dns.targetIpsOf(app),
      this.creds.cloudflareCredentialsForTeam(app.teamId),
      this.creds.credentialsForTeam(app.teamId),
    ]);
    const { https, path, orders } = this.factsOf(app, hostname);
    const ctx: DiagnosisContext = {
      hostname,
      https,
      path,
      expected,
      running: app.status === "RUNNING",
      tunnel: app.tunnelExposed,
      cloudflareOnly: !!app.originLockRanges,
      lockable: !app.clusterId && server?.proxyBind === "public",
      ownServer: server?.isLocal === true,
      httpChallenge: orders,
      hasDnsToken: allCredentials.length > 0,
      provider: await this.provider(userId, credentials.map((c) => c.id), hostname),
      now,
    };
    const d = await diagnoseDomain(
      {
        resolve: async (host) => {
          try {
            const [v4, v6] = await Promise.all([this.lookup.resolve4(host), this.lookup.resolve6(host)]);
            return { v4, v6 };
          } catch {
            return null;
          }
        },
        reachable: canProbeIp,
        httpAt: async (ip, host, o) => this.probe.httpAt(ip, host, { ...o, path }),
        sslAt: async (ip, host) => this.probe.sslAt(ip, host),
        pqAt: async (ip, host) => this.probe.pqAt(ip, host),
      },
      ctx,
    );
    const found = d.steps[0].found;
    // the retry has to see where the name leads first: behind a proxy nobody here can read, or without an IPv4 address where the server has one, it never could
    const visible = (ctx.provider !== null || !found.every((ip) => isCloudflareEdgeIp(ip))) && (expected.v4.length === 0 || found.some((ip) => isIPv4(ip)));
    const canRetryCertificate = d.failedStep === "certificate" && orders && visible && !app.clusterId;
    const next = canRetryCertificate ? this.nextAttempt(await this.store.history([hostname], now), hostname, now) : null;
    return { ...d, hostnames, canRetryCertificate, nextAttemptAt: next?.toISOString() ?? null };
  }

  /** When the certificate can be asked for again, or null for now. The name was just seen without one, so an ask that had its time has failed. */
  private nextAttempt(history: Reservation[], hostname: string, now: Date): Date | null {
    const settles = settlesAt(history, hostname, now);
    if (settles) return settles;
    const open = new Set(openAsks(history, hostname));
    const verdict = budgetVerdict(history.map((r) => (open.has(r) ? { ...r, outcome: "failed" as const } : r)), [hostname], now);
    return verdict.ok ? null : verdict.until;
  }

  /** Ask the server's proxy to order the certificate again, inside the Let's Encrypt limits every other ask is counted in. */
  async retryCertificate(userId: string, appId: string, name?: string): Promise<RetryCertificateResult> {
    const { app, hostname } = await this.load(userId, appId, name);
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await assertNoActiveMove(this.prisma, appId);
    if (!this.factsOf(app, hostname).orders) throw new BadRequestException("Tugra does not order this domain's certificate, so it cannot be asked for again");
    if (app.clusterId) throw new BadRequestException("asking again for a certificate is not available for an app that runs on a cluster");
    if (app.status !== "RUNNING") throw new ConflictException("start the app first: its domain has no route while it is stopped");
    if (!this.agentWs.isOnline(app.serverId)) return { state: "waiting", reason: "server_offline", nextAttemptAt: null };
    const now = this.now();
    const [to, credentials, history] = await Promise.all([this.dns.targetIpsOf(app), this.creds.cloudflareCredentialsForTeam(app.teamId), this.store.history([hostname], now)]);
    const settles = settlesAt(history, hostname, now);
    if (settles) return { state: "waiting", reason: "limit", nextAttemptAt: settles.toISOString() };
    const provider = await this.provider(userId, credentials.map((c) => c.id), hostname);
    const want = [...to.v4, ...to.v6];
    // asks whose outcome nobody read yet: the round closes them first, so they do not count against the limits as certificates
    const open = openAsks(history, hostname).map((r) => r.reservedAt.toISOString()).sort();
    const round = await runCertRound(
      this.certDeps(now),
      app.serverId,
      to,
      [
        {
          host: hostname,
          proxied: provider ? provider.proxied : null,
          providerOk: !!provider && provider.addresses.length > 0 && provider.addresses.every((ip) => want.includes(ip)),
          customCert: false,
          dnsChallenge: false,
          magic: app.domainKind === "magic" && hostname === app.domain?.toLowerCase(),
          prior: { state: "pending", attempts: Math.min(open.length, MAX_CERT_ATTEMPTS - 1), attemptTimes: open, nextAttemptAt: null, lastCheckedAt: null },
        },
      ],
      { force: true },
    );
    const cert = round.get(hostname)!;
    const asked = cert.attempts > Math.min(open.length, MAX_CERT_ATTEMPTS - 1);
    const result: RetryCertificateResult =
      cert.state === "issued"
        ? { state: "issued", reason: null, nextAttemptAt: null }
        : asked
          ? { state: "asked", reason: null, nextAttemptAt: new Date(now.getTime() + LAST_ASK_SETTLE_MS).toISOString() }
          : { state: "waiting", reason: cert.reason === "proxy_unverified" ? "proxy" : cert.state === "waiting_dns" ? "dns" : cert.reason === "agent_unreachable" ? "server_offline" : "limit", nextAttemptAt: cert.nextAttemptAt };
    if (asked) await this.audit.log({ actor: userId, action: "app.domain.retry_certificate", target: appId, meta: { hostname } });
    return result;
  }

  private certDeps(now: Date): CertDeps {
    const sendAgent: CertDeps["sendAgent"] = async (serverId, script) => {
      try {
        return (await this.agentWs.sendCommand(serverId, script, "deploy", AGENT_TIMEOUT_MS)).output ?? "";
      } catch {
        return null;
      }
    };
    return {
      lookup: this.lookup,
      transport: this.transport,
      store: {
        ...this.store,
        // the ask covers every name on the server without a certificate. The round has just seen each of them without one, so their earlier asks
        // failed: left open they would count as certificates for a week and close the server's budget
        book: async (rows, at) => {
          const stale = [...new Set(rows.map((r) => r.hostname))];
          const history = await this.store.history(stale, at);
          const before = new Date(at.getTime() - LAST_ASK_SETTLE_MS);
          const due = stale.filter((h) => openAsks(history, h).some((r) => r.reservedAt <= before));
          const log = due.length ? ((await sendAgent(rows[0].serverId, buildAcmeLogScript())) ?? "") : "";
          for (const h of due) await this.store.reconcile(h, "failed", { before, retryAfter: parseRetryAfter(log, h) }, at);
          return this.store.book(rows, at);
        },
      },
      sendAgent,
      serverHosts: async (serverId) => {
        const apps = await this.prisma.application.findMany({ where: { serverId, clusterId: null, status: "RUNNING" }, select: APP });
        return [...new Set(apps.flatMap((a) => this.hostsOf(a).filter((h) => this.factsOf(a, h).orders)))];
      },
      now: () => now,
      sleep: () => Promise.resolve(),
    };
  }

  /** What the team's Cloudflare account says about the name, for a caller who may use that account; null otherwise. */
  private async provider(userId: string, credentialIds: string[], hostname: string): Promise<DiagnosisContext["provider"]> {
    for (const id of credentialIds) {
      try {
        const zone = await this.dns.findZoneFor(userId, id, hostname);
        if (!zone) continue;
        const records = (await this.dns.listRecordsFor(userId, id, zone.zoneId, hostname)).filter((r) => r.type === "A" || r.type === "AAAA");
        return { addresses: records.map((r) => r.content), proxied: records.some((r) => r.proxied), sslMode: zone.sslMode };
      } catch (e) {
        if (e instanceof ForbiddenException) return null;
        // this account cannot say; the next one may
      }
    }
    return null;
  }

  /** How the proxy serves one name of the app (see traefikLabels): only the primary one follows the app's own https and certificate settings. */
  private factsOf(app: AppRow, hostname: string): NameFacts {
    const primary = hostRoutes({ ...app, extraDomains: [] }).some((r) => r.host === hostname);
    const path = hostRoutes({ ...app, serviceHosts: app.serviceDomains.map((d) => d.hostname) }).find((r) => r.host === hostname)?.path || "/";
    const https = primary ? app.https : true;
    const letsEncrypt = primary ? app.certType === "le-http" : app.certType !== "custom";
    return { https, path, orders: https && letsEncrypt && !app.certPem && !app.dnsChallenge && !app.tunnelExposed };
  }

  private hostsOf(app: AppRow): string[] {
    return [...new Set(hostRoutes({ ...app, serviceHosts: app.serviceDomains.map((d) => d.hostname) }).map((r) => r.host))].filter((h) => !h.includes("*"));
  }

  private async load(userId: string, appId: string, name?: string) {
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: APP });
    if (!app) throw new NotFoundException("application not found");
    if (!(await this.access.teamRole(userId, app.teamId))) throw new ForbiddenException("not a member of this team");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    const hostnames = this.hostsOf(app);
    // only a name the app has: this never looks at an address the caller made up
    const hostname = name ?? app.domain?.toLowerCase() ?? hostnames[0];
    if (!hostname || !hostnames.includes(hostname)) throw new BadRequestException(hostnames.length ? "this app does not have that domain" : "add a domain to this app first");
    return { app, hostname, hostnames };
  }
}
