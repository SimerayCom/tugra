import type { MoveCertReason, MoveDnsReason, MoveDnsRecord, MoveDnsWhere, MoveDomainBaseline, MoveDomainCert, MoveDomainReport, MoveDomainsReport, MoveDomainTemp } from "@tugra/shared";
import { allNoop, planRecords, stepAction, type LedgerRecord, type ProviderRec, type TargetIps } from "../cutover/cutover.logic";
import { isAlwaysBlockedIp, isIpv6, isPublicIp } from "../common/observed-ip";
import { comparePage, type PageSample } from "../migration-safety/verify-compare";

/**
 * The decisions of a move's domain work, as PURE functions (no I/O): which names belong to the app, what each DNS record
 * becomes, what a person must type when nothing is changed for them, how often a certificate may be asked for again and why
 * it was not issued. The runner and the certificate follow-up call these with what they read; the same functions are
 * the evidence the report shows.
 */

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The public hostnames an app serves (primary, www/root redirect pair, extras, domain rows), lower-case, valid names only. */
export function hostsOfApp(a: { domain: string | null; extraDomains: string[]; domainRedirect: string | null; domains: Array<{ hostname: string }> }): string[] {
  const out = new Set<string>();
  const add = (h: string | null | undefined) => {
    const v = (h ?? "").trim().toLowerCase();
    if (HOST_RE.test(v)) out.add(v);
  };
  add(a.domain);
  if (a.domain && a.domainRedirect) {
    const bare = a.domain.replace(/^www\./i, "");
    add(bare);
    add(`www.${bare}`);
  }
  for (const h of a.extraDomains) add(h);
  for (const d of a.domains) add(d.hostname);
  return [...out].sort();
}

/** The names whose DNS the owner controls: every served name except the app's generated (magic) one, which follows the server by itself. */
export function customHostsOf(a: { domain: string | null; domainKind: string; extraDomains: string[]; domainRedirect: string | null; domains: Array<{ hostname: string }> }): string[] {
  const magic = a.domainKind === "magic" ? (a.domain ?? "").trim().toLowerCase() : null;
  return hostsOfApp(a).filter((h) => h !== magic);
}

/** A server's addresses that the public internet can reach (the same filter the DNS auto-setup applies). */
export function serverIps(s: { publicIp: string | null; publicIpv6: string | null } | null | undefined): TargetIps {
  const routable = (ip: string | null | undefined): ip is string => !!ip && isPublicIp(ip) && !isAlwaysBlockedIp(ip);
  const v4 = s && routable(s.publicIp) && !isIpv6(s.publicIp) ? [s.publicIp] : [];
  const v6 = s && routable(s.publicIpv6) && isIpv6(s.publicIpv6) ? [s.publicIpv6] : [];
  return { v4, v6 };
}

/** Where a name points, judged from the addresses it resolves to. */
export function whereHostPoints(addrs: string[], from: TargetIps, to: TargetIps): MoveDnsWhere {
  if (addrs.length === 0) return "unknown";
  const f = new Set([...from.v4, ...from.v6]);
  const t = new Set([...to.v4, ...to.v6]);
  const inTo = addrs.filter((a) => t.has(a)).length;
  const inFrom = addrs.filter((a) => f.has(a)).length;
  if (inTo === addrs.length) return "target";
  if (inFrom === addrs.length) return "source";
  if (inTo > 0) return "mixed";
  if (inFrom > 0) return "mixed";
  return "other";
}

const toRecord = (s: LedgerRecord): MoveDnsRecord => {
  const v = s.new ?? s.old;
  return { type: s.type, name: s.name, oldValue: s.old?.content ?? null, newValue: s.new?.content ?? null, proxied: v ? v.proxied : null, ttl: v ? v.ttl : null };
};

export type RepointDecision =
  | { kind: "repoint"; steps: LedgerRecord[]; proxied: boolean; records: MoveDnsRecord[] }
  | { kind: "already_target"; proxied: boolean }
  | { kind: "skip"; reason: MoveDnsReason; proxied: boolean | null; records: MoveDnsRecord[] };

/**
 * What to do with the provider's records at ONE name when the app moves from `from` to `to`. A record is changed only when it
 * points at the old server (or already at the new one): an address that is neither (a CDN, another host, a load balancer) is
 * the owner's and is never touched, and a CNAME is left to the owner. The proxy flag and the TTL of each record are kept
 * (a proxied record stays proxied; Cloudflare keeps those at automatic).
 */
