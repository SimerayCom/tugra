import { readProviderRecords, repointDomains, type RepointInput } from "./move-dns";
import { FakeDnsProvider } from "./testing/fake-dns-provider";

const FROM = { v4: ["1.2.3.4"], v6: [] as string[] };
const TO = { v4: ["5.6.7.8"], v6: [] as string[] };

function make(rows: Array<{ hostname: string; dnsCredentialId: string | null }> = []) {
  const p = new FakeDnsProvider();
  const deps = { db: { domain: { findMany: jest.fn().mockResolvedValue(rows) } }, dns: p.api() };
  const input = (over: Partial<RepointInput> = {}): RepointInput => ({ appId: "app1", teamId: "t1", actorUserId: "u1", hosts: ["app.example.com"], from: FROM, to: TO, requested: true, ...over });
  return { p, deps, input };
}

describe("repointDomains (row 65)", () => {
  it("repoints every name of the app: apex, www and a subdomain, each with its own result", async () => {
    const t = make();
    t.p.add({ type: "A", name: "example.com", content: "1.2.3.4" });
    t.p.add({ type: "A", name: "www.example.com", content: "1.2.3.4" });
    t.p.add({ type: "A", name: "api.example.com", content: "1.2.3.4" });
    const r = await repointDomains(t.deps, t.input({ hosts: ["example.com", "www.example.com", "api.example.com"] }));
    expect(r.map((x) => `${x.hostname}:${x.outcome}`)).toEqual(["example.com:repointed", "www.example.com:repointed", "api.example.com:repointed"]);
    expect(t.p.records.map((x) => x.content)).toEqual(["5.6.7.8", "5.6.7.8", "5.6.7.8"]);
  });

  it("keeps the proxied flag and the TTL of each record", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    t.p.add({ type: "A", name: "plain.example.com", content: "1.2.3.4", proxied: false, ttl: 120 });
    const r = await repointDomains(t.deps, t.input({ hosts: ["app.example.com", "plain.example.com"] }));
    expect(r[0]).toMatchObject({ outcome: "repointed", proxied: true });
    expect(t.p.records.find((x) => x.name === "app.example.com")).toMatchObject({ content: "5.6.7.8", proxied: true });
    expect(t.p.records.find((x) => x.name === "plain.example.com")).toMatchObject({ content: "5.6.7.8", proxied: false, ttl: 120 });
  });

  it("reports the real before and after of every record", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4", ttl: 120 });
    const [r] = await repointDomains(t.deps, t.input());
    expect(r.records).toEqual([{ type: "A", name: "app.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: false, ttl: 120 }]);
  });

  it("without the owner's request nothing is written; the name is reported as manual", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    const [r] = await repointDomains(t.deps, t.input({ requested: false }));
    expect(r).toMatchObject({ outcome: "manual", reason: "not_requested" });
    expect(t.p.applied).toHaveLength(0);
    expect(t.p.records[0].content).toBe("1.2.3.4");
  });

  it("a name with no connected provider, or outside every zone, is manual with the reason", async () => {
    const none = make();
    none.p.credentials = [];
    expect((await repointDomains(none.deps, none.input()))[0]).toMatchObject({ outcome: "manual", reason: "no_provider" });
    const out = make();
    expect((await repointDomains(out.deps, out.input({ hosts: ["app.elsewhere.org"] })))[0]).toMatchObject({ outcome: "manual", reason: "no_zone" });
  });

  it("a record that points elsewhere is never overwritten, even with the request on", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "9.9.9.9" });
    const [r] = await repointDomains(t.deps, t.input());
    expect(r).toMatchObject({ outcome: "manual", reason: "points_elsewhere" });
    expect(t.p.records[0].content).toBe("9.9.9.9");
    expect(t.p.applied).toHaveLength(0);
  });

  it("a name that already points at the new server is reported as such and not written", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "5.6.7.8" });
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "already_target" });
    expect(t.p.applied).toHaveLength(0);
  });

  it("a provider error on one name is a failure for that name only and puts back what it had written", async () => {
    const t = make();
    t.p.add({ type: "A", name: "boom.example.com", content: "1.2.3.4" });
    t.p.add({ type: "AAAA", name: "boom.example.com", content: "2001:db8::1" });
    t.p.add({ type: "A", name: "ok.example.com", content: "1.2.3.4" });
    t.p.failApplyAt = 1; // the second step of the first plan fails
    const r = await repointDomains(t.deps, t.input({ hosts: ["boom.example.com", "ok.example.com"], from: { v4: ["1.2.3.4"], v6: ["2001:db8::1"] } }));
    expect(r[0]).toMatchObject({ outcome: "failed", reason: "provider_error" });
    expect(r[0].detail).toContain("cloudflare 429");
    expect(r[0].detail).toContain("changes put back");
    expect(r[1]).toMatchObject({ outcome: "repointed" });
    expect(t.p.records.find((x) => x.name === "boom.example.com" && x.type === "A")!.content).toBe("1.2.3.4");
  });

  it("a write the provider did not really make is a failure, never a success (verified by reading it back)", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    t.p.ignoreWrites = true;
    const [r] = await repointDomains(t.deps, t.input());
    expect(r).toMatchObject({ outcome: "failed", reason: "verify_failed" });
  });

  it("a zone lookup that errors on every credential is a failure with the provider error, not a quiet manual", async () => {
    const t = make();
    t.p.failFind = true;
    expect((await repointDomains(t.deps, t.input()))[0]).toMatchObject({ outcome: "failed", reason: "provider_error" });
  });

  it("the credential of the name's Domain row is tried first and the ownership row is kept up", async () => {
    const t = make([{ hostname: "app.example.com", dnsCredentialId: "credX" }]);
    t.p.credentials = ["cred1", "credX"];
    const find = jest.spyOn(t.deps.dns, "findZoneFor");
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    await repointDomains(t.deps, t.input());
    expect(find.mock.calls[0][1]).toBe("credX");
    expect(t.p.rows).toEqual([{ appId: "app1", host: "app.example.com" }]);
  });

  it("a name with a stale IPv6 record loses it when the new server has none", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    t.p.add({ type: "AAAA", name: "app.example.com", content: "2001:db8::1" });
    const [r] = await repointDomains(t.deps, t.input({ from: { v4: ["1.2.3.4"], v6: ["2001:db8::1"] } }));
    expect(r.outcome).toBe("repointed");
    expect(t.p.records.map((x) => x.type)).toEqual(["A"]);
  });

  it("no names is a no-op", async () => {
    const t = make();
    expect(await repointDomains(t.deps, t.input({ hosts: [] }))).toEqual([]);
  });
});

describe("readProviderRecords", () => {
  it("returns the provider's records, or null when no provider holds the name", async () => {
    const t = make();
    t.p.add({ type: "A", name: "app.example.com", content: "1.2.3.4" });
    expect(await readProviderRecords(t.deps, { appId: "a", teamId: "t", actorUserId: "u" }, "app.example.com")).toHaveLength(1);
    expect(await readProviderRecords(t.deps, { appId: "a", teamId: "t", actorUserId: "u" }, "x.other.org")).toBeNull();
  });
});
