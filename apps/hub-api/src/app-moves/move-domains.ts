import type { MoveDomainReport, MoveDomainsReport } from "@tugra/shared";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { DnsLookupService } from "../dns/dns-lookup.service";
import type { ProviderRec, TargetIps } from "../cutover/cutover.logic";
import { isCloudflareEdgeIp } from "@tugra/shared";
import { realTransport, samplePageAt, type PageTransport } from "../migration-safety/preview-fetch";
import { dnsReadiness, runCertRound, type CertDeps, type CertHost } from "./move-domain-cert";
import { baselineOf, customHostsOf, emptyReport, hostsOfApp, manualRecords, parseReport, serverIps, tempCheck, whereHostPoints, withDomain } from "./move-domain-plan";
import { readProviderRecords, repointDomains, type DomainDnsResult, type MoveDnsApi } from "./move-dns";

/**
 * The domain work of a move, in three moments: before anything stops (what each name points at and what its page looks like), when
 * the app runs on the new server (repoint the DNS, wait for it to be seen, get the certificates, look at the page by address) and when a
 * move ends badly (which names point at the new server and must go back). All results are stored on the AppMove row (`domainsReport`)
 * and handed back as warnings; nothing here throws, a hiccup in a name is a line in the report, never a reason to roll a working move back.
 */

export interface MoveWarningOut {
  code: "dns_repoint_failed" | "dns_manual_repoint" | "dns_switched_early" | "dns_points_at_target" | "dns_repointed_back" | "dns_repoint_back_failed" | "cert_pending" | "cert_failed" | "temp_check_differs";
  details: Record<string, unknown>;
}

export interface DomainsDeps {
  prisma: PrismaService;
  dns: MoveDnsApi;
  lookup: CertDeps["lookup"] & { resolve4(h: string): Promise<string[]>; resolve6(h: string): Promise<string[]> };
  transport: PageTransport;
  sendAgent: CertDeps["sendAgent"];
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** How long the finishing step waits for the new address to be seen before leaving the rest to the follow-up. */
  propagationWaitMs: number;
  propagationPollMs: number;
  /** Pause before the proxy is asked for a certificate again after a first look. */
  settleMs: number;
}

export function makeDomainsDeps(base: { prisma: PrismaService; dns: MoveDnsApi; agentWs: AgentWsServer }): DomainsDeps {
  const lookup = new DnsLookupService();
  return {
    prisma: base.prisma,
    dns: base.dns,
    lookup,
    transport: realTransport,
    sendAgent: async (serverId, script) => {
      try {
        return (await base.agentWs.sendCommand(serverId, script, "deploy", 30_000)).output ?? "";
      } catch {
        return null;
      }
    },
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    propagationWaitMs: process.env.NODE_ENV === "test" ? 0 : 90_000,
    propagationPollMs: 5_000,
    settleMs: process.env.NODE_ENV === "test" ? 0 : 10_000,
  };
}

const MAX_HOSTS = 24;

