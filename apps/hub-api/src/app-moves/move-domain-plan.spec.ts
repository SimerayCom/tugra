import type { MoveDomainCert } from "@tugra/shared";
import type { ProviderRec } from "../cutover/cutover.logic";
import {
  afterAsk, aliasHostsOf, asksInLastHour, baselineOf, canAskNow, certDelayMs, certFailureReason, customHostsOf, decideRepoint, freshCert, hostsOfApp, LAST_ASK_SETTLE_MS, MAX_ASKS_PER_HOUR, MAX_CERT_ATTEMPTS, parseReport, planFromPublic, serverIps, tempCheck, whereHostPoints, withDomain,
} from "./move-domain-plan";

const SRC = { v4: ["1.2.3.4"], v6: [] as string[], v6Known: false };
const DST = { v4: ["5.6.7.8"], v6: [] as string[], v6Known: false };
const rec = (over: Partial<ProviderRec> & { id: string }): ProviderRec => ({ type: "A", name: "app.example.com", content: "1.2.3.4", ttl: 300, proxied: false, ...over });

describe("decideRepoint (rows 65, 71)", () => {
  it("repoints an A record that points at the old server, keeping its own TTL and proxy flag", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1", ttl: 120 })], SRC, DST);
    expect(d.kind).toBe("repoint");
    if (d.kind !== "repoint") return;
    expect(d.steps).toEqual([{ type: "A", name: "app.example.com", recordId: "r1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, written: false }]);
    expect(d.records).toEqual([{ type: "A", name: "app.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: false, ttl: 120 }]);
  });

  it("a proxied record stays proxied with its own automatic TTL", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1", proxied: true, ttl: 1 })], SRC, DST);
    expect(d.kind === "repoint" && d.steps[0].new).toEqual({ content: "5.6.7.8", ttl: 1, proxied: true });
    expect(d.kind === "repoint" && d.proxied).toBe(true);
  });

  it("each record keeps ITS OWN metadata: a record set is never normalized to one TTL or one flag", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "a", ttl: 60, proxied: false }), rec({ id: "b", ttl: 3600, proxied: true })], SRC, { ...DST, v4: ["5.6.7.8", "5.6.7.9"] });
    // two source records, two target addresses: matched by record id order, metadata untouched
    expect(d.kind === "repoint" && d.steps.map((s) => [s.recordId, s.new!.content, s.new!.ttl, s.new!.proxied])).toEqual([["a", "5.6.7.8", 60, false], ["b", "5.6.7.9", 3600, true]]);
  });

  it("only the record at the exact name is looked at (the apex and a subdomain alike)", () => {
    const apex = decideRepoint("example.com", [rec({ id: "a", name: "example.com" }), rec({ id: "b", name: "www.example.com" })], SRC, DST);
    expect(apex.kind === "repoint" && apex.steps.map((s) => s.recordId)).toEqual(["a"]);
  });

  it("a name that already points at the new server needs nothing", () => {
    expect(decideRepoint("app.example.com", [rec({ id: "r1", content: "5.6.7.8" })], SRC, DST).kind).toBe("already_target");
  });

  it.each([
    ["a record that points elsewhere", [rec({ id: "r1", content: "9.9.9.9" })], "points_elsewhere"],
    ["old and a foreign address", [rec({ id: "r1" }), rec({ id: "r2", content: "9.9.9.9" })], "points_elsewhere"],
    ["old and new at once", [rec({ id: "r1" }), rec({ id: "r2", content: "5.6.7.8" })], "unverified"],
    ["two old records for one new address", [rec({ id: "r1" }), rec({ id: "r2" })], "unverified"],
    ["a CNAME", [rec({ id: "c", type: "CNAME", content: "lb.example.net" })], "cname_record"],
    ["a tunnel route", [rec({ id: "c", type: "CNAME", content: "abc.cfargotunnel.com" })], "tunnel_routed"],
    ["no record", [], "no_record"],
  ])("%s is reviewed and produces nothing to change", (_n, recs, reason) => {
    expect(decideRepoint("app.example.com", recs as ProviderRec[], SRC, DST)).toMatchObject({ kind: "review", reason });
  });

  it("no public address on the new server is a review", () => {
    expect(decideRepoint("app.example.com", [rec({ id: "r1" })], SRC, { v4: [], v6: [], v6Known: false })).toMatchObject({ kind: "review", reason: "no_target_ip" });
  });

  it("an old AAAA is moved to the new IPv6, removed only when the new server's IPv6 is known to be absent, otherwise reviewed", () => {
    const from = { ...SRC, v6: ["2001:db8::1"] };
    const recs = [rec({ id: "r1" }), rec({ id: "r2", type: "AAAA", content: "2001:db8::1", ttl: 60 })];
    const moved = decideRepoint("app.example.com", recs, from, { ...DST, v6: ["2001:db8::9"], v6Known: true });
    expect(moved.kind === "repoint" && moved.steps.map((s) => s.new?.content)).toEqual(["5.6.7.8", "2001:db8::9"]);
    const removed = decideRepoint("app.example.com", recs, from, { ...DST, v6Known: true });
    expect(removed.kind === "repoint" && removed.records.map((r) => `${r.type}:${r.newValue}`)).toEqual(["A:5.6.7.8", "AAAA:null"]);
    expect(decideRepoint("app.example.com", recs, from, DST)).toMatchObject({ kind: "review", reason: "ipv6_unverified" });
  });

  it("a foreign AAAA is never deleted: the name is reviewed", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1" }), rec({ id: "r2", type: "AAAA", content: "2001:db8::beef" })], SRC, { ...DST, v6Known: true });
    expect(d).toMatchObject({ kind: "review", reason: "points_elsewhere" });
  });

  it("other record types at the name (TXT, MX) are never part of a plan", () => {
    const d = decideRepoint("app.example.com", [rec({ id: "r1" }), rec({ id: "t", type: "TXT" as never, content: "v=spf1" })], SRC, DST);
    expect(d.kind === "repoint" && d.steps.every((s) => ["A", "AAAA"].includes(s.type))).toBe(true);
  });
});

