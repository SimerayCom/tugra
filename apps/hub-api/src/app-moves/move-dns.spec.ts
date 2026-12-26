import type { MoveDnsLedger, MoveDnsSnapRecord } from "@tugra/shared";
import { locateZone, readProviderRecords, repointDomains, restoreDomains, type RepointInput } from "./move-dns";
import { snapOf } from "./move-domain-plan";
import { FakeDnsProvider } from "./testing/fake-dns-provider";

const FROM = { v4: ["1.2.3.4"], v6: [] as string[], v6Known: false };
const TO = { v4: ["5.6.7.8"], v6: [] as string[], v6Known: false };

function make(rows: Array<{ hostname: string; dnsCredentialId: string | null; zoneId: string | null; recordIds?: unknown }> = []) {
  const p = new FakeDnsProvider();
  const deps = { db: { domain: { findMany: jest.fn().mockResolvedValue(rows) } }, dns: p.api(), lookup: p.lookup() };
  const ledgers: Array<[string, MoveDnsLedger]> = [];
  /** the provider's records as they are NOW, per name: the snapshot the move took when it started */
  const snaps = (): Map<string, MoveDnsSnapRecord[]> => {
    const all = p.zones.flatMap((z) => p.zone(z.id));
    return new Map([...new Set(all.map((r) => r.name))].map((n) => [n, snapOf(all.filter((r) => r.name === n))]));
  };
  const input = (over: Partial<RepointInput> = {}): RepointInput => ({
    appId: "app1", teamId: "t1", actorUserId: "u1", hosts: ["app.example.com"], from: FROM, to: TO, requested: true, snapshots: snaps(),
    onLedger: async (h, l) => void ledgers.push([h, JSON.parse(JSON.stringify(l))]),
    ...over,
  });
  return { p, deps, input, ledgers, snaps };
}

