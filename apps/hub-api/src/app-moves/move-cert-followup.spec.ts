import type { MoveDomainsReport } from "@tugra/shared";
import { unwrapHostScript } from "../common/host-exec";
import type { Observed } from "../dns/dns-lookup.service";
import { memoryAcmeStore } from "./acme-reservations";
import { MoveCertFollowup, buildAcmeNudgeScript, hostsOfApp, FOLLOW_MS, MAX_DUE_MOVES } from "./move-cert-followup";
import { MAX_ASKS_PER_HOUR } from "./move-domain-plan";

const LE = (h: string) => `TUGRA_CERT2|${h}|served|0ABC|1|1|0|C = US, O = Let's Encrypt, CN = R11`;
const DEFAULT = (h: string) => `TUGRA_CERT2|${h}|served|5F2E|0|1|18|CN = TRAEFIK DEFAULT CERT`;
const T0 = new Date("2026-12-12T10:00:00Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const ok = (...addresses: string[]): Observed => ({ ok: true, addresses });

interface MoveRow { id: string; appId: string; targetServerId: string; finishedAt: Date; domainsReport: unknown; certNextAt: Date | null }

function make(o: { apps?: Array<Record<string, unknown>>; served?: (host: string) => string; online?: boolean; dns?: string[]; report?: MoveDomainsReport | null; probe?: { status: number; location?: string; cfMitigated?: boolean }; finishedAt?: Date; moves?: MoveRow[] } = {}) {
  const sent: Array<{ server: string; script: string }> = [];
  const moves: MoveRow[] = o.moves ?? [{ id: "m1", appId: "a1", targetServerId: "s2", finishedAt: o.finishedAt ?? T0, domainsReport: o.report ?? null, certNextAt: T0 }];
  const calls = { findMany: [] as unknown[], update: [] as unknown[], updateMany: [] as unknown[] };
  const prisma = {
    appMove: {
      findMany: jest.fn(async (args: { where: { certNextAt?: { lte?: Date; not?: null }; targetServerId?: string }; take?: number }) => {
        calls.findMany.push(args);
        const w = args.where;
        return moves.filter((m) => (w.targetServerId ? m.targetServerId === w.targetServerId : true) && (w.certNextAt?.lte ? !!m.certNextAt && m.certNextAt <= w.certNextAt.lte : true) && (w.certNextAt && "not" in w.certNextAt ? m.certNextAt !== null : true)).slice(0, args.take);
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { domainsReport: unknown; certNextAt: Date | null } }) => {
        calls.update.push(data);
        Object.assign(moves.find((m) => m.id === where.id)!, data);
      }),
      updateMany: jest.fn(async ({ where, data }: { where: { id: { in: string[] } }; data: { certNextAt: null } }) => {
        calls.updateMany.push(where);
        for (const m of moves.filter((x) => where.id.in.includes(x.id))) Object.assign(m, data);
        return { count: 1 };
      }),
    },
    application: {
      findMany: jest.fn(async () => o.apps ?? [{ id: "a1", domain: "isbul.example.com", domainKind: "custom", extraDomains: [], domainRedirect: null, https: true, certPem: null, dnsChallenge: false, domains: [{ hostname: "api.isbul.example.com" }] }]),
    },
    server: { findUnique: jest.fn(async () => ({ publicIp: "5.6.7.8", publicIpv6: null, reportedIps: [] })) },
  };
  const agentWs = {
    isOnline: jest.fn(() => o.online !== false),
    sendCommand: jest.fn(async (server: string, raw: string, capability: string) => {
      expect(capability).toBe("deploy");
      const script = raw.includes("TUGRA_ACME_NUDGED") || raw.includes("TUGRA_ACME_LOG") ? raw : unwrapHostScript(raw);
      sent.push({ server, script });
      if (script.includes("TUGRA_ACME_NUDGED")) return { exitCode: 0, output: "TUGRA_ACME_NUDGED" };
      if (script.includes("TUGRA_ACME_LOG")) return { exitCode: 0, output: "" };
      const host = /H='([^']+)'/.exec(script)?.[1] ?? "";
      return { exitCode: 0, output: (o.served ?? ((h: string) => LE(h)))(host) };
    }),
  };
  const dns = o.dns ?? ["5.6.7.8"];
  const lookup = {
    observe: jest.fn(async (_h: string, type: "A" | "AAAA") => {
      const a = type === "A" ? dns : [];
      return { public: { "1.1.1.1": ok(...a), "8.8.8.8": ok(...a), "9.9.9.9": ok(...a) }, authoritative: { ...ok(...a), ns: ["n"] } };
    }),
    resolveCaa: jest.fn(async () => []),
  };
  const store = memoryAcmeStore();
  const svc = new MoveCertFollowup(prisma as never, agentWs as never, lookup as never, store);
  svc.transport = async () => ({ status: o.probe?.status ?? 404, contentType: null, location: o.probe?.location ?? null, body: Buffer.alloc(0), truncated: false, server: "cloudflare", cfMitigated: o.probe?.cfMitigated === true });
  const nudges = () => sent.filter((s) => s.script.includes("TUGRA_ACME_NUDGED")).length;
  return { svc, sent, prisma, nudges, agentWs, lookup, store, moves, calls, report: (i = 0) => moves[i].domainsReport as MoveDomainsReport };
}

