import type { MoveDomainsReport } from "@tugra/shared";
import { unwrapHostScript } from "../common/host-exec";
import type { Observed } from "../dns/dns-lookup.service";
import { memoryAcmeStore } from "./acme-reservations";
import { captureDomainBaseline, finalizeDomains, nextCertDue, reportDomainsAfterRollback, type DomainsDeps } from "./move-domains";
import { emptyReport, snapOf, withDomain } from "./move-domain-plan";
import { FakeDnsProvider } from "./testing/fake-dns-provider";

const T0 = new Date("2026-12-12T10:00:00Z");
const LE = (h: string) => `TUGRA_CERT2|${h}|served|0ABC|1|1|0|C = US, O = Let's Encrypt, CN = R11`;
const DEFAULT = (h: string) => `TUGRA_CERT2|${h}|served|5F2E|0|1|18|CN = TRAEFIK DEFAULT CERT`;
const ok = (...addresses: string[]): Observed => ({ ok: true, addresses });

interface Opts {
  repointDns?: boolean;
  hosts?: string[];
  domainRedirect?: string | null;
  appServerId?: string;
  report?: MoveDomainsReport | null;
  domainKind?: string;
  certPem?: string | null;
  otherApps?: Array<Record<string, unknown>>;
  rows?: Array<{ hostname: string; dnsCredentialId: string | null; zoneId: string | null }>;
  /** the forward move this one undoes (an owner undo): its stored report */
  forwardReport?: MoveDomainsReport | null;
  /** the id the owner's undo names as the forward move it reverses (written with the undo's own move row) */
  undoOf?: string;
}

