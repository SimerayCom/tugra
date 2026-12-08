import type { MoveDomainsReport } from "@tugra/shared";
import { unwrapHostScript } from "../common/host-exec";
import { MoveCertFollowup, buildAcmeNudgeScript, hostsOfApp, FOLLOW_MS } from "./move-cert-followup";
import { MAX_ASKS_PER_HOUR } from "./move-domain-plan";

const LE = (h: string, ser = "0ABC") => `TUGRA_IP_CERT|${h}|served|${ser}|C = US, O = Let's Encrypt, CN = R11`;
const DEFAULT = (h: string) => `TUGRA_IP_CERT|${h}|served|5F2E|CN = TRAEFIK DEFAULT CERT`;
const T0 = new Date("2026-12-12T10:00:00Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

function make(o: { apps?: Array<Record<string, unknown>>; served?: (host: string) => string; online?: boolean; dns?: string[]; report?: MoveDomainsReport | null; probe?: { status: number; location?: string; cfMitigated?: boolean } } = {}) {
  const sent: Array<{ server: string; script: string }> = [];
  let report: unknown = o.report ?? null;
  const prisma = {
    appMove: {
      findMany: jest.fn(async () => [{ id: "m1", appId: "a1", targetServerId: "s2", domainsReport: report }]),
      findUnique: jest.fn(async () => ({ domainsReport: report })),
      update: jest.fn(async ({ data }: { data: { domainsReport: unknown } }) => void (report = data.domainsReport)),
    },
    application: {
      findMany: jest.fn(async () => o.apps ?? [{ id: "a1", domain: "isbul.example.com", domainKind: "custom", extraDomains: [], domainRedirect: null, https: true, certPem: null, dnsChallenge: false, domains: [{ hostname: "api.isbul.example.com" }] }]),
    },
    server: { findUnique: jest.fn(async () => ({ publicIp: "5.6.7.8", publicIpv6: null })) },
  };
  const agentWs = {
    isOnline: jest.fn(() => o.online !== false),
    sendCommand: jest.fn(async (server: string, raw: string, capability: string) => {
      expect(capability).toBe("deploy");
      const script = raw.includes("TUGRA_ACME_NUDGED") ? raw : unwrapHostScript(raw);
      sent.push({ server, script });
      if (script.includes("TUGRA_ACME_NUDGED")) return { exitCode: 0, output: "TUGRA_ACME_NUDGED" };
      const host = /H='([^']+)'/.exec(script)?.[1] ?? "";
      return { exitCode: 0, output: (o.served ?? ((h: string) => LE(h)))(host) };
    }),
  };
  const dns = o.dns ?? ["5.6.7.8"];
  const lookup = {
    resolvePublic: jest.fn(async (_h: string, type: string) => {
      const a = type === "A" ? dns : [];
      return { "1.1.1.1": a, "8.8.8.8": a, "9.9.9.9": a };
    }),
    resolveAuthoritative: jest.fn(async () => ({ addresses: dns, ttl: 300, ns: [] })),
    resolveCaa: jest.fn(async () => []),
  };
  const svc = new MoveCertFollowup(prisma as never, agentWs as never, lookup as never);
  svc.transport = async () => ({ status: o.probe?.status ?? 404, contentType: null, location: o.probe?.location ?? null, body: Buffer.alloc(0), truncated: false, server: "cloudflare", cfMitigated: o.probe?.cfMitigated === true });
  const nudges = () => sent.filter((s) => s.script.includes("TUGRA_ACME_NUDGED")).length;
  return { svc, sent, prisma, nudges, agentWs, lookup, report: () => report as MoveDomainsReport, setReport: (r: unknown) => (report = r) };
}

