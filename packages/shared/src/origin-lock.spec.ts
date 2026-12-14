import { CLOUDFLARE_IP_RANGES } from "./cloudflare-ips";
import { CLOUDFLARE_ALLOWLIST_ENTRY, ORIGIN_LOCK_REMOVED_HEADERS, expandIpAllowlist, hasCloudflareLock } from "./origin-lock";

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
    for (const h of ORIGIN_LOCK_REMOVED_HEADERS) expect(h).toMatch(/^[A-Za-z][A-Za-z-]*$/);
  });
});