function world(o: Opts = {}) {
  const log: string[] = [];
  const provider = new FakeDnsProvider();
  provider.credentials = []; // no provider connected unless a test says so
  let report: unknown = o.report ?? null;
  let certNextAt: unknown;
  let forwardReport: unknown = o.forwardReport ?? null;
  const move = { createdAt: new Date(T0.getTime() + 1000), prevStatus: "RUNNING", id: "m1", appId: "a1", teamId: "t1", requestedBy: "u1", sourceServerId: "s1", targetServerId: "s2", repointDns: o.repointDns ?? true, plan: (o.undoOf ? { undoOf: o.undoOf } : {}) as Record<string, unknown> };
  const hosts = o.hosts ?? ["shop.example.com"];
  const app = { id: "a1", teamId: "t1", serverId: o.appServerId ?? "s2", https: true, certPem: o.certPem ?? null, dnsChallenge: false, domain: hosts[0], domainKind: o.domainKind ?? "custom", extraDomains: hosts.slice(1), domainRedirect: o.domainRedirect ?? null, domains: [] as Array<{ hostname: string }> };
  const servers: Record<string, { publicIp: string; publicIpv6: null; reportedIps: string[] }> = { s1: { publicIp: "1.2.3.4", publicIpv6: null, reportedIps: [] }, s2: { publicIp: "5.6.7.8", publicIpv6: null, reportedIps: [] } };
  const prisma = {
    appMove: {
      findUnique: async () => ({ ...move, domainsReport: report }),
      update: async ({ where, data }: { where?: { id: string }; data: { domainsReport: unknown; certNextAt: unknown } }) => {
        if (where?.id === "mfwd") {
          forwardReport = data.domainsReport;
          return;
        }
        report = data.domainsReport;
        certNextAt = data.certNextAt;
      },
      // a history query that names no id finds the app's last move back (as in the database); one that names an id finds that move only
      findFirst: async ({ where }: { where?: { id?: string } } = {}) => (o.forwardReport && (!where?.id || where.id === "mfwd") ? { id: "mfwd", domainsReport: forwardReport } : null),
    },
    application: { findUnique: async () => app, findMany: async () => o.otherApps ?? [] },
    server: { findUnique: async ({ where }: { where: { id: string } }) => servers[where.id] },
    domain: { findMany: async () => o.rows ?? [] },
  };
  const dns: { a: (host: string) => string[]; aaaa: (host: string) => string[]; auth?: (host: string) => Observed; cname: string[]; wildcard: boolean } = { a: () => ["1.2.3.4"], aaaa: () => [], cname: [], wildcard: false };
  const served: { cert: (host: string, askedYet: boolean) => string | null } = { cert: (h, asked) => (asked ? LE(h) : DEFAULT(h)) };
  let asked = false;
  let nudges = 0;
  const pages: { fn: (host: string, ip: string | undefined) => { status: number; body: string; location?: string } | "down" } = { fn: () => ({ status: 200, body: "<title>Shop</title>hello" }) };
  const pageCalls: Array<{ host: string; ip: string | undefined; publicOnly?: boolean }> = [];
  const store = memoryAcmeStore();
  const deps: DomainsDeps = {
    prisma: prisma as never,
    dns: provider.api(),
    lookup: {
      resolve4: async (h) => (h.startsWith("tugra-nx-") ? (dns.wildcard ? ["1.2.3.4"] : []) : dns.a(h)),
      resolveCname: async () => dns.cname,
      observe: async (h, type) => {
        log.push(`observe:${h}:${type}`);
        const a = type === "A" ? dns.a(h) : dns.aaaa(h);
        return { public: { "1.1.1.1": ok(...a), "8.8.8.8": ok(...a), "9.9.9.9": ok(...a) }, authoritative: { ...(dns.auth?.(h) ?? ok(...a)), ns: ["ns1"] } };
      },
      resolveCaa: async () => [],
      delegation: provider.lookup().delegation,
    },
    transport: async (t) => {
      if (t.path.startsWith("/.well-known/")) return { status: 404, contentType: null, location: null, body: Buffer.alloc(0), truncated: false };
      pageCalls.push({ host: t.host, ip: t.ip, publicOnly: t.publicOnly });
      const r = pages.fn(t.host, t.ip);
      if (r === "down") throw new Error("ECONNREFUSED");
      return { status: r.status, contentType: "text/html", location: r.location ?? null, body: Buffer.from(r.body), truncated: false };
    },
    sendAgent: async (_s, script) => {
      if (script.includes("TUGRA_ACME_NUDGED")) {
        log.push("nudge");
        nudges++;
        asked = true;
        return "TUGRA_ACME_NUDGED";
      }
      if (script.includes("TUGRA_ACME_LOG")) return "";
      const host = /H='([^']+)'/.exec(unwrapHostScript(script))?.[1] ?? "";
      return served.cert(host, asked);
    },
    store,
    now: () => T0,
    sleep: async () => undefined,
    propagationWaitMs: 0,
    propagationPollMs: 0,
    settleMs: 1,
  };
  /** The evidence a started move holds: the provider's records at each name, as of now (what captureDomainBaseline stores). */
  const seed = (...names: string[]) => {
    let r = (report as MoveDomainsReport | null) ?? emptyReport(T0);
    for (const host of names) {
      const recs = provider.zones.flatMap((z) => provider.zone(z.id)).filter((x) => x.name === host);
      r = withDomain(r, host, { baseline: { at: T0.toISOString(), dnsAt: "source", proxied: null, resolved: [], status: null, hash: null, title: null, location: null, error: null, providerRecords: snapOf(recs) } }, T0);
    }
    report = r;
  };
  return { deps, provider, seed, getForward: () => forwardReport as MoveDomainsReport, dns, served, pages, pageCalls, log, store, getReport: () => report as MoveDomainsReport, getCertNextAt: () => certNextAt, setReport: (r: unknown) => (report = r), app, servers, nudges: () => nudges, move };
}

const entry = (r: MoveDomainsReport, host: string) => r.domains.find((d) => d.hostname === host)!;

