import { ORIGIN_LOCK_REMOVED_HEADERS, expandIpAllowlist, hasCloudflareLock } from "@tugra/shared";

/**
 * The Traefik labels of an app's IP gate, in the order the router's middleware chain must run them.
 *
 * - `<r>-ip`: an ipallowlist over the allowlist's addresses, CIDRs and (for the `cloudflare` entry) Cloudflare's edge
 *   ranges. No ipStrategy is set, so Traefik judges the address of the hop that connected to it, never a forwarded
 *   header: a client that reaches the server around Cloudflare is answered 403 whatever it writes in its headers.
 * - `<r>-cfh` (Cloudflare lock only): removes the client-address headers Cloudflare passes through from the client
 *   (see ORIGIN_LOCK_REMOVED_HEADERS). A Traefik `customRequestHeaders` entry with an empty value deletes the header.
 *
 * An empty allowlist emits nothing (byte-identical labels for every app without one), and an allowlist without the
 * Cloudflare entry emits exactly the single ipallowlist label it always did.
 */
export function ipGateLabels(r: string, ipAllowlist: readonly string[] | null | undefined): { labels: string[]; middlewares: string[] } {
  const { sourceRanges, cloudflare } = expandIpAllowlist(ipAllowlist);
  if (!sourceRanges.length) return { labels: [], middlewares: [] };
  const labels = [`traefik.http.middlewares.${r}-ip.ipallowlist.sourcerange=${sourceRanges.join(",")}`];
  const middlewares = [`${r}-ip`];
  if (cloudflare) {
    for (const h of ORIGIN_LOCK_REMOVED_HEADERS) labels.push(`traefik.http.middlewares.${r}-cfh.headers.customrequestheaders.${h}=`);
    middlewares.push(`${r}-cfh`);
  }
  return { labels, middlewares };
}

/**
 * The rate limiter's source criterion. Traefik keys a rate limit on the connecting address by default; behind the
 * Cloudflare lock that address is always one of Cloudflare's, so the visitor is read from `CF-Connecting-IP`
 * instead (Cloudflare overwrites it, and the lock refuses any other hop). Without the lock nothing changes.
 */
export function rateLimitSourceLabels(r: string, ipAllowlist: readonly string[] | null | undefined): string[] {
  return hasCloudflareLock(ipAllowlist) ? [`traefik.http.middlewares.${r}-rl.ratelimit.sourcecriterion.requestheadername=CF-Connecting-IP`] : [];
}
