import { isCloudflareEdgeIp } from "@tugra/shared";
import type { HttpProbe, SniProbe } from "../cutover/net-probe";
import { sslState, type PqAnswer } from "../applications/ssl-probe";

/** The steps a visitor's request goes through, in order. */
export const DIAGNOSIS_STEPS = ["record", "target", "proxy", "port80", "port443", "route", "app", "certificate"] as const;
export type DiagnosisStepKey = (typeof DIAGNOSIS_STEPS)[number];
/** `unknown`: it could not be checked, which is never the same as fine. `waiting`: an earlier step failed, so this one was not looked at. */
export const DIAGNOSIS_STATUSES = ["ok", "info", "warning", "failed", "unknown", "waiting", "skipped"] as const;
export type DiagnosisStatus = (typeof DIAGNOSIS_STATUSES)[number];
export const DIAGNOSIS_CODES = [
  "waiting", "found", "no_record", "dns_unreadable",
  "points_here", "elsewhere", "partly_elsewhere", "ipv6_elsewhere", "proxied_elsewhere", "behind_proxy", "server_address_unknown", "tunnel", "tunnel_missing",
  "no_proxy", "cloudflare", "cloudflare_unlocked",
  "open", "closed", "proxy_cannot_connect", "proxy_answers_first", "own_server", "private_address", "http_only",
  "routed", "no_route", "app_not_running", "locked_to_cloudflare", "tunnel_down", "no_answer",
  "answers", "app_down", "app_error", "redirect_loop",
  "valid", "expiring", "not_issued", "wrong_host", "expired", "untrusted", "certificate_unread", "origin_certificate_needed", "full_strict_mismatch",
] as const;
export type DiagnosisCode = (typeof DIAGNOSIS_CODES)[number];

export interface DiagnosisStep {
  key: DiagnosisStepKey;
  status: DiagnosisStatus;
  code: DiagnosisCode;
  expected: string[];
  found: string[];
}

export interface CertificateFacts {
  issuer: string | null;
  validTo: string | null;
  daysRemaining: number | null;
  names: string[];
}

export const DIAGNOSIS_SPECIALS = ["cloudflare_proxy", "origin_certificate", "full_strict", "no_dns_token"] as const;
export type DiagnosisSpecial = (typeof DIAGNOSIS_SPECIALS)[number];

export interface DomainDiagnosis {
  hostname: string;
  checkedAt: string;
  /** `partial`: nothing failed, but at least one step could not be checked or needs attention. */
  result: "ok" | "partial" | "failed";
  /** The first step that failed, or null. */
  failedStep: DiagnosisStepKey | null;
  steps: DiagnosisStep[];
  special: DiagnosisSpecial | null;
  /** Cloudflare's SSL mode for the zone, when a connected account can read it. */
  sslMode: string | null;
  /** The certificate that was judged, when one was read. */
  certificate: CertificateFacts | null;
  /** The DNS records that make this name reach the app; only when the record or its address is what failed. */
  records: Array<{ type: "A" | "AAAA"; name: string; content: string }>;
  /** The certificate can be asked for again (a Let's Encrypt certificate Tugra's own proxy orders). */
  canRetryCertificate: boolean;
  /** Not before this time, when Let's Encrypt's limits leave no room now. */
  nextAttemptAt: string | null;
  /** Whether the address a visitor connects to takes a post-quantum key exchange; null when not looked at (http only, or an earlier step
   *  failed). `edge`: that address is Cloudflare's, so the answer says nothing about the app's server. */
  pq: { answer: PqAnswer; edge: boolean } | null;
}

export interface DiagnosisContext {
  hostname: string;
  https: boolean;
  /** Where the app is served under the name: "/" or its path prefix. */
  path: string;
  /** Addresses the name should have. */
  expected: { v4: string[]; v6: string[] };
  running: boolean;
  /** The app is published through the server's Cloudflare Tunnel. */
  tunnel: boolean;
  /** The app accepts requests from Cloudflare only. */
  cloudflareOnly: boolean;
  /** The app could be set to accept Cloudflare only (one server, whose proxy takes the public ports itself). */
  lockable: boolean;
  /** The hub runs on the app's own server: a connection it cannot open to itself says nothing about visitors. */
  ownServer: boolean;
  /** Port 80 has to be open for the certificate (the HTTP challenge). */
  httpChallenge: boolean;
  hasDnsToken: boolean;
  /** What a connected Cloudflare account says about the name; null when none can read it. */
  provider: { addresses: string[]; proxied: boolean; sslMode: string } | null;
  now: Date;
}