describe("before anything stops (baseline)", () => {
  it("records where each name points and what the OLD server answers, read from the old server's own address with the name as host", async () => {
    const w = world({ hosts: ["shop.example.com", "www.shop.example.com"] });
    expect(await captureDomainBaseline(w.deps, "m1")).toEqual([]);
    const b = entry(w.getReport(), "shop.example.com").baseline!;
    expect(b).toMatchObject({ dnsAt: "source", status: 200, resolved: ["1.2.3.4"], error: null, from: "source_ip" });
    expect(b.title).toBe("Shop");
    // by the old server's address, never through public DNS, and only public addresses
    expect(w.pageCalls.every((c) => c.ip === "1.2.3.4" && c.publicOnly === true)).toBe(true);
  });

  it("when the old server has no usable address the page is unknown, not read from the public name", async () => {
    const w = world();
    w.servers.s1.publicIp = "10.0.0.5";
    await captureDomainBaseline(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").baseline).toMatchObject({ status: null, error: "unknown", from: "unknown" });
    expect(w.pageCalls).toHaveLength(0);
  });

  it("a name that already points at the new server is flagged as switched early (row 71)", async () => {
    const w = world();
    w.dns.a = () => ["5.6.7.8"];
    const warns = await captureDomainBaseline(w.deps, "m1");
    expect(warns).toEqual([{ code: "dns_switched_early", details: { hostnames: ["shop.example.com"] } }]);
    expect(entry(w.getReport(), "shop.example.com")).toMatchObject({ early: true, baseline: { dnsAt: "target" } });
  });

  it("with a provider, a proxied name is judged by the provider's record, not by the edge addresses public DNS shows", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", proxied: true, ttl: 1 });
    w.dns.a = () => ["104.16.1.1"];
    expect((await captureDomainBaseline(w.deps, "m1"))[0].code).toBe("dns_switched_early");
    expect(entry(w.getReport(), "shop.example.com").baseline).toMatchObject({ dnsAt: "target", proxied: true });
  });

  it("a resolver that did not answer makes the name unknown, not 'source'", async () => {
    const w = world();
    w.dns.auth = () => ({ ok: false });
    await captureDomainBaseline(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").baseline!.dnsAt).toBe("unknown");
  });

  it("item 8: no name is dropped past 24: every one of 40 names gets a baseline", async () => {
    const hosts = Array.from({ length: 40 }, (_, i) => `n${i}.example.com`);
    const w = world({ hosts });
    await captureDomainBaseline(w.deps, "m1");
    expect(w.getReport().domains.filter((d) => d.baseline)).toHaveLength(40);
  });

  it("never throws", async () => {
    const w = world();
    (w.deps.prisma as never as { appMove: { findUnique: () => Promise<never> } }).appMove.findUnique = async () => {
      throw new Error("db down");
    };
    await expect(captureDomainBaseline(w.deps, "m1")).resolves.toEqual([]);
  });
});

describe("row 65: repointDns repoints through the provider, with a result per record", () => {
  it("every configured name repointed, proxied and TTL kept, the result and the records in the report", async () => {
    const w = world({ hosts: ["shop.example.com", "www.shop.example.com"] });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    w.provider.add({ type: "A", name: "www.shop.example.com", content: "1.2.3.4", ttl: 120 });
    w.dns.a = (h) => (h === "shop.example.com" ? ["104.16.1.1"] : ["5.6.7.8"]);
    w.seed("shop.example.com", "www.shop.example.com");
    const warns = await finalizeDomains(w.deps, "m1");
    expect(warns.find((x) => x.code === "dns_repoint_failed")).toBeUndefined();
    const r = w.getReport();
    expect(entry(r, "shop.example.com").dns).toMatchObject({ outcome: "repointed", proxied: true, records: [{ oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: true, ttl: 1 }] });
    expect(entry(r, "www.shop.example.com").dns).toMatchObject({ outcome: "repointed", proxied: false, records: [{ ttl: 120 }] });
  });

  it("item 3: the exact zone and the ledger are in the stored report BEFORE the first provider write", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", id: "r1", ttl: 120 });
    let seen: unknown;
    w.provider.beforeWrite = () => void (seen ??= JSON.parse(JSON.stringify(entry(w.getReport(), "shop.example.com").ledger ?? null)));
    w.seed("shop.example.com");
    await finalizeDomains(w.deps, "m1");
    expect(seen).toMatchObject({ credentialId: "c1", zoneId: "zone-example.com", steps: [{ recordId: "r1", written: false, old: { content: "1.2.3.4", ttl: 120 }, new: { content: "5.6.7.8", ttl: 120 } }] });
    expect(entry(w.getReport(), "shop.example.com").ledger!.steps[0].written).toBe(true);
  });

  it("a failed repoint is a warning with the names AND a failed entry in the report, never a quiet success", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    w.provider.failWriteAt = 0;
    w.seed("shop.example.com");
    const warns = await finalizeDomains(w.deps, "m1");
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_repoint_failed", details: { hostnames: ["shop.example.com"] } }]));
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "failed", reason: "provider_error" });
  });

  it("a restart of the step does not touch a name it already repointed", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    w.dns.a = () => ["5.6.7.8"];
    w.seed("shop.example.com");
    await finalizeDomains(w.deps, "m1");
    const writes = w.provider.writes.length;
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes.length).toBe(writes);
    expect(entry(w.getReport(), "shop.example.com").dns!.outcome).toBe("repointed");
  });

  it("item 3: a crash after the provider accepted the write is finished from the stored ledger, by record id", async () => {
    const w = world({ report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "shop.example.com", ledger: { credentialId: "c1", zoneId: "zone-example.com", direction: "forward", steps: [{ type: "A", name: "shop.example.com", recordId: "r1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, intent: true, written: false }], after: [{ type: "A", recordId: "r1", content: "5.6.7.8", ttl: 120, proxied: false }] } }] } });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "r1", ttl: 120 }); // landed, the answer was lost
    w.dns.a = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes).toHaveLength(0);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "repointed" });
  });

  it("item 1: the other half of a www/root pair is an alias: listed for review, never written, never copyable", async () => {
    const w = world({ hosts: ["www.shop.example.com"], domainRedirect: "both" });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "www.shop.example.com", content: "1.2.3.4" });
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", id: "bare" }); // another app may own the bare name
    w.seed("www.shop.example.com");
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes.map((x) => x.id)).not.toContain("bare");
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "review", reason: "alias", records: [] });
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_review_required", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("item 1: a name another app is also configured with is not written", async () => {
    const w = world({ otherApps: [{ domain: "shop.example.com", extraDomains: [], domainRedirect: null, domains: [] }] });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes).toHaveLength(0);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "review", reason: "competing_claim" });
  });

  it("item 8: a project with 40 names is not truncated at 24: every name gets a result", async () => {
    const hosts = Array.from({ length: 40 }, (_, i) => `n${i}.example.com`);
    const w = world({ hosts });
    await finalizeDomains(w.deps, "m1");
    expect(w.getReport().domains.filter((d) => d.dns)).toHaveLength(40);
  });

  it("item 4, without a provider: an answer that is clearly the old server's own is listed with the record to type", async () => {
    const w = world({ hosts: ["shop.example.com", "api.shop.example.com"] });
    const warns = await finalizeDomains(w.deps, "m1");
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_manual_repoint", details: { ip: "5.6.7.8", hostnames: ["api.shop.example.com", "shop.example.com"] } }]));
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "manual", reason: "no_provider", records: [{ type: "A", name: "shop.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8" }] });
  });

  it.each([
    ["a wildcard look-alike", (w: ReturnType<typeof world>) => void (w.dns.wildcard = true), "unverified"],
    ["a CNAME", (w: ReturnType<typeof world>) => void (w.dns.cname = ["lb.example.net"]), "cname_record"],
    ["Cloudflare edge answers", (w: ReturnType<typeof world>) => void (w.dns.a = () => ["104.16.1.1"]), "edge_answer"],
    ["a foreign address", (w: ReturnType<typeof world>) => void (w.dns.a = () => ["9.9.9.9"]), "points_elsewhere"],
    ["a resolver that timed out", (w: ReturnType<typeof world>) => void (w.dns.auth = () => ({ ok: false })), "unreadable"],
  ])("item 4: %s is review-required with nothing to copy", async (_n, arrange, reason) => {
    const w = world();
    arrange(w);
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "review", reason, records: [] });
  });

  it("item 4: an existing foreign AAAA is never offered as a 'remove'", async () => {
    const w = world();
    w.dns.aaaa = () => ["2001:db8::beef"];
    await finalizeDomains(w.deps, "m1");
    const d = entry(w.getReport(), "shop.example.com").dns!;
    expect(d.outcome).toBe("review");
    expect(d.records).toEqual([]);
  });

  it("a name the owner already pointed at the new server is reported as such (row 71), and is not asked to change again", async () => {
    const w = world();
    w.dns.a = () => ["5.6.7.8"];
    const warns = await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com")).toMatchObject({ early: true, dns: { outcome: "already_target", records: [] } });
    expect(warns.find((x) => x.code === "dns_manual_repoint")).toBeUndefined();
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_switched_early", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("the generated (magic) name is not a DNS step", async () => {
    const w = world({ hosts: ["shop.1-2-3-4.sslip.io"], domainKind: "magic" });
    await finalizeDomains(w.deps, "m1");
    expect(w.getReport().domains.find((d) => d.dns)).toBeUndefined();
  });
});