describe("MoveCertFollowup", () => {
  it("every domain of a moved app already on Let's Encrypt: nothing is nudged, the state says issued, and nothing is due any more", async () => {
    const m = make();
    expect(await m.svc.tick(T0)).toEqual({ s2: "ok" });
    expect(m.sent.map((s) => s.script.includes("openssl s_client"))).toEqual([true, true]);
    expect(m.report().domains.map((d) => d.cert!.state)).toEqual(["issued", "issued"]);
    expect(m.moves[0].certNextAt).toBeNull();
  });

  it("a domain still on Traefik's default certificate gets the proxy one nudge per server, booked per name first", async () => {
    const m = make({ served: (h) => (h.startsWith("api.") ? DEFAULT(h) : LE(h)) });
    expect(await m.svc.tick(T0)).toEqual({ s2: "nudged" });
    expect(m.sent.filter((s) => s.script.includes("TUGRA_ACME_NUDGED"))).toHaveLength(1);
    expect(m.sent.find((s) => s.script.includes("TUGRA_ACME_NUDGED"))!.script).toContain("/etc/tugra/proxy-dynamic/tugra-acme-retry.yml");
    expect(m.report().domains.find((d) => d.hostname === "api.isbul.example.com")!.cert).toMatchObject({ state: "pending", attempts: 1, nextAttemptAt: min(2).toISOString() });
    expect(m.store.rows.map((r) => r.hostname)).toContain("api.isbul.example.com");
  });

  it("item 9: the queue is indexed work: only moves with a due name are read, for running apps only, bounded, and the next due time is stored", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    await m.svc.tick(T0);
    const first = m.calls.findMany[0] as { where: Record<string, unknown>; orderBy: unknown; take: number };
    expect(first.where).toMatchObject({ phase: "COMPLETED", certNextAt: { lte: T0 } });
    expect(first.take).toBe(MAX_DUE_MOVES);
    expect((m.prisma.application.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({ serverId: "s2", clusterId: null, status: "RUNNING" });
    expect(m.moves[0].certNextAt).toEqual(min(2));
  });

  it("item 9: nothing due, nothing read from servers, apps or the DNS", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    m.moves[0].certNextAt = min(30);
    expect(await m.svc.tick(T0)).toEqual({});
    expect(m.prisma.application.findMany).not.toHaveBeenCalled();
    expect(m.sent).toHaveLength(0);
  });

  it("item 9: a stopped or moved-away app is dropped from the queue", async () => {
    const m = make({ apps: [] });
    await m.svc.tick(T0);
    expect(m.moves[0].certNextAt).toBeNull();
    expect(m.sent).toHaveLength(0);
  });

  it("item 9: one report write per move, however many names changed", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    await m.svc.tick(T0);
    expect(m.calls.update).toHaveLength(1);
  });

  it("an offline server is skipped; an unreadable answer never nudges", async () => {
    expect(await make({ online: false }).svc.tick(T0)).toEqual({ s2: "skipped" });
    const m = make({ served: () => "garbage" });
    expect(await m.svc.tick(T0)).toEqual({ s2: "unreadable" });
    expect(m.nudges()).toBe(0);
  });

  it("r2: an offline agent does not leave the row due every minute: it is pushed back, and the lookups and the proxy are not touched", async () => {
    const m = make({ online: false });
    expect(await m.svc.tick(T0)).toEqual({ s2: "skipped" });
    expect(m.moves[0].certNextAt).toEqual(min(5));
    expect(m.sent).toHaveLength(0);
    // a row that is not due is not moved at all
    m.moves[0].certNextAt = min(60);
    const due = make({ online: false, moves: [{ id: "m1", appId: "a1", targetServerId: "s2", finishedAt: T0, domainsReport: null, certNextAt: T0 }, { id: "m2", appId: "a2", targetServerId: "s2", finishedAt: T0, domainsReport: null, certNextAt: min(60) }] });
    await due.svc.tick(T0);
    expect(due.moves[0].certNextAt).toEqual(min(5));
    expect(due.moves[1].certNextAt).toEqual(min(60));
  });

  it("r2: an agent that stays offline past the follow-up window plus its grace expires the open names (the final look was never made) and the queue empties", async () => {
    const open = { v: 1 as const, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", cert: { state: "pending" as const, attempts: 3, attemptTimes: [min(-3000).toISOString()], nextAttemptAt: min(-1).toISOString(), lastCheckedAt: min(-2000).toISOString() } }] };
    const m = make({ online: false, finishedAt: new Date(T0.getTime() - FOLLOW_MS - 7 * 3_600_000), report: open });
    expect(await m.svc.tick(T0)).toEqual({ s2: "expired" });
    expect(m.report().domains[0].cert).toMatchObject({ state: "expired", reason: "agent_unreachable", nextAttemptAt: null });
    expect(m.moves[0].certNextAt).toBeNull();
  });

  it("while the name does not point at the new server nothing is asked of Let's Encrypt; DNS is only looked at again", async () => {
    const m = make({ dns: ["1.2.3.4"], served: (h) => DEFAULT(h) });
    expect(await m.svc.tick(T0)).toEqual({ s2: "waiting" });
    expect(m.nudges()).toBe(0);
    expect(m.sent).toHaveLength(0);
    expect(m.report().domains[0].cert).toMatchObject({ state: "waiting_dns", reason: "dns_not_propagated", attempts: 0 });
    m.lookup.observe.mockImplementation(async (_h: string, type: "A" | "AAAA") => {
      const a = type === "A" ? ["5.6.7.8"] : [];
      return { public: { "1.1.1.1": ok(...a), "8.8.8.8": ok(...a), "9.9.9.9": ok(...a) }, authoritative: { ...ok(...a), ns: ["n"] } };
    });
    await m.svc.tick(min(3));
    expect(m.nudges()).toBe(1);
  });

  it("a name is not looked at before its schedule says so", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(1);
    const reads = m.sent.length;
    await m.svc.tick(min(1));
    expect(m.sent.length).toBe(reads);
    await m.svc.tick(min(2));
    expect(m.nudges()).toBe(2);
  });

  it("a certificate that stays missing is retried with growing pauses, never in a tight loop, never over 4 asks an hour per name, and then given up with a reason", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    const times: number[] = [];
    for (let t = 0; t <= 23 * 60; t++) {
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
    expect(m.moves[0].certNextAt).toBeNull();
    const sent = m.sent.length;
    await m.svc.tick(min(25 * 60));
    expect(m.sent.length).toBe(sent);
  });

  it("item 9: at 24 hours a name still without a certificate gets a final look and an explicit `expired`, nothing is asked, and the queue empties", async () => {
    const finished = new Date(T0.getTime() - FOLLOW_MS - 60_000);
    const open = { v: 1 as const, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", cert: { state: "pending" as const, reason: "not_issued" as const, attempts: 4, attemptTimes: [min(-120).toISOString()], nextAttemptAt: min(-1).toISOString(), lastCheckedAt: min(-60).toISOString() } }] };
    const m = make({ served: (h) => DEFAULT(h), finishedAt: finished, report: open });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(0);
    expect(m.report().domains.find((d) => d.hostname === "isbul.example.com")!.cert).toMatchObject({ state: "expired", nextAttemptAt: null });
    expect(m.moves[0].certNextAt).toBeNull();
  });

  it("item 9: a last nudge that has not settled yet is judged once it has, not at once", async () => {
    const finished = new Date(T0.getTime() - FOLLOW_MS - 60_000);
    const last = { v: 1 as const, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", cert: { state: "pending" as const, attempts: 9, attemptTimes: [min(-2).toISOString()], nextAttemptAt: min(-1).toISOString(), lastCheckedAt: min(-2).toISOString() } }] };
    const m = make({ served: (h) => DEFAULT(h), finishedAt: finished, report: last, apps: [{ id: "a1", domain: "isbul.example.com", domainKind: "custom", extraDomains: [], domainRedirect: null, https: true, certPem: null, dnsChallenge: false, domains: [] }] });
    await m.svc.tick(T0);
    expect(m.report().domains[0].cert).toMatchObject({ state: "pending", nextAttemptAt: min(3).toISOString() });
    await m.svc.tick(min(3));
    expect(m.report().domains[0].cert).toMatchObject({ state: "expired" });
  });

  it("item 5: two moves with names on one proxy: the second app's backoff holds the first one's nudge back", async () => {
    const second: MoveRow = { id: "m2", appId: "a2", targetServerId: "s2", finishedAt: T0, certNextAt: min(40), domainsReport: { v: 1, updatedAt: "", domains: [{ hostname: "other.example.net", cert: { state: "pending", attempts: 2, attemptTimes: [min(-3).toISOString(), min(-1).toISOString()], nextAttemptAt: min(40).toISOString(), lastCheckedAt: min(-1).toISOString() } }] } };
    const first: MoveRow = { id: "m1", appId: "a1", targetServerId: "s2", finishedAt: T0, certNextAt: T0, domainsReport: null };
    const apps = [
      { id: "a1", domain: "isbul.example.com", domainKind: "custom", extraDomains: [], domainRedirect: null, https: true, certPem: null, dnsChallenge: false, domains: [] },
      { id: "a2", domain: "other.example.net", domainKind: "custom", extraDomains: [], domainRedirect: null, https: true, certPem: null, dnsChallenge: false, domains: [] },
    ];
    const m = make({ moves: [first, second], apps, served: (h) => DEFAULT(h) });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(0);
    expect((m.moves[0].domainsReport as MoveDomainsReport).domains[0].cert).toMatchObject({ reason: "budget", nextAttemptAt: min(40).toISOString() });
  });

  it("item 5: the budget survives a restart: asks stored by an earlier worker are counted by this one", async () => {
    const m = make({ served: (h) => DEFAULT(h) });
    for (let i = 0; i < 4; i++) await m.store.reserve([{ serverId: "s2", hostname: "isbul.example.com", kind: "nudge" }], new Date(T0.getTime() - (5 + i) * 60_000));
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(0);
  });

  it("row 67: behind the Cloudflare proxy, a blocked challenge path is named as the reason, with what it answered", async () => {
    const ok2 = { outcome: "repointed" as const, records: [], proxied: true };
    const m = make({ dns: ["104.16.1.1"], served: (h) => DEFAULT(h), probe: { status: 403, cfMitigated: true }, report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", dns: ok2 }, { hostname: "api.isbul.example.com", dns: ok2 }] } });
    await m.svc.tick(T0);
    await m.svc.tick(min(2));
    expect(m.report().domains.find((d) => d.hostname === "isbul.example.com")!.cert).toMatchObject({ state: "pending", reason: "challenge_blocked", probe: { status: 403 } });
    expect(m.lookup.observe).toHaveBeenCalled(); // and the provider's record is not enough alone: public DNS must show the proxy's edge addresses
  });

  it("row 67: a redirect to https in front of the challenge path is named as the reason", async () => {
    const m = make({ dns: ["104.16.1.1"], served: (h) => DEFAULT(h), probe: { status: 301, location: "https://isbul.example.com/.well-known/acme-challenge/tugra-probe" }, report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", dns: { outcome: "repointed", records: [], proxied: true } }] } });
    await m.svc.tick(T0);
    await m.svc.tick(min(2));
    expect(m.report().domains.find((d) => d.hostname === "isbul.example.com")!.cert).toMatchObject({ reason: "proxy_redirect" });
  });

  it("a proxied name whose record the provider did not confirm is never treated as ready", async () => {
    const m = make({ served: (h) => DEFAULT(h), report: { v: 1, updatedAt: T0.toISOString(), domains: [{ hostname: "isbul.example.com", dns: { outcome: "review", reason: "unverified", records: [], proxied: true } }] } });
    await m.svc.tick(T0);
    expect(m.report().domains.find((d) => d.hostname === "isbul.example.com")!.cert).toMatchObject({ state: "waiting_dns", reason: "proxy_unverified" });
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

  it("a certificate that is Let's Encrypt but for another host or expired is not accepted as issued", async () => {
    const wrong = (h: string) => `TUGRA_CERT2|${h}|served|0ABC|0|1|62|C = US, O = Let's Encrypt, CN = R11`;
    const m = make({ served: wrong });
    await m.svc.tick(T0);
    expect(m.nudges()).toBe(1);
    expect(m.report().domains.every((d) => d.cert!.state !== "issued")).toBe(true);
  });

  it("hosts come from every place an app keeps one, valid names only, the www/root pair included", () => {
    expect(hostsOfApp({ domain: "www.Example.com", extraDomains: ["shop.example.com", "bad name;rm"], domainRedirect: "both", domains: [{ hostname: "api.example.com" }] })).toEqual(["api.example.com", "example.com", "shop.example.com", "www.example.com"]);
    expect(buildAcmeNudgeScript()).toContain("printf 'http: {}");
  });
});
