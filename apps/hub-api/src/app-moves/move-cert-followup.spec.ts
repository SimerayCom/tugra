import { unwrapHostScript } from "../common/host-exec";
import { MoveCertFollowup, buildAcmeNudgeScript, hostsOfApp } from "./move-cert-followup";

const LE = (h: string, ser = "0ABC") => `TUGRA_IP_CERT|${h}|served|${ser}|C = US, O = Let's Encrypt, CN = R11`;
const DEFAULT = (h: string) => `TUGRA_IP_CERT|${h}|served|5F2E|CN = TRAEFIK DEFAULT CERT`;

function make(o: { moves?: Array<{ appId: string; targetServerId: string }>; apps?: Array<Record<string, unknown>>; served?: (host: string) => string; online?: boolean } = {}) {
  const sent: Array<{ server: string; script: string }> = [];
  const prisma = {
    appMove: { findMany: jest.fn(async () => o.moves ?? [{ appId: "a1", targetServerId: "s2" }]) },
    application: { findMany: jest.fn(async () => o.apps ?? [{ domain: "isbul.example.com", extraDomains: [], domainRedirect: null, domains: [{ hostname: "api.isbul.example.com" }] }]) },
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
  return { svc: new MoveCertFollowup(prisma as never, agentWs as never), sent, prisma };
}

describe("MoveCertFollowup", () => {
  it("every domain of a moved app already on Let's Encrypt: nothing is nudged", async () => {
    const m = make();
    expect(await m.svc.tick()).toEqual({ s2: "ok" });
    expect(m.sent.map((s) => s.script.includes("openssl s_client"))).toEqual([true, true]);
  });

  it("a domain still on Traefik's default certificate gets the proxy one nudge per server", async () => {
    const m = make({ served: (h) => (h.startsWith("api.") ? DEFAULT(h) : LE(h)) });
    expect(await m.svc.tick()).toEqual({ s2: "nudged" });
    const nudges = m.sent.filter((s) => s.script.includes("TUGRA_ACME_NUDGED"));
    expect(nudges).toHaveLength(1);
    expect(nudges[0].script).toContain("/etc/tugra/proxy-dynamic/tugra-acme-retry.yml");
  });

  it("looks only at moves finished in the last day, and only at apps still on that server with a Let's Encrypt certificate", async () => {
    const m = make();
    const now = new Date("2026-12-04T09:00:00Z");
    await m.svc.tick(now);
    const where = (m.prisma.appMove.findMany.mock.calls[0] as unknown as [{ where: { phase: string; finishedAt: { gt: Date } } }])[0].where;
    expect(where.phase).toBe("COMPLETED");
    expect(where.finishedAt.gt.toISOString()).toBe("2026-12-03T09:00:00.000Z");
    const appWhere = (m.prisma.application.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
    expect(appWhere).toMatchObject({ serverId: "s2", clusterId: null, certPem: null, dnsChallenge: false });
  });

  it("an offline server is skipped; an unreadable answer never nudges", async () => {
    expect(await make({ online: false }).svc.tick()).toEqual({ s2: "skipped" });
    const m = make({ served: () => "garbage" });
    expect(await m.svc.tick()).toEqual({ s2: "unreadable" });
    expect(m.sent.some((s) => s.script.includes("TUGRA_ACME_NUDGED"))).toBe(false);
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