describe("rows 67 and 68: the certificate on the new server", () => {
  const pointed = (w: ReturnType<typeof world>, proxied = false) => {
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", proxied, ttl: proxied ? 1 : 300 });
    w.seed("shop.example.com");
  };

  it("row 68, proxy off: DNS is written first, the propagation is waited for, only then is the proxy asked, and the name ends with a certificate", async () => {
    const w = world();
    pointed(w);
    let looks = 0;
    w.dns.a = () => (++looks <= 12 ? ["1.2.3.4"] : ["5.6.7.8"]);
    w.deps.propagationWaitMs = 1000;
    let real = 0;
    w.deps.now = () => new Date(T0.getTime() + real++ * 10);
    w.deps.sleep = async () => void w.log.push("wait");
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.provider.records[0].content).toBe("5.6.7.8");
    expect(w.log.indexOf("wait")).toBeLessThan(w.log.indexOf("nudge"));
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "issued", attempts: 1 });
    expect(warns.find((x) => x.code === "cert_pending")).toBeUndefined();
  });

  it("row 68: a name that does not propagate gets no certificate request at all, and says why", async () => {
    const w = world();
    pointed(w);
    w.dns.a = () => ["1.2.3.4"];
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "waiting_dns", reason: "dns_not_propagated", attempts: 0 });
    expect(warns).toEqual(expect.arrayContaining([{ code: "cert_pending", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("row 67, proxy on: no public propagation wait (the provider's record is the evidence), the certificate is asked for and ends issued", async () => {
    const w = world();
    pointed(w, true);
    w.dns.a = () => ["104.16.1.1"];
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(1);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "issued" });
  });

  it("a proxied name whose provider record could not be repointed is NOT treated as ready", async () => {
    const w = world();
    pointed(w, true);
    w.provider.failWriteAt = 0;
    w.dns.a = () => ["104.16.1.1"];
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "waiting_dns" });
  });

  it("row 68: a name nobody repointed (no provider) is also waited for, not asked", async () => {
    const w = world();
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert!.state).toBe("waiting_dns");
  });

  it("a stopped app serves nothing on the new server: no certificate is asked for and no page is read", async () => {
    const w = world();
    w.move.prevStatus = "STOPPED";
    w.dns.a = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    const d = entry(w.getReport(), "shop.example.com");
    expect(w.nudges()).toBe(0);
    expect(d.cert).toBeUndefined();
    expect(d.temp).toBeUndefined();
  });

  it("an uploaded certificate is the owner's: skipped with the reason, nothing asked", async () => {
    const w = world({ certPem: "PEM" });
    w.dns.a = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "skipped", reason: "custom_cert" });
    expect(w.nudges()).toBe(0);
  });

  it("a certificate that is already Let's Encrypt is left alone", async () => {
    const w = world();
    w.dns.a = () => ["5.6.7.8"];
    w.served.cert = (h) => LE(h);
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "issued", attempts: 0 });
  });

  it("a certificate that stays missing after the ask stays pending with the next try scheduled, and the order the deploy triggered is counted in the budget", async () => {
    const w = world();
    w.dns.a = () => ["5.6.7.8"];
    w.served.cert = (h) => DEFAULT(h);
    const warns = await finalizeDomains(w.deps, "m1");
    const c = entry(w.getReport(), "shop.example.com").cert!;
    expect(c).toMatchObject({ state: "pending", attempts: 1 });
    expect(c.nextAttemptAt).toBe(new Date(T0.getTime() + 2 * 60_000).toISOString());
    expect(warns).toEqual(expect.arrayContaining([{ code: "cert_pending", details: { hostnames: ["shop.example.com"] } }]));
    expect(w.store.rows.map((r) => r.kind).sort()).toEqual(["deploy", "nudge"]);
  });

  it("item 9: the follow-up's work queue is the earliest due time of an open name, null once nothing is open", async () => {
    const w = world();
    w.dns.a = () => ["5.6.7.8"];
    w.served.cert = (h) => DEFAULT(h);
    await finalizeDomains(w.deps, "m1");
    expect(w.getCertNextAt()).toEqual(new Date(T0.getTime() + 2 * 60_000));
    expect(nextCertDue({ v: 1, updatedAt: "", domains: [{ hostname: "a", cert: { state: "issued", attempts: 0, attemptTimes: [], nextAttemptAt: null, lastCheckedAt: null } }] }, T0)).toBeNull();
  });
});