async function load(d: DomainsDeps, moveId: string) {
  const move = await d.prisma.appMove.findUnique({ where: { id: moveId } });
  if (!move) return null;
  const app = await d.prisma.application.findUnique({
    where: { id: move.appId },
    select: { id: true, teamId: true, serverId: true, https: true, certPem: true, dnsChallenge: true, domain: true, domainKind: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
  });
  const [src, dst] = await Promise.all([
    d.prisma.server.findUnique({ where: { id: move.sourceServerId }, select: { publicIp: true, publicIpv6: true } }),
    d.prisma.server.findUnique({ where: { id: move.targetServerId }, select: { publicIp: true, publicIpv6: true } }),
  ]);
  return { move, app, from: serverIps(src), to: serverIps(dst), report: parseReport(move.domainsReport) };
}

async function save(d: DomainsDeps, moveId: string, report: MoveDomainsReport): Promise<void> {
  await d.prisma.appMove.update({ where: { id: moveId }, data: { domainsReport: report as unknown as Prisma.InputJsonValue } });
}

const first = (t: TargetIps): string | null => t.v4[0] ?? t.v6[0] ?? null;
const asRecs = (r: ProviderRec[]) => r.filter((x) => x.type === "A" || x.type === "AAAA").map((x) => x.content);

async function resolveBoth(d: DomainsDeps, host: string): Promise<{ a: string[]; aaaa: string[] }> {
  const [a, aaaa] = await Promise.all([d.lookup.resolve4(host).catch(() => []), d.lookup.resolve6(host).catch(() => [])]);
  return { a, aaaa };
}

// ───────────────────────────── before anything stops ─────────────────────────────

/**
 * What every custom name points at right now (the provider's records when one holds the name, else public DNS) and the page the old server
 * serves for it: the baseline the page by address is compared with, and the proof of a name that was switched to the new server early.
 */
export async function captureDomainBaseline(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  try {
    const l = await load(d, moveId);
    if (!l?.app) return [];
    const hosts = customHostsOf(l.app).slice(0, MAX_HOSTS);
    if (hosts.length === 0) return [];
    let report = l.report ?? emptyReport(d.now());
    const early: string[] = [];
    for (const host of hosts) {
      const recs = await readProviderRecords({ db: d.prisma as never, dns: d.dns }, { appId: l.app.id, teamId: l.app.teamId, actorUserId: l.move.requestedBy }, host);
      const resolved = await resolveBoth(d, host);
      const seen = [...resolved.a, ...resolved.aaaa];
      const provider = recs ? recs.filter((r) => r.type === "A" || r.type === "AAAA") : [];
      const proxied = recs ? (provider.length > 0 ? provider.some((r) => r.proxied) : null) : seen.length > 0 && seen.every((a) => isCloudflareEdgeIp(a)) ? true : null;
      const dnsAt = provider.length > 0 ? whereHostPoints(asRecs(provider), l.from, l.to) : proxied ? "other" : whereHostPoints(seen, l.from, l.to);
      const sample = await samplePageAt(host, "/", undefined, d.transport).catch(() => ({ status: null, hash: null, bytes: 0, title: null, location: null, truncated: false, error: "unreachable" }));
      const isEarly = dnsAt === "target" || (dnsAt === "mixed" && seen.some((a) => [...l.to.v4, ...l.to.v6].includes(a)));
      if (isEarly) early.push(host);
      report = withDomain(report, host, { baseline: baselineOf(sample, { dnsAt, proxied, resolved: seen, now: d.now() }), ...(isEarly ? { early: true } : {}) }, d.now());
    }
    await save(d, moveId, report);
    return early.length ? [{ code: "dns_switched_early", details: { hostnames: early } }] : [];
  } catch {
    return [];
  }
}

// ───────────────────────────── the app runs on the new server ─────────────────────────────

/** The result of one name's repoint, as the stored DNS entry. */
const dnsEntry = (r: DomainDnsResult): NonNullable<MoveDomainReport["dns"]> => ({ outcome: r.outcome, ...(r.reason ? { reason: r.reason } : {}), records: r.records, proxied: r.proxied, ...(r.detail ? { detail: r.detail } : {}) });

export async function finalizeDomains(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  const out: MoveWarningOut[] = [];
  try {
    const l = await load(d, moveId);
    if (!l?.app) return out;
    const { move, app, from, to } = l;
    let report = l.report ?? emptyReport(d.now());
    const custom = customHostsOf(app).slice(0, MAX_HOSTS);
    const all = hostsOfApp(app).slice(0, MAX_HOSTS);

    // 1. DNS. A name already repointed by an earlier pass of this step (a restart) is not touched again.
    const done = (h: string) => ["repointed", "already_target"].includes(report.domains.find((x) => x.hostname === h)?.dns?.outcome ?? "");
    const todo = custom.filter((h) => !done(h));
    const results = await repointDomains({ db: d.prisma as never, dns: d.dns }, { appId: app.id, teamId: app.teamId, actorUserId: move.requestedBy, hosts: todo, from, to, requested: move.repointDns });
    for (const r of results) {
      let res = r;
      if (res.outcome === "manual" && res.records.length === 0) {
        // nothing was changed for this name: say what it points at now, and what to type
        const seen = await resolveBoth(d, res.hostname);
        const where = whereHostPoints([...seen.a, ...seen.aaaa], from, to);
        res = where === "target" ? { ...res, outcome: "already_target" } : { ...res, records: manualRecords(res.hostname, seen, from, to) };
      }
      const prev = report.domains.find((x) => x.hostname === res.hostname);
      const early = prev?.early === true || (res.outcome === "already_target" && prev?.dns?.outcome !== "repointed");
      report = withDomain(report, res.hostname, { dns: dnsEntry(res), ...(early ? { early: true } : {}) }, d.now());
    }
    const dnsOf = (h: string) => report.domains.find((x) => x.hostname === h)?.dns;
    const failed = custom.filter((h) => dnsOf(h)?.outcome === "failed");
    const manual = custom.filter((h) => dnsOf(h)?.outcome === "manual" && (dnsOf(h)?.records.length ?? 0) > 0);
    if (failed.length) out.push({ code: "dns_repoint_failed", details: { hostnames: failed } });
    if (manual.length) out.push({ code: "dns_manual_repoint", details: { ip: first(to), hostnames: manual } });
    const early = custom.filter((h) => report.domains.find((x) => x.hostname === h)?.early);
    if (early.length) out.push({ code: "dns_switched_early", details: { hostnames: early } });
    await save(d, moveId, report);

    // 2. certificates: wait (bounded) for the repointed names to be seen, then ask. What is left is the follow-up's.
    // a stopped app serves nothing on the new server: there is no certificate to get and no page to read
    const serving = move.prevStatus === "RUNNING";
    if (serving && app.https !== false && all.length > 0) {
      const magic = app.domainKind === "magic" ? (app.domain ?? "").toLowerCase() : null;
      const certHosts: CertHost[] = all.map((host) => ({
        host,
        proxied: dnsOf(host)?.proxied ?? null,
        customCert: !!app.certPem,
        dnsChallenge: app.dnsChallenge,
        magic: host === magic,
        prior: report.domains.find((x) => x.hostname === host)?.cert,
      }));
      const waiting = certHosts.filter((h) => !h.magic && !h.customCert && !h.dnsChallenge && h.proxied !== true && dnsOf(h.host)?.outcome !== "manual");
      const until = d.now().getTime() + d.propagationWaitMs;
      for (let pending = waiting; pending.length > 0 && d.now().getTime() < until; ) {
        const checks = await Promise.all(pending.map(async (h) => ({ h, r: await dnsReadiness(d.lookup, h.host, to, h.proxied) })));
        pending = checks.filter((c) => !c.r.ready).map((c) => c.h);
        if (pending.length > 0) await d.sleep(d.propagationPollMs);
      }
      const certDeps: CertDeps = { lookup: d.lookup, transport: d.transport, sendAgent: d.sendAgent, now: d.now, sleep: d.sleep };
      const round = await runCertRound(certDeps, move.targetServerId, to, certHosts, { force: true, settleMs: d.settleMs });
      for (const [host, cert] of round) report = withDomain(report, host, { cert }, d.now());
      const pend = [...round].filter(([, c]) => c.state === "pending" || c.state === "waiting_dns").map(([h]) => h);
      const bad = [...round].filter(([, c]) => c.state === "failed").map(([h]) => h);
      if (pend.length) out.push({ code: "cert_pending", details: { hostnames: pend } });
      if (bad.length) out.push({ code: "cert_failed", details: { hostnames: bad } });
      await save(d, moveId, report);
    }

    // 3. the page by address: what the new server answers for each name, against the page the old one gave
    const address = first(to);
    if (serving && address) {
      const differs: string[] = [];
      for (const host of custom) {
        let sample = await samplePageAt(host, "/", address, d.transport).catch(() => null);
        for (let i = 0; i < 2 && (!sample || sample.status === null || sample.status >= 502); i++) {
          await d.sleep(Math.min(4_000, d.propagationPollMs));
          sample = await samplePageAt(host, "/", address, d.transport).catch(() => sample);
        }
        const temp = tempCheck(address, report.domains.find((x) => x.hostname === host)?.baseline, sample ?? { status: null, hash: null, bytes: 0, title: null, location: null, truncated: false, error: "unreachable" }, d.now());
        if (temp.verdict === "differs") differs.push(host);
        report = withDomain(report, host, { temp }, d.now());
      }
      if (differs.length) out.push({ code: "temp_check_differs", details: { hostnames: differs } });
      await save(d, moveId, report);
    }
  } catch {
    out.push({ code: "dns_repoint_failed", details: {} });
  }
  return out;
}

// ───────────────────────────── the move ended badly ─────────────────────────────

/**
 * A move that was rolled back (or failed with the app still on the old server) while some names already point at the new one: the
 * report says which, and they are pointed back when the provider holds them and the owner asked for DNS to follow the app.
 */
export async function reportDomainsAfterRollback(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  const out: MoveWarningOut[] = [];
  try {
    const l = await load(d, moveId);
    if (!l?.app || l.app.serverId !== l.move.sourceServerId) return out; // the app is on the new server: DNS there is right
    const { move, app } = l;
    let report = l.report ?? emptyReport(d.now());
    const hosts = customHostsOf(app).slice(0, MAX_HOSTS);
    // from the names' point of view the "old" place is now the new server, and they must point at the old one again
    const wrong = l.to;
    const right = l.from;
    const suspects: string[] = [];
    const seenOf = new Map<string, { a: string[]; aaaa: string[] }>();
    for (const host of hosts) {
      const seen = await resolveBoth(d, host);
      seenOf.set(host, seen);
      const all = [...seen.a, ...seen.aaaa];
      const where = whereHostPoints(all, right, wrong);
      const cf = all.length > 0 && all.every((a) => isCloudflareEdgeIp(a));
      if (where === "target" || where === "mixed" || cf || report.domains.find((x) => x.hostname === host)?.early) suspects.push(host);
    }
    if (suspects.length === 0) return out;
    const results = await repointDomains({ db: d.prisma as never, dns: d.dns }, { appId: app.id, teamId: app.teamId, actorUserId: move.requestedBy, hosts: suspects, from: wrong, to: right, requested: move.repointDns });
    const back: string[] = [];
    const stuck: string[] = [];
    const failed: string[] = [];
    for (const r of results) {
      if (r.outcome === "already_target") continue; // it points at the old server: nothing to do
      const seen = seenOf.get(r.hostname) ?? { a: [], aaaa: [] };
      const where = whereHostPoints([...seen.a, ...seen.aaaa], right, wrong);
      if (r.outcome === "repointed") {
        back.push(r.hostname);
        report = withDomain(report, r.hostname, { dns: { ...dnsEntry(r), outcome: "repointed_back" } }, d.now());
      } else if (r.outcome === "failed") {
        failed.push(r.hostname);
        report = withDomain(report, r.hostname, { dns: dnsEntry(r) }, d.now());
      } else if (where === "target" || where === "mixed" || (r.reason === "not_requested" && r.records.length > 0)) {
        stuck.push(r.hostname);
        const records = r.records.length ? r.records : manualRecords(r.hostname, seen, wrong, right);
        report = withDomain(report, r.hostname, { dns: { ...dnsEntry(r), outcome: "points_at_target", records } }, d.now());
      }
    }
    if (stuck.length) out.push({ code: "dns_points_at_target", details: { hostnames: stuck } });
    if (back.length) out.push({ code: "dns_repointed_back", details: { hostnames: back } });
    if (failed.length) out.push({ code: "dns_repoint_back_failed", details: { hostnames: failed } });
    await save(d, moveId, report);
  } catch {
    /* the rollback itself is done; a name we could not look at is not worth failing it */
  }
  return out;
}
