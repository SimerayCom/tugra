import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { memoryAcmeStore } from "../app-moves/acme-reservations";
import { unwrapHostScript } from "../common/host-exec";
import { DomainDiagnosisService } from "./domain-diagnosis.service";

const IP = "5.6.7.8";
const HOST = "app.example.com";
const T0 = new Date("2026-12-26T20:00:00Z");
const served = (h: string, issued: boolean) => (issued ? `TUGRA_CERT2|${h}|served|0ABC|1|1|0|C = US, O = Let's Encrypt, CN = R11` : `TUGRA_CERT2|${h}|served|5F2E|0|1|18|CN = TRAEFIK DEFAULT CERT`);
const APP = { id: "a1", teamId: "t1", environmentId: null, serverId: "s1", clusterId: null, status: "RUNNING", domain: HOST, domainKind: "custom", extraDomains: ["www2.example.com"], domainRedirect: null, pathPrefix: null, https: true, certType: "le-http", certPem: null, dnsChallenge: false, tunnelExposed: false, originLockRanges: null, serviceDomains: [] };

function make(o: { app?: Record<string, unknown> | null; role?: string | null; denied?: boolean; online?: boolean; dns?: string[]; issued?: boolean; unissued?: string[]; moving?: boolean } = {}) {
  const store = memoryAcmeStore();
  const scripts: string[] = [];
  const app = o.app === null ? null : { ...APP, ...o.app };
  const prisma = {
    application: { findUnique: jest.fn(async () => app), findMany: jest.fn(async () => (app ? [app] : [])) },
    server: { findUnique: jest.fn(async () => ({ isLocal: false })) },
    appMove: { findFirst: jest.fn(async () => (o.moving ? { id: "m1", phase: "RUNNING" } : null)) },
  };
  const requirePermission = jest.fn(async () => {
    if (o.denied) throw new ForbiddenException("insufficient permission");
  });
  const access = { teamRole: jest.fn(async () => (o.role === undefined ? "MEMBER" : o.role)), requireResourceAccess: jest.fn(async () => undefined), requirePermission };
  const audit = { log: jest.fn(async () => undefined) };
  const agent = {
    isOnline: () => o.online ?? true,
    sendCommand: jest.fn(async (_s: string, script: string) => {
      const plain = unwrapHostScript(script) ?? script;
      scripts.push(plain);
      if (plain.includes("TUGRA_ACME_NUDGED")) return { output: "TUGRA_ACME_NUDGED" };
      if (plain.includes("TUGRA_ACME_LOG")) return { output: "TUGRA_ACME_LOG" };
      const host = /H='([^']+)'/.exec(plain)?.[1] ?? "";
      return { output: served(host, (o.issued ?? false) || (host !== HOST && !o.unissued?.includes(host))) };
    }),
  };
  const at = { ok: true as const, addresses: o.dns ?? [IP] };
  const none = { ok: true as const, addresses: [] as string[] };
  const lookup = {
    resolve4: jest.fn(async () => at.addresses),
    resolve6: jest.fn(async () => []),
    resolveCaa: jest.fn(async () => []),
    observe: jest.fn(async (_h: string, t: string) => ({ public: { "1.1.1.1": t === "A" ? at : none }, authoritative: { ...(t === "A" ? at : none), ns: ["ns1"] } })),
  };
  const dns = { targetIpsOf: jest.fn(async () => ({ v4: [IP], v6: [] })), findZoneFor: jest.fn(), listRecordsFor: jest.fn() };
  const creds = { cloudflareCredentialsForTeam: jest.fn(async () => []), credentialsForTeam: jest.fn(async () => []) };
  const probe = {
    httpAt: jest.fn(async () => ({ status: 200, traefik404: false, location: null })),
    pqAt: jest.fn(async () => "yes"),
    sslAt: jest.fn(async () => ({ ok: false, reason: "default-cert", issuer: "x", subjectCN: "TRAEFIK DEFAULT CERT", sans: [], validTo: null, daysRemaining: null })),
  };
  const svc = new DomainDiagnosisService(prisma as never, access as never, audit as never, agent as never, dns as never, creds as never, lookup as never, probe as never, store);
  svc.now = () => T0;
  svc.transport = async () => ({ status: 404, contentType: null, location: null, body: Buffer.alloc(0), truncated: false });
  return { svc, store, scripts, audit, access, probe, dns, lookup, nudges: () => scripts.filter((s) => s.includes("TUGRA_ACME_NUDGED")).length };
}