describe("row 72: the page by address", () => {
  const seed = async (w: ReturnType<typeof world>) => {
    await captureDomainBaseline(w.deps, "m1");
    w.dns.a = () => ["5.6.7.8"];
  };

  it("same page and status: matches, with the address and both statuses", async () => {
    const w = world();
    await seed(w);
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ address: "5.6.7.8", status: 200, baselineStatus: 200, verdict: "same", code: "same-content" });
  });

  it("another status or page on the new server differs and is a warning", async () => {
    const w = world();
    await seed(w);
    w.pages.fn = (_h, ip) => (ip === "5.6.7.8" ? { status: 502, body: "bad gateway" } : { status: 200, body: "<title>Shop</title>hello" });
    const warns = await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ status: 502, baselineStatus: 200, verdict: "differs", code: "status" });
    expect(warns).toEqual(expect.arrayContaining([{ code: "temp_check_differs", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("an unreachable new server is unknown with no status, never a pass", async () => {
    const w = world();
    await seed(w);
    w.pages.fn = (_h, ip) => (ip === "5.6.7.8" ? "down" : { status: 200, body: "<title>Shop</title>hello" });
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ status: null, verdict: "unknown", code: "target-unreachable" });
  });

  it("the page is read from the new server's address with the name as host, public addresses only", async () => {
    const w = world();
    await seed(w);
    w.pageCalls.length = 0;
    await finalizeDomains(w.deps, "m1");
    expect(w.pageCalls).toContainEqual({ host: "shop.example.com", ip: "5.6.7.8", publicOnly: true });
  });

  it("no baseline (the move never captured one): the status is shown, the verdict is unknown", async () => {
    const w = world();
    w.dns.a = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ status: 200, verdict: "unknown", code: "no-baseline" });
  });
});