describe("MoveCertFollowup", () => {
  it("every domain of a moved app already on Let's Encrypt: nothing is nudged, the state says issued", async () => {
    const m = make();
    expect(await m.svc.tick(T0)).toEqual({ s2: "ok" });
    expect(m.sent.map((s) => s.script.includes("openssl s_client"))).toEqual([true, true]);
    expect(m.report().domains.map((d) => d.cert!.state)).toEqual(["issued", "issued"]);
  });

  it("a domain still on Traefik's default certificate gets the proxy one nudge per server, counted per name", async () => {
    const m = make({ served: (h) => (h.startsWith("api.") ? DEFAULT(h) : LE(h)) });
    expect(await m.svc.tick(T0)).toEqual({ s2: "nudged" });
    const nudges = m.sent.filter((s) => s.script.includes("TUGRA_ACME_NUDGED"));
    expect(nudges).toHaveLength(1);
    expect(nudges[0].script).toContain("/etc/tugra/proxy-dynamic/tugra-acme-retry.yml");
    const api = m.report().domains.find((d) => d.hostname === "api.isbul.example.com")!.cert!;
    expect(api).toMatchObject({ state: "pending", attempts: 1, nextAttemptAt: min(2).toISOString() });
  });

  it("looks only at moves finished in the last day, and only at apps still on that server (not in a cluster)", async () => {
    const m = make();
    await m.svc.tick(T0);
    const where = (m.prisma.appMove.findMany.mock.calls[0] as unknown as [{ where: { phase: string; finishedAt: { gt: Date } } }])[0].where;
    expect(where.phase).toBe("COMPLETED");
    expect(where.finishedAt.gt.toISOString()).toBe(new Date(T0.getTime() - FOLLOW_MS).toISOString());
    const appWhere = (m.prisma.application.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
    expect(appWhere).toMatchObject({ serverId: "s2", clusterId: null });
  });

  it("an offline server is skipped; an unreadable answer never nudges", async () => {
    expect(await make({ online: false }).svc.tick(T0)).toEqual({ s2: "skipped" });
    const m = make({ served: () => "garbage" });
    expect(await m.svc.tick(T0)).toEqual({ s2: "unreadable" });
    expect(m.nudges()).toBe(0);
  });

  it("while the name does not point at the new server nothing is asked of Let's Encrypt; DNS is only looked at again", async () => {
    const m = make({ dns: ["1.2.3.4"], served: (h) => DEFAULT(h) });
    expect(await m.svc.tick(T0)).toEqual({ s2: "waiting" });
    expect(m.nudges()).toBe(0);
    expect(m.sent).toHaveLength(0); // not even the certificate is read
    const c = m.report().domains[0].cert!;
    expect(c).toMatchObject({ state: "waiting_dns", reason: "dns_not_propagated", attempts: 0 });
    // once DNS is seen, the very next due pass asks
    m.lookup.resolvePublic.mockImplementation(async (_h: string, type: string) => {
      const a = type === "A" ? ["5.6.7.8"] : [];
      return { "1.1.1.1": a, "8.8.8.8": a, "9.9.9.9": a };
    });
    m.lookup.resolveAuthoritative.mockResolvedValue({ addresses: ["5.6.7.8"], ttl: 300, ns: [] });
    await m.svc.tick(min(3));
    expect(m.nudges()).toBe(1);
  });

  it("a name is not looked at before its schedule says so", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(1);
    const reads = m.sent.length;
    await m.svc.tick(min(1)); // the next try is due at +2 minutes
    expect(m.sent.length).toBe(reads);
    await m.svc.tick(min(2));
    expect(m.nudges()).toBe(2);
  });

  it("a certificate that stays missing is retried with growing pauses, never in a tight loop, never over 4 asks an hour per name, and then given up with a reason", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    const times: number[] = [];
    for (let t = 0; t <= 24 * 60; t++) {
      const n = m.nudges();
      await m.svc.tick(min(t));
      if (m.nudges() > n) times.push(t);
    }
    expect(times.length).toBeGreaterThan(5);
    expect(times.length).toBeLessThanOrEqual(9);
    expect(times.slice(0, 4)).toEqual([0, 2, 7, 22]);
    for (const t of times) expect(times.filter((x) => x >= t && x < t + 60).length).toBeLessThanOrEqual(MAX_ASKS_PER_HOUR);
    const states = m.report().domains.map((d) => d.cert!);
    expect(states.every((c) => c.state === "failed" && c.reason === "not_issued" && c.nextAttemptAt === null)).toBe(true);
    // after the last ask nothing more is sent
    const sent = m.sent.length;
    await m.svc.tick(min(25 * 60));
    expect(m.sent.length).toBe(sent);
  });

  it("row 67: behind the Cloudflare proxy, a blocked challenge path is named as the reason, with what it answered", async () => {
    const m = make({ served: (h) => DEFAULT(h), probe: { status: 403, cfMitigated: true }, report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", dns: { outcome: "repointed", records: [], proxied: true } }, { hostname: "api.isbul.example.com", dns: { outcome: "repointed", records: [], proxied: true } }] } });
    await m.svc.tick(T0); // asks
    await m.svc.tick(min(2)); // still missing: the reason is read
    const c = m.report().domains.find((d) => d.hostname === "isbul.example.com")!.cert!;
    expect(c).toMatchObject({ state: "pending", reason: "challenge_blocked", probe: { status: 403 } });
    expect(m.lookup.resolvePublic).not.toHaveBeenCalled(); // a proxied name has no propagation to wait for
  });

  it("row 67: a redirect to https in front of the challenge path is named as the reason", async () => {
    const m = make({ served: (h) => DEFAULT(h), probe: { status: 301, location: "https://isbul.example.com/.well-known/acme-challenge/tugra-probe" }, report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", dns: { outcome: "repointed", records: [], proxied: true } }] } });
    await m.svc.tick(T0);
    await m.svc.tick(min(2));
    expect(m.report().domains.find((d) => d.hostname === "isbul.example.com")!.cert).toMatchObject({ reason: "proxy_redirect" });
  });

  it("an uploaded certificate is the owner's: skipped with the reason, never nudged", async () => {
    const m = make({ served: (h) => DEFAULT(h), apps: [{ id: "a1", domain: "isbul.example.com", domainKind: "custom", extraDomains: [], domainRedirect: null, https: true, certPem: "PEM", dnsChallenge: false, domains: [] }] });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(0);
    expect(m.report().domains[0].cert).toMatchObject({ state: "skipped", reason: "custom_cert" });
  });

  it("the generated (magic) name needs no DNS wait: it follows the server's address", async () => {
    const m = make({ dns: ["1.2.3.4"], served: (h) => DEFAULT(h), apps: [{ id: "a1", domain: "app.5-6-7-8.sslip.io", domainKind: "magic", extraDomains: [], domainRedirect: null, https: true, certPem: null, dnsChallenge: false, domains: [] }] });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(1);
  });

  it("hosts come from every place an app keeps one, valid names only, the www/root pair included", () => {
    expect(hostsOfApp({ domain: "www.Example.com", extraDomains: ["shop.example.com", "bad name;rm"], domainRedirect: "both", domains: [{ hostname: "api.example.com" }] })).toEqual([
      "api.example.com",
      "example.com",
      "shop.example.com",
      "www.example.com",
    ]);
    expect(buildAcmeNudgeScript()).toContain("printf 'http: {}");
  });
});