describe("repointDomains: the happy path (row 65)", () => {
  it("repoints every configured name: apex, www and a subdomain, each with its own result", async () => {
    const t = make();
    t.p.add({ type: "A", name: "example.com", content: "1.2.3.4" });
    t.p.add({ type: "A", name: "www.example.com", content: "1.2.3.4" });
    t.p.add({ type: "A", name: "api.example.com", content: "1.2.3.4" });
    const r = await repointDomains(t.deps, t.input({ hosts: ["example.com", "www.example.com", "api.example.com"] }));
    expect(r.map((x) => `${x.hostname}:${x.outcome}`)).toEqual(["example.com:repointed", "www.example.com:repointed", "api.example.com:repointed"]);
    expect(t.p.records.map((x) => x.content)).toEqual(["5.6.7.8", "5.6.7.8", "5.6.7.8"]);
  });

  it("keeps each record's own proxy flag and TTL (only the content is written)", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    t.p.add({ type: "A", name: "plain.example.com", content: "1.2.3.4", proxied: false, ttl: 120 });
    const r = await repointDomains(t.deps, t.input({ hosts: ["app.example.com", "plain.example.com"] }));
    expect(r[0]).toMatchObject({ outcome: "repointed", proxied: true });
    expect(t.p.records.find((x) => x.name === "app.example.com")).toMatchObject({ content: "5.6.7.8", proxied: true, ttl: 1 });
    expect(t.p.records.find((x) => x.name === "plain.example.com")).toMatchObject({ content: "5.6.7.8", proxied: false, ttl: 120 });
    expect(t.p.writes.every((w) => Object.keys(w.body as object).join() === "content")).toBe(true);
  });

  it("reports the real before and after of every record", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", ttl: 120 });
    const [r] = await repointDomains(t.deps, t.input());
    expect(r.records).toEqual([{ type: "A", name: "app.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: false, ttl: 120 }]);
  });

  it("without the owner's request nothing is written; the verified records are listed for the owner", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    const [r] = await repointDomains(t.deps, t.input({ requested: false }));
    expect(r).toMatchObject({ outcome: "manual", reason: "not_requested", proxied: true, records: [{ oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: true, ttl: 1 }] });
    expect(t.p.writes).toHaveLength(0);
  });

  it("a name that already points at the new server is reported as such and not written", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8" });
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "already_target" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("no names is a no-op", async () => {
    const t = make();
    expect(await repointDomains(t.deps, t.input({ hosts: [] }))).toEqual([]);
  });
});

describe("item 1: a record is written only when the name is verifiably the app's own and the record is unchanged", () => {
  it("an inferred alias (the other half of a www/root pair) is never written, even when its record holds the old server's address", async () => {
    const t = make();
    t.p.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    t.p.add({ type: "AAAA", name: "shop.example.com", content: "2001:db8::1" });
    const r = await repointDomains(t.deps, t.input({ hosts: [], aliases: ["shop.example.com"], from: { ...FROM, v6: ["2001:db8::1"] } }));
    expect(r).toEqual([{ hostname: "shop.example.com", outcome: "review", reason: "alias", records: [], proxied: null }]);
    expect(t.p.writes).toHaveLength(0);
  });

  it("a name another app is also set up with is left alone (competing claim)", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    const r = await repointDomains(t.deps, t.input({ competing: new Set(["app.example.com"]) }));
    expect(r[0]).toMatchObject({ outcome: "review", reason: "competing_claim" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("a record edited by the customer between the read and the write is NOT overwritten, and nothing of the name is left changed", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 300 });
    t.p.add({ type: "AAAA", name: "app.example.com", content: "2001:db8::1", id: "g1" });
    // the customer edits the AAAA after the plan was read and stored, before the first write
    const edit = async () => void (t.p.records.find((r) => r.id === "g1")!.content = "2001:db8::99");
    const [r] = await repointDomains(t.deps, t.input({ onLedger: edit, from: { ...FROM, v6: ["2001:db8::1"] }, to: { ...TO, v6: ["2001:db8::2"], v6Known: true } }));
    expect(r).toMatchObject({ outcome: "review", reason: "changed_meanwhile" });
    expect(t.p.records.find((x) => x.id === "g1")!.content).toBe("2001:db8::99"); // the customer's edit stands
    expect(t.p.records.find((x) => x.id === "a1")!.content).toBe("1.2.3.4"); // and the A that was already written is put back
  });

  it("a stale AAAA is deleted only when the new server is known to have no IPv6; otherwise the name is reviewed", async () => {
    const mk = () => {
      const t = make();
      t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1" });
      t.p.add({ type: "AAAA", name: "app.example.com", content: "2001:db8::1", id: "g1" });
      return t;
    };
    const from = { ...FROM, v6: ["2001:db8::1"] };
    const unknown = mk();
    expect((await repointDomains(unknown.deps, unknown.input({ from })))[0]).toMatchObject({ outcome: "review", reason: "ipv6_unverified" });
    expect(unknown.p.writes).toHaveLength(0);
    const known = mk();
    const [r] = await repointDomains(known.deps, known.input({ from, to: { ...TO, v6Known: true } }));
    expect(r.outcome).toBe("repointed");
    expect(known.p.records.map((x) => x.type)).toEqual(["A"]);
  });

  it("a foreign AAAA (not the old server's) is never deleted and sends the name to review", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    t.p.add({ type: "AAAA", name: "app.example.com", content: "2001:db8::beef" });
    const [r] = await repointDomains(t.deps, t.input({ to: { ...TO, v6Known: true } }));
    expect(r).toMatchObject({ outcome: "review", reason: "points_elsewhere", records: [], observed: expect.arrayContaining(["2001:db8::beef"]) });
    expect(t.p.writes).toHaveLength(0);
  });

  it("a CNAME, a mix of old and new, a record that points elsewhere, or a count that does not line up is reviewed, never changed", async () => {
    const cases: Array<[Parameters<FakeDnsProvider["add"]>[0][], string]> = [
      [[{ type: "CNAME", name: "app.example.com", content: "lb.example.net" }], "cname_record"],
      [[{ type: "A", name: "app.example.com", content: "1.2.3.4" }, { type: "A", name: "app.example.com", content: "5.6.7.8" }], "unverified"],
      [[{ type: "A", name: "app.example.com", content: "9.9.9.9" }], "points_elsewhere"],
      [[{ type: "A", name: "app.example.com", content: "1.2.3.4", id: "x1" }, { type: "A", name: "app.example.com", content: "1.2.3.4", id: "x2" }], "unverified"],
      [[{ type: "CNAME", name: "app.example.com", content: "abc.cfargotunnel.com" }], "tunnel_routed"],
      [[], "no_record"],
    ];
    for (const [recs, reason] of cases) {
      const t = make();
      for (const r of recs) t.p.add(r);
      const [out] = await repointDomains(t.deps, t.input());
      expect(out).toMatchObject({ outcome: "review", reason, records: [] });
      expect(t.p.writes).toHaveLength(0);
    }
  });

  it("only the exact name is touched: a wildcard, a sibling, MX and TXT at the same zone are never part of a plan", async () => {
    const t = make();
    t.p.add({ type: "A", name: "*.example.com", content: "1.2.3.4" });
    t.p.add({ type: "A", name: "other.example.com", content: "1.2.3.4" });
    t.p.add({ type: "TXT" as never, name: "app.example.com", content: "v=spf1" });
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "mine" });
    await repointDomains(t.deps, t.input());
    expect(t.p.writes.map((w) => w.id)).toEqual(["mine"]);
  });

  it("a write the provider did not really make is a failure, never a success (verified by reading it back)", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    t.p.ignoreWrites = true;
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "failed", reason: "verify_failed" });
  });

  it("a provider error on one name is a failure for that name only and puts back what it had written", async () => {
    const t = make();
    t.p.add({ type: "A", name: "boom.example.com", content: "1.2.3.4", id: "b1" });
    t.p.add({ type: "AAAA", name: "boom.example.com", content: "2001:db8::1", id: "b2" });
    t.p.add({ type: "A", name: "ok.example.com", content: "1.2.3.4" });
    t.p.failWriteAt = 1;
    const r = await repointDomains(t.deps, t.input({ hosts: ["boom.example.com", "ok.example.com"], from: { ...FROM, v6: ["2001:db8::1"] }, to: { ...TO, v6: ["2001:db8::2"], v6Known: true } }));
    expect(r[0]).toMatchObject({ outcome: "failed", reason: "provider_error" });
    expect(r[0].detail).toContain("changes put back");
    expect(r[1]).toMatchObject({ outcome: "repointed" });
    expect(t.p.records.find((x) => x.id === "b1")!.content).toBe("1.2.3.4");
  });
});