describe("item 3 / row 71: the rollback restores only what this move wrote, and reports the rest for the owner", () => {
  const ledgerReport = (w: ReturnType<typeof world>, content = "5.6.7.8") =>
    ({ v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "shop.example.com", ledger: { credentialId: "c1", zoneId: "zone-example.com", direction: "forward", steps: [{ type: "A", name: "shop.example.com", recordId: "r1", old: { content: "1.2.3.4", ttl: 120, proxied: true }, new: { content, ttl: 120, proxied: true }, intent: true, written: true }], after: [{ type: "A", recordId: "r1", content, ttl: 120, proxied: true }] } }] }) as MoveDomainsReport;

  it("restores by the ledger even though public DNS still shows the cached old address", async () => {
    const w = world({ appServerId: "s1" });
    w.setReport(ledgerReport(w));
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "r1", ttl: 120, proxied: true });
    w.dns.a = () => ["1.2.3.4"]; // a stale resolver: the old way would have skipped this name
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(w.provider.records[0]).toMatchObject({ content: "1.2.3.4", proxied: true, ttl: 120 });
    expect(warns).toEqual([{ code: "dns_repointed_back", details: { hostnames: ["shop.example.com"] } }]);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "repointed_back", direction: "reverse" });
  });

  it("a record someone changed after the move is left alone and reported for the owner", async () => {
    const w = world({ appServerId: "s1" });
    w.setReport(ledgerReport(w));
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "7.7.7.7", id: "r1", ttl: 120, proxied: true });
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(w.provider.records[0].content).toBe("7.7.7.7");
    expect(warns).toEqual([{ code: "dns_points_at_target", details: { hostnames: ["shop.example.com"] } }]);
  });

  it("a move that never wrote DNS writes nothing on rollback, even when a name looks switched (early, Cloudflare edge, resolver view)", async () => {
    const w = world({ appServerId: "s1", repointDns: true, report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "shop.example.com", early: true }] } });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", proxied: true, ttl: 1 });
    w.dns.a = () => ["104.16.1.1"];
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(w.provider.writes).toHaveLength(0);
    expect(warns).toEqual([{ code: "dns_points_at_target", details: { hostnames: ["shop.example.com"] } }]);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "points_at_target", records: [] }); // an owner action with nothing to copy
  });

  it("a name switched to the new server by hand is reported with nothing to copy and nothing written", async () => {
    const w = world({ appServerId: "s1" });
    w.dns.a = () => ["5.6.7.8"];
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(warns).toEqual([{ code: "dns_points_at_target", details: { hostnames: ["shop.example.com"] } }]);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "points_at_target", records: [], observed: ["5.6.7.8"] });
  });

  it("names still at the old server are not mentioned; an app that stayed on the new server is left alone", async () => {
    const quiet = world({ appServerId: "s1" });
    expect(await reportDomainsAfterRollback(quiet.deps, "m1")).toEqual([]);
    const onTarget = world({ appServerId: "s2" });
    onTarget.setReport(ledgerReport(onTarget));
    onTarget.provider.credentials = ["c1"];
    onTarget.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "r1", ttl: 120, proxied: true });
    expect(await reportDomainsAfterRollback(onTarget.deps, "m1")).toEqual([]);
    expect(onTarget.provider.writes).toHaveLength(0);
  });

  it("a restore that fails at the provider is reported as failed", async () => {
    const w = world({ appServerId: "s1" });
    w.setReport(ledgerReport(w));
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "r1", ttl: 120, proxied: true });
    w.provider.failWriteAt = 0;
    expect(await reportDomainsAfterRollback(w.deps, "m1")).toEqual([{ code: "dns_repoint_back_failed", details: { hostnames: ["shop.example.com"] } }]);
  });
});

