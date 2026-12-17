import { CLOUDFLARE_IP_RANGES } from "./cloudflare-ips";
import { CLOUDFLARE_ALLOWLIST_ENTRY, CLOUDFLARE_RANGES_TAG, ORIGIN_LOCK_REMOVED_HEADERS, cloudflareRangesTag, expandIpAllowlist, hasCloudflareLock } from "./origin-lock";

describe("origin lock allowlist entry", () => {
  it("is the one lower-case word stored and compared everywhere", () => {
    expect(CLOUDFLARE_ALLOWLIST_ENTRY).toBe("cloudflare");
    expect(hasCloudflareLock(["cloudflare"])).toBe(true);
    expect(hasCloudflareLock(["203.0.113.7", "cloudflare"])).toBe(true);
    for (const other of [["Cloudflare"], ["CLOUDFLARE"], [" cloudflare"], ["cf"], [], null, undefined]) expect(hasCloudflareLock(other)).toBe(false);
  });

  it("expands to the vendored Cloudflare edge ranges in place, keeping the other entries and their order", () => {
    const r = expandIpAllowlist(["203.0.113.7", "cloudflare", "198.51.100.0/24"]);
    expect(r.cloudflare).toBe(true);
    expect(r.sourceRanges).toEqual(["203.0.113.7", ...CLOUDFLARE_IP_RANGES, "198.51.100.0/24"]);
  });

  it("lists a range once when the operator also typed a Cloudflare range, and ignores blanks", () => {
    const typed = CLOUDFLARE_IP_RANGES[0];
    const r = expandIpAllowlist([typed, "", "cloudflare", "cloudflare"]);
    expect(r.sourceRanges).toEqual([...CLOUDFLARE_IP_RANGES]);
    expect(new Set(r.sourceRanges).size).toBe(r.sourceRanges.length);
  });

  it("leaves an allowlist without the entry exactly as it was", () => {
    expect(expandIpAllowlist(["203.0.113.7", "2001:db8::/32"])).toEqual({ sourceRanges: ["203.0.113.7", "2001:db8::/32"], cloudflare: false });
    expect(expandIpAllowlist([])).toEqual({ sourceRanges: [], cloudflare: false });
    expect(expandIpAllowlist(null)).toEqual({ sourceRanges: [], cloudflare: false });
  });

  it("removes the client-address headers Cloudflare passes through, and never the ones the lock relies on", () => {
    const lower = ORIGIN_LOCK_REMOVED_HEADERS.map((h) => h.toLowerCase());
    for (const h of ["true-client-ip", "x-client-ip", "x-cluster-client-ip", "fastly-client-ip", "forwarded"]) expect(lower).toContain(h);
    for (const h of ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "host"]) expect(lower).not.toContain(h);
    // Each name is a plain header token: it is interpolated into a Traefik label key.
    for (const h of ORIGIN_LOCK_REMOVED_HEADERS) expect(h).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
  });

  it("also removes the rarer client-address headers and the underscore spellings Cloudflare never writes", () => {
    const lower = new Set(ORIGIN_LOCK_REMOVED_HEADERS.map((h) => h.toLowerCase()));
    for (const h of [
      "client-ip",
      "x-originating-ip",
      "x-remote-ip",
      "x-remote-addr",
      "x-proxyuser-ip",
      "x-original-client-ip",
      "forwarded-for",
      "x-forwarded",
      "cf-pseudo-ipv4",
      "cf-connecting-ipv6",
      // A CGI/WSGI/PHP layer maps "-" to "_", so these would land on the same variable as the header Cloudflare writes.
      "cf_connecting_ip",
      "true_client_ip",
      "cf_pseudo_ipv4",
      // Read by common client-address helpers (older application server plugins wrote them).
      "proxy-client-ip",
      "wl-proxy-client-ip",
      "http_client_ip",
    ])
      expect(lower).toContain(h);
    // Each name is listed once (two spellings that differ only in case would be one header to the proxy).
    expect(lower.size).toBe(ORIGIN_LOCK_REMOVED_HEADERS.length);
  });
});

describe("Cloudflare ranges tag", () => {
  it("names the vendored list: stable for the same set (whatever the order or repeats), different when a range is added or removed", () => {
    expect(CLOUDFLARE_RANGES_TAG).toMatch(/^[0-9a-f]{8}$/);
    expect(cloudflareRangesTag()).toBe(CLOUDFLARE_RANGES_TAG);
    expect(cloudflareRangesTag([...CLOUDFLARE_IP_RANGES])).toBe(CLOUDFLARE_RANGES_TAG);
    expect(cloudflareRangesTag([...CLOUDFLARE_IP_RANGES, "198.51.100.0/24"])).not.toBe(CLOUDFLARE_RANGES_TAG);
    expect(cloudflareRangesTag(CLOUDFLARE_IP_RANGES.slice(1))).not.toBe(CLOUDFLARE_RANGES_TAG);
    // the same set in another order, or with a repeat, is the same ranges: no warning, no re-apply
    expect(cloudflareRangesTag([...CLOUDFLARE_IP_RANGES].reverse())).toBe(CLOUDFLARE_RANGES_TAG);
    expect(cloudflareRangesTag([...CLOUDFLARE_IP_RANGES, CLOUDFLARE_IP_RANGES[0]])).toBe(CLOUDFLARE_RANGES_TAG);
    expect(cloudflareRangesTag([])).toMatch(/^[0-9a-f]{8}$/);
  });
});
