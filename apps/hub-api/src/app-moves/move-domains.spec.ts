import type { MoveDomainsReport } from "@tugra/shared";
import { captureDomainBaseline, finalizeDomains, reportDomainsAfterRollback, type DomainsDeps } from "./move-domains";
import { afterAsk, freshCert } from "./move-domain-plan";
import { unwrapHostScript } from "../common/host-exec";
import { FakeDnsProvider } from "./testing/fake-dns-provider";

const T0 = new Date("2026-12-12T10:00:00Z");
const LE = (h: string) => `TUGRA_IP_CERT|${h}|served|0ABC|C = US, O = Let's Encrypt, CN = R11`;
const DEFAULT = (h: string) => `TUGRA_IP_CERT|${h}|served|5F2E|CN = TRAEFIK DEFAULT CERT`;

interface Opts {
  repointDns?: boolean;
  hosts?: string[];
  appServerId?: string;
  report?: MoveDomainsReport | null;
  domainKind?: string;
  certPem?: string | null;
}

function world(o: Opts = {}) {
  const log: string[] = [];
  const provider = new FakeDnsProvider();
  provider.credentials = []; // no provider connected unless a test says so
  let report: unknown = o.report ?? null;
  const move = { prevStatus: "RUNNING", id: "m1", appId: "a1", teamId: "t1", requestedBy: "u1", sourceServerId: "s1", targetServerId: "s2", repointDns: o.repointDns ?? true };
  const app = { id: "a1", teamId: "t1", serverId: o.appServerId ?? "s2", https: true, certPem: o.certPem ?? null, dnsChallenge: false, domain: (o.hosts ?? ["shop.example.com"])[0], domainKind: o.domainKind ?? "custom", extraDomains: (o.hosts ?? ["shop.example.com"]).slice(1), domainRedirect: null, domains: [] as Array<{ hostname: string }> };
  const servers: Record<string, { publicIp: string; publicIpv6: null }> = { s1: { publicIp: "1.2.3.4", publicIpv6: null }, s2: { publicIp: "5.6.7.8", publicIpv6: null } };
  const prisma = {
    appMove: {
      findUnique: async () => ({ ...move, domainsReport: report }),
      update: async ({ data }: { data: { domainsReport: unknown } }) => void (report = data.domainsReport),
    },
    application: { findUnique: async () => app },
    server: { findUnique: async ({ where }: { where: { id: string } }) => servers[where.id] },
    domain: { findMany: async () => [] },
  };
  // public DNS: what each resolver answers, scripted per call
  const dns: { answers: (host: string, call: number) => string[] } = { answers: () => ["1.2.3.4"] };
  const calls: Record<string, number> = {};
  const served: { cert: (host: string, askedYet: boolean) => string | null } = { cert: (h, asked) => (asked ? LE(h) : DEFAULT(h)) };
  let asked = false;
  let nudges = 0;
  const pages: { fn: (host: string, ip: string | undefined) => { status: number; body: string; location?: string } | "down" } = { fn: () => ({ status: 200, body: "<title>Shop</title>hello" }) };
  const probes: Array<{ status: number; server?: string; cfMitigated?: boolean; location?: string }> = [];
  const deps: DomainsDeps = {
    prisma: prisma as never,
    dns: provider.api(),
    lookup: {
      resolve4: async (h) => dns.answers(h, (calls[h] = (calls[h] ?? 0) + 1)),
      resolve6: async () => [],
      resolvePublic: async (h, type) => {
        log.push(`resolve:${h}`);
        const a = type === "A" ? dns.answers(h, (calls[h] = (calls[h] ?? 0) + 1)) : [];
        return { "1.1.1.1": a, "8.8.8.8": a, "9.9.9.9": a };
      },
      resolveAuthoritative: async (h) => ({ addresses: dns.answers(h, calls[h] ?? 0), ttl: 300, ns: ["ns1"] }),
      resolveCaa: async () => [],
    },
    transport: async (t) => {
      if (t.path.startsWith("/.well-known/")) {
        const p = probes.shift() ?? { status: 404 };
        return { status: p.status, contentType: null, location: p.location ?? null, body: Buffer.alloc(0), truncated: false, server: p.server ?? null, cfMitigated: p.cfMitigated === true };
      }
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
      const host = /H='([^']+)'/.exec(unwrapHostScript(script))?.[1] ?? "";
      return served.cert(host, asked);
    },
    now: () => T0,
    sleep: async () => undefined,
    propagationWaitMs: 0,
    propagationPollMs: 0,
    settleMs: 1,
  };
  const origApply = provider.api().applyLedger;
  void origApply;
  return { deps, provider, dns, served, pages, probes, log, getReport: () => report as MoveDomainsReport, setReport: (r: unknown) => (report = r), app, nudges: () => nudges, move };
}