export interface DiagnosisProbes {
  /** Null: the resolver failed, which is not "no record". */
  resolve(host: string): Promise<{ v4: string[]; v6: string[] } | null>;
  /** False for an address no visitor on the internet can reach: it is never connected to. */
  reachable(ip: string): boolean;
  httpAt(ip: string, host: string, o: { tls: boolean }): Promise<HttpProbe>;
  sslAt(ip: string, host: string): Promise<SniProbe>;
  pqAt(ip: string, host: string): Promise<PqAnswer>;
}

const ORIGIN_DOWN = new Set([521, 522, 523]);
const GATEWAY_DOWN = new Set([502, 503, 504, 520, 524]);
/** Cloudflare has nowhere to send the request: for a tunnel, that it is not connected. */
const EDGE_NO_ORIGIN = 530;
const isCloudflareOriginCa = (issuer: string | null): boolean => /cloudflare.*origin/i.test(issuer ?? "");
const factsOf = (c: SniProbe): CertificateFacts => ({ issuer: c.issuer, validTo: c.validTo, daysRemaining: c.daysRemaining, names: c.sans.length ? c.sans : c.subjectCN ? [c.subjectCN] : [] });

/**
 * Follow a visitor's request to the app one step at a time and stop at the first one that fails: what comes after it cannot be judged. Everything is
 * read from outside, the way a visitor (or Cloudflare) meets it; nothing is changed.
 */