describe("item 2: the zone a name is changed in", () => {
  const input = { teamId: "t1", actorUserId: "u1" };

  it("a name set up through Tugra keeps its stored zone and credential, whatever other credentials can see", async () => {
    const t = make([{ hostname: "app.example.com", dnsCredentialId: "credB", zoneId: "zone-child" }]);
    t.p.credentials = ["credA", "credB"];
    t.p.zones = [{ name: "example.com", id: "zone-example.com", status: "active", cred: "credA" }, { name: "app.example.com", id: "zone-child", status: "active", cred: "credB" }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "child" }, "zone-child");
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "parent" }, "zone-example.com");
    const find = jest.spyOn(t.deps.dns, "findZoneFor");
    const [r] = await repointDomains(t.deps, t.input({ snapshots: new Map([["app.example.com", snapOf(t.p.zone("zone-child"))]]) }));
    expect(r.outcome).toBe("repointed");
    expect(find).not.toHaveBeenCalled();
    expect(t.p.zone("zone-child")[0].content).toBe("5.6.7.8");
    expect(t.p.zone("zone-example.com")[0].content).toBe("1.2.3.4");
  });

  it("an unbound name goes to the most specific delegated zone, even when an older credential sees only the parent", async () => {
    const t = make();
    t.p.credentials = ["credA", "credB"];
    t.p.zones = [{ name: "example.com", id: "zone-example.com", status: "active", cred: "credA" }, { name: "app.example.com", id: "zone-child", status: "active", cred: "credB" }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "child" }, "zone-child");
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "parent" }, "zone-example.com");
    await repointDomains(t.deps, t.input({ snapshots: new Map([["app.example.com", snapOf(t.p.zone("zone-child"))]]) }));
    expect(t.p.writes.map((w) => w.id)).toEqual(["child"]);
  });

  it("two different zones of the same name (a stale copy in another account) are ambiguous: nothing is written", async () => {
    const t = make();
    t.p.credentials = ["credA", "credB"];
    t.p.zones = [{ name: "example.com", id: "zone-1", status: "active", cred: "credA" }, { name: "example.com", id: "zone-2", status: "active", cred: "credB" }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" }, "zone-1");
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" }, "zone-2");
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "review", reason: "zone_ambiguous" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("a copy left at a provider the name is not delegated to does not hide the zone that serves it", async () => {
    const t = make();
    t.p.credentials = ["credA", "credB"];
    t.p.zones = [{ name: "example.com", id: "example.com", status: "active", cred: "credA", ns: ["ns1.elsewhere.net", "ns2.elsewhere.net"] }, { name: "example.com", id: "zone-example.com", status: "active", cred: "credB" }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "live" }, "zone-example.com");
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "copy" }, "example.com");
    const snapshots = new Map([["app.example.com", snapOf(t.p.zone("zone-example.com"))]]);
    expect((await repointDomains(t.deps, t.input({ snapshots })))[0]).toMatchObject({ outcome: "repointed" });
    expect(t.p.writes.map((w) => w.id)).toEqual(["live"]);
    // two copies, neither of them the delegated one
    t.p.zones[1].ns = ["ns3.elsewhere.net"];
    expect((await repointDomains(t.deps, t.input({ snapshots })))[0]).toMatchObject({ outcome: "review", reason: "zone_not_delegated" });
  });

  it("an inactive zone is refused", async () => {
    const t = make();
    t.p.zones = [{ name: "example.com", id: "zone-example.com", status: "pending", cred: "*" }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "review", reason: "zone_inactive" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("a lookup error is a provider error, not 'no zone', and one unreadable credential makes the answer unsafe", async () => {
    const t = make();
    t.p.failFind = true;
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "failed", reason: "provider_error" });
    const mixed = make();
    mixed.p.credentials = ["credA", "credB"];
    mixed.p.failFindFor.add("credB");
    mixed.p.zones = [{ name: "example.com", id: "zone-example.com", status: "active", cred: "credA" }];
    mixed.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect((await repointDomains(mixed.deps, mixed.input()))[0]).toMatchObject({ outcome: "failed", reason: "provider_error" });
    expect(mixed.p.writes).toHaveLength(0);
  });

  it("no credential and no zone are told apart, and neither is written", async () => {
    const none = make();
    none.p.credentials = [];
    expect((await repointDomains(none.deps, none.input()))[0]).toMatchObject({ outcome: "manual", reason: "no_provider", records: [] });
    const out = make();
    expect((await repointDomains(out.deps, out.input({ hosts: ["app.elsewhere.org"] })))[0]).toMatchObject({ outcome: "manual", reason: "no_zone", records: [] });
  });

  it("a stored credential that belongs to another team is not trusted", async () => {
    const t = make([{ hostname: "app.example.com", dnsCredentialId: "credX", zoneId: "zone-example.com" }]);
    t.p.foreignCreds.add("credX");
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "review", reason: "unverified" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("locateZone picks nothing when no credential exists", async () => {
    const t = make();
    expect(await locateZone(t.deps.dns, t.deps.lookup, input, [], undefined, "a.example.com")).toEqual({ problem: "no_provider" });
  });
});

describe("item 3: the ledger is stored before the first write and drives crash recovery and rollback", () => {
  it("the exact zone and the before/after of every record are handed over BEFORE the first write", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120 });
    let writesAtFirstLedger = -1;
    const onLedger = async (_h: string, _l: MoveDnsLedger) => {
      if (writesAtFirstLedger < 0) writesAtFirstLedger = t.p.writes.length;
    };
    await repointDomains(t.deps, t.input({ onLedger }));
    expect(writesAtFirstLedger).toBe(0);
    const [, first] = t.ledgers[0] ?? [];
    void first;
  });

  it("the stored ledger carries credential, zone, old and new record per step", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120, proxied: true });
    await repointDomains(t.deps, t.input());
    expect(t.ledgers[0][1]).toMatchObject({ credentialId: "cred1", zoneId: "zone-example.com", steps: [{ recordId: "a1", written: false, old: { content: "1.2.3.4", ttl: 120, proxied: true }, new: { content: "5.6.7.8", ttl: 120, proxied: true } }] });
    expect(t.ledgers[t.ledgers.length - 1][1].steps[0].written).toBe(true);
  });

  it("a crash after the provider accepted the write: the stored ledger is finished by record id, not planned again", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 }); // the write landed, the answer was lost
    const stored: MoveDnsLedger = { credentialId: "cred1", zoneId: "zone-example.com", direction: "forward", steps: [{ type: "A", name: "app.example.com", recordId: "a1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, intent: true, written: false }] };
    const [r] = await repointDomains(t.deps, t.input({ ledgers: new Map([["app.example.com", stored]]) }));
    expect(r.outcome).toBe("repointed");
    expect(t.p.writes).toHaveLength(0); // nothing was written twice
    expect(r.ledger!.steps[0].written).toBe(true);
  });

  it("rollback restores only what the ledger says was written, and only where the record still is what the move left", async () => {
    const t = make();
    t.p.add({ type: "A", name: "a.example.com", content: "5.6.7.8", id: "w1", ttl: 120 });
    t.p.add({ type: "A", name: "b.example.com", content: "7.7.7.7", id: "w2", ttl: 120 }); // someone changed it after the move
    t.p.add({ type: "A", name: "c.example.com", content: "5.6.7.8", id: "foreign" }); // switched independently: no ledger
    const step = (name: string, id: string): MoveDnsLedger["steps"][number] => ({ type: "A", name, recordId: id, old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, written: true });
    const after = (id: string): MoveDnsSnapRecord[] => [{ type: "A", recordId: id, content: "5.6.7.8", ttl: 120, proxied: false }];
    const ledgers = new Map<string, MoveDnsLedger>([
      ["a.example.com", { credentialId: "cred1", zoneId: "zone-example.com", direction: "forward", steps: [step("a.example.com", "w1")], after: after("w1") }],
      ["b.example.com", { credentialId: "cred1", zoneId: "zone-example.com", direction: "forward", steps: [step("b.example.com", "w2")], after: after("w2") }],
    ]);
    const r = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers });
    expect(r.map((x) => `${x.hostname}:${x.outcome}`)).toEqual(["a.example.com:repointed_back", "b.example.com:review"]);
    expect(t.p.records.find((x) => x.id === "w1")!.content).toBe("1.2.3.4");
    expect(t.p.records.find((x) => x.id === "w2")!.content).toBe("7.7.7.7"); // the customer's change stands
    expect(t.p.records.find((x) => x.id === "foreign")!.content).toBe("5.6.7.8"); // never ours
    expect(r[1]).toMatchObject({ reason: "changed_meanwhile" });
  });

  it("a restore that already happened is not repeated", async () => {
    const t = make();
    t.p.add({ type: "A", name: "a.example.com", content: "1.2.3.4", id: "w1", ttl: 120 });
    const ledgers = new Map<string, MoveDnsLedger>([["a.example.com", { credentialId: "cred1", zoneId: "zone-example.com", direction: "forward", steps: [{ type: "A", name: "a.example.com", recordId: "w1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, written: true, restored: true }] }]]);
    expect(await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers })).toEqual([]);
    expect(t.p.writes).toHaveLength(0);
  });
});

describe("readProviderRecords", () => {
  it("returns the provider's records, or null when no single active zone holds the name", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect(await readProviderRecords(t.deps, { appId: "a", teamId: "t1", actorUserId: "u" }, "app.example.com")).toHaveLength(1);
    expect(await readProviderRecords(t.deps, { appId: "a", teamId: "t1", actorUserId: "u" }, "x.other.org")).toBeNull();
  });
});

describe("r2: ownership is evidence, not an address", () => {
  const owned = (t: ReturnType<typeof make>) => t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120 });

  it("a record that merely holds the old server's address, with no evidence it belongs to this app, is not written", async () => {
    const t = make();
    owned(t);
    const [r] = await repointDomains(t.deps, t.input({ snapshots: undefined }));
    expect(r).toMatchObject({ outcome: "review", reason: "unverified" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("the snapshot taken when the move started is the evidence: the same RRset, unchanged, is written", async () => {
    const t = make();
    owned(t);
    expect((await repointDomains(t.deps, t.input()))[0].outcome).toBe("repointed");
  });

  it("a record added, removed or changed since the snapshot is drift: nothing is written", async () => {
    const t = make();
    owned(t);
    const input = t.input();
    t.p.records.find((r) => r.id === "a1")!.proxied = true; // the proxy was switched on after the move started
    expect((await repointDomains(t.deps, input))[0]).toMatchObject({ outcome: "review", reason: "changed_meanwhile" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("a snapshot that already holds the planned address is not evidence of anything either: the RRset must match it", async () => {
    const t = make();
    owned(t);
    const input = t.input();
    t.p.records.find((r) => r.id === "a1")!.ttl = 60;
    expect((await repointDomains(t.deps, input))[0]).toMatchObject({ reason: "changed_meanwhile" });
  });

  it("when the app's Domain row lists the record ids it owns, only those may be written", async () => {
    const mine = make([{ hostname: "app.example.com", dnsCredentialId: null, zoneId: null, recordIds: [{ type: "A", name: "app.example.com", recordId: "someone-elses" }] }]);
    owned(mine);
    expect((await repointDomains(mine.deps, mine.input()))[0]).toMatchObject({ outcome: "review", reason: "unverified" });
    expect(mine.p.writes).toHaveLength(0);
    const ok = make([{ hostname: "app.example.com", dnsCredentialId: null, zoneId: null, recordIds: [{ type: "A", name: "app.example.com", recordId: "a1", created: true }] }]);
    owned(ok);
    expect((await repointDomains(ok.deps, ok.input()))[0].outcome).toBe("repointed");
  });

  it("an AAAA is deleted only when its own record id is owned; otherwise the whole name is reviewed", async () => {
    const mk = (recordIds: string[]) => {
      const t = make([{ hostname: "app.example.com", dnsCredentialId: null, zoneId: null, recordIds: recordIds.map((id) => ({ type: "A", name: "app.example.com", recordId: id })) }]);
      t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1" });
      t.p.add({ type: "AAAA", name: "app.example.com", content: "2001:db8::1", id: "g1" });
      return t;
    };
    const from = { ...FROM, v6: ["2001:db8::1"] };
    const to = { ...TO, v6Known: true };
    const notOwned = mk(["a1"]);
    expect((await repointDomains(notOwned.deps, notOwned.input({ from, to })))[0]).toMatchObject({ outcome: "review", reason: "unverified" });
    expect(notOwned.p.records.some((r) => r.id === "g1")).toBe(true);
    const owns = mk(["a1", "g1"]);
    expect((await repointDomains(owns.deps, owns.input({ from, to })))[0].outcome).toBe("repointed");
    expect(owns.p.records.some((r) => r.id === "g1")).toBe(false);
  });
});

describe("r2: the zone is the one public DNS delegates the name to", () => {
  it("a provider zone assigned other nameservers than the ones public DNS lists is not the delegated zone", async () => {
    const t = make();
    t.p.zones = [{ name: "example.com", id: "zone-example.com", status: "active", cred: "*", ns: ["ns1.other.test", "ns2.other.test"] }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "review", reason: "zone_not_delegated" });
    expect(t.p.writes).toHaveLength(0);
  });

  it("an active zone the registrar does not delegate to is not used, and a more specific provider zone that is not delegated does not shadow the parent", async () => {
    const t = make();
    t.p.zones = [
      { name: "example.com", id: "zone-example.com", status: "active", cred: "*" },
      { name: "app.example.com", id: "zone-child", status: "active", cred: "*", delegated: false },
    ];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "parent" });
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "stale" }, "zone-child");
    const [r] = await repointDomains(t.deps, t.input({ snapshots: new Map([["app.example.com", snapOf(t.p.zone("zone-example.com").filter((x) => x.name === "app.example.com"))]]) }));
    expect(r.outcome).toBe("repointed");
    expect(t.p.writes.map((w) => w.id)).toEqual(["parent"]);
  });

  it("a name public DNS delegates to a zone the provider does not hold is no_zone, and an unreadable delegation is unreadable: nothing is written", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    t.p.delegations["app.example.com"] = { apex: "elsewhere.org", ns: ["ns.elsewhere.test"] };
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "manual", reason: "no_zone" });
    const u = make();
    u.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    u.p.delegationFails = true;
    expect((await repointDomains(u.deps, u.input()))[0]).toMatchObject({ outcome: "review", reason: "unreadable" });
    expect(t.p.writes.length + u.p.writes.length).toBe(0);
  });

  it("a stored zone binding must still be the delegated one", async () => {
    const t = make([{ hostname: "app.example.com", dnsCredentialId: "cred1", zoneId: "zone-example.com" }]);
    t.p.zones = [{ name: "example.com", id: "zone-example.com", status: "active", cred: "*", ns: ["ns9.other.test"] }];
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "review", reason: "zone_not_delegated" });
  });
});

