import type { MoveDnsLedger, MoveDomainReport, MoveDomainsReport } from "@tugra/shared";
import { isCloudflareEdgeIp } from "@tugra/shared";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { DnsLookupService } from "../dns/dns-lookup.service";
import type { ProviderRec } from "../cutover/cutover.logic";
import { realTransport, samplePageAt, type PageTransport } from "../migration-safety/preview-fetch";
import { memoryAcmeStore, prismaAcmeStore } from "./acme-reservations";
import type { AcmeStore } from "./acme-budget";
import { buildTempProbeScript, parseTempProbe, tempProbeOk } from "./move-temp-probe";
import { dnsReadiness, runCertRound, type CertDeps, type CertHost } from "./move-domain-cert";
import { aliasHostsOf, baselineOf, customHostsOf, emptyReport, hostsOfApp, parseReport, planFromPublic, serverIps, snapOf, tempCheck, whereHostPoints, withDomain, type PublicObservation } from "./move-domain-plan";
import { ledgerZoneDelegated, readProviderRecords, repointDomains, restoreDomains, type DelegationLookup, type DomainDnsResult, type MoveDnsApi } from "./move-dns";

/**
 * The domain work of a move, in three moments: before anything stops (what each name points at and what its page looks like on the old
 * server), when the app runs on the new server (repoint the DNS, wait for it to be seen, get the certificates, look at the page by address) and
 * when a move ends badly (restore what this move wrote; report what someone else switched). All results are stored on the AppMove row
 * (`domainsReport`) and handed back as warnings; nothing here throws, a hiccup in a name is a line in the report, never a reason to roll a
 * working move back.
 */

export interface MoveWarningOut {
  code: "dns_repoint_failed" | "dns_manual_repoint" | "dns_review_required" | "dns_switched_early" | "dns_points_at_target" | "dns_repointed_back" | "dns_repoint_back_failed" | "cert_pending" | "cert_failed" | "temp_check_differs" | "temp_probe_failed";
  details: Record<string, unknown>;
}

export interface DomainsDeps {
  prisma: PrismaService;
  dns: MoveDnsApi;
  lookup: CertDeps["lookup"] & DelegationLookup & { resolve4(h: string): Promise<string[]>; resolveCname(h: string): Promise<string[]> };
  transport: PageTransport;
  sendAgent: CertDeps["sendAgent"];
  /** Moves whose temporary-address probe could not be read or kept in this run: they count as failed for every later decision (fail closed). */
  probeLost?: Set<string>;
  /** The durable Let's Encrypt budget. */
  store: AcmeStore;
  /** Every name the new server's proxy has a route for (see CertDeps.serverHosts). */
  serverHosts?(serverId: string): Promise<string[]>;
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
    store: base.prisma.acmeReservation ? prismaAcmeStore(base.prisma) : memoryAcmeStore(),
    serverHosts: async (serverId) => {
      const apps = await base.prisma.application.findMany({
        where: { serverId, clusterId: null, https: true, certPem: null, dnsChallenge: false, status: "RUNNING" },
        select: { domain: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
      });
      return [...new Set(apps.flatMap((a) => hostsOfApp({ domain: a.domain, extraDomains: a.extraDomains, domainRedirect: a.domainRedirect, domains: a.domains })))];
    },
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    propagationWaitMs: process.env.NODE_ENV === "test" ? 0 : 90_000,
    propagationPollMs: 5_000,
    settleMs: process.env.NODE_ENV === "test" ? 0 : 10_000,
  };
}

const CONCURRENCY = 4;

/** Run `fn` over all items, a few at a time, never dropping one. */
async function inBatches<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) out.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(fn))));
  return out;
}

