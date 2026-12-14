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
