import type { MoveCertReason, MoveDomainCert } from "@tugra/shared";
import { caaAllowsLetsEncrypt, type TargetIps } from "../cutover/cutover.logic";
import { isCloudflareEdgeIp } from "@tugra/shared";
import { PROXY_DYNAMIC_DIR } from "../deploy/panel-router";
import { onHostNetwork } from "../common/host-exec";
import { buildNewCertCheckScript, isNewLetsEncryptCert, parseNewCertCheck, type ServedCert } from "../coolify-inplace/inplace-scripts";
import type { PageTransport } from "../migration-safety/preview-fetch";
import { afterAsk, canAskNow, certFailureReason, DNS_RECHECK_MS, freshCert } from "./move-domain-plan";

/**
 * The certificate side of a move's domains. The new server's proxy asks Let's Encrypt for a name once, when the route appears; if the
 * name does not point at the new server yet, that one order fails and the proxy does not ask again until its configuration changes.
 * So, per name: wait until DNS answers with the new address (only then is anything asked of Let's Encrypt), read the certificate the
 * new server really serves, and when it is not a Let's Encrypt one give the proxy a nudge, at most 4 times an hour per name and with growing
 * pauses. What was observed (the DNS answers, what the challenge address replied) is stored with the name as the reason.
 */

/** The proxy looks again at hosts it has no certificate for: an empty file (no route, no certificate) written and removed. */
export function buildAcmeNudgeScript(): string {
  return [`N='${PROXY_DYNAMIC_DIR}/tugra-acme-retry.yml'`, `printf 'http: {}\\n' > "$N" 2>/dev/null && sleep 2 && rm -f "$N"`, "echo TUGRA_ACME_NUDGED", ""].join("\n");
}

export interface CertLookup {
  resolvePublic(host: string, type: "A" | "AAAA"): Promise<Record<string, string[]>>;
  resolveAuthoritative(host: string, type: "A" | "AAAA"): Promise<{ addresses: string[]; ttl: number | null; ns: string[] }>;
  resolveCaa(host: string): Promise<string[]>;
}

