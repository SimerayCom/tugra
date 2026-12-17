import { CLOUDFLARE_IP_RANGES } from "./cloudflare-ips";

/**
 * Origin lock ("Cloudflare only"). An app's IP allowlist may hold this entry next to (or instead of) addresses and
 * CIDRs. It stands for Cloudflare's published edge ranges, expanded when the proxy labels are rendered, so a Tugra
 * upgrade that refreshes the vendored list (cloudflare-ips.ts) refreshes every locked app on its next deploy. The
 * allowlist judges the address of the hop that connected to the proxy, never a header, so a client that reaches the
 * server directly (around Cloudflare) is answered 403.
 */
export const CLOUDFLARE_ALLOWLIST_ENTRY = "cloudflare";

/**
 * A short, stable tag of the vendored Cloudflare ranges (FNV-1a over the sorted set, 8 hex digits). The hub records the tag a
 * locked app's proxy labels were rendered with, so a release that refreshes cloudflare-ips.ts shows which locked apps
 * still admit the old ranges (and re-applies them). It names a list; it is not a secret and not a checksum to trust.
 */
export function cloudflareRangesTag(ranges: readonly string[] = CLOUDFLARE_IP_RANGES): string {
  let h = 0x811c9dc5;
  // a set, not a list: the same ranges in another order (or listed twice) are the same ranges
  const text = [...new Set(ranges)].sort().join(",");
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The tag of the ranges this build vendors. */
export const CLOUDFLARE_RANGES_TAG = cloudflareRangesTag();

/**
 * Client-address headers removed from every request of a Cloudflare-locked app. Cloudflare passes these through
 * from the client unchanged (or sets them only on plans the app cannot count on), so behind the lock they would
 * still carry whatever the client wrote. What stays: `CF-Connecting-IP` (Cloudflare overwrites it with the address
 * that connected to Cloudflare, and the lock guarantees the request came through Cloudflare) and the proxy's own
 * `X-Forwarded-For` / `X-Real-Ip`, which it rebuilds from the connecting hop.
 */
export const ORIGIN_LOCK_REMOVED_HEADERS: readonly string[] = [
  "True-Client-IP",
  "X-Client-IP",
  "X-Cluster-Client-IP",
  "Fastly-Client-IP",
  "Forwarded",
  "X-Original-Forwarded-For",
  // Rarer spellings frameworks and libraries still read as the client address.
  "Client-IP",
  "X-Originating-IP",
  "X-Remote-IP",
  "X-Remote-Addr",
  "X-ProxyUser-Ip",
  "X-Original-Client-IP",
  "Forwarded-For",
  "X-Forwarded",
  // Cloudflare writes these two only with Pseudo IPv4 turned on; otherwise they arrive as the client sent them.
  "CF-Pseudo-IPv4",
  "CF-Connecting-IPv6",
  // Underscore spellings: Cloudflare only ever writes the hyphenated name, but a CGI/WSGI/PHP layer maps "-" to "_", so
  // a client-written `CF_Connecting_IP` would land on the same variable as the trusted header.
  "CF_Connecting_IP",
  "True_Client_IP",
  "CF_Pseudo_IPv4",
  // Written by older application server plugins and still read by common client-address helpers.
  "Proxy-Client-IP",
  "WL-Proxy-Client-IP",
  "HTTP_CLIENT_IP",
];

/** True when the allowlist holds the Cloudflare entry. */
export function hasCloudflareLock(entries: readonly string[] | null | undefined): boolean {
  return (entries ?? []).some((e) => e === CLOUDFLARE_ALLOWLIST_ENTRY);
}

/**
 * The source ranges an allowlist admits: its addresses and CIDRs in their stored order, with the Cloudflare entry
 * replaced by the vendored edge ranges. Duplicates are dropped (a range the operator also typed in is listed once).
 */
export function expandIpAllowlist(entries: readonly string[] | null | undefined): { sourceRanges: string[]; cloudflare: boolean } {
  const out: string[] = [];
  const seen = new Set<string>();
  let cloudflare = false;
  const add = (r: string) => {
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  };
  for (const e of entries ?? []) {
    if (!e) continue;
    if (e === CLOUDFLARE_ALLOWLIST_ENTRY) {
      cloudflare = true;
      for (const r of CLOUDFLARE_IP_RANGES) add(r);
    } else add(e);
  }
  return { sourceRanges: out, cloudflare };
}
