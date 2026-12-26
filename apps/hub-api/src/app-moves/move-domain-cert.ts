import { isCloudflareEdgeIp, type MoveCertReason, type MoveDomainCert } from "@tugra/shared";
import { caaAllowsLetsEncrypt, type TargetIps } from "../cutover/cutover.logic";
import { PROXY_DYNAMIC_DIR } from "../deploy/panel-router";
import { onHostNetwork } from "../common/host-exec";
import { LE_ISSUER_RE } from "../coolify-inplace/inplace-scripts";
import type { Observed } from "../dns/dns-lookup.service";
import type { PageTransport } from "../migration-safety/preview-fetch";
import { budgetVerdict, parseRetryAfter, type AcmeStore } from "./acme-budget";
import { afterAsk, certFailureReason, DNS_RECHECK_MS, freshCert, LAST_ASK_SETTLE_MS, MAX_CERT_ATTEMPTS } from "./move-domain-plan";

/**
 * The certificate side of a move's domains. The new server's proxy asks Let's Encrypt for a name once, when the route appears; if the
 * name does not point at the new server yet, that one order fails and the proxy does not ask again until its configuration changes.
 * So, per name: wait until DNS answers with the new address (every resolver and the zone's own servers, both address families; an
 * unanswered question is unknown, never "absent"), read the certificate the new server really serves (right host, inside its validity,
 * Let's Encrypt, chain), and when there is none give the proxy a nudge. A nudge reloads the whole server, so every name on it that has no
 * certificate is asked for at once: the ask is booked for all of them in the database BEFORE the reload, held back while any of them is in
 * its backoff or out of the Let's Encrypt budget (acme-budget.ts), and its outcome is settled afterwards. What was observed is stored as the reason.
 */

/** The proxy looks again at hosts it has no certificate for: an empty file (no route, no certificate) written and removed. */
export function buildAcmeNudgeScript(): string {
  return [`N='${PROXY_DYNAMIC_DIR}/tugra-acme-retry.yml'`, `printf 'http: {}\\n' > "$N" 2>/dev/null && sleep 2 && rm -f "$N"`, "echo TUGRA_ACME_NUDGED", ""].join("\n");
}

/** What the proxy logged about rate limits in the last quarter hour (the ACME error names when to come back). */
export function buildAcmeLogScript(): string {
  return [`L=$(docker logs --since 15m tugra-proxy 2>&1 | grep -i 'ratelimited\\|retry after\\|too many' | tail -n 20 | tr -c '\\040-\\176\\n' ' ' | cut -c1-400 || true)`, `printf 'TUGRA_ACME_LOG\\n%s\\n' "$L"`, ""].join("\n");
}

const HOST_OK = /^[a-z0-9.-]{1,253}$/;

/** The certificate the proxy serves for a name, read with a real TLS handshake on :443 (SNI): serial, issuer, whether it is valid for the name and still inside its validity, and the handshake's own verdict on host, expiry and chain. */
export function buildServedCertScript(host: string): string {
  if (!HOST_OK.test(host)) throw new Error("invalid host");
  return [
    "set -u",
    `H='${host}'`,
    `command -v openssl >/dev/null 2>&1 || { echo "TUGRA_CERT2|$H|noopenssl"; exit 0; }`,
    `out=$(printf '' | openssl s_client -connect 127.0.0.1:443 -servername "$H" -verify_hostname "$H" 2>/dev/null) || out=""`,
    `pem=$(printf '%s\\n' "$out" | sed -n '/-----BEGIN CERTIFICATE-----/,/-----END CERTIFICATE-----/p' | sed '/-----END CERTIFICATE-----/q')`,
    `[ -n "$pem" ] || { echo "TUGRA_CERT2|$H|none"; exit 0; }`,
    `ser=$(printf '%s\\n' "$pem" | openssl x509 -noout -serial 2>/dev/null | sed 's/^serial=//')`,
    `iss=$(printf '%s\\n' "$pem" | openssl x509 -noout -issuer 2>/dev/null | sed 's/^issuer=//' | tr -c 'A-Za-z0-9 .,=_-' ' ' | cut -c1-120)`,
    `hostok=0; printf '%s\\n' "$pem" | openssl x509 -noout -checkhost "$H" 2>/dev/null | grep -q 'does match' && hostok=1`,
    `fresh=0; printf '%s\\n' "$pem" | openssl x509 -noout -checkend 0 >/dev/null 2>&1 && fresh=1`,
    `vr=$(printf '%s\\n' "$out" | sed -n 's/^ *Verify return code: \\([0-9][0-9]*\\).*/\\1/p' | head -n1)`,
    `printf 'TUGRA_CERT2|%s|served|%s|%s|%s|%s|%s\\n' "$H" "$ser" "$hostok" "$fresh" "\${vr:-x}" "$iss"`,
    "",
  ].join("\n");
}

