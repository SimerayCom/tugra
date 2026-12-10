import type { MoveDomainsReport } from "@tugra/shared";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { probeTempAddress, type DomainsDeps } from "./move-domains";

const T0 = new Date("2026-12-15T10:00:00Z");

function world(o: { saveFails?: boolean; loadFails?: boolean; domain?: string | null; domainKind?: string; https?: boolean; prevStatus?: string; serverId?: string; answer?: string | null; v4?: string | null; report?: MoveDomainsReport | null } = {}) {
  let report: unknown = o.report ?? null;
  const sent: Array<{ server: string; script: string }> = [];
  const move = { id: "m1", appId: "a1", teamId: "t1", requestedBy: "u1", sourceServerId: "s1", targetServerId: "s2", prevStatus: o.prevStatus ?? "RUNNING", repointDns: true, plan: {} };
  const app = { id: "a1", teamId: "t1", serverId: o.serverId ?? "s2", https: o.https ?? true, certPem: null, dnsChallenge: false, domain: o.domain === undefined ? "shop.example.com" : o.domain, domainKind: o.domainKind ?? "custom", extraDomains: [], domainRedirect: null, domains: [] };
  const servers: Record<string, unknown> = { s1: { publicIp: "1.2.3.4", publicIpv6: null, reportedIps: [] }, s2: { publicIp: o.v4 === undefined ? "5.6.7.8" : o.v4, publicIpv6: null, reportedIps: [] } };
  const deps = {
    prisma: {
      appMove: {
        findUnique: async () => {
          if (o.loadFails) throw new Error("db down");
          return { ...move, domainsReport: report };
        },
        update: async ({ data }: { data: { domainsReport: unknown } }) => {
          if (o.saveFails) throw new Error("db down");
          report = data.domainsReport;
        },
      },
      application: { findUnique: async () => app },
      server: { findUnique: async ({ where }: { where: { id: string } }) => servers[where.id] },
    },
    sendAgent: async (server: string, script: string) => {
      sent.push({ server, script });
      return o.answer === undefined ? "TUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" : o.answer;
    },
    now: () => T0,
    probeLost: new Set<string>(),
  } as unknown as DomainsDeps;
  return { deps, sent, getReport: () => report as MoveDomainsReport };
}

describe("probeTempAddress (row 72): the app is asked once, through the new server's address, before any DNS step", () => {
  it("asks the TARGET server's agent once, with the app's name resolved to the target's address, and stores ok + the status under the name", async () => {
    const w = world();
    const warnings = await probeTempAddress(w.deps, "m1");
    expect(warnings).toEqual([]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0].server).toBe("s2");
    expect(w.sent[0].script).toContain("--resolve 'shop.example.com:443:5.6.7.8'");
    expect(w.getReport().domains).toEqual([{ hostname: "shop.example.com", probe: { address: "5.6.7.8", status: 200, ok: true, checkedAt: T0.toISOString() } }]);
  });

  it("keeps what the report already holds for the name (baseline, DNS) when it adds the probe", async () => {
    const w = world({ report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "shop.example.com", early: true }] } });
    await probeTempAddress(w.deps, "m1");
    expect(w.getReport().domains[0]).toMatchObject({ hostname: "shop.example.com", early: true, probe: { ok: true } });
  });

  it("an app generated host (magic) is probed the same way, by that host", async () => {
    const w = world({ domain: "blog-ab12.5.6.7.8.sslip.io", domainKind: "magic" });
    await probeTempAddress(w.deps, "m1");
    expect(w.sent[0].script).toContain("--resolve 'blog-ab12.5.6.7.8.sslip.io:443:5.6.7.8'");
    expect(w.getReport().domains[0].hostname).toBe("blog-ab12.5.6.7.8.sslip.io");
  });

  it("a server error, a refused connection and a dead agent are each recorded as failed and warn, with the status when there is one", async () => {
    const e = world({ answer: "TUGRA_TEMP_PROBE 503 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" });
    expect(await probeTempAddress(e.deps, "m1")).toEqual([{ code: "temp_probe_failed", details: { hostname: "shop.example.com", status: 503 } }]);
    expect(e.getReport().domains[0].probe).toMatchObject({ ok: false, status: 503 });
    const refused = world({ answer: "TUGRA_TEMP_PROBE 000 7\nTUGRA_TEMP_PROBE_CONTROL differs\n" });
    expect(await probeTempAddress(refused.deps, "m1")).toEqual([{ code: "temp_probe_failed", details: { hostname: "shop.example.com", status: null } }]);
    expect(refused.getReport().domains[0].probe).toMatchObject({ ok: false, status: null });
    const dead = world({ answer: null });
    expect(await probeTempAddress(dead.deps, "m1")).toHaveLength(1);
    expect(dead.getReport().domains[0].probe).toMatchObject({ ok: false, status: null });
  });

  it("an app with no name to ask for (a worker, a host-port app), a stopped app, one not on the target and a target with no address are not probed", async () => {
    for (const o of [{ domain: null }, { prevStatus: "STOPPED" }, { serverId: "s1" }, { v4: null }]) {
      const w = world(o);
      expect(await probeTempAddress(w.deps, "m1")).toEqual([]);
      expect(w.sent).toHaveLength(0);
      expect(w.getReport()).toBeNull();
    }
  });

  it("an app served over plain http is asked on port 80", async () => {
    const w = world({ https: false });
    await probeTempAddress(w.deps, "m1");
    expect(w.sent[0].script).toContain("--resolve 'shop.example.com:80:5.6.7.8'");
  });
});

describe("what the owner is told about a failed probe is true (evening review)", () => {
  const web = (f: string) => JSON.parse(readFileSync(join(__dirname, "../../../web/src/i18n/locales/en", f), "utf8")) as Record<string, unknown>;
  it("the warning says the names were left where they are, and does not claim DNS was never going to be touched", () => {
    const t = web("apps.json")["moveWarn_temp_probe_failed"] as string;
    expect(t).toMatch(/left where (it|they) (is|are)/i);
    expect(t).not.toMatch(/was not touched/i);
  });
  it("the DNS step held back for it has a reason line", () => {
    const reasons = (web("projectMove.json").dns as { reason: Record<string, string> }).reason;
    expect(reasons["target_not_serving"]).toMatch(/did not answer/i);
  });
  it("the kept source container is announced, with its reason, and says how it goes", () => {
    const t = web("apps.json")["moveWarn_source_container_kept"] as string;
    expect(t).toMatch(/did not answer/i);
    expect(t).toMatch(/kept/i);
    expect(t).toMatch(/remove/i);
  });
});

describe("a probe whose result could not be kept counts as failed for the rest of the run (final review)", () => {
  it("a store that fails after the answer: the move id is remembered as lost, and the owner is warned (never a silent pass)", async () => {
    const w = world({ saveFails: true });
    const warnings = await probeTempAddress(w.deps, "m1");
    expect(w.deps.probeLost!.has("m1")).toBe(true);
    expect(warnings).toEqual([{ code: "temp_probe_failed", details: { hostname: "shop.example.com", status: 200 } }]);
  });

  it("a database that cannot even be read for the probe is the same: unknown, so held", async () => {
    const w = world({ loadFails: true });
    expect(await probeTempAddress(w.deps, "m1")).toEqual([]);
    expect(w.deps.probeLost!.has("m1")).toBe(true);
  });

  it("a probe that was stored leaves nothing lost", async () => {
    const w = world();
    await probeTempAddress(w.deps, "m1");
    expect(w.deps.probeLost!.has("m1")).toBe(false);
  });
});
