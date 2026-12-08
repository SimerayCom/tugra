import type { MoveDomainCert } from "@tugra/shared";
import type { ProviderRec } from "../cutover/cutover.logic";
import {
  afterAsk, asksInLastHour, baselineOf, canAskNow, certDelayMs, certFailureReason, customHostsOf, decideRepoint, freshCert, hostsOfApp, manualRecords, MAX_ASKS_PER_HOUR, MAX_CERT_ATTEMPTS, parseReport, serverIps, tempCheck, whereHostPoints, withDomain,
} from "./move-domain-plan";

const SRC = { v4: ["1.2.3.4"], v6: [] as string[] };
const DST = { v4: ["5.6.7.8"], v6: [] as string[] };
const rec = (over: Partial<ProviderRec> & { id: string }): ProviderRec => ({ type: "A", name: "app.example.com", content: "1.2.3.4", ttl: 300, proxied: false, ...over });

describe("decideRepoint (rows 65, 71)", () => {
  it("repoints an A record that points at the old server, keeping its TTL", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1", ttl: 120 })], SRC, DST);
    expect(d.kind).toBe("repoint");
    if (d.kind !== "repoint") return;
    expect(d.steps).toHaveLength(1);
    expect(d.steps[0]).toMatchObject({ recordId: "r1", new: { content: "5.6.7.8", ttl: 120, proxied: false } });
    expect(d.records).toEqual([{ type: "A", name: "app.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: false, ttl: 120 }]);
  });

  it("keeps a proxied record proxied (Cloudflare keeps it on automatic TTL)", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1", proxied: true, ttl: 1 })], SRC, DST);
    expect(d.kind).toBe("repoint");
    if (d.kind !== "repoint") return;
    expect(d.proxied).toBe(true);
    expect(d.steps[0].new).toMatchObject({ content: "5.6.7.8", proxied: true });
    expect(d.records[0]).toMatchObject({ proxied: true });
  });

  it("handles the apex and a subdomain alike: only the record at the exact name is looked at", () => {
    const apex = decideRepoint("example.com", [rec({ id: "a", name: "example.com" }), rec({ id: "b", name: "www.example.com" })], SRC, DST);
    expect(apex.kind === "repoint" && apex.steps.map((s) => s.recordId)).toEqual(["a"]);
  });

  it("a name that already points at the new server needs nothing (it was switched early)", () => {
    expect(decideRepoint("app.example.com", [rec({ id: "r1", content: "5.6.7.8" })], SRC, DST).kind).toBe("already_target");
  });

  it("never touches a record that points somewhere else (a CDN, another host)", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1", content: "9.9.9.9" })], SRC, DST);
    expect(d).toMatchObject({ kind: "skip", reason: "points_elsewhere" });
    if (d.kind === "skip") expect(d.records).toEqual([expect.objectContaining({ type: "A", oldValue: "9.9.9.9", newValue: "5.6.7.8" })]);
  });

  it("a mix of the old server and a foreign address is left to the owner", () => {
    expect(decideRepoint("app.example.com", [rec({ id: "r1" }), rec({ id: "r2", content: "9.9.9.9" })], SRC, DST)).toMatchObject({ kind: "skip", reason: "points_elsewhere" });
  });

  it("a CNAME, a tunnel route, no record and no target address are reported with a reason, not changed", () => {
    expect(decideRepoint("app.example.com", [rec({ id: "c", type: "CNAME", content: "lb.example.net" })], SRC, DST)).toMatchObject({ kind: "skip", reason: "cname_record" });
    expect(decideRepoint("app.example.com", [rec({ id: "c", type: "CNAME", content: "abc.cfargotunnel.com" })], SRC, DST)).toMatchObject({ kind: "skip", reason: "tunnel_routed" });
    expect(decideRepoint("app.example.com", [], SRC, DST)).toMatchObject({ kind: "skip", reason: "no_record" });
    expect(decideRepoint("app.example.com", [rec({ id: "r1" })], SRC, { v4: [], v6: [] })).toMatchObject({ kind: "skip", reason: "no_target_ip" });
  });

  it("removes a stale AAAA when the new server has no IPv6, so IPv6 visitors do not stay on the old server", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1" }), rec({ id: "r2", type: "AAAA", content: "2001:db8::1" })], { v4: ["1.2.3.4"], v6: ["2001:db8::1"] }, DST);
    expect(d.kind).toBe("repoint");
    if (d.kind === "repoint") expect(d.records).toEqual(expect.arrayContaining([expect.objectContaining({ type: "AAAA", oldValue: "2001:db8::1", newValue: null })]));
  });

  it("other record types at the name (TXT, MX) are never part of a plan", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1" }), rec({ id: "t", type: "TXT" as never, content: "v=spf1" })], SRC, DST);
    expect(d.kind === "repoint" && d.steps.every((s) => ["A", "AAAA"].includes(s.type))).toBe(true);
  });
});