export type ServedCert2 =
  | { state: "served"; serial: string; hostOk: boolean; fresh: boolean; verify: number | null; issuer: string }
  | { state: "none" }
  | { state: "noopenssl" };

export function parseServedCert(out: string, host: string): ServedCert2 | null {
  if (out.includes("…(truncated)")) return null;
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] !== "TUGRA_CERT2" || f[1] !== host) continue;
    if (f[2] === "noopenssl") return { state: "noopenssl" };
    if (f[2] === "none") return { state: "none" };
    if (f[2] === "served" && f.length >= 8 && /^[0-9A-Fa-f]{1,64}$/.test(f[3])) {
      return { state: "served", serial: f[3].toUpperCase(), hostOk: f[4] === "1", fresh: f[5] === "1", verify: /^\d+$/.test(f[6]) ? Number(f[6]) : null, issuer: f.slice(7).join("|").trim() };
    }
  }
  return null;
}

/** OpenSSL verify codes that only say the trust store has no issuer certificate (2, 20, 21): the chain could not be checked here, which the issuer and the other checks then have to carry. */
const CHAIN_STORE_MISSING = new Set([2, 20, 21]);

/** A served certificate counts as the issued one only when it is valid for the name, inside its validity window, from Let's Encrypt, and its chain verifies (or the store cannot say). */
export function servedCertVerdict(c: ServedCert2): { ok: boolean; why?: "none" | "wrong_host" | "expired" | "not_letsencrypt" | "chain" } {
  if (c.state !== "served") return { ok: false, why: "none" };
  if (!c.hostOk) return { ok: false, why: "wrong_host" };
  if (!c.fresh) return { ok: false, why: "expired" };
  if (!LE_ISSUER_RE.test(c.issuer)) return { ok: false, why: "not_letsencrypt" };
  if (c.verify !== null && c.verify !== 0 && !CHAIN_STORE_MISSING.has(c.verify)) return { ok: false, why: "chain" };
  return { ok: true };
}

export interface CertLookup {
  observe(host: string, type: "A" | "AAAA"): Promise<{ public: Record<string, Observed>; authoritative: Observed & { ns: string[] } }>;
  resolveCaa(host: string): Promise<string[]>;
}