describe("planFromPublic (item 4: copyable instructions only for verified exact-name records)", () => {
  const obs = (o: Partial<Parameters<typeof planFromPublic>[0]> = {}) => ({ a: ["1.2.3.4"], aaaa: [] as string[], cname: [] as string[], wildcardSuspect: false, unknown: false, ...o });

  it("the old server's own answer at the exact name becomes a record to change", () => {
    expect(planFromPublic(obs(), SRC, DST)).toEqual({ kind: "records", records: [{ type: "A", name: "", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null }] });
  });
  it("already the new address: nothing to do", () => {
    expect(planFromPublic(obs({ a: ["5.6.7.8"] }), SRC, DST).kind).toBe("already_target");
  });
  it.each([
    ["a wildcard look-alike", obs({ wildcardSuspect: true }), "unverified"],
    ["a CNAME in the way", obs({ cname: ["lb.example.net"] }), "cname_record"],
    ["Cloudflare edge addresses", obs({ a: ["104.16.1.1"] }), "edge_answer"],
    ["a foreign address", obs({ a: ["9.9.9.9"] }), "points_elsewhere"],
    ["a resolver that did not answer", obs({ unknown: true }), "unreadable"],
    ["no answer at all", obs({ a: [] }), "unverified"],
    ["old and new mixed", obs({ a: ["1.2.3.4", "5.6.7.8"] }), "unverified"],
  ])("%s is review-required with no instructions", (_n, o, reason) => {
    expect(planFromPublic(o, SRC, DST)).toMatchObject({ kind: "review", reason });
  });
  it("an old AAAA is a removal only when the new server's IPv6 absence is established; a foreign one is never one", () => {
    const from = { ...SRC, v6: ["2001:db8::1"] };
    expect(planFromPublic(obs({ aaaa: ["2001:db8::1"] }), from, DST)).toMatchObject({ kind: "review", reason: "ipv6_unverified" });
    const known = planFromPublic(obs({ aaaa: ["2001:db8::1"] }), from, { ...DST, v6Known: true });
    expect(known.kind === "records" && known.records.map((r) => `${r.type}:${r.newValue}`)).toEqual(["A:5.6.7.8", "AAAA:null"]);
    expect(planFromPublic(obs({ aaaa: ["2001:db8::beef"] }), from, { ...DST, v6Known: true })).toMatchObject({ kind: "review", reason: "points_elsewhere" });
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

describe("hosts of the app: one inventory, aliases apart", () => {
  const app = { domain: "www.shop.com", domainKind: "custom", extraDomains: ["api.shop.com"], domainRedirect: "both", domains: [{ hostname: "blog.shop.com" }] };
  it("every served name, apex included through the redirect pair", () => {
    expect(hostsOfApp(app)).toEqual(["api.shop.com", "blog.shop.com", "shop.com", "www.shop.com"]);
  });
  it("only the configured names are the app's own; the redirect partner is an alias, reviewed and never written", () => {
    expect(customHostsOf(app)).toEqual(["api.shop.com", "blog.shop.com", "www.shop.com"]);
    expect(aliasHostsOf(app)).toEqual(["shop.com"]);
  });
  it("the generated (magic) name follows the server by itself and is neither", () => {
    const magic = { ...app, domain: "x.1-2-3-4.sslip.io", domainKind: "magic", domainRedirect: null };
    expect(customHostsOf(magic)).toEqual(["api.shop.com", "blog.shop.com"]);
    expect(aliasHostsOf(magic)).toEqual([]);
  });
  it("only public addresses count for a server, and IPv6 absence is established from the agent's reported addresses", () => {
    expect(serverIps({ publicIp: "10.0.0.1", publicIpv6: null })).toMatchObject({ v4: [], v6: [], v6Known: false });
    expect(serverIps({ publicIp: "5.6.7.8", publicIpv6: null })).toEqual({ v4: ["5.6.7.8"], v6: [], v6Known: false });
    expect(serverIps({ publicIp: "5.6.7.8", publicIpv6: null, reportedIps: ["5.6.7.8", "10.0.0.2"] }).v6Known).toBe(true);
    expect(serverIps({ publicIp: "5.6.7.8", publicIpv6: null, reportedIps: ["5.6.7.8", "2a01:4f8::1"] }).v6Known).toBe(false);
    expect(serverIps({ publicIp: "5.6.7.8", publicIpv6: "2a01:4f8::1" })).toMatchObject({ v6: ["2a01:4f8::1"], v6Known: true });
  });
});

describe("certificate asks stay under the Let's Encrypt limit (the retry rule)", () => {
  const T0 = new Date("2026-12-12T10:00:00Z");

  it("the pauses grow and are capped", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map(certDelayMs)).toEqual([2, 5, 15, 60, 120, 240, 360, 360, 360].map((m) => m * 60_000));
  });

  it("following the schedule never puts more than 4 asks in any hour, and after the last ask the name gets time to settle before it is judged", () => {
    let c: MoveDomainCert = freshCert("pending", T0);
    let now = T0;
    const asks: number[] = [];
    for (let i = 0; i < MAX_CERT_ATTEMPTS; i++) {
      c = afterAsk(c, now);
      asks.push(now.getTime());
      now = new Date(c.nextAttemptAt!);
    }
    expect(c.attempts).toBe(MAX_CERT_ATTEMPTS);
    expect(c.state).toBe("pending"); // not failed by the ask itself
    expect(new Date(c.nextAttemptAt!).getTime() - asks[asks.length - 1]).toBe(LAST_ASK_SETTLE_MS);
    for (const t of asks) expect(asks.filter((x) => x >= t && x < t + 3_600_000).length).toBeLessThanOrEqual(MAX_ASKS_PER_HOUR);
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
    [{ ...base, probe: { status: 301, location: "https://app.example.com/x" } }, "not_issued"],
    [{ ...base, probe: null }, "not_issued"],
  ])("%j -> %s", (i, want) => {
    expect(certFailureReason(i)).toBe(want);
  });
});

describe("tempCheck (row 72): real evidence, never a quiet pass", () => {
  const T = new Date("2026-12-12T10:00:00Z");
  const page = (over = {}) => ({ status: 200, hash: "h1", bytes: 10, title: "Shop", location: null, truncated: false, error: null, ...over });
  const base = baselineOf(page(), { dnsAt: "source", proxied: false, resolved: ["1.2.3.4"], now: T, from: "source_ip" });

  it("the baseline says where it was read from", () => {
    expect(base.from).toBe("source_ip");
    expect(baselineOf(page(), { dnsAt: "source", proxied: false, resolved: [], now: T }).from).toBe("unknown");
  });
  it("same page, same status: matches", () => {
    expect(tempCheck("5.6.7.8", base, page(), T)).toMatchObject({ verdict: "same", code: "same-content", status: 200, baselineStatus: 200, address: "5.6.7.8" });
  });
  it("another status differs, with both statuses shown", () => {
    expect(tempCheck("5.6.7.8", base, page({ status: 502, hash: "x" }), T)).toMatchObject({ verdict: "differs", code: "status", status: 502, baselineStatus: 200 });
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