export function decideRepoint(hostname: string, before: ProviderRec[], from: TargetIps, to: TargetIps): RepointDecision {
  const name = hostname.toLowerCase();
  const at = before.filter((r) => r.name.toLowerCase() === name && (r.type === "A" || r.type === "AAAA" || r.type === "CNAME"));
  const proxied = at.length === 0 ? null : at.some((r) => r.proxied);
  const manual = (reason: MoveDnsReason): RepointDecision => ({ kind: "skip", reason, proxied, records: manualRecords(name, { a: at.filter((r) => r.type === "A").map((r) => r.content), aaaa: at.filter((r) => r.type === "AAAA").map((r) => r.content) }, from, to, at) });
  if (at.some((r) => r.type === "CNAME" && /\.cfargotunnel\.com\.?$/i.test(r.content))) return { kind: "skip", reason: "tunnel_routed", proxied, records: [] };
  if (to.v4.length === 0) return { kind: "skip", reason: "no_target_ip", proxied, records: [] };
  if (at.length === 0) return manual("no_record");
  if (at.some((r) => r.type === "CNAME")) return manual("cname_record");
  const known = new Set([...from.v4, ...from.v6, ...to.v4, ...to.v6]);
  if (at.some((r) => !known.has(r.content))) return manual("points_elsewhere");
  const first = at.find((r) => !r.proxied) ?? at[0];
  const plan = planRecords(before.filter((r) => r.name.toLowerCase() === name), to, { hostname: name, targetTtl: first.ttl, keepProxied: true, viaWildcard: false });
  if (plan.blocked) return { kind: "skip", reason: plan.blocked === "tunnel-routed" ? "tunnel_routed" : "no_target_ip", proxied, records: [] };
  if (allNoop(plan.steps)) return { kind: "already_target", proxied: proxied === true };
  return { kind: "repoint", steps: plan.steps, proxied: proxied === true, records: plan.steps.filter((s) => stepAction(s) !== "noop").map(toRecord) };
}

/**
 * The records a person types into their DNS panel when nothing was changed for them: one line per record, old value to new value.
 * `existing` (the provider's own rows, when known) lets the line carry the record's real proxy flag and TTL.
 */
export function manualRecords(hostname: string, resolved: { a: string[]; aaaa: string[] }, from: TargetIps, to: TargetIps, existing: ProviderRec[] = []): MoveDnsRecord[] {
  const name = hostname.toLowerCase();
  const out: MoveDnsRecord[] = [];
  const meta = (type: string) => {
    const e = existing.find((r) => r.type === type);
    return { proxied: e ? e.proxied : null, ttl: e ? e.ttl : null };
  };
  const cname = existing.find((r) => r.type === "CNAME");
  const pick = (seen: string[], own: string[], target: string[]): string | null => seen.find((x) => own.includes(x)) ?? seen.find((x) => !target.includes(x)) ?? own[0] ?? null;
  if (cname) out.push({ type: "CNAME", name, oldValue: cname.content, newValue: null, proxied: cname.proxied, ttl: cname.ttl });
  for (const ip of to.v4) {
    if (resolved.a.includes(ip)) continue;
    out.push({ type: "A", name, oldValue: pick(resolved.a, from.v4, to.v4), newValue: ip, ...meta("A") });
  }
  if (to.v6.length > 0) {
    for (const ip of to.v6) if (!resolved.aaaa.includes(ip)) out.push({ type: "AAAA", name, oldValue: pick(resolved.aaaa, from.v6, to.v6), newValue: ip, ...meta("AAAA") });
  } else {
    // the new server has no IPv6 address: an old AAAA record would keep sending IPv6 visitors to the old server
    const stale = resolved.aaaa.filter((x) => !to.v6.includes(x));
    for (const ip of stale) out.push({ type: "AAAA", name, oldValue: ip, newValue: null, ...meta("AAAA") });
  }
  return out;
}

// ── certificates: how often the proxy may be asked again ──

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Wait after the Nth ask (1-based) before the next one. The first four land in 22 minutes, then it slows down: Let's Encrypt allows 5 failed validations an hour per name. */
export const CERT_DELAYS_MS = [2 * MIN, 5 * MIN, 15 * MIN, 60 * MIN, 2 * HOUR, 4 * HOUR, 6 * HOUR] as const;
/** Asks of one name inside any hour: one under the Let's Encrypt limit of 5 failed validations. */
export const MAX_ASKS_PER_HOUR = 4;
/** Asks after which a name is given up (the delays above, then every 6 hours, inside the 24 hours the move is followed). */
export const MAX_CERT_ATTEMPTS = 9;
/** While the name does not point at the new server yet nothing is asked of Let's Encrypt: the address is only looked at again. */
export const DNS_RECHECK_MS = 2 * MIN;

export const certDelayMs = (attempts: number): number => CERT_DELAYS_MS[Math.min(Math.max(attempts, 1), CERT_DELAYS_MS.length) - 1];