describe("diagnose", () => {
  it("defaults to the primary domain, lists every name, and says the certificate can be asked for again", async () => {
    const d = await make().svc.diagnose("u1", "a1");
    expect(d).toMatchObject({ hostname: HOST, hostnames: [HOST, "www2.example.com"], failedStep: "certificate", canRetryCertificate: true, nextAttemptAt: null });
  });
  it("asks the address visitors connect to for the post-quantum key exchange", async () => {
    const m = make();
    expect((await m.svc.diagnose("u1", "a1")).pq).toEqual({ answer: "yes", edge: false });
    expect(m.probe.pqAt).toHaveBeenCalledWith(IP, HOST);
  });
  it("only looks at a name the app has", async () => {
    const m = make();
    await expect(m.svc.diagnose("u1", "a1", "internal.example.net")).rejects.toBeInstanceOf(BadRequestException);
    expect(m.probe.httpAt).not.toHaveBeenCalled();
  });
  it("asks for the app under its path prefix, and judges each name by how the proxy serves that name", async () => {
    const m = make({ app: { pathPrefix: "/api", https: false, certType: "http", extraDomains: ["extra.example.com"], serviceDomains: [{ hostname: "svc.example.com" }] } });
    const primary = await m.svc.diagnose("u1", "a1");
    expect(primary.steps.at(-1)).toMatchObject({ status: "skipped", code: "http_only" });
    expect(m.probe.httpAt).toHaveBeenLastCalledWith(IP, HOST, { tls: false, path: "/api" });
    for (const [name, path] of [["extra.example.com", "/"], ["svc.example.com", "/api"]]) {
      expect(await m.svc.diagnose("u1", "a1", name)).toMatchObject({ failedStep: "certificate", canRetryCertificate: true });
      expect(m.probe.httpAt).toHaveBeenLastCalledWith(IP, name, { tls: true, path });
    }
  });
  it("an app without a domain says so", async () => {
    await expect(make({ app: { domain: null, extraDomains: [] } }).svc.diagnose("u1", "a1")).rejects.toThrow("add a domain to this app first");
  });
  it("someone outside the team, and an app that is not there, are refused before any probe", async () => {
    const m = make({ role: null });
    await expect(m.svc.diagnose("u1", "a1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ app: null }).svc.diagnose("u1", "a1")).rejects.toBeInstanceOf(NotFoundException);
    expect(m.probe.sslAt).not.toHaveBeenCalled();
  });
  it("reading needs no write permission and changes nothing", async () => {
    const m = make({ denied: true });
    await m.svc.diagnose("u1", "a1");
    expect(m.scripts).toEqual([]);
    expect(m.store.rows).toEqual([]);
  });
});

describe("retryCertificate", () => {
  it("asks the proxy once, books the ask and writes it to the audit log", async () => {
    const m = make();
    const r = await m.svc.retryCertificate("u1", "a1");
    expect(r).toEqual({ state: "asked", reason: null, nextAttemptAt: new Date(T0.getTime() + 5 * 60_000).toISOString() });
    expect(m.nudges()).toBe(1);
    expect(m.store.rows.map((x) => x.hostname)).toEqual([HOST]);
    expect(m.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.domain.retry_certificate", target: "a1" }));
  });

  it("at the limit nothing is asked and the time it can be asked again is returned, by the retry and by the diagnosis", async () => {
    const m = make();
    for (let i = 4; i > 0; i--) {
      const at = new Date(T0.getTime() - i * 10 * 60_000);
      const [id] = await m.store.reserve([{ serverId: "s1", hostname: HOST, kind: "nudge" }], at);
      await m.store.settle(id, "failed", null, at);
    }
    const until = new Date(T0.getTime() + 20 * 60_000).toISOString(); // an hour after the oldest of the four
    expect(await m.svc.retryCertificate("u1", "a1")).toEqual({ state: "waiting", reason: "limit", nextAttemptAt: until });
    expect(m.nudges()).toBe(0);
    expect(m.audit.log).not.toHaveBeenCalled();
    expect((await m.svc.diagnose("u1", "a1")).nextAttemptAt).toBe(until);
  });

  it("asking twice in a row spends one ask; after that a failed order never counts as a certificate", async () => {
    const m = make();
    const min = (n: number) => new Date(T0.getTime() + n * 60_000);
    await m.svc.retryCertificate("u1", "a1");
    expect(await m.svc.retryCertificate("u1", "a1")).toEqual({ state: "waiting", reason: "limit", nextAttemptAt: min(5).toISOString() });
    expect((await m.svc.diagnose("u1", "a1")).nextAttemptAt).toBe(min(5).toISOString());
    expect(m.nudges()).toBe(1);
    // twenty minutes apart for a day: the weekly limit for issued certificates is never reached, only the hourly one may say wait
    for (let i = 1; i <= 24; i++) {
      m.svc.now = () => min(i * 20);
      expect((await m.svc.diagnose("u1", "a1")).nextAttemptAt).toBeNull();
      expect((await m.svc.retryCertificate("u1", "a1")).state).toBe("asked");
    }
  });

  it("another name on the server without a certificate does not use up the server's asks", async () => {
    const m = make({ app: { extraDomains: ["broken.example.com"] }, unissued: ["broken.example.com"] });
    for (let i = 0; i < 8; i++) {
      m.svc.now = () => new Date(T0.getTime() + i * 20 * 60_000);
      expect((await m.svc.retryCertificate("u1", "a1")).state).toBe("asked");
    }
    expect(m.store.rows.filter((r) => r.hostname === "broken.example.com" && r.outcome === "reserved")).toHaveLength(1);
  });

  it("a server with IPv6 only can be asked again for its certificate", async () => {
    const IP6 = "2a01:4f8::7";
    const m = make({ dns: [] });
    m.dns.targetIpsOf.mockResolvedValue({ v4: [], v6: [IP6] } as never);
    m.lookup.resolve6.mockResolvedValue([IP6] as never);
    m.lookup.observe.mockImplementation((async (_h: string, t: string) => {
      const a = { ok: true, addresses: t === "AAAA" ? [IP6] : [] };
      return { public: { "1.1.1.1": a }, authoritative: { ...a, ns: ["ns1"] } };
    }) as never);
    expect(await m.svc.diagnose("u1", "a1")).toMatchObject({ failedStep: "certificate", canRetryCertificate: true });
    expect((await m.svc.retryCertificate("u1", "a1")).state).toBe("asked");
  });

  it("a name behind a proxy nobody can read is said to be that, and the diagnosis does not offer the button", async () => {
    const m = make({ dns: ["104.16.0.1"] });
    expect(await m.svc.retryCertificate("u1", "a1")).toMatchObject({ state: "waiting", reason: "proxy" });
    expect(m.nudges()).toBe(0);
    expect((await m.svc.diagnose("u1", "a1")).canRetryCertificate).toBe(false);
  });

  it("a valid certificate is not asked for again", async () => {
    const m = make({ issued: true });
    expect(await m.svc.retryCertificate("u1", "a1")).toEqual({ state: "issued", reason: null, nextAttemptAt: null });
    expect(m.nudges()).toBe(0);
  });
  it("a name that points elsewhere is not asked for: that attempt could only fail", async () => {
    const m = make({ dns: ["198.51.100.7"] });
    expect(await m.svc.retryCertificate("u1", "a1")).toMatchObject({ state: "waiting", reason: "dns" });
    expect(m.nudges()).toBe(0);
  });
  it("an offline server is said, not tried", async () => {
    const m = make({ online: false });
    expect(await m.svc.retryCertificate("u1", "a1")).toEqual({ state: "waiting", reason: "server_offline", nextAttemptAt: null });
    expect(m.scripts).toEqual([]);
  });
  it("needs permission to change the app, a running app, and a certificate Tugra orders", async () => {
    const m = make({ denied: true });
    await expect(m.svc.retryCertificate("u1", "a1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(m.scripts).toEqual([]);
    await expect(make({ app: { status: "STOPPED" } }).svc.retryCertificate("u1", "a1")).rejects.toBeInstanceOf(ConflictException);
    await expect(make({ app: { certType: "custom", certPem: "x" } }).svc.retryCertificate("u1", "a1")).rejects.toBeInstanceOf(BadRequestException);
    await expect(make({ app: { https: false } }).svc.retryCertificate("u1", "a1")).rejects.toBeInstanceOf(BadRequestException);
  });
});