export interface CertDeps {
  lookup: CertLookup;
  transport: PageTransport;
  /** One script on the new server's agent; null when it could not be run. */
  sendAgent(serverId: string, script: string): Promise<string | null>;
  /** The durable Let's Encrypt budget. */
  store: AcmeStore;
  /** Every name the proxy of this server has a route for (apps on it that use Let's Encrypt): a reload reconsiders all of them, tracked or not. */
  serverHosts?(serverId: string): Promise<string[]>;
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export interface CertHost {
  host: string;
  /** What the provider says about the record: proxied (true), DNS only (false), or nobody knows (null: no provider). */
  proxied: boolean | null;
  /** The provider's record was read back and holds the new server's address. */
  providerOk?: boolean;
  customCert: boolean;
  dnsChallenge: boolean;
  /** The magic name encodes the address: DNS is right the moment the server is. */
  magic?: boolean;
  prior?: MoveDomainCert;
}

export interface DnsReadiness {
  ready: boolean;
  proxied: boolean;
  /** An answer is missing (a timeout, a failure) or a proxy cannot be verified: not "absent", not "ready". */
  unknown: boolean;
  seen: string[];
}

const subset = (xs: string[], of: Set<string>): boolean => xs.every((x) => of.has(x));

/**
 * Does the name reach the new server? A proxied record (the provider says so) is judged by the provider's own record, read back; public DNS
 * then shows edge addresses and says nothing. Any other name must answer with the new address on every public resolver AND the zone's own
 * nameservers, for A and for AAAA (an AAAA that points elsewhere fails the validation too, Let's Encrypt prefers IPv6). A resolver that
 * did not answer makes the whole answer unknown.
 */
export async function dnsReadiness(lookup: CertLookup, host: string, to: TargetIps, cfg: { proxied: boolean | null; providerOk: boolean }): Promise<DnsReadiness> {
  if (cfg.proxied === true) {
    // the provider's record says "proxied, pointing at the new server"; public DNS must AGREE (edge addresses, every resolver answering), or the proxy is off or stale
    if (!cfg.providerOk) return { ready: false, proxied: true, unknown: true, seen: [] };
    const [pa, pg] = await Promise.all([lookup.observe(host, "A").catch(() => null), lookup.observe(host, "AAAA").catch(() => null)]);
    if (!pa || !pg) return { ready: false, proxied: true, unknown: true, seen: [] };
    const all = [...Object.values(pa.public), pa.authoritative, ...Object.values(pg.public), pg.authoritative];
    const edge = [...new Set(all.flatMap((x) => (x.ok ? x.addresses : [])))];
    if (all.some((x) => !x.ok)) return { ready: false, proxied: true, unknown: true, seen: edge };
    return { ready: edge.length > 0 && edge.every((x) => isCloudflareEdgeIp(x)), proxied: true, unknown: false, seen: edge };
  }
  const [a, g] = await Promise.all([lookup.observe(host, "A").catch(() => null), lookup.observe(host, "AAAA").catch(() => null)]);
  if (!a || !g) return { ready: false, proxied: false, unknown: true, seen: [] };
  const answers = [...Object.values(a.public), a.authoritative, ...Object.values(g.public), g.authoritative];
  const seen = [...new Set(answers.flatMap((x) => (x.ok ? x.addresses : [])))];
  // without provider evidence an edge answer cannot be told from a proxied record that points anywhere
  if (seen.length > 0 && seen.every((x) => isCloudflareEdgeIp(x))) return { ready: false, proxied: true, unknown: true, seen };
  if (answers.some((x) => !x.ok)) return { ready: false, proxied: false, unknown: true, seen };
  const t4 = new Set(to.v4), t6 = new Set(to.v6);
  // the name has to lead to the server, over IPv4 where it has that, and nowhere else
  const v4 = [...Object.values(a.public), a.authoritative].every((x) => x.ok && (t4.size === 0 || x.addresses.length > 0) && subset(x.addresses, t4));
  const v6 = [...Object.values(g.public), g.authoritative].every((x) => x.ok && (t4.size > 0 || x.addresses.length > 0) && subset(x.addresses, t6));
  return { ready: v4 && v6, proxied: false, unknown: false, seen };
}

export async function readServedCert(sendAgent: CertDeps["sendAgent"], serverId: string, host: string): Promise<ServedCert2 | null> {
  const out = await sendAgent(serverId, onHostNetwork(buildServedCertScript(host), { deadlineSec: 25 }));
  return out === null ? null : parseServedCert(out, host);
}

/** What the public challenge address answers for this name (the address Let's Encrypt asks), as evidence. Public addresses only. */
export async function probeChallenge(transport: PageTransport, host: string): Promise<{ status: number | null; location: string | null; via: string | null; cfMitigated: boolean }> {
  try {
    const r = await transport({ host, path: "/.well-known/acme-challenge/tugra-probe", scheme: "http", publicOnly: true });
    return { status: r.status, location: r.location, via: r.server ?? null, cfMitigated: r.cfMitigated === true };
  } catch {
    return { status: null, location: null, via: null, cfMitigated: false };
  }
}

const AGENT_RETRY_MS = 5 * 60_000;

interface Eval {
  cert: MoveDomainCert;
  /** Not a valid Let's Encrypt certificate yet and the name points at the new server: the proxy has to be asked. */
  needsAsk: boolean;
}

/** One look at one name: skip it, wait for DNS, read what the new server serves. Nothing is asked of Let's Encrypt here. */
export async function evaluateHost(deps: CertDeps, serverId: string, to: TargetIps, h: CertHost): Promise<Eval> {
  const now = deps.now();
  const prior = h.prior ?? freshCert("pending", now);
  const keep = { attempts: prior.attempts, attemptTimes: prior.attemptTimes };
  if (h.customCert) return { cert: freshCert("skipped", now, { reason: "custom_cert" }), needsAsk: false };
  if (h.dnsChallenge) return { cert: freshCert("skipped", now, { reason: "dns_challenge" }), needsAsk: false };
  const dns = h.magic ? { ready: true, proxied: false, unknown: false, seen: [] } : await dnsReadiness(deps.lookup, h.host, to, { proxied: h.proxied, providerOk: h.providerOk === true });
  if (!dns.ready) {
    const reason: MoveCertReason = dns.proxied && dns.unknown ? "proxy_unverified" : "dns_not_propagated";
    return { cert: { ...keep, state: "waiting_dns", reason, nextAttemptAt: new Date(now.getTime() + DNS_RECHECK_MS).toISOString(), lastCheckedAt: now.toISOString() }, needsAsk: false };
  }
  const served = await readServedCert(deps.sendAgent, serverId, h.host);
  if (!served || served.state === "noopenssl") {
    return { cert: { ...keep, state: "pending", reason: "agent_unreachable", nextAttemptAt: new Date(now.getTime() + AGENT_RETRY_MS).toISOString(), lastCheckedAt: now.toISOString() }, needsAsk: false };
  }
  const verdict = servedCertVerdict(served);
  if (verdict.ok && served.state === "served") {
    return { cert: { ...keep, state: "issued", nextAttemptAt: null, lastCheckedAt: now.toISOString(), issuer: served.issuer }, needsAsk: false };
  }
  // the attempts are used up and the last one has had its time: the name is given up (the reason is what was observed)
  const exhausted = prior.attempts >= MAX_CERT_ATTEMPTS;
  // a Let's Encrypt certificate that is valid for another name, expired or with a broken chain; the proxy's own default certificate is simply "no certificate yet"
  let reason: MoveCertReason | undefined = served.state === "served" && LE_ISSUER_RE.test(served.issuer) && (verdict.why === "wrong_host" || verdict.why === "expired" || verdict.why === "chain") ? "cert_invalid" : undefined;
  let probe: MoveDomainCert["probe"];
  if (prior.attempts > 0) {
    const p = await probeChallenge(deps.transport, h.host);
    const caa = await deps.lookup.resolveCaa(h.host).then((v) => !caaAllowsLetsEncrypt(v), () => false);
    reason = reason ?? certFailureReason({ dnsReady: true, proxied: dns.proxied, caaBlocks: caa, probe: p });
    probe = { status: p.status, ...(p.location ? { location: p.location } : {}), ...(p.via ? { via: p.via } : {}) };
  }
  return {
    cert: { ...keep, state: exhausted ? "failed" : "pending", ...(reason ? { reason } : exhausted ? { reason: "not_issued" as const } : {}), ...(probe ? { probe } : {}), nextAttemptAt: exhausted ? null : prior.nextAttemptAt, lastCheckedAt: now.toISOString() },
    needsAsk: !exhausted,
  };
}

export interface RoundOptions {
  /** Look at every name now, whatever its schedule says (the move's own finishing step). */
  force?: boolean;
  /** Before asking, wait this long and look again: a certificate that is still being ordered shows up on its own. */
  settleMs?: number;
  /** The last look at a name that has run out of time: nothing is asked, a name still without a certificate is recorded as expired. */
  final?: boolean;
  moveId?: string;
}

const isOpen = (c: MoveDomainCert | undefined): boolean => !!c && (c.state === "pending" || c.state === "waiting_dns");
const lastAsk = (c: MoveDomainCert): number => (c.attemptTimes.length ? new Date(c.attemptTimes[c.attemptTimes.length - 1]).getTime() : 0);

/**
 * One round for the names of one server: look at each name that is due; when some still have no valid certificate, nudge the proxy once. The
 * reload reconsiders EVERY open name on the server (waiting for DNS, in backoff, or any other), so the nudge is held back while any pending name
 * is inside its backoff or any open name is out of the Let's Encrypt budget, and the ask is booked in the database for all of them before the
 * reload. Returns the new state per name.
 */
export async function runCertRound(deps: CertDeps, serverId: string, to: TargetIps, hosts: CertHost[], opts: RoundOptions = {}): Promise<Map<string, MoveDomainCert>> {
  const out = new Map<string, MoveDomainCert>();
  let asking: CertHost[] = [];
  for (const h of hosts) {
    const p = h.prior;
    const final = p && (p.state === "issued" || p.state === "failed" || p.state === "skipped" || p.state === "expired");
    const notDue = p?.nextAttemptAt && new Date(p.nextAttemptAt).getTime() > deps.now().getTime();
    if (final || (!opts.force && !opts.final && notDue)) {
      out.set(h.host, p ?? freshCert("pending", deps.now()));
      continue;
    }
    if (opts.final && p && lastAsk(p) > 0 && deps.now().getTime() - lastAsk(p) < LAST_ASK_SETTLE_MS) {
      // the last nudge has not had time to settle: judge it once it has
      out.set(h.host, { ...p, nextAttemptAt: new Date(lastAsk(p) + LAST_ASK_SETTLE_MS).toISOString() });
      continue;
    }
    const e = await evaluateHost(deps, serverId, to, h);
    out.set(h.host, opts.final && e.cert.state !== "issued" && e.cert.state !== "skipped" ? { ...e.cert, state: "expired", nextAttemptAt: null } : e.cert);
    if (e.needsAsk && !opts.final) asking.push({ ...h, prior: e.cert });
  }
  if (asking.length > 0 && (opts.settleMs ?? 0) > 0) {
    await deps.sleep(opts.settleMs!);
    const still: CertHost[] = [];
    for (const h of asking) {
      const e = await evaluateHost(deps, serverId, to, h);
      out.set(h.host, e.cert);
      if (e.needsAsk) still.push({ ...h, prior: e.cert });
    }
    asking = still;
  }
  await reconcileAsks(deps, serverId, out, new Set(hosts.filter((h) => !h.prior || h.prior.state === "pending" || h.prior.state === "waiting_dns").map((h) => h.host)));
  if (asking.length === 0) return out;
  const now = deps.now();
  const defer = (until: Date, reason: MoveCertReason) => {
    for (const h of asking) out.set(h.host, { ...out.get(h.host)!, reason, nextAttemptAt: until.toISOString() });
  };
  // the reload reconsiders every route of the server that has no certificate: the names we follow that are open, AND any other name of an app on
  // the server whose certificate is not valid. All of them are part of the ask, booked before the reload.
  const open = [...out.entries()].filter(([, c]) => isOpen(c)).map(([host]) => host);
  const asked = new Set(asking.map((h) => h.host));
  const inBackoff = [...out.entries()].filter(([host, c]) => !asked.has(host) && c.state === "pending" && c.attempts > 0 && c.nextAttemptAt && new Date(c.nextAttemptAt).getTime() > now.getTime());
  if (inBackoff.length > 0) {
    defer(new Date(Math.max(...inBackoff.map(([, c]) => new Date(c.nextAttemptAt!).getTime()))), "budget");
    return out;
  }
  const others: string[] = [];
  for (const h of (await deps.serverHosts?.(serverId).catch(() => null)) ?? []) {
    if (out.has(h) || h.endsWith(".invalid")) continue;
    const served = await readServedCert(deps.sendAgent, serverId, h);
    if (!served || served.state === "noopenssl") {
      // the set a reload would order for cannot be known: no reload now
      defer(new Date(now.getTime() + AGENT_RETRY_MS), "agent_unreachable");
      return out;
    }
    if (!servedCertVerdict(served).ok) others.push(h);
  }
  const affected = [...new Set([...open, ...others])];
  const booked = await deps.store.book(affected.map((host) => ({ serverId, hostname: host, kind: "nudge" as const, ...(opts.moveId ? { moveId: opts.moveId } : {}) })), now);
  if (!booked.ok) {
    defer(booked.verdict.until, "budget");
    return out;
  }
  const ids = booked.ids;
  const sent = await deps.sendAgent(serverId, buildAcmeNudgeScript());
  if (!sent?.includes("TUGRA_ACME_NUDGED")) {
    for (const id of ids) await deps.store.settle(id, "unknown", null, deps.now()).catch(() => undefined);
    for (const h of asking) out.set(h.host, { ...out.get(h.host)!, reason: "agent_unreachable", nextAttemptAt: new Date(now.getTime() + AGENT_RETRY_MS).toISOString() });
    return out;
  }
  // a pending name took part in the reload (its attempt counts); one waiting for DNS has no schedule to move
  for (const [host, c] of [...out]) if (c.state === "pending" && affected.includes(host)) out.set(host, afterAsk(c, now));
  if ((opts.settleMs ?? 0) > 0) {
    await deps.sleep(opts.settleMs!);
    const log = await deps.sendAgent(serverId, buildAcmeLogScript());
    for (let i = 0; i < affected.length; i++) {
      const host = affected[i];
      const cur = out.get(host);
      const served = await readServedCert(deps.sendAgent, serverId, host);
      const issued = !!served && servedCertVerdict(served).ok;
      if (issued && served?.state === "served" && cur) out.set(host, { ...cur, state: "issued", reason: undefined, nextAttemptAt: null, lastCheckedAt: deps.now().toISOString(), issuer: served.issuer });
      await deps.store.settle(ids[i], issued ? "issued" : "failed", issued ? null : parseRetryAfter(log ?? "", host), deps.now()).catch(() => undefined);
    }
  }
  // without a settle time the asks stay "reserved": they count toward every limit until a later look reconciles them with what was issued
  return out;
}

/** Close the asks whose result nobody read when they were made: a certificate that is there settles the newest as issued; a name still without one, five minutes after its last ask, closes them as failed (with the Retry-After the proxy logged). */
async function reconcileAsks(deps: CertDeps, serverId: string, out: Map<string, MoveDomainCert>, only: Set<string>): Promise<void> {
  const now = deps.now();
  let log: string | null | undefined;
  for (const [host, c] of out) {
    if (!only.has(host)) continue;
    if (c.state === "issued") {
      await deps.store.reconcile(host, "issued", {}, now).catch(() => undefined);
    } else if (c.attemptTimes.length > 0 && now.getTime() - lastAsk(c) >= LAST_ASK_SETTLE_MS) {
      log ??= (await deps.sendAgent(serverId, buildAcmeLogScript())) ?? "";
      await deps.store.reconcile(host, "failed", { before: new Date(lastAsk(c)), retryAfter: parseRetryAfter(log, host) }, now).catch(() => undefined);
    }
  }
}