describe("manualRecords (the list for a name nobody changed for you)", () => {
  it("gives type, name, old value and new value", () => {
    expect(manualRecords("App.Example.com", { a: ["1.2.3.4"], aaaa: [] }, SRC, DST)).toEqual([{ type: "A", name: "app.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null }]);
  });
  it("lists nothing for an address that is already the new one", () => {
    expect(manualRecords("a.example.com", { a: ["5.6.7.8"], aaaa: [] }, SRC, DST)).toEqual([]);
  });
  it("asks to remove an old AAAA when the new server has none", () => {
    expect(manualRecords("a.example.com", { a: ["1.2.3.4"], aaaa: ["2001:db8::1"] }, SRC, DST)).toEqual(expect.arrayContaining([expect.objectContaining({ type: "AAAA", oldValue: "2001:db8::1", newValue: null })]));
  });
  it("adds an AAAA when the new server has IPv6", () => {
    const rows = manualRecords("a.example.com", { a: ["1.2.3.4"], aaaa: [] }, SRC, { v4: ["5.6.7.8"], v6: ["2001:db8::9"] });
    expect(rows.map((r) => `${r.type}:${r.newValue}`)).toEqual(["A:5.6.7.8", "AAAA:2001:db8::9"]);
  });
  it("tells a CNAME to be replaced", () => {
    const rows = manualRecords("a.example.com", { a: [], aaaa: [] }, SRC, DST, [rec({ id: "c", type: "CNAME", content: "lb.example.net", ttl: 3600 })]);
    expect(rows[0]).toEqual({ type: "CNAME", name: "a.example.com", oldValue: "lb.example.net", newValue: null, proxied: false, ttl: 3600 });
  });
});

describe("whereHostPoints", () => {
  it.each([
    [[], "unknown"],
    [["1.2.3.4"], "source"],
    [["5.6.7.8"], "target"],
    [["1.2.3.4", "5.6.7.8"], "mixed"],
    [["9.9.9.9"], "other"],
    [["5.6.7.8", "9.9.9.9"], "mixed"],
  ])("%j is %s", (addrs, want) => {
    expect(whereHostPoints(addrs as string[], SRC, DST)).toBe(want);
  });
});

describe("hosts of the app", () => {
  const app = { domain: "www.shop.com", domainKind: "custom", extraDomains: ["api.shop.com"], domainRedirect: "both", domains: [{ hostname: "blog.shop.com" }] };
  it("every served name, apex included through the redirect pair", () => {
    expect(hostsOfApp(app)).toEqual(["api.shop.com", "blog.shop.com", "shop.com", "www.shop.com"]);
  });
  it("the generated (magic) name follows the server by itself and is not a DNS step", () => {
    expect(customHostsOf({ ...app, domain: "x.1-2-3-4.sslip.io", domainKind: "magic", domainRedirect: null })).toEqual(["api.shop.com", "blog.shop.com"]);
  });
  it("only public addresses count for a server", () => {
    expect(serverIps({ publicIp: "10.0.0.1", publicIpv6: null })).toEqual({ v4: [], v6: [] });
    expect(serverIps({ publicIp: "5.6.7.8", publicIpv6: null })).toEqual({ v4: ["5.6.7.8"], v6: [] });
  });
});

describe("certificate asks stay under the Let's Encrypt limit (the retry rule)", () => {
  const T0 = new Date("2026-12-12T10:00:00Z");

  it("the pauses grow and are capped", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map(certDelayMs)).toEqual([2, 5, 15, 60, 120, 240, 360, 360, 360].map((m) => m * 60_000));
  });

  it("following the schedule to the end never puts more than 4 asks in any hour, and ends in `failed` with a reason, not an endless loop", () => {
    let c: MoveDomainCert = freshCert("pending", T0);
    let now = T0;
    const asks: number[] = [];
    for (let i = 0; i < 40 && c.state !== "failed"; i++) {
      expect(canAskNow([c], now)).toBe(true); // following the schedule is always allowed
      c = afterAsk(c, now);
      asks.push(now.getTime());
      if (c.nextAttemptAt) now = new Date(c.nextAttemptAt);
    }
    expect(c.state).toBe("failed");
    expect(c.reason).toBe("not_issued");
    expect(c.attempts).toBe(MAX_CERT_ATTEMPTS);
    expect(c.nextAttemptAt).toBeNull();
    for (const t of asks) expect(asks.filter((x) => x >= t && x < t + 3_600_000).length).toBeLessThanOrEqual(MAX_ASKS_PER_HOUR);
    // 24 hours is the whole follow-up window: the schedule fits in it
    expect(asks[asks.length - 1] - asks[0]).toBeLessThan(24 * 3_600_000);
  });

  it("a name with 4 asks in the last hour blocks a further ask for the whole server", () => {
    let c = freshCert("pending", T0);
    for (let i = 0; i < 4; i++) c = afterAsk(c, new Date(T0.getTime() + i * 60_000));
    const soon = new Date(T0.getTime() + 10 * 60_000);
    expect(asksInLastHour(c.attemptTimes, soon)).toBe(4);
    expect(canAskNow([c, freshCert("pending", soon)], soon)).toBe(false);
    expect(canAskNow([c], new Date(T0.getTime() + 61 * 60_000))).toBe(true);
  });
});

describe("why a certificate was not issued: only what was observed", () => {
  const base = { dnsReady: true, proxied: false, caaBlocks: false, probe: { status: 404 } };
  it.each([
    [{ ...base, dnsReady: false }, "dns_not_propagated"],
    [{ ...base, caaBlocks: true }, "caa_blocks"],
    [{ ...base, proxied: true, probe: { status: 403 } }, "challenge_blocked"],
    [{ ...base, probe: { status: 200, cfMitigated: true } }, "challenge_blocked"],
    [{ ...base, proxied: true, probe: { status: 301, location: "https://app.example.com/.well-known/acme-challenge/x" } }, "proxy_redirect"],
    [{ ...base, probe: { status: 301, location: "https://app.example.com/x" } }, "not_issued"], // an unproxied redirect to https is normal
    [{ ...base, probe: null }, "not_issued"],
  ])("%j -> %s", (i, want) => {
    expect(certFailureReason(i)).toBe(want);
  });
});

describe("tempCheck (row 72): real evidence, never a quiet pass", () => {
  const T = new Date("2026-12-12T10:00:00Z");
  const page = (over = {}) => ({ status: 200, hash: "h1", bytes: 10, title: "Shop", location: null, truncated: false, error: null, ...over });
  const base = baselineOf(page(), { dnsAt: "source", proxied: false, resolved: ["1.2.3.4"], now: T });

  it("same page, same status: matches", () => {
    expect(tempCheck("5.6.7.8", base, page(), T)).toMatchObject({ verdict: "same", code: "same-content", status: 200, baselineStatus: 200, address: "5.6.7.8" });
  });
  it("another status differs, with both statuses shown", () => {
    expect(tempCheck("5.6.7.8", base, page({ status: 502, hash: "x" }), T)).toMatchObject({ verdict: "differs", code: "status", status: 502, baselineStatus: 200 });
  });
  it("another page at the same status differs", () => {
    expect(tempCheck("5.6.7.8", base, page({ hash: "zzz", title: "Other" }), T).verdict).toBe("differs");
  });
  it("an unreachable new server is unknown, not a pass", () => {
    expect(tempCheck("5.6.7.8", base, page({ status: null, error: "timeout", hash: null }), T)).toMatchObject({ verdict: "unknown", code: "target-unreachable", status: null });
  });
  it("without a baseline, or when the name already pointed at the new server, nothing is claimed", () => {
    expect(tempCheck("5.6.7.8", undefined, page(), T)).toMatchObject({ verdict: "unknown", code: "no-baseline", status: 200 });
    const early = baselineOf(page(), { dnsAt: "target", proxied: false, resolved: ["5.6.7.8"], now: T });
    expect(tempCheck("5.6.7.8", early, page(), T)).toMatchObject({ verdict: "unknown", code: "baseline-was-target" });
  });
  it("an old server that did not answer before the move is unknown", () => {
    const down = baselineOf(page({ status: null, hash: null, error: "unreachable" }), { dnsAt: "source", proxied: false, resolved: [], now: T });
    expect(tempCheck("5.6.7.8", down, page(), T).verdict).toBe("unknown");
  });
});

describe("the stored report", () => {
  const T = new Date("2026-12-12T10:00:00Z");
  it("merges per name and never loses the other names", () => {
    let r = withDomain(null, "a.example.com", { early: true }, T);
    r = withDomain(r, "b.example.com", { cert: freshCert("issued", T) }, T);
    r = withDomain(r, "a.example.com", { cert: freshCert("pending", T) }, T);
    expect(r.domains.map((d) => d.hostname)).toEqual(["a.example.com", "b.example.com"]);
    expect(r.domains[0]).toMatchObject({ early: true, cert: { state: "pending" } });
    expect(parseReport(JSON.parse(JSON.stringify(r)))).toEqual(r);
    expect(parseReport({ nope: 1 })).toBeNull();
  });
});