describe("r2: evidence, not an address", () => {
  it("without the snapshot taken when the move started, a record that holds the old server's address is not written", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", id: "r1" });
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes).toHaveLength(0);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "review", reason: "unverified" });
  });

  it("the baseline stores the provider's records as evidence, and a move that started with them can write", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", id: "r1", ttl: 120 });
    await captureDomainBaseline(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").baseline!.providerRecords).toEqual([{ type: "A", recordId: "r1", content: "1.2.3.4", ttl: 120, proxied: false }]);
    w.dns.a = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.records[0].content).toBe("5.6.7.8");
  });

  it("a record that changed after the baseline is drift: nothing is written and the owner is told", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", id: "r1", ttl: 120 });
    await captureDomainBaseline(w.deps, "m1");
    w.provider.records[0].ttl = 30;
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes).toHaveLength(0);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "review", reason: "changed_meanwhile" });
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_review_required", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("no AAAA deletion instruction is ever produced from a resolver's answer (no exact-record evidence)", async () => {
    const w = world();
    w.servers.s1.reportedIps = [];
    w.servers.s2.reportedIps = ["5.6.7.8"]; // IPv6 absence is established on the new server
    w.dns.aaaa = () => ["2001:db8::1"];
    await finalizeDomains(w.deps, "m1");
    const d = entry(w.getReport(), "shop.example.com").dns!;
    expect(d.records.some((r) => r.newValue === null)).toBe(false);
  });
});

describe("r2: an owner undo restores what the forward move wrote, a deleted AAAA included", () => {
  const forwardFactory = (): MoveDomainsReport => ({
    v: 1,
    updatedAt: T0.toISOString(),
    domains: [
      {
        hostname: "shop.example.com",
        ledger: {
          credentialId: "c1",
          zoneId: "zone-example.com",
          direction: "forward",
          steps: [
            { type: "A", name: "shop.example.com", recordId: "a1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, intent: true, written: true },
            { type: "AAAA", name: "shop.example.com", recordId: "g1", old: { content: "2001:db8::1", ttl: 120, proxied: false }, new: null, intent: true, written: true },
          ],
          after: [{ type: "A", recordId: "a1", content: "5.6.7.8", ttl: 120, proxied: false }],
        },
      },
    ],
  });

  it("the undo puts back the A and recreates the AAAA from the forward ledger", async () => {
    const w = world({ forwardReport: forwardFactory(), undoOf: "mfwd" });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.provider.records.map((r) => `${r.type}:${r.content}`).sort()).toEqual(["A:1.2.3.4", "AAAA:2001:db8::1"]);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "repointed_back" });
    expect(entry(w.getForward(), "shop.example.com").ledger!.steps.every((s) => s.restored)).toBe(true);
    expect(warns.find((x) => x.code === "dns_repoint_failed")).toBeUndefined();
  });

  it("the undo meets the same RRset check: a replacement AAAA is a conflict for the owner, not undone", async () => {
    const w = world({ forwardReport: forwardFactory(), undoOf: "mfwd" });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    w.provider.add({ type: "AAAA", name: "shop.example.com", content: "2001:db8::77", id: "newg", ttl: 120 });
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes).toHaveLength(0);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "review", reason: "changed_meanwhile" });
  });
});