export const asksInLastHour = (times: string[], now: Date): number => times.filter((t) => now.getTime() - new Date(t).getTime() < HOUR).length;

/** May the proxy be asked again for all of these names right now (none has used its hour's share)? */
export const canAskNow = (certs: Array<Pick<MoveDomainCert, "attemptTimes">>, now: Date): boolean => certs.every((c) => asksInLastHour(c.attemptTimes, now) < MAX_ASKS_PER_HOUR);

export const freshCert = (state: MoveDomainCert["state"], now: Date, extra: Partial<MoveDomainCert> = {}): MoveDomainCert => ({ state, attempts: 0, attemptTimes: [], nextAttemptAt: null, lastCheckedAt: now.toISOString(), ...extra });

/** One more ask was made: count it and schedule the next one (or give up after the last). */
export function afterAsk(c: MoveDomainCert, now: Date): MoveDomainCert {
  const attempts = c.attempts + 1;
  const times = [...c.attemptTimes, now.toISOString()].slice(-10);
  const exhausted = attempts >= MAX_CERT_ATTEMPTS;
  return { ...c, attempts, attemptTimes: times, state: exhausted ? "failed" : "pending", ...(exhausted ? { reason: c.reason ?? "not_issued" } : {}), nextAttemptAt: exhausted ? null : new Date(now.getTime() + certDelayMs(attempts)).toISOString(), lastCheckedAt: now.toISOString() };
}

/** Why no certificate was issued, from what was actually observed. */
export function certFailureReason(i: { dnsReady: boolean; proxied: boolean; caaBlocks: boolean; probe: { status: number | null; location?: string | null; cfMitigated?: boolean } | null }): MoveCertReason {
  if (!i.dnsReady) return "dns_not_propagated";
  if (i.caaBlocks) return "caa_blocks";
  const p = i.probe;
  if (p && (p.cfMitigated || (p.status !== null && [401, 403, 406, 429, 503].includes(p.status)))) return "challenge_blocked";
  if (p && i.proxied && p.status !== null && p.status >= 300 && p.status < 400 && /^https:/i.test(p.location ?? "")) return "proxy_redirect";
  return "not_issued";
}

// ── the page seen by address, against the page before the move ──

export function baselineOf(sample: PageSample, ctx: { dnsAt: MoveDnsWhere; proxied: boolean | null; resolved: string[]; now: Date }): MoveDomainBaseline {
  return { at: ctx.now.toISOString(), dnsAt: ctx.dnsAt, proxied: ctx.proxied, resolved: ctx.resolved.slice(0, 8), status: sample.status, hash: sample.hash, title: sample.title, location: sample.location, error: sample.error };
}

/** The temporary-address check: the status the new server gives by address, and whether it matches what the old server gave before the move. Never a pass without evidence. */
export function tempCheck(address: string, baseline: MoveDomainBaseline | undefined, target: PageSample, now: Date): MoveDomainTemp {
  const base = { address, status: target.status, baselineStatus: baseline?.status ?? null, checkedAt: now.toISOString() };
  if (target.error || target.status === null) return { ...base, verdict: "unknown", code: "target-unreachable" };
  if (!baseline) return { ...base, verdict: "unknown", code: "no-baseline" };
  if (baseline.dnsAt === "target") return { ...base, verdict: "unknown", code: "baseline-was-target" };
  const v = comparePage({ status: baseline.status, hash: baseline.hash, bytes: 0, title: baseline.title, location: baseline.location, truncated: false, error: baseline.error }, target);
  return { ...base, verdict: v.verdict, code: v.code };
}

// ── the stored report ──

export const emptyReport = (now: Date): MoveDomainsReport => ({ v: 1, updatedAt: now.toISOString(), domains: [] });

export function parseReport(v: unknown): MoveDomainsReport | null {
  const o = v as Partial<MoveDomainsReport> | null;
  return o && typeof o === "object" && o.v === 1 && Array.isArray(o.domains) ? (o as MoveDomainsReport) : null;
}

/** The report with `patch` merged into the entry for `hostname` (added when missing). Pure: returns a new report. */
export function withDomain(report: MoveDomainsReport | null, hostname: string, patch: Partial<MoveDomainReport>, now: Date): MoveDomainsReport {
  const base = report ?? emptyReport(now);
  const has = base.domains.some((d) => d.hostname === hostname);
  const domains = has ? base.domains.map((d) => (d.hostname === hostname ? { ...d, ...patch, hostname } : d)) : [...base.domains, { ...patch, hostname }];
  return { v: 1, updatedAt: now.toISOString(), domains };
}