async function load(d: DomainsDeps, moveId: string) {
  const move = await d.prisma.appMove.findUnique({ where: { id: moveId } });
  if (!move) return null;
  const app = await d.prisma.application.findUnique({
    where: { id: move.appId },
    select: { id: true, teamId: true, serverId: true, https: true, certPem: true, dnsChallenge: true, domain: true, domainKind: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
  });
  const [src, dst] = await Promise.all([
    d.prisma.server.findUnique({ where: { id: move.sourceServerId }, select: { publicIp: true, publicIpv6: true, reportedIps: true } }),
    d.prisma.server.findUnique({ where: { id: move.targetServerId }, select: { publicIp: true, publicIpv6: true, reportedIps: true } }),
  ]);
  return { move, app, from: serverIps(src), to: serverIps(dst), report: parseReport(move.domainsReport) };
}

/** The earliest time a name still needs a look (the follow-up's indexed queue), or null when nothing is open. */
export function nextCertDue(report: MoveDomainsReport, now: Date): Date | null {
  let min: number | null = null;
  for (const d of report.domains) {
    const c = d.cert;
    if (!c || (c.state !== "pending" && c.state !== "waiting_dns")) continue;
    const t = c.nextAttemptAt ? new Date(c.nextAttemptAt).getTime() : now.getTime();
    min = min === null ? t : Math.min(min, t);
  }
  return min === null ? null : new Date(min);
}

async function save(d: DomainsDeps, moveId: string, report: MoveDomainsReport): Promise<void> {
  await d.prisma.appMove.update({ where: { id: moveId }, data: { domainsReport: report as unknown as Prisma.InputJsonValue, certNextAt: nextCertDue(report, d.now()) } });
}

/** Names another app is also configured with (its domain, extra domains, redirect pair or Domain rows): this move has no authority over their records. */
async function competingHosts(d: DomainsDeps, app: { id: string }, hosts: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (hosts.length === 0) return out;
  const names = new Set<string>();
  for (const h of hosts) {
    names.add(h);
    names.add(h.replace(/^www\./, ""));
    names.add(`www.${h.replace(/^www\./, "")}`);
  }
  const list = [...names];
  const others = await d.prisma.application.findMany({
    where: { id: { not: app.id }, OR: [{ domain: { in: list } }, { extraDomains: { hasSome: list } }, { domains: { some: { hostname: { in: list } } } }] },
    select: { domain: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
  });
  const claimed = new Set(others.flatMap((o) => hostsOfApp({ domain: o.domain ?? null, extraDomains: o.extraDomains ?? [], domainRedirect: o.domainRedirect ?? null, domains: o.domains ?? [] })));
  for (const h of hosts) if (claimed.has(h)) out.add(h);
  return out;
}

const asRecs = (r: ProviderRec[]) => r.filter((x) => x.type === "A" || x.type === "AAAA").map((x) => x.content);

/** What public DNS shows for a name, every resolver asked, a missing answer kept as unknown. */
async function observeHost(d: DomainsDeps, host: string): Promise<PublicObservation> {
  const [a, g] = await Promise.all([d.lookup.observe(host, "A").catch(() => null), d.lookup.observe(host, "AAAA").catch(() => null)]);
  const cname = await d.lookup.resolveCname(host).catch(() => null);
  const labels = host.split(".");
  // a random sibling under the same parent that also resolves means a wildcard record may be behind the answer
  const wild = labels.length > 2 ? await d.lookup.resolve4(`tugra-nx-${Math.random().toString(36).slice(2, 10)}.${labels.slice(1).join(".")}`).then((x) => x.length > 0, () => true) : false;
  const answers = a && g ? [...Object.values(a.public), a.authoritative, ...Object.values(g.public), g.authoritative] : [];
  const pick = (o: typeof a) => (o ? [...new Set([...Object.values(o.public), o.authoritative].flatMap((x) => (x.ok ? x.addresses : [])))] : []);
  return { a: pick(a), aaaa: pick(g), cname: cname ?? [], wildcardSuspect: wild, unknown: !a || !g || cname === null || answers.some((x) => !x.ok) };
}

// ───────────────────────────── before anything stops ─────────────────────────────

/**
 * What every custom name points at right now (the provider's records when one holds the name, else public DNS) and the page the OLD server
 * serves for it, read from the old server's own address with the name as host (not through public DNS, which may be a cache or an edge): the
 * baseline the page by address is compared with, and the proof of a name that was switched to the new server early. A page that cannot be read
 * from the old server is stored as unknown.
 */
export async function captureDomainBaseline(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  try {
    const l = await load(d, moveId);
    if (!l?.app) return [];
    const hosts = customHostsOf(l.app);
    if (hosts.length === 0) return [];
    let report = l.report ?? emptyReport(d.now());
    const early: string[] = [];
    const sourceIp = l.from.v4[0] ?? l.from.v6[0];
    const probes = await inBatches(hosts, async (host) => {
      const recs = await readProviderRecords({ db: d.prisma as never, dns: d.dns, lookup: d.lookup }, { appId: l.app!.id, teamId: l.app!.teamId, actorUserId: l.move.requestedBy }, host);
      const obs = await observeHost(d, host);
      const seen = [...obs.a, ...obs.aaaa];
      const provider = recs ? recs.filter((r) => r.type === "A" || r.type === "AAAA") : [];
      const proxied = recs ? (provider.length > 0 ? provider.some((r) => r.proxied) : null) : seen.length > 0 && seen.every((a) => isCloudflareEdgeIp(a)) ? true : null;
      const dnsAt = provider.length > 0 ? whereHostPoints(asRecs(provider), l.from, l.to) : obs.unknown ? "unknown" : proxied ? "other" : whereHostPoints(seen, l.from, l.to);
      const sample = sourceIp
        ? await samplePageAt(host, "/", sourceIp, d.transport, { publicOnly: true }).catch(() => ({ status: null, hash: null, bytes: 0, title: null, location: null, truncated: false, error: "unreachable" }))
        : { status: null, hash: null, bytes: 0, title: null, location: null, truncated: false, error: "unknown" };
      return { host, seen, proxied, dnsAt, sample, records: recs ? snapOf(recs) : undefined };
    });
    for (const p of probes) {
      const isEarly = p.dnsAt === "target" || (p.dnsAt === "mixed" && p.seen.some((a) => [...l.to.v4, ...l.to.v6].includes(a)));
      if (isEarly) early.push(p.host);
      report = withDomain(report, p.host, { baseline: baselineOf(p.sample, { dnsAt: p.dnsAt, proxied: p.proxied, resolved: p.seen, now: d.now(), from: sourceIp ? "source_ip" : "unknown", ...(p.records ? { providerRecords: p.records } : {}) }), ...(isEarly ? { early: true } : {}) }, d.now());
    }
    await save(d, moveId, report);
    return early.length ? [{ code: "dns_switched_early", details: { hostnames: early } }] : [];
  } catch {
    return [];
  }
}

// ───────────────────────────── the app runs on the new server ─────────────────────────────

const dnsEntry = (r: DomainDnsResult): NonNullable<MoveDomainReport["dns"]> => ({
  outcome: r.outcome,
  ...(r.reason ? { reason: r.reason } : {}),
  records: r.records,
  proxied: r.proxied,
  ...(r.detail ? { detail: r.detail } : {}),
  ...(r.observed?.length ? { observed: r.observed } : {}),
});

const ledgersOf = (report: MoveDomainsReport): Map<string, MoveDnsLedger> => new Map(report.domains.filter((x) => x.ledger).map((x) => [x.hostname, x.ledger!]));

/** The app runs on the new server now: it was running before the move, or its domain work was deferred until the project that moved it had started it again. */
const servesNow = (move: { prevStatus: string; plan: unknown }): boolean => move.prevStatus === "RUNNING" || (move.plan as { deferDomains?: unknown } | null)?.deferDomains === true;

export async function finalizeDomains(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  const out: MoveWarningOut[] = [];
  try {
    const l = await load(d, moveId);
    if (!l?.app) return out;
    const { move, app, from, to } = l;
    let report = l.report ?? emptyReport(d.now());
    const custom = customHostsOf(app);
    const aliases = aliasHostsOf(app);
    const all = hostsOfApp(app);
    // always toward this move's own target; the project move labels the steps of its undo moves as reverse
    const direction = "forward" as const;

    // 1. DNS. A name already done by an earlier pass of this step (a restart) is not planned again; a half-written one is finished by its ledger.
    const done = (h: string) => ["repointed", "already_target", "repointed_back"].includes(report.domains.find((x) => x.hostname === h)?.dns?.outcome ?? "");
    let todo = custom.filter((h) => !done(h));
    const competing = await competingHosts(d, app, [...custom, ...aliases]).catch(() => new Set<string>(custom));
    const results: DomainDnsResult[] = [];

    // The new server did not answer for this app through its own address: no record is written automatically. The names stay where they are,
    // each one reported (with the probe's status) for the owner to decide.
    const lostProbe = d.probeLost?.has(moveId) === true;
    const failedProbe = move.repointDns ? (report.domains.find((x) => x.probe && !x.probe.ok)?.probe ?? (lostProbe ? { address: "", status: null, ok: false, checkedAt: d.now().toISOString() } : null)) : null;
    if (failedProbe) {
      const detail = failedProbe.status ? `HTTP ${failedProbe.status}` : "no answer";
      const held = [...todo, ...aliases.filter((h) => !report.domains.find((x) => x.hostname === h)?.dns && !todo.includes(h))];
      for (const hostname of held) results.push({ hostname, outcome: "review", reason: "target_not_serving", records: [], proxied: null, detail });
      todo = [];
    }
    // an undo (the owner moves the app back): what the forward move wrote is put back from ITS ledger, with the same RRset check as a rollback.
    // That restores a deleted AAAA too, which a fresh plan toward an IPv4-only target could never know about. Only the undo operation does this,
    // and it names the forward move it reverses (written with its own row): an ordinary move back is planned afresh, never from history.
    const undoOf = typeof (move.plan as { undoOf?: unknown } | null)?.undoOf === "string" ? (move.plan as { undoOf: string }).undoOf : null;
    if (!failedProbe && move.repointDns && undoOf) {
      const fwd = await d.prisma.appMove
        .findFirst({ where: { id: undoOf, appId: move.appId, sourceServerId: move.targetServerId, targetServerId: move.sourceServerId, phase: "COMPLETED" }, select: { id: true, domainsReport: true } })
        .catch(() => null);
      let fwdReport = parseReport(fwd?.domainsReport);
      // Each name is judged right before ITS OWN write: a claim by another app or a delegation that changed while earlier names were being
      // restored counts. A name that fails either check is not restored from history: it is planned afresh below (where the same guards leave it to the owner).
      const restored = new Set<string>();
      if (fwd && fwdReport) {
        for (const [h, g] of ledgersOf(fwdReport)) {
          if (!todo.includes(h) || !g.steps.some((x) => (x.written || x.intent) && !x.restored)) continue;
          const claimed = await competingHosts(d, app, [h]).catch(() => new Set<string>([h]));
          if (claimed.has(h)) {
            competing.add(h);
            continue;
          }
          if (!(await ledgerZoneDelegated({ dns: d.dns, lookup: d.lookup }, { teamId: app.teamId, actorUserId: move.requestedBy }, h, g))) continue;
          restored.add(h);
          results.push(
            ...(await restoreDomains(
              { dns: d.dns },
              {
                actorUserId: move.requestedBy,
                ledgers: new Map([[h, g]]),
                onLedger: async (host, ledger) => {
                  fwdReport = withDomain(fwdReport, host, { ledger: JSON.parse(JSON.stringify(ledger)) as MoveDnsLedger }, d.now());
                  await d.prisma.appMove.update({ where: { id: fwd.id }, data: { domainsReport: fwdReport as unknown as Prisma.InputJsonValue } });
                },
              },
            )),
          );
        }
        todo = todo.filter((h) => !restored.has(h));
      }
    }
    const snapshots = new Map(report.domains.filter((x) => x.baseline?.providerRecords).map((x) => [x.hostname, x.baseline!.providerRecords!]));
    if (!failedProbe) results.push(
      ...(await repointDomains(
        { db: d.prisma as never, dns: d.dns, lookup: d.lookup },
        {
          appId: app.id,
          teamId: app.teamId,
          actorUserId: move.requestedBy,
          hosts: todo,
          aliases: aliases.filter((h) => !report.domains.find((x) => x.hostname === h)?.dns),
          competing,
          from,
          to,
          requested: move.repointDns,
          direction,
          snapshots,
          ledgers: ledgersOf(report),
          onLedger: async (host, ledger) => {
            report = withDomain(report, host, { ledger: JSON.parse(JSON.stringify(ledger)) as MoveDnsLedger }, d.now());
            await save(d, moveId, report);
          },
        },
      )),
    );
    for (const r of results) {
      let res = r;
      if (res.outcome === "manual" && res.records.length === 0) {
        // no provider holds this name: only an answer that is clearly the old server's own, at this exact name, becomes instructions
        const plan = planFromPublic(await observeHost(d, res.hostname), from, to);
        if (plan.kind === "already_target") res = { ...res, outcome: "already_target" };
        else if (plan.kind === "review") res = { ...res, outcome: "review", reason: plan.reason, observed: plan.observed };
        else res = { ...res, records: plan.records.map((x) => ({ ...x, name: res.hostname })) };
      }
      const prev = report.domains.find((x) => x.hostname === res.hostname);
      const early = prev?.early === true || (res.outcome === "already_target" && prev?.dns?.outcome !== "repointed");
      report = withDomain(report, res.hostname, { dns: { ...dnsEntry(res), direction }, ...(early ? { early: true } : {}) }, d.now());
    }
    const dnsOf = (h: string) => report.domains.find((x) => x.hostname === h)?.dns;
    const failed = custom.filter((h) => dnsOf(h)?.outcome === "failed");
    const manual = custom.filter((h) => dnsOf(h)?.outcome === "manual" && (dnsOf(h)?.records.length ?? 0) > 0);
    const reviewed = [...custom, ...aliases].filter((h) => dnsOf(h)?.outcome === "review");
    if (failed.length) out.push({ code: "dns_repoint_failed", details: { hostnames: failed } });
    if (manual.length) out.push({ code: "dns_manual_repoint", details: { ip: to.v4[0] ?? to.v6[0] ?? null, hostnames: manual } });
    if (reviewed.length) out.push({ code: "dns_review_required", details: { hostnames: reviewed } });
    const early = custom.filter((h) => report.domains.find((x) => x.hostname === h)?.early);
    if (early.length) out.push({ code: "dns_switched_early", details: { hostnames: early } });
    await save(d, moveId, report);

    // 2. certificates: wait (bounded) for the repointed names to be seen, then ask. What is left is the follow-up's.
    // a stopped app serves nothing on the new server: there is no certificate to get and no page to read
    const serving = servesNow(move);
    if (serving && app.https !== false && all.length > 0) {
      const magic = app.domainKind === "magic" ? (app.domain ?? "").toLowerCase() : null;
      const certHosts: CertHost[] = all.map((host) => {
        const dn = dnsOf(host);
        return {
          host,
          proxied: dn?.proxied ?? null,
          providerOk: dn?.outcome === "repointed" || dn?.outcome === "already_target" || dn?.outcome === "repointed_back",
          customCert: !!app.certPem,
          dnsChallenge: app.dnsChallenge,
          magic: host === magic,
          prior: report.domains.find((x) => x.hostname === host)?.cert,
        };
      });
      const waiting = certHosts.filter((h) => !h.magic && !h.customCert && !h.dnsChallenge && h.proxied !== true && dnsOf(h.host)?.outcome !== "manual" && dnsOf(h.host)?.outcome !== "review");
      const certDeps: CertDeps = { lookup: d.lookup, transport: d.transport, sendAgent: d.sendAgent, store: d.store, now: d.now, sleep: d.sleep };
      const until = d.now().getTime() + d.propagationWaitMs;
      for (let pending = waiting; pending.length > 0 && d.now().getTime() < until; ) {
        const checks = await Promise.all(pending.map(async (h) => ({ h, r: await dnsReadiness(d.lookup, h.host, to, { proxied: h.proxied, providerOk: h.providerOk === true }) })));
        pending = checks.filter((c) => !c.r.ready).map((c) => c.h);
        if (pending.length > 0) await d.sleep(d.propagationPollMs);
      }
      const round = await runCertRound(certDeps, move.targetServerId, to, certHosts, { force: true, settleMs: d.settleMs, moveId });
      // the order the deploy itself triggered counts against the budget too: booked with what became of it
      const ids = await d.store.reserve(all.map((host) => ({ serverId: move.targetServerId, hostname: host, kind: "deploy" as const, moveId })), d.now()).catch(() => [] as string[]);
      for (let i = 0; i < ids.length; i++) {
        const c = round.get(all[i]);
        await d.store.settle(ids[i], c?.state === "issued" && c.attempts === 0 ? "issued" : "failed", null, d.now()).catch(() => undefined);
      }
      for (const [host, cert] of round) report = withDomain(report, host, { cert }, d.now());
      const pend = [...round].filter(([, c]) => c.state === "pending" || c.state === "waiting_dns").map(([h]) => h);
      const bad = [...round].filter(([, c]) => c.state === "failed").map(([h]) => h);
      if (pend.length) out.push({ code: "cert_pending", details: { hostnames: pend } });
      if (bad.length) out.push({ code: "cert_failed", details: { hostnames: bad } });
      await save(d, moveId, report);
    }

    // 3. the page by address: what the new server answers for each name, against the page the old one gave
    const address = to.v4[0] ?? to.v6[0];
    if (serving && address) {
      const temps = await inBatches(custom, async (host) => {
        let sample = await samplePageAt(host, "/", address, d.transport, { publicOnly: true }).catch(() => null);
        for (let i = 0; i < 2 && (!sample || sample.status === null || sample.status >= 502); i++) {
          await d.sleep(Math.min(4_000, d.propagationPollMs));
          sample = await samplePageAt(host, "/", address, d.transport, { publicOnly: true }).catch(() => sample);
        }
        return { host, temp: tempCheck(address, report.domains.find((x) => x.hostname === host)?.baseline, sample ?? { status: null, hash: null, bytes: 0, title: null, location: null, truncated: false, error: "unreachable" }, d.now()) };
      });
      const differs = temps.filter((t) => t.temp.verdict === "differs").map((t) => t.host);
      for (const t of temps) report = withDomain(report, t.host, { temp: t.temp }, d.now());
      if (differs.length) out.push({ code: "temp_check_differs", details: { hostnames: differs } });
      await save(d, moveId, report);
    }
  } catch {
    out.push({ code: "dns_repoint_failed", details: {} });
  }
  return out;
}

/**
 * After the app's own deploy on the target and BEFORE any DNS step: ask the new server once for the app's name by its address (the generated
 * host, or the first custom name, resolved to the target's address) and keep what it said in the report. A name it does not answer for is a
 * warning with the status, never a reason to roll the move back. An app with no name (a worker, a host-port app), a stopped app and a
 * target with no address have nothing to ask.
 */
export async function probeTempAddress(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  try {
    const l = await load(d, moveId);
    if (!l?.app || !servesNow(l.move) || l.app.serverId !== l.move.targetServerId) return [];
    const host = (l.app.domain ?? "").trim().toLowerCase();
    const address = l.to.v4[0] ?? l.to.v6[0];
    if (!host || !address) return [];
    const out = await d.sendAgent(l.move.targetServerId, buildTempProbeScript({ host, address, https: l.app.https !== false }));
    const answer = out === null ? null : parseTempProbe(out);
    const ok = tempProbeOk(answer);
    const status = answer?.status ?? null;
    const report = withDomain(l.report ?? emptyReport(d.now()), host, { probe: { address, status, ok, checkedAt: d.now().toISOString() } }, d.now());
    // A result that cannot be kept cannot be relied on later (DNS and the source's cleanup read it from the store): it counts as failed for this run.
    try {
      await save(d, moveId, report);
    } catch {
      d.probeLost?.add(moveId);
    }
    return ok && !d.probeLost?.has(moveId) ? [] : [{ code: "temp_probe_failed", details: { hostname: host, status } }];
  } catch {
    d.probeLost?.add(moveId); // unknown is not "fine": nothing automatic follows
    return [];
  }
}

/**
 * The project says the writer never started again on the new server (its redeploy did not succeed, or the app is not running): the answer of a
 * proxy for a name with no app behind it would prove nothing, so nothing is asked. The probe is recorded as failed.
 */
export async function recordNotServing(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  try {
    const l = await load(d, moveId);
    if (!l?.app || l.app.serverId !== l.move.targetServerId) return [];
    const host = (l.app.domain ?? "").trim().toLowerCase();
    const address = l.to.v4[0] ?? l.to.v6[0];
    if (!host || !address) return [];
    const report = withDomain(l.report ?? emptyReport(d.now()), host, { probe: { address, status: null, ok: false, checkedAt: d.now().toISOString() } }, d.now());
    try {
      await save(d, moveId, report);
    } catch {
      d.probeLost?.add(moveId);
    }
    return [{ code: "temp_probe_failed", details: { hostname: host, status: null } }];
  } catch {
    d.probeLost?.add(moveId);
    return [];
  }
}

// ───────────────────────────── the move ended badly ─────────────────────────────

/**
 * A move that is being rolled back (or failed with the app still on the old server). Only what THIS move wrote is put back, judged by its
 * stored ledger and only where a record is still what the move left; it runs while the move still holds the active-move lock. A name that
 * was switched to the new server by someone else (or by a record the move never wrote) is reported for the owner, with nothing to copy.
 */
export async function reportDomainsAfterRollback(d: DomainsDeps, moveId: string): Promise<MoveWarningOut[]> {
  const out: MoveWarningOut[] = [];
  try {
    const l = await load(d, moveId);
    if (!l?.app || l.app.serverId !== l.move.sourceServerId) return out; // the app is on the new server: DNS there is right
    const { move, app, to } = l;
    let report = l.report ?? emptyReport(d.now());
    const back: string[] = [];
    const stuck: string[] = [];
    const failed: string[] = [];

    // 1. what this move wrote, by its ledger
    const results = await restoreDomains(
      { dns: d.dns },
      {
        actorUserId: move.requestedBy,
        ledgers: ledgersOf(report),
        onLedger: async (host, ledger) => {
          report = withDomain(report, host, { ledger: JSON.parse(JSON.stringify(ledger)) as MoveDnsLedger }, d.now());
          await save(d, moveId, report);
        },
      },
    );
    for (const r of results) {
      if (r.outcome === "repointed_back") back.push(r.hostname);
      else if (r.outcome === "failed") failed.push(r.hostname);
      else stuck.push(r.hostname);
      report = withDomain(report, r.hostname, { dns: { ...dnsEntry(r), direction: "reverse" } }, d.now());
    }

    // 2. names switched by someone else: reported, never written
    const handled = new Set(results.map((r) => r.hostname));
    for (const host of customHostsOf(app)) {
      if (handled.has(host)) continue;
      const entry = report.domains.find((x) => x.hostname === host);
      const obs = await observeHost(d, host);
      const seen = [...obs.a, ...obs.aaaa];
      const at = whereHostPoints(seen, l.from, to);
      if (obs.unknown) continue;
      const pointsAtTarget = at === "target" || at === "mixed";
      // a name behind a proxy shows edge addresses: only the baseline's early flag says it was switched
      if (!pointsAtTarget && !(entry?.early && seen.every((a) => isCloudflareEdgeIp(a)))) continue;
      stuck.push(host);
      report = withDomain(report, host, { dns: { outcome: "points_at_target", reason: "unverified", records: [], proxied: null, observed: seen, direction: "reverse" } }, d.now());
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