describe("r3: only an owner's undo restores a forward ledger, and only while the name is still the app's own and its zone still delegated", () => {
  const forward = (): MoveDomainsReport => ({
    v: 1,
    updatedAt: T0.toISOString(),
    domains: [{ hostname: "shop.example.com", ledger: { credentialId: "c1", zoneId: "zone-example.com", direction: "forward", steps: [{ type: "A", name: "shop.example.com", recordId: "a1", old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, intent: true, written: true }], after: [{ type: "A", recordId: "a1", content: "5.6.7.8", ttl: 120, proxied: false }] } }],
  });
  const setup = (o: Opts) => {
    const w = world({ forwardReport: forward(), ...o });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", id: "a1", ttl: 120 });
    return w;
  };

  it("an ordinary move back (no forward move named) never replays the historical ledger", async () => {
    const w = setup({});
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.writes.filter((x) => x.id === "a1" && (x.body as { content?: string } | undefined)?.content === "1.2.3.4")).toHaveLength(0);
    expect(entry(w.getForward(), "shop.example.com").ledger!.steps.some((x) => x.restored)).toBe(false);
  });

  it("an undo does not restore a name another app claims now", async () => {
    const w = setup({ undoOf: "mfwd", otherApps: [{ domain: "shop.example.com", extraDomains: [], domainRedirect: null, domains: [] }] });
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.records.find((r) => r.id === "a1")!.content).toBe("5.6.7.8");
    expect(entry(w.getForward(), "shop.example.com").ledger!.steps.some((x) => x.restored)).toBe(false);
  });

  it("an undo does not restore into a zone public DNS no longer delegates to", async () => {
    const w = setup({ undoOf: "mfwd" });
    w.provider.zones[0].delegated = false;
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.records.find((r) => r.id === "a1")!.content).toBe("5.6.7.8");
    expect(entry(w.getForward(), "shop.example.com").ledger!.steps.some((x) => x.restored)).toBe(false);
  });

  it("an undo that names a forward move which is not the reverse of this move restores nothing", async () => {
    const w = setup({ undoOf: "someone-else" });
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.records.find((r) => r.id === "a1")!.content).toBe("5.6.7.8");
  });
  describe("each name is judged right before its OWN write", () => {
    const twoHosts = (): MoveDomainsReport => ({
      v: 1,
      updatedAt: T0.toISOString(),
      domains: ["a.example.com", "b.example.com"].map((h, i) => ({
        hostname: h,
        ledger: { credentialId: "c1", zoneId: "zone-example.com", direction: "forward" as const, steps: [{ type: "A" as const, name: h, recordId: `r${i}`, old: { content: "1.2.3.4", ttl: 120, proxied: false }, new: { content: "5.6.7.8", ttl: 120, proxied: false }, intent: true, written: true }], after: [{ type: "A" as const, recordId: `r${i}`, content: "5.6.7.8", ttl: 120, proxied: false }] },
      })),
    });
    const setup2 = () => {
      const otherApps: Array<Record<string, unknown>> = [];
      const w = world({ hosts: ["a.example.com", "b.example.com"], forwardReport: twoHosts(), undoOf: "mfwd", otherApps });
      w.provider.credentials = ["c1"];
      for (let i = 0; i < 2; i++) w.provider.add({ type: "A", name: i ? "b.example.com" : "a.example.com", content: "5.6.7.8", id: `r${i}`, ttl: 120 });
      return { w, otherApps };
    };
    const recOf = (w: ReturnType<typeof world>, id: string) => w.provider.records.find((r) => r.id === id)!.content;

    it("another app that claims the second name while the first is being restored keeps the second as it is", async () => {
      const { w, otherApps } = setup2();
      let first = true;
      w.provider.beforeWrite = () => {
        if (!first) return;
        first = false;
        otherApps.push({ domain: "b.example.com", extraDomains: [], domainRedirect: null, domains: [] }); // lands between the two names
      };
      await finalizeDomains(w.deps, "m1");
      expect(recOf(w, "r0")).toBe("1.2.3.4"); // the first was checked clean and restored
      expect(recOf(w, "r1")).toBe("5.6.7.8"); // the second is now another app's: not written from history
    });

    it("a zone that stops being delegated while the first name is restored keeps the second as it is", async () => {
      const { w } = setup2();
      let first = true;
      w.provider.beforeWrite = () => {
        if (!first) return;
        first = false;
        w.provider.zones[0].delegated = false;
      };
      await finalizeDomains(w.deps, "m1");
      expect(recOf(w, "r1")).toBe("5.6.7.8");
    });
  });
});