export async function diagnoseDomain(p: DiagnosisProbes, c: DiagnosisContext): Promise<DomainDiagnosis> {
  const steps: DiagnosisStep[] = [];
  let certificate: CertificateFacts | null = null;
  let proxied = false;
  let pq: DomainDiagnosis["pq"] = null;
  /** Adds a step; true when the walk goes on. */
  const add = (key: DiagnosisStepKey, status: DiagnosisStatus, code: DiagnosisCode, expected: string[] = [], found: Array<string | null> = []): boolean => {
    steps.push({ key, status, code, expected, found: found.filter((x): x is string => !!x) });
    return status !== "failed";
  };

  const walk = async (): Promise<void> => {
    const want = [...c.expected.v4, ...c.expected.v6];
    const dns = await p.resolve(c.hostname);
    if (!dns) return void add("record", "unknown", "dns_unreadable");
    const seen = [...dns.v4, ...dns.v6];
    if (seen.length === 0) return void add("record", "failed", "no_record", c.tunnel ? [] : want);
    add("record", "ok", "found", [], seen);

    const edge = seen.every((ip) => isCloudflareEdgeIp(ip));
    proxied = edge && !c.tunnel;
    if (c.tunnel) {
      if (!add("target", edge ? "ok" : "failed", edge ? "tunnel" : "tunnel_missing", [], seen)) return;
    } else if (want.length === 0) add("target", "unknown", "server_address_unknown", [], seen);
    else if (edge) {
      const at = c.provider?.addresses ?? [];
      if (at.length === 0) add("target", "unknown", "behind_proxy", want, seen);
      else if (!add("target", at.every((ip) => want.includes(ip)) ? "ok" : "failed", at.every((ip) => want.includes(ip)) ? "points_here" : "proxied_elsewhere", want, at)) return;
    } else {
      const wrong = seen.filter((ip) => !want.includes(ip));
      const code = wrong.length === 0 ? "points_here" : wrong.length === seen.length ? "elsewhere" : wrong.every((ip) => dns.v6.includes(ip)) ? "ipv6_elsewhere" : "partly_elsewhere";
      if (!add("target", wrong.length === 0 ? "ok" : "failed", code, want, seen)) return;
    }

    // without the lock the app and its rate limit see Cloudflare's address in place of each visitor's
    if (edge) add("proxy", "info", proxied && !c.cloudflareOnly && c.lockable ? "cloudflare_unlocked" : "cloudflare", [], [c.provider && c.provider.sslMode !== "unknown" ? c.provider.sslMode : null]);
    else add("proxy", "ok", "no_proxy");

    const door = dns.v4[0] ?? dns.v6[0]; // where a visitor connects
    const origin = proxied ? [...c.expected.v4, ...c.expected.v6].find((ip) => p.reachable(ip)) : door; // where the app's server is
    const doorIsEdge = isCloudflareEdgeIp(door);
    if (!p.reachable(door)) {
      if (c.https) pq = { answer: "unknown", edge: doorIsEdge };
      add("port80", "unknown", "private_address", ["80"], [door]);
      add("port443", c.https ? "unknown" : "skipped", c.https ? "private_address" : "http_only", c.https ? ["443"] : [], c.https ? [door] : []);
      add("route", "unknown", "no_answer");
      add("app", "unknown", "no_answer");
      return void add("certificate", c.https ? "unknown" : "skipped", c.https ? "certificate_unread" : "http_only");
    }
    const reason = (r: { reason?: string }): string[] => (r.reason ? [r.reason] : []);

    // ── the two ports
    if (c.tunnel) {
      add("port80", "skipped", "tunnel");
      add("port443", "skipped", "tunnel");
    } else {
      const open80 = await p.httpAt(door, c.hostname, { tls: false });
      const needs80 = !c.https || c.httpChallenge;
      const shut = needs80 ? "failed" : "warning";
      if (proxied && open80.status !== null && ORIGIN_DOWN.has(open80.status)) {
        if (!add("port80", shut, "proxy_cannot_connect", ["80"], [String(open80.status)])) return;
      } else if (proxied) {
        // the proxy may answer port 80 on its own (its redirect to https): then only the server itself can say
        const own = open80.status !== null && open80.status >= 300 && open80.status < 400 && origin ? await p.httpAt(origin, c.hostname, { tls: false }) : null;
        const known = own ? own.status !== null : open80.status !== null;
        add("port80", known ? "ok" : "unknown", known ? "open" : "proxy_answers_first", ["80"], known ? ["80"] : []);
      } else if (open80.status !== null) add("port80", "ok", "open", ["80"], ["80"]);
      else if (c.ownServer) add("port80", "unknown", "own_server", ["80"], reason(open80));
      else if (!add("port80", shut, "closed", ["80"], reason(open80))) return;
    }

    let front: HttpProbe | null = null; // what a visitor gets
    let tls: SniProbe | null = null; // the certificate a visitor gets
    if (!c.https) {
      if (!c.tunnel) add("port443", "skipped", "http_only");
      front = await p.httpAt(door, c.hostname, { tls: false });
    } else {
      tls = await p.sslAt(door, c.hostname);
      const noConnection = tls.reason === "connect" || tls.reason === "timeout";
      let answer: PqAnswer = "unknown";
      if (!noConnection) [front, answer] = await Promise.all([p.httpAt(door, c.hostname, { tls: true }), p.pqAt(door, c.hostname)]);
      pq = { answer, edge: doorIsEdge };
      if (!c.tunnel) {
        if (proxied && front?.status && ORIGIN_DOWN.has(front.status)) {
          if (!add("port443", "failed", "proxy_cannot_connect", ["443"], [String(front.status)])) return;
        } else if (!noConnection) add("port443", "ok", "open", ["443"], ["443"]);
        else if (c.ownServer || proxied) add("port443", "unknown", c.ownServer ? "own_server" : "no_answer", ["443"], reason(tls));
        else if (!add("port443", "failed", "closed", ["443"], reason(tls))) return;
      }
    }

    // ── the route and the app. A proxy that refuses the server's certificate hides both, so the server is asked itself.
    const refusedCert = proxied && (front?.status === 525 || front?.status === 526) ? front.status : null;
    const answer = refusedCert && origin ? await p.httpAt(origin, c.hostname, { tls: true }) : front;
    const seenStatus = answer?.status ?? null;
    if (seenStatus === null || (refusedCert && seenStatus === 403 && c.cloudflareOnly)) {
      add("route", "unknown", "no_answer");
      add("app", "unknown", "no_answer");
    } else if (answer!.traefik404) return void add("route", "failed", c.running ? "no_route" : "app_not_running", [c.path === "/" ? c.hostname : c.hostname + c.path], [String(seenStatus)]);
    else if (seenStatus === EDGE_NO_ORIGIN && edge) return void add("route", "failed", c.tunnel ? "tunnel_down" : "proxy_cannot_connect", [], [String(seenStatus)]);
    else if (seenStatus === 403 && c.cloudflareOnly && !edge) return void add("route", "failed", "locked_to_cloudflare", [], [String(seenStatus)]);
    else {
      add("route", "ok", "routed", [], [c.hostname]);
      const loops = seenStatus >= 300 && seenStatus < 400 && !!answer!.location && sameAddress(answer!.location, c);
      if (loops) return void add("app", "failed", "redirect_loop", [], [`${seenStatus} ${answer!.location}`]);
      if (GATEWAY_DOWN.has(seenStatus)) return void add("app", "failed", "app_down", [], [String(seenStatus)]);
      add("app", seenStatus >= 500 ? "warning" : "ok", seenStatus >= 500 ? "app_error" : "answers", [], [String(seenStatus)]);
    }

    // ── the certificate
    if (!c.https) return void add("certificate", "skipped", "http_only");
    if (refusedCert || (proxied && c.provider?.sslMode === "strict")) {
      const own = origin ? await p.sslAt(origin, c.hostname) : null;
      const unread = !own || own.reason === "connect" || own.reason === "timeout";
      if (own && !unread && own.reason !== "default-cert") certificate = factsOf(own);
      if (unread && refusedCert === 526) return void add("certificate", "failed", "full_strict_mismatch", [c.hostname], ["526"]);
      if (refusedCert === 525 || own?.reason === "default-cert" || own?.reason === "tls-error") return void add("certificate", "failed", "origin_certificate_needed", [c.hostname], [own?.subjectCN ?? String(refusedCert ?? "")]);
      if (unread) return void add("certificate", "unknown", "certificate_unread");
      const accepted = own.ok || (own.reason === "untrusted" && isCloudflareOriginCa(own.issuer));
      if (!accepted || refusedCert) return void add("certificate", "failed", "full_strict_mismatch", [c.hostname], [own.issuer, own.validTo, ...certificate!.names]);
    }
    if (!tls || !tls.subjectCN && tls.sans.length === 0) return void add("certificate", tls?.reason === "tls-error" ? "failed" : "unknown", tls?.reason === "tls-error" ? "not_issued" : "certificate_unread");
    if (tls.reason === "default-cert") return void add("certificate", "failed", "not_issued", [c.hostname], [tls.subjectCN]);
    certificate = factsOf(tls);
    const found = [tls.issuer, tls.validTo];
    if (tls.reason === "wrong-host") return void add("certificate", "failed", "wrong_host", [c.hostname], certificate.names);
    if (tls.reason === "expired") return void add("certificate", "failed", "expired", [], found);
    if (!tls.ok) return void add("certificate", "failed", "untrusted", [], found);
    const soon = tls.daysRemaining !== null && sslState(tls.daysRemaining) === "expiring";
    add("certificate", soon ? "warning" : "ok", soon ? "expiring" : "valid", [], found);
  };
  await walk();

  for (const key of DIAGNOSIS_STEPS.slice(steps.length)) steps.push({ key, status: "waiting", code: "waiting", expected: [], found: [] });
  const failed = steps.find((s) => s.status === "failed") ?? null;
  const front = steps[DIAGNOSIS_STEPS.indexOf("proxy")];
  // in front of a failure the proxy is worth a look: it hides the server and may be what refuses it
  if (failed && front.status === "info" && !c.tunnel) front.status = "warning";
  const dnsFailed = failed?.key === "record" || failed?.key === "target";
  const special: DiagnosisSpecial | null =
    failed?.code === "origin_certificate_needed" ? "origin_certificate" : failed?.code === "full_strict_mismatch" ? "full_strict" : dnsFailed && !c.hasDnsToken && !c.tunnel ? "no_dns_token" : proxied ? "cloudflare_proxy" : null;
  return {
    hostname: c.hostname,
    checkedAt: c.now.toISOString(),
    result: failed ? "failed" : steps.some((s) => s.status === "unknown" || s.status === "warning" || s.status === "waiting") ? "partial" : "ok",
    failedStep: failed?.key ?? null,
    steps,
    special,
    sslMode: c.provider && c.provider.sslMode !== "unknown" ? c.provider.sslMode : null,
    certificate,
    records: dnsFailed && !c.tunnel ? [...c.expected.v4.map((content) => ({ type: "A" as const, name: c.hostname, content })), ...c.expected.v6.map((content) => ({ type: "AAAA" as const, name: c.hostname, content }))] : [],
    canRetryCertificate: false,
    nextAttemptAt: null,
    pq,
  };
}

/** Does a redirect lead back to the very address that was asked? (Cloudflare in Flexible mode in front of an app that redirects to https.) */
function sameAddress(location: string, c: Pick<DiagnosisContext, "hostname" | "https" | "path">): boolean {
  try {
    const u = new URL(location, `${c.https ? "https" : "http"}://${c.hostname}/`);
    return u.hostname === c.hostname && u.protocol === (c.https ? "https:" : "http:") && u.pathname === c.path && !u.search;
  } catch {
    return false;
  }
}