const entry = (r: MoveDomainsReport, host: string) => r.domains.find((d) => d.hostname === host)!;

describe("before anything stops (baseline)", () => {
  it("records where each name points and what the old server answers", async () => {
    const w = world({ hosts: ["shop.example.com", "www.shop.example.com"] });
    w.dns.answers = () => ["1.2.3.4"];
    expect(await captureDomainBaseline(w.deps, "m1")).toEqual([]);
    const b = entry(w.getReport(), "shop.example.com").baseline!;
    expect(b).toMatchObject({ dnsAt: "source", status: 200, resolved: ["1.2.3.4"], error: null });
    expect(b.title).toBe("Shop");
  });

  it("a name that already points at the new server is flagged as switched early (row 71)", async () => {
    const w = world();
    w.dns.answers = () => ["5.6.7.8"];
    const warns = await captureDomainBaseline(w.deps, "m1");
    expect(warns).toEqual([{ code: "dns_switched_early", details: { hostnames: ["shop.example.com"] } }]);
    expect(entry(w.getReport(), "shop.example.com")).toMatchObject({ early: true, baseline: { dnsAt: "target" } });
  });

  it("with a provider, a proxied name is judged by the provider's record, not by the edge addresses public DNS shows", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", proxied: true, ttl: 1 });
    w.dns.answers = () => ["104.16.1.1"]; // a Cloudflare edge address
    const warns = await captureDomainBaseline(w.deps, "m1");
    expect(warns[0].code).toBe("dns_switched_early");
    expect(entry(w.getReport(), "shop.example.com").baseline).toMatchObject({ dnsAt: "target", proxied: true });
  });

  it("an unreachable old server is stored as an error, not as a page", async () => {
    const w = world();
    w.pages.fn = () => "down";
    await captureDomainBaseline(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").baseline).toMatchObject({ status: null, error: "unreachable" });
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
  it("every name repointed, proxied kept, the result and the records in the report", async () => {
    const w = world({ hosts: ["shop.example.com", "www.shop.example.com"] });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    w.provider.add({ type: "A", name: "www.shop.example.com", content: "1.2.3.4", ttl: 120 });
    w.dns.answers = (h) => (h === "shop.example.com" ? ["104.16.1.1"] : ["5.6.7.8"]);
    const warns = await finalizeDomains(w.deps, "m1");
    expect(warns.find((x) => x.code === "dns_repoint_failed")).toBeUndefined();
    const r = w.getReport();
    expect(entry(r, "shop.example.com").dns).toMatchObject({ outcome: "repointed", proxied: true, records: [{ oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: true }] });
    expect(entry(r, "www.shop.example.com").dns).toMatchObject({ outcome: "repointed", proxied: false, records: [{ ttl: 120 }] });
  });

  it("a failed repoint is a warning with the names AND a failed entry in the report, never a quiet success", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    w.provider.failApplyAt = 0;
    const warns = await finalizeDomains(w.deps, "m1");
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_repoint_failed", details: { hostnames: ["shop.example.com"] } }]));
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "failed", reason: "provider_error" });
  });

  it("a restart of the step does not touch a name it already repointed", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    w.dns.answers = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    const writes = w.provider.applied.length;
    await finalizeDomains(w.deps, "m1");
    expect(w.provider.applied.length).toBe(writes);
    expect(entry(w.getReport(), "shop.example.com").dns!.outcome).toBe("repointed");
  });

  it("without a provider every name is listed with the records to type and the manual warning", async () => {
    const w = world({ hosts: ["shop.example.com", "api.shop.example.com"] });
    w.dns.answers = () => ["1.2.3.4"];
    const warns = await finalizeDomains(w.deps, "m1");
    expect(warns).toEqual(expect.arrayContaining([{ code: "dns_manual_repoint", details: { ip: "5.6.7.8", hostnames: ["api.shop.example.com", "shop.example.com"] } }]));
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "manual", reason: "no_provider", records: [{ type: "A", name: "shop.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8" }] });
  });

  it("a name the owner already pointed at the new server is reported as such (row 71), and is not asked to change again", async () => {
    const w = world();
    w.dns.answers = () => ["5.6.7.8"];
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
  it("row 68, proxy off: DNS is written first, the propagation is waited for, only then is the proxy asked, and the name ends with a certificate", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    let polls = 0;
    w.dns.answers = () => (++polls <= 6 ? ["1.2.3.4"] : ["5.6.7.8"]); // seen by the resolvers only after a few looks
    w.deps.propagationWaitMs = 1000;
    let real = 0;
    w.deps.now = () => new Date(T0.getTime() + real++ * 10); // time passes between looks
    w.deps.sleep = async () => void w.log.push("wait");
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.provider.records[0].content).toBe("5.6.7.8");
    expect(w.log).toContain("wait");
    expect(w.log.indexOf("wait")).toBeLessThan(w.log.indexOf("nudge"));
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "issued", attempts: 1 });
    expect(warns.find((x) => x.code === "cert_pending")).toBeUndefined();
  });

  it("row 68: a name that does not propagate gets no certificate request at all, and says why", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4" });
    w.dns.answers = () => ["1.2.3.4"]; // the resolvers never see the new address
    const warns = await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "waiting_dns", reason: "dns_not_propagated", attempts: 0 });
    expect(warns).toEqual(expect.arrayContaining([{ code: "cert_pending", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("row 68: a name nobody repointed (no provider) is also waited for, not asked", async () => {
    const w = world();
    w.dns.answers = () => ["1.2.3.4"];
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert!.state).toBe("waiting_dns");
  });

  it("row 67, proxy on: no propagation wait (public DNS shows edge addresses), the certificate is asked for and ends issued", async () => {
    const w = world();
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    w.dns.answers = () => ["104.16.1.1"];
    await finalizeDomains(w.deps, "m1");
    expect(w.log.filter((l) => l.startsWith("resolve:"))).toEqual([]);
    expect(w.nudges()).toBe(1);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "issued" });
  });

  it("a stopped app serves nothing on the new server: no certificate is asked for and no page is read, the DNS is still handled", async () => {
    const w = world();
    w.move.prevStatus = "STOPPED";
    w.dns.answers = () => ["5.6.7.8"];
    w.served.cert = (h) => DEFAULT(h);
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    const d = entry(w.getReport(), "shop.example.com");
    expect(d.cert).toBeUndefined();
    expect(d.temp).toBeUndefined();
    expect(d.dns!.outcome).toBe("already_target");
  });

  it("an uploaded certificate is the owner's: skipped with the reason, nothing asked", async () => {
    const w = world({ certPem: "PEM" });
    w.dns.answers = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "skipped", reason: "custom_cert" });
    expect(w.nudges()).toBe(0);
  });

  it("a certificate that is already Let's Encrypt is left alone", async () => {
    const w = world();
    w.dns.answers = () => ["5.6.7.8"];
    w.served.cert = (h) => LE(h);
    await finalizeDomains(w.deps, "m1");
    expect(w.nudges()).toBe(0);
    expect(entry(w.getReport(), "shop.example.com").cert).toMatchObject({ state: "issued", attempts: 0 });
  });

  it("a certificate that stays missing after the ask stays pending with the next try scheduled (the follow-up retries)", async () => {
    const w = world();
    w.dns.answers = () => ["5.6.7.8"];
    w.served.cert = (h) => DEFAULT(h);
    const warns = await finalizeDomains(w.deps, "m1");
    const c = entry(w.getReport(), "shop.example.com").cert!;
    expect(c).toMatchObject({ state: "pending", attempts: 1 });
    expect(c.nextAttemptAt).toBe(new Date(T0.getTime() + 2 * 60_000).toISOString());
    expect(warns).toEqual(expect.arrayContaining([{ code: "cert_pending", details: { hostnames: ["shop.example.com"] } }]));
  });
});

