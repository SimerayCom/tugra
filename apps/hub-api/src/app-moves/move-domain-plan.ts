import { isCloudflareEdgeIp, type MoveCertReason, type MoveDnsLedgerStep, type MoveDnsReason, type MoveDnsSnapRecord, type MoveDnsRecord, type MoveDnsWhere, type MoveDomainBaseline, type MoveDomainCert, type MoveDomainReport, type MoveDomainsReport, type MoveDomainTemp } from "@tugra/shared";
import type { ProviderRec, TargetIps } from "../cutover/cutover.logic";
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

/** The names the app itself is configured with (primary, extra domains, domain rows), except its generated (magic) one. Only these are ever written. */
export function customHostsOf(a: { domain: string | null; domainKind: string; extraDomains: string[]; domains: Array<{ hostname: string }> }): string[] {
  const magic = a.domainKind === "magic" ? (a.domain ?? "").trim().toLowerCase() : null;
  return hostsOfApp({ domain: a.domain, extraDomains: a.extraDomains, domainRedirect: null, domains: a.domains }).filter((h) => h !== magic);
}

/** The www/root partner a redirect pair serves: Tugra answers for it, but nothing says its DNS record belongs to this app, so it is reviewed, never written. */
export function aliasHostsOf(a: { domain: string | null; domainKind: string; extraDomains: string[]; domainRedirect: string | null; domains: Array<{ hostname: string }> }): string[] {
  const explicit = new Set(customHostsOf(a));
  const magic = a.domainKind === "magic" ? (a.domain ?? "").trim().toLowerCase() : null;
  return hostsOfApp(a).filter((h) => !explicit.has(h) && h !== magic);
}

