import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { isCloudflareEdgeIp } from "@tugra/shared";
import { DnsLookupService } from "../dns/dns-lookup.service";
import { assertProbeIp, probeHttpAt, type HttpProbe } from "../cutover/net-probe";

/**
 * Does a server answer its apps' domains when asked directly, by a peer that is not Cloudflare? The hub is such a peer: it connects to the
 * server's own public address on 443 with the domain as SNI and Host, the way anyone who learned the address could. It only asks for the domains
 * where the answer matters:
 *  - `locked`: the app is locked to Cloudflare ("Only through Cloudflare"). The lock must refuse the hub (403), or the TLS handshake must fail
 *    (Authenticated Origin Pulls). Any other answer means the lock does not hold.
 *  - `proxied`: the domain's DNS points only at Cloudflare, but the app is not locked. Then Cloudflare's protection (WAF, rate limits, the hidden
 *    address) can be gone around by asking the origin directly.
 * A domain that points at the server itself is meant to be reached directly: it is not asked. Nothing is changed and no body is kept.
 */

/** At most this many domains are asked per scan (one server); the rest is counted, never silently dropped. */
export const ORIGIN_CHECK_MAX = 30;
const PARALLEL = 5;
const PROBE_TIMEOUT_MS = 5_000;

export const ORIGIN_OUTCOMES = ["closed", "refused", "open"] as const;
export type OriginOutcome = (typeof ORIGIN_OUTCOMES)[number];

export const OriginCheckSchema = z.object({
  host: z.string().max(253),
  app: z.string().max(128),
  /** Locked to Cloudflare; else the domain points only at Cloudflare without the lock. */
  locked: z.boolean(),
  /** `closed`: no answer (refused, timed out, handshake failed). `refused`: the lock answered 403. `open`: the app answered the hub. */
  outcome: z.enum(ORIGIN_OUTCOMES),
  /** The HTTP status of an `open` or `refused` answer. */
  status: z.number().int().nullable(),
});
export type OriginCheck = z.infer<typeof OriginCheckSchema>;

export const OriginReportSchema = z.object({
  /** The address the hub asked. */
  address: z.string().max(64),
  checks: z.array(OriginCheckSchema).max(ORIGIN_CHECK_MAX),
  /** Domains that qualified but were not asked (over {@link ORIGIN_CHECK_MAX}). */
  skipped: z.number().int().min(0),
});
export type OriginReport = z.infer<typeof OriginReportSchema>;

/**
 * What one direct answer means for a domain. A 403 is the lock refusing only when the app is locked (an unlocked app's own 403 is still an answer).
 * Traefik's own "404 page not found" means the proxy has no route for that host on this server: nothing of the app answered, so it is closed.
 */
export function judgeOrigin(locked: boolean, probe: Pick<HttpProbe, "status"> & { traefik404?: boolean }): OriginOutcome {
  if (probe.status === null || probe.traefik404) return "closed";
  if (locked && probe.status === 403) return "refused";
  return "open";
}

/** A domain whose DNS answers are all Cloudflare edge addresses (at least one). */
export function pointsOnlyAtCloudflare(addresses: readonly string[]): boolean {
  return addresses.length > 0 && addresses.every((a) => isCloudflareEdgeIp(a));
}

export interface OriginDomain {
  host: string;
  app: string;
  locked: boolean;
}

/** The network half, injectable so the scan can be tested without DNS or sockets. */
@Injectable()
export class OriginExposureProbe {
  constructor(private readonly dns: DnsLookupService) {}

  async addresses(host: string): Promise<string[]> {
    const [v4, v6] = await Promise.all([this.dns.resolve4(host).catch(() => []), this.dns.resolve6(host).catch(() => [])]);
    return [...v4, ...v6];
  }

  async ask(address: string, host: string): Promise<Pick<HttpProbe, "status" | "traefik404">> {
    assertProbeIp(address);
    return probeHttpAt(address, host, { tls: true, timeoutMs: PROBE_TIMEOUT_MS });
  }
}

/**
 * Ask the server at `address` for each domain that qualifies (locked, or pointing only at Cloudflare). Domains are taken in a stable order
 * (locked first, then by name); at most {@link ORIGIN_CHECK_MAX} are asked.
 */
export async function checkOrigin(probe: Pick<OriginExposureProbe, "addresses" | "ask">, address: string, domains: readonly OriginDomain[]): Promise<OriginReport> {
  const seen = new Set<string>();
  const unique: OriginDomain[] = [];
  for (const d of domains) {
    const host = d.host.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    unique.push({ ...d, host });
  }
  // a locked domain is always asked; an unlocked one only when its DNS points only at Cloudflare. The lookups run a few at a time, and no
  // more of them than could still be asked (a long list of extra domains cannot hold the scan up)
  const wanted: OriginDomain[] = unique.filter((d) => d.locked);
  const unlocked = unique.filter((d) => !d.locked);
  const candidates = unlocked.slice(0, Math.max(0, ORIGIN_CHECK_MAX * 2 - wanted.length));
  for (let i = 0; i < candidates.length; i += PARALLEL) {
    const part = candidates.slice(i, i + PARALLEL);
    const proxied = await Promise.all(part.map(async (d) => pointsOnlyAtCloudflare(await probe.addresses(d.host).catch(() => []))));
    part.forEach((d, k) => {
      if (proxied[k]) wanted.push(d);
    });
  }
  wanted.sort((a, b) => (a.locked !== b.locked ? (a.locked ? -1 : 1) : a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  const asked = wanted.slice(0, ORIGIN_CHECK_MAX);
  const checks: OriginCheck[] = [];
  for (let i = 0; i < asked.length; i += PARALLEL) {
    const part = await Promise.all(
      asked.slice(i, i + PARALLEL).map(async (d) => {
        const r = await probe.ask(address, d.host).catch(() => ({ status: null }));
        const outcome = judgeOrigin(d.locked, r);
        return { host: d.host, app: d.app.slice(0, 128), locked: d.locked, outcome, status: outcome === "closed" ? null : r.status };
      }),
    );
    checks.push(...part);
  }
  // not asked: the ones past the cap, and the unlocked ones never looked up (said, never dropped silently)
  return { address, checks, skipped: wanted.length - asked.length + (unlocked.length - candidates.length) };
}