describe("row 72: the page by address", () => {
  const seed = async (w: ReturnType<typeof world>) => {
    w.dns.answers = () => ["1.2.3.4"];
    await captureDomainBaseline(w.deps, "m1");
  };

  it("same page and status: matches, with the address and both statuses", async () => {
    const w = world();
    await seed(w);
    w.dns.answers = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ address: "5.6.7.8", status: 200, baselineStatus: 200, verdict: "same", code: "same-content" });
  });

  it("another status or page on the new server differs and is a warning", async () => {
    const w = world();
    await seed(w);
    w.pages.fn = (_h, ip) => (ip ? { status: 502, body: "bad gateway" } : { status: 200, body: "<title>Shop</title>hello" });
    w.deps.propagationPollMs = 0;
    const warns = await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ status: 502, baselineStatus: 200, verdict: "differs", code: "status" });
    expect(warns).toEqual(expect.arrayContaining([{ code: "temp_check_differs", details: { hostnames: ["shop.example.com"] } }]));
  });

  it("an unreachable new server is unknown with no status, never a pass", async () => {
    const w = world();
    await seed(w);
    w.pages.fn = (_h, ip) => (ip ? "down" : { status: 200, body: "<title>Shop</title>hello" });
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ status: null, verdict: "unknown", code: "target-unreachable" });
  });

  it("the page is read from the new server's address with the name as host (not through DNS)", async () => {
    const w = world();
    await seed(w);
    const seen: Array<[string, string | undefined]> = [];
    const inner = w.pages.fn;
    w.pages.fn = (h, ip) => (seen.push([h, ip]), inner(h, ip));
    await finalizeDomains(w.deps, "m1");
    expect(seen).toContainEqual(["shop.example.com", "5.6.7.8"]);
  });

  it("no baseline (the move never captured one): the status is shown, the verdict is unknown", async () => {
    const w = world();
    w.dns.answers = () => ["5.6.7.8"];
    await finalizeDomains(w.deps, "m1");
    expect(entry(w.getReport(), "shop.example.com").temp).toMatchObject({ status: 200, verdict: "unknown", code: "no-baseline" });
  });
});