/** A server's addresses that the public internet can reach (the same filter the DNS auto-setup applies), and whether its IPv6 situation is established. */
export interface ServerAddrs extends TargetIps {
  /** The server has the listed IPv6 address, or its agent reported its interface addresses and none is a public IPv6: an old AAAA record may be removed. */
  v6Known: boolean;
}
export function serverIps(s: { publicIp: string | null; publicIpv6: string | null; reportedIps?: string[] } | null | undefined): ServerAddrs {
  const routable = (ip: string | null | undefined): ip is string => !!ip && isPublicIp(ip) && !isAlwaysBlockedIp(ip);
  const v4 = s && routable(s.publicIp) && !isIpv6(s.publicIp) ? [s.publicIp] : [];
  const v6 = s && routable(s.publicIpv6) && isIpv6(s.publicIpv6) ? [s.publicIpv6] : [];
  const reported = s?.reportedIps ?? [];
  const v6Known = v6.length > 0 || (reported.length > 0 && !reported.some((ip) => isIpv6(ip) && routable(ip)));
  return { v4, v6, v6Known };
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

const toRecord = (s: MoveDnsLedgerStep): MoveDnsRecord => ({ type: s.type, name: s.name, oldValue: s.old.content, newValue: s.new?.content ?? null, proxied: s.new ? s.new.proxied : s.old.proxied, ttl: s.new ? s.new.ttl : s.old.ttl });

export type RepointDecision =
  | { kind: "repoint"; steps: MoveDnsLedgerStep[]; proxied: boolean; records: MoveDnsRecord[]; /** the RRset as read, and as it should be once the steps are written */ before: MoveDnsSnapRecord[]; after: MoveDnsSnapRecord[] }
  | { kind: "already_target"; proxied: boolean }
  | { kind: "review"; reason: MoveDnsReason; proxied: boolean | null; observed: string[] };

/**
 * What to do with the provider's records at ONE name (that is verifiably the app's own) when the app moves from `from` to `to`. Only an
 * exact-name A or AAAA record that holds one of the old server's own addresses is ever changed, and only its content: its proxy flag and its
 * TTL stay what they are. Anything else at the name (a foreign address, a CNAME, a mix, a count that does not line up, an IPv6 situation that
 * is not established) is left alone and reviewed by a person; no instruction to change or remove it is ever produced.
 */
export function decideRepoint(hostname: string, before: ProviderRec[], from: ServerAddrs, to: ServerAddrs): RepointDecision {
  const name = hostname.toLowerCase();
  const at = before.filter((r) => r.name.toLowerCase() === name && (r.type === "A" || r.type === "AAAA" || r.type === "CNAME"));
  const proxied = at.length === 0 ? null : at.some((r) => r.proxied);
  const observed = at.map((r) => r.content);
  const review = (reason: MoveDnsReason): RepointDecision => ({ kind: "review", reason, proxied, observed });
  if (at.some((r) => r.type === "CNAME" && /\.cfargotunnel\.com\.?$/i.test(r.content))) return review("tunnel_routed");
  if (at.length === 0) return review("no_record");
  if (at.some((r) => r.type === "CNAME")) return review("cname_record");
  if (to.v4.length === 0) return review("no_target_ip");
  const f4 = new Set(from.v4), t4 = new Set(to.v4), f6 = new Set(from.v6), t6 = new Set(to.v6);
  const known = new Set([...f4, ...t4, ...f6, ...t6]);
  if (at.some((r) => !known.has(r.content))) return review("points_elsewhere");
  const own = (r: ProviderRec): MoveDnsLedgerStep["old"] => ({ content: r.content, ttl: r.ttl, proxied: r.proxied });
  const steps: MoveDnsLedgerStep[] = [];
  const byId = (xs: ProviderRec[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
  const A = at.filter((r) => r.type === "A");
  const aSrc = A.filter((r) => f4.has(r.content));
  if (aSrc.length > 0) {
    if (A.some((r) => t4.has(r.content)) || aSrc.length !== to.v4.length) return review("unverified");
    byId(aSrc).forEach((r, i) => steps.push({ type: "A", name, recordId: r.id, old: own(r), new: { ...own(r), content: to.v4[i] }, written: false }));
  }
  const G = at.filter((r) => r.type === "AAAA");
  const gSrc = G.filter((r) => f6.has(r.content));
  if (gSrc.length > 0) {
    if (G.some((r) => t6.has(r.content))) return review("unverified");
    if (to.v6.length > 0) {
      if (gSrc.length !== to.v6.length) return review("unverified");
      byId(gSrc).forEach((r, i) => steps.push({ type: "AAAA", name, recordId: r.id, old: own(r), new: { ...own(r), content: to.v6[i] }, written: false }));
    } else if (to.v6Known) {
      for (const r of byId(gSrc)) steps.push({ type: "AAAA", name, recordId: r.id, old: own(r), new: null, written: false });
    } else return review("ipv6_unverified");
  }
  if (steps.length === 0) return { kind: "already_target", proxied: proxied === true };
  const snap = snapOf(at);
  return { kind: "repoint", steps, proxied: proxied === true, records: steps.map(toRecord), before: snap, after: afterOf(snap, steps) };
}

/** A provider's records as evidence: id, type, content, TTL and proxy flag of each. */
export function snapOf(recs: ProviderRec[]): MoveDnsSnapRecord[] {
  return recs.filter((r) => r.type === "A" || r.type === "AAAA" || r.type === "CNAME").map((r) => ({ type: r.type as MoveDnsSnapRecord["type"], recordId: r.id, content: r.content, ttl: r.ttl, proxied: r.proxied }));
}

/** The RRset once the steps are written: updated records with their new content, deleted ones gone, the rest untouched. */
export function afterOf(before: MoveDnsSnapRecord[], steps: MoveDnsLedgerStep[]): MoveDnsSnapRecord[] {
  const byId = new Map(steps.map((s) => [s.recordId, s]));
  return before.flatMap((r) => {
    const s = byId.get(r.recordId);
    if (!s) return [r];
    return s.new ? [{ ...r, content: s.new.content }] : [];
  });
}

const snapKey = (r: MoveDnsSnapRecord): string => `${r.type}|${r.recordId}|${r.content}|${r.ttl}|${r.proxied}`;

/**
 * Does the move have evidence that these records are the app's own? The records must be (a) listed in the app's Domain row (Tugra wrote or
 * adopted them), or (b) captured in the snapshot taken when the move started, which the RRset must still equal exactly: a record, even one
 * that holds the old server's address, is not the move's to rewrite just because of its content. A snapshot that no longer matches is drift.
 */
export function ownershipVerdict(steps: MoveDnsLedgerStep[], current: MoveDnsSnapRecord[], ev: { snapshot?: MoveDnsSnapRecord[]; rowRecordIds?: Set<string> }): { ok: true } | { ok: false; reason: "unverified" | "changed_meanwhile" } {
  const rows = ev.rowRecordIds && ev.rowRecordIds.size > 0 ? ev.rowRecordIds : null;
  if (!ev.snapshot && !rows) return { ok: false, reason: "unverified" };
  if (ev.snapshot) {
    const a = ev.snapshot.map(snapKey).sort();
    const b = current.map(snapKey).sort();
    if (a.length !== b.length || a.some((k, i) => k !== b[i])) return { ok: false, reason: "changed_meanwhile" };
  }
  if (rows && !steps.every((s) => rows.has(s.recordId))) return { ok: false, reason: "unverified" };
  return { ok: true };
}

/** What public DNS shows for a name nobody can read a provider for. `unknown` = a resolver family timed out (not the same as no record). */
export interface PublicObservation {
  a: string[];
  aaaa: string[];
  cname: string[];
  /** A random sibling name under the same parent also resolves: the answer may come from a wildcard record, not from a record at this exact name. */
  wildcardSuspect: boolean;
  unknown: boolean;
}

export type PublicPlan = { kind: "records"; records: MoveDnsRecord[] } | { kind: "already_target" } | { kind: "review"; reason: MoveDnsReason; observed: string[] };

/**
 * The records to type by hand for a name no provider holds. Only an answer that is clearly the old server's own, at the exact name
 * (no CNAME, no wildcard look-alike, no Cloudflare edge address, nothing foreign, every resolver answered) becomes instructions; every
 * other case is left for review with what was seen, and produces nothing to copy.
 */
export function planFromPublic(o: PublicObservation, from: ServerAddrs, to: ServerAddrs): PublicPlan {
  const observed = [...o.a, ...o.aaaa];
  const review = (reason: MoveDnsReason): PublicPlan => ({ kind: "review", reason, observed });
  if (o.unknown) return review("unreadable");
  if (o.cname.length > 0) return review("cname_record");
  if (observed.length > 0 && observed.every((a) => isCloudflareEdgeIp(a))) return review("edge_answer");
  if (observed.length === 0) return review("unverified");
  if (o.wildcardSuspect) return review("unverified");
  const f4 = new Set(from.v4), t4 = new Set(to.v4), f6 = new Set(from.v6), t6 = new Set(to.v6);
  if (observed.some((a) => !f4.has(a) && !t4.has(a) && !f6.has(a) && !t6.has(a))) return review("points_elsewhere");
  if (to.v4.length === 0) return review("no_target_ip");
  const rows: MoveDnsRecord[] = [];
  const aSrc = o.a.filter((a) => f4.has(a));
  if (aSrc.length > 0) {
    if (o.a.some((a) => t4.has(a)) || aSrc.length !== to.v4.length) return review("unverified");
    [...aSrc].sort().forEach((a, i) => rows.push({ type: "A", name: "", oldValue: a, newValue: to.v4[i], proxied: null, ttl: null }));
  }
  const gSrc = o.aaaa.filter((a) => f6.has(a));
  if (gSrc.length > 0) {
    if (o.aaaa.some((a) => t6.has(a))) return review("unverified");
    if (to.v6.length > 0) {
      if (gSrc.length !== to.v6.length) return review("unverified");
      [...gSrc].sort().forEach((a, i) => rows.push({ type: "AAAA", name: "", oldValue: a, newValue: to.v6[i], proxied: null, ttl: null }));
    } else return review("ipv6_unverified"); // an AAAA is never offered for deletion from a resolver's answer: there is no exact-record evidence
  }
  return rows.length ? { kind: "records", records: rows } : { kind: "already_target" };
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

/** After the last ask the proxy gets this long to finish before the name is judged. */
export const LAST_ASK_SETTLE_MS = 5 * MIN;

/** One more ask was made: count it and schedule the next one. After the last allowed ask the next look comes once it has had time to settle. */
export function afterAsk(c: MoveDomainCert, now: Date): MoveDomainCert {
  const attempts = c.attempts + 1;
  const times = [...c.attemptTimes, now.toISOString()].slice(-10);
  const wait = attempts >= MAX_CERT_ATTEMPTS ? LAST_ASK_SETTLE_MS : certDelayMs(attempts);
  return { ...c, attempts, attemptTimes: times, state: "pending", nextAttemptAt: new Date(now.getTime() + wait).toISOString(), lastCheckedAt: now.toISOString() };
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

export function baselineOf(sample: PageSample, ctx: { dnsAt: MoveDnsWhere; proxied: boolean | null; resolved: string[]; now: Date; from?: "source_ip" | "unknown"; providerRecords?: MoveDnsSnapRecord[] }): MoveDomainBaseline {
  return { from: ctx.from ?? "unknown", ...(ctx.providerRecords ? { providerRecords: ctx.providerRecords } : {}), at: ctx.now.toISOString(), dnsAt: ctx.dnsAt, proxied: ctx.proxied, resolved: ctx.resolved.slice(0, 8), status: sample.status, hash: sample.hash, title: sample.title, location: sample.location, error: sample.error };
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