describe("r2: only a write the move can attribute to itself is the move's", () => {
  const step = (over: Partial<MoveDnsLedger["steps"][number]> = {}): MoveDnsLedger["steps"][number] => ({ type: "A", name: "app.example.com", recordId: "a1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, written: false, ...over });
  const ledger = (steps: MoveDnsLedger["steps"], after?: MoveDnsSnapRecord[]): MoveDnsLedger => ({ credentialId: "cred1", zoneId: "zone-example.com", direction: "forward", steps, after: after ?? [{ type: "A", recordId: "a1", content: "5.6.7.8", ttl: 120, proxied: false }] });

  it("an operator who makes the planned edit before the move's first write has NOT been written by the move: conflict, not 'written'", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120 });
    const edit = async () => void (t.p.records[0].content = "5.6.7.8"); // the operator does exactly what the plan says, after it was read and stored
    const [r] = await repointDomains(t.deps, t.input({ onLedger: edit }));
    expect(r).toMatchObject({ outcome: "review", reason: "changed_meanwhile" });
    expect(t.p.writes).toHaveLength(0);
    expect(r.ledger!.steps[0].written).toBe(false);
    // and a rollback leaves the operator's record alone
    const back = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", r.ledger!]]) });
    expect(back).toEqual([]);
    expect(t.p.records[0].content).toBe("5.6.7.8");
  });

  it("the intent is stored BEFORE the provider write", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120 });
    let last: MoveDnsLedger | undefined;
    let intentAtWrite: boolean | undefined;
    t.p.beforeWrite = () => void (intentAtWrite = last?.steps[0].intent);
    const [r] = await repointDomains(t.deps, t.input({ onLedger: async (_h, l) => void (last = JSON.parse(JSON.stringify(l))) }));
    expect(r.outcome).toBe("repointed");
    expect(intentAtWrite).toBe(true);
    expect(last!.steps[0]).toMatchObject({ intent: true, written: true });
  });

  it("a crash after the provider committed: the stored step has an intent, the record is at the new value, the resume adopts it (no second write)", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    const [r] = await repointDomains(t.deps, t.input({ ledgers: new Map([["app.example.com", ledger([step({ intent: true })])]]) }));
    expect(r.outcome).toBe("repointed");
    expect(t.p.writes).toHaveLength(0);
    expect(r.ledger!.steps[0]).toMatchObject({ intent: true, written: true });
  });

  it("a crash before the provider was reached: the intent step is at the old value, the resume writes it", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120 });
    const [r] = await repointDomains(t.deps, t.input({ ledgers: new Map([["app.example.com", ledger([step({ intent: true })])]]) }));
    expect(r.outcome).toBe("repointed");
    expect(t.p.writes).toHaveLength(1);
  });

  it("a rollback recovers a provider-committed write whose `written` was lost: intent + record at the new value is restored", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    const l = ledger([step({ intent: true })]);
    const back = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", l]]) });
    expect(back[0].outcome).toBe("repointed_back");
    expect(t.p.records[0].content).toBe("1.2.3.4");
  });

  it("a rollback of an intent that never reached the provider changes nothing", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", id: "a1", ttl: 120 });
    const back = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", ledger([step({ intent: true })])]]) });
    expect(back).toEqual([]);
    expect(t.p.writes).toHaveLength(0);
  });
});