describe("row 71: the move ended badly with names already pointing at the new server", () => {
  it("names the ones pointing at the new server, with the records to put back, when the owner did not ask for DNS to follow", async () => {
    const w = world({ repointDns: false, appServerId: "s1" });
    w.dns.answers = () => ["5.6.7.8"];
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(warns).toEqual([{ code: "dns_points_at_target", details: { hostnames: ["shop.example.com"] } }]);
    expect(entry(w.getReport(), "shop.example.com").dns).toMatchObject({ outcome: "points_at_target", records: [{ type: "A", oldValue: "5.6.7.8", newValue: "1.2.3.4" }] });
  });

  it("points them back at the provider when asked, and says so", async () => {
    const w = world({ repointDns: true, appServerId: "s1" });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", proxied: true, ttl: 1 });
    w.dns.answers = () => ["104.16.1.1"];
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(warns).toEqual([{ code: "dns_repointed_back", details: { hostnames: ["shop.example.com"] } }]);
    expect(w.provider.records[0]).toMatchObject({ content: "1.2.3.4", proxied: true });
  });

  it("a point-back that fails is reported as failed", async () => {
    const w = world({ repointDns: true, appServerId: "s1" });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8" });
    w.dns.answers = () => ["5.6.7.8"];
    w.provider.failApplyAt = 0;
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(warns).toEqual([{ code: "dns_repoint_back_failed", details: { hostnames: ["shop.example.com"] } }]);
  });

  it("names still at the old server are not mentioned; an app that stayed on the new server is left alone", async () => {
    const quiet = world({ appServerId: "s1" });
    quiet.dns.answers = () => ["1.2.3.4"];
    expect(await reportDomainsAfterRollback(quiet.deps, "m1")).toEqual([]);
    const onTarget = world({ appServerId: "s2" });
    onTarget.dns.answers = () => ["5.6.7.8"];
    expect(await reportDomainsAfterRollback(onTarget.deps, "m1")).toEqual([]);
  });

  it("a name flagged early at the start is checked even when it hides behind a proxy (the provider's record tells)", async () => {
    const w = world({ repointDns: false, appServerId: "s1", report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "shop.example.com", early: true }] } });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "shop.example.com", content: "5.6.7.8", proxied: true, ttl: 1 });
    w.dns.answers = () => ["104.16.1.1"];
    const warns = await reportDomainsAfterRollback(w.deps, "m1");
    expect(warns[0]).toMatchObject({ code: "dns_points_at_target" });
    expect(w.provider.records[0].content).toBe("5.6.7.8"); // not asked: read only
    expect(entry(w.getReport(), "shop.example.com").dns!.records).toEqual([{ type: "A", name: "shop.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: true, ttl: 1 }]);
  });
});

describe("the follow-up schedule on a stored state", () => {
  it("a state the schedule has not reached is left as it is (nothing is read)", () => {
    const c = afterAsk(freshCert("pending", T0), T0);
    expect(c.nextAttemptAt).toBe(new Date(T0.getTime() + 120_000).toISOString());
  });
});