export interface CertDeps {
  lookup: CertLookup;
  transport: PageTransport;
  /** One script on the new server's agent; null when it could not be run. */
  sendAgent(serverId: string, script: string): Promise<string | null>;
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export interface CertHost {
  host: string;
  /** Provider says the record is proxied (true), DNS only (false), or nobody knows (null: no provider). */
  proxied: boolean | null;
  customCert: boolean;
  dnsChallenge: boolean;
  /** The magic name encodes the address: DNS is right the moment the server is. */
  magic?: boolean;
  prior?: MoveDomainCert;
}

export interface DnsReadiness {
  ready: boolean;
  /** The name answers through a proxy (the provider says so, or every answer is a Cloudflare edge address). */
  proxied: boolean;
  seen: string[];
}

/** Does the whole public internet (three public resolvers and the zone's own servers) answer with the new server? A proxied name is ready when the provider has the record. */
export async function dnsReadiness(lookup: CertLookup, host: string, to: TargetIps, proxied: boolean | null): Promise<DnsReadiness> {
  if (proxied === true) return { ready: true, proxied: true, seen: [] };
  const safe = async <T>(f: () => Promise<T>, d: T): Promise<T> => f().catch(() => d);
  const pub4 = await safe(() => lookup.resolvePublic(host, "A"), {} as Record<string, string[]>);
  const pub6 = await safe(() => lookup.resolvePublic(host, "AAAA"), {} as Record<string, string[]>);
  const auth4 = await safe(() => lookup.resolveAuthoritative(host, "A"), { addresses: [], ttl: null, ns: [] });
  const seen = [...new Set([...Object.values(pub4).flat(), ...auth4.addresses])];
  if (seen.length > 0 && seen.every((a) => isCloudflareEdgeIp(a))) return { ready: true, proxied: true, seen };
  const t4 = new Set(to.v4);
  const t6 = new Set(to.v6);
  const resolvers = Object.values(pub4);
  const v4ok = resolvers.length > 0 && resolvers.every((r) => r.length > 0 && r.every((a) => t4.has(a)));
  const authOk = auth4.addresses.length === 0 || auth4.addresses.every((a) => t4.has(a));
  // Let's Encrypt prefers IPv6: a leftover AAAA record that points elsewhere fails the validation too
  const v6ok = Object.values(pub6).every((r) => r.every((a) => t6.has(a)));
  return { ready: v4ok && authOk && v6ok, proxied: false, seen };
}

export async function readServedCert(sendAgent: CertDeps["sendAgent"], serverId: string, host: string): Promise<ServedCert | null> {
  const out = await sendAgent(serverId, onHostNetwork(buildNewCertCheckScript(host), { deadlineSec: 25 }));
  return out === null ? null : parseNewCertCheck(out, host);
}

/** What the public challenge address answers for this name (the address Let's Encrypt asks), as evidence. */
export async function probeChallenge(transport: PageTransport, host: string): Promise<{ status: number | null; location: string | null; via: string | null; cfMitigated: boolean }> {
  try {
    const r = await transport({ host, path: "/.well-known/acme-challenge/tugra-probe", scheme: "http" });
    return { status: r.status, location: r.location, via: r.server ?? null, cfMitigated: r.cfMitigated === true };
  } catch {
    return { status: null, location: null, via: null, cfMitigated: false };
  }
}

const AGENT_RETRY_MS = 5 * 60_000;

interface Eval {
  cert: MoveDomainCert;
  /** Not a Let's Encrypt certificate yet and the name points at the new server: the proxy has to be asked. */
  needsAsk: boolean;
}

/** One look at one name: skip it, wait for DNS, read what the new server serves. Nothing is asked of Let's Encrypt here. */
export async function evaluateHost(deps: CertDeps, serverId: string, to: TargetIps, h: CertHost): Promise<Eval> {
  const now = deps.now();
  const prior = h.prior ?? freshCert("pending", now);
  const keep = { attempts: prior.attempts, attemptTimes: prior.attemptTimes };
  if (h.customCert) return { cert: freshCert("skipped", now, { reason: "custom_cert" }), needsAsk: false };
  if (h.dnsChallenge) return { cert: freshCert("skipped", now, { reason: "dns_challenge" }), needsAsk: false };
  const dns = h.magic ? { ready: true, proxied: false, seen: [] } : await dnsReadiness(deps.lookup, h.host, to, h.proxied);
  if (!dns.ready) {
    return { cert: { ...keep, state: "waiting_dns", reason: "dns_not_propagated", nextAttemptAt: new Date(now.getTime() + DNS_RECHECK_MS).toISOString(), lastCheckedAt: now.toISOString() }, needsAsk: false };
  }
  const served = await readServedCert(deps.sendAgent, serverId, h.host);
  if (!served || served.state === "noopenssl") {
    return { cert: { ...keep, state: "pending", reason: "agent_unreachable", nextAttemptAt: new Date(now.getTime() + AGENT_RETRY_MS).toISOString(), lastCheckedAt: now.toISOString() }, needsAsk: false };
  }
  if (isNewLetsEncryptCert(served, null)) {
    return { cert: { ...keep, state: "issued", nextAttemptAt: null, lastCheckedAt: now.toISOString(), issuer: served.state === "served" ? served.issuer : undefined }, needsAsk: false };
  }
  // missing: after an ask has had its time, say what the challenge address shows
  let reason: MoveCertReason | undefined;
  let probe: MoveDomainCert["probe"];
  if (prior.attempts > 0) {
    const p = await probeChallenge(deps.transport, h.host);
    const caa = await deps.lookup.resolveCaa(h.host).then((v) => !caaAllowsLetsEncrypt(v), () => false);
    reason = certFailureReason({ dnsReady: true, proxied: dns.proxied, caaBlocks: caa, probe: p });
    probe = { status: p.status, ...(p.location ? { location: p.location } : {}), ...(p.via ? { via: p.via } : {}) };
  }
  return { cert: { ...keep, state: "pending", ...(reason ? { reason } : {}), ...(probe ? { probe } : {}), nextAttemptAt: prior.nextAttemptAt, lastCheckedAt: now.toISOString() }, needsAsk: true };
}

export interface RoundOptions {
  /** Look at every name now, whatever its schedule says (the move's own finishing step). */
  force?: boolean;
  /** Before asking, wait this long and look again: a certificate that is still being ordered shows up on its own. */
  settleMs?: number;
}

/**
 * One round for the names of one server: look at each name that is due, and when some still have no Let's Encrypt certificate and
 * every one of them has an ask to spare this hour, nudge the proxy once for all of them (counted per name). Returns the new state per name.
 */
export async function runCertRound(deps: CertDeps, serverId: string, to: TargetIps, hosts: CertHost[], opts: RoundOptions = {}): Promise<Map<string, MoveDomainCert>> {
  const out = new Map<string, MoveDomainCert>();
  let pending: CertHost[] = [];
  for (const h of hosts) {
    const p = h.prior;
    const final = p && (p.state === "issued" || p.state === "failed" || p.state === "skipped");
    const notDue = p?.nextAttemptAt && new Date(p.nextAttemptAt).getTime() > deps.now().getTime();
    if (final || (!opts.force && notDue)) {
      out.set(h.host, p ?? freshCert("pending", deps.now()));
      continue;
    }
    const e = await evaluateHost(deps, serverId, to, h);
    out.set(h.host, e.cert);
    if (e.needsAsk) pending.push({ ...h, prior: e.cert });
  }
  if (pending.length > 0 && (opts.settleMs ?? 0) > 0) {
    await deps.sleep(opts.settleMs!);
    const still: CertHost[] = [];
    for (const h of pending) {
      const e = await evaluateHost(deps, serverId, to, h);
      out.set(h.host, e.cert);
      if (e.needsAsk) still.push({ ...h, prior: e.cert });
    }
    pending = still;
  }
  if (pending.length === 0) return out;
  const now = deps.now();
  const certs = pending.map((h) => out.get(h.host)!);
  if (!canAskNow(certs, now)) {
    for (const h of pending) out.set(h.host, { ...out.get(h.host)!, nextAttemptAt: new Date(now.getTime() + 10 * 60_000).toISOString() });
    return out;
  }
  const sent = await deps.sendAgent(serverId, buildAcmeNudgeScript());
  if (!sent?.includes("TUGRA_ACME_NUDGED")) {
    for (const h of pending) out.set(h.host, { ...out.get(h.host)!, reason: "agent_unreachable", nextAttemptAt: new Date(now.getTime() + AGENT_RETRY_MS).toISOString() });
    return out;
  }
  for (const h of pending) out.set(h.host, afterAsk(out.get(h.host)!, now));
  if ((opts.settleMs ?? 0) > 0) {
    await deps.sleep(opts.settleMs!);
    for (const h of pending) {
      const cur = out.get(h.host)!;
      const served = await readServedCert(deps.sendAgent, serverId, h.host);
      if (served && isNewLetsEncryptCert(served, null)) out.set(h.host, { ...cur, state: "issued", reason: undefined, nextAttemptAt: null, lastCheckedAt: deps.now().toISOString(), issuer: served.state === "served" ? served.issuer : undefined });
    }
  }
  return out;
}