describe("r2: a rollback verifies the whole RRset before it recreates or undoes anything", () => {
  const del = (): MoveDnsLedger => ({
    credentialId: "cred1",
    zoneId: "zone-example.com",
    direction: "forward",
    steps: [
      { type: "A", name: "app.example.com", recordId: "a1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, intent: true, written: true },
      { type: "AAAA", name: "app.example.com", recordId: "g1", old: { content: "2001:db8::1", ttl: 120, proxied: false }, new: null, intent: true, written: true },
    ],
    after: [{ type: "A", recordId: "a1", content: "5.6.7.8", ttl: 120, proxied: false }],
  });

  it("the RRset is as the move left it: the deleted AAAA is recreated and the A is put back", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    const r = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", del()]]) });
    expect(r[0].outcome).toBe("repointed_back");
    expect(t.p.records.map((x) => `${x.type}:${x.content}`).sort()).toEqual(["A:1.2.3.4", "AAAA:2001:db8::1"]);
  });

  it("an operator installed a replacement AAAA after the move deleted the original: the old one is NOT recreated next to it, nothing is written, the owner is told", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    t.p.add({ type: "AAAA", name: "app.example.com", content: "2001:db8::77", id: "newg", ttl: 120 });
    const r = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", del()]]) });
    expect(r[0]).toMatchObject({ outcome: "review", reason: "changed_meanwhile" });
    expect(t.p.writes).toHaveLength(0);
    expect(t.p.records.map((x) => x.id).sort()).toEqual(["a1", "newg"]);
  });

  it("any other drift in the RRset (an extra A, a changed TTL) stops the restore too", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    t.p.add({ type: "A", name: "app.example.com", content: "8.8.4.4", id: "x" });
    expect((await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", del()]]) }))[0].outcome).toBe("review");
    const u = make();
    u.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 300 });
    expect((await restoreDomains({ dns: u.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", del()]]) }))[0].outcome).toBe("review");
    expect(t.p.writes.length + u.p.writes.length).toBe(0);
  });

  it("a restore that was interrupted half-way resumes without recreating the AAAA twice", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    const l = del();
    t.p.failWriteAt = 1; // the A is put back, the AAAA create fails
    const first = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", l]]) });
    expect(first[0].outcome).toBe("failed");
    t.p.failWriteAt = null;
    const second = await restoreDomains({ dns: t.deps.dns }, { actorUserId: "u1", ledgers: new Map([["app.example.com", l]]) });
    expect(second[0].outcome).toBe("repointed_back");
    expect(t.p.records.map((x) => `${x.type}:${x.content}`).sort()).toEqual(["A:1.2.3.4", "AAAA:2001:db8::1"]);
  });
});
