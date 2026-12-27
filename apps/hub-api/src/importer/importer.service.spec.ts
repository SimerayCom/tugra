import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { ImporterService } from "./importer.service";
import { CoolifySource } from "./sources/coolify.source";
import type { AdoptableContainer } from "../migrator/migrator.service";

const localContainer: AdoptableContainer = {
  id: "c1",
  name: "web",
  image: "nginx:1",
  state: "running",
  ports: [{ host: 80, container: 80, protocol: "tcp" }],
  env: [{ key: "K", value: "SECRETVAL" }],
  mounts: [],
  restartPolicy: "always",
  isTugra: false,
  composeProject: null,
  managedBy: null,
  adoptable: true,
};

/** A fake Coolify client whose GETs resolve from a route map (missing → throws, like a 404). */
const coolifyRoutes: Record<string, unknown> = {
  "/servers": [{ uuid: "srv-a", name: "box" }],
  "/servers/srv-a/resources": [{ uuid: "app-1" }],
  "/applications": [{ uuid: "app-1", name: "web", build_pack: "nixpacks", git_repository: "o/r" }],
  "/databases": [],
};
const makeFakeClient = () => ({
  get: jest.fn(async (p: string) => {
    if (p in coolifyRoutes) return coolifyRoutes[p];
    throw new Error(`404 ${p}`);
  }),
});

function make(over: { session?: unknown; clientGet?: jest.Mock; teamApps?: Array<{ teamId: string; name: string }>; held?: Array<[string, string[]]>; servers?: Array<{ id: string; teamId: string }> } = {}) {
  const migrator = { discover: jest.fn().mockResolvedValue({ containers: [localContainer] }) };
  const importSession = {
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "sess-1", ...data })),
    findUnique: jest.fn().mockResolvedValue(over.session ?? null),
    update: jest.fn().mockResolvedValue({}),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const prisma = { importSession, application: { findMany: jest.fn(async () => over.teamApps ?? []) }, database: { findMany: jest.fn(async () => []) }, server: { findMany: jest.fn(async (q: { where: { id: { in: string[] }; teamId?: { in: string[] } } }) => (over.servers ?? []).filter((s) => q.where.id.in.includes(s.id) && q.where.teamId?.in.includes(s.teamId))) } } as never;
  const crypto = { encrypt: jest.fn((s: string) => `enc(${s})`), decrypt: jest.fn((s: string) => s.replace(/^enc\(|\)$/g, "")) };
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamIds: jest.fn().mockResolvedValue((over.held ?? [["t1", []]]).map(([id]) => id)), permissionsByTeam: jest.fn().mockResolvedValue(new Map((over.held ?? [["t1", ["apps:config"]]]).map(([id, held]) => [id, new Set(held)]))) };
  const audit = { log: jest.fn() };
  const client = over.clientGet ? { get: over.clientGet } : makeFakeClient();
  // The source factory builds the adapter (a CoolifySource over the fake client), mirroring ImportSourceFactory
  // so the service's real discover/verify logic still runs against the route map.
  const sources = {
    create: jest.fn((_kind: string) => new CoolifySource(client as never)),
    label: jest.fn((k: string) => (k === "coolify" ? "Coolify" : String(k))),

    credential: jest.fn(async (_k: string, _u: string, secret: string) => secret),
  };
  const svc = new ImporterService(migrator as never, prisma, crypto as never, access as never, audit as never, sources as never);
  return { svc, migrator, importSession, crypto, access, audit, sources, client };
}

describe("ImporterService.plan — local-docker", () => {
  it("discovers via local-docker and returns a secret-free plan", async () => {
    const { svc, migrator } = make();
    const plan = await svc.plan("u1", { sourceKind: "local-docker", serverId: "srv1" });
    expect(migrator.discover).toHaveBeenCalledWith("u1", "srv1");
    expect(plan.totals.apps).toBe(1);
    expect(JSON.stringify(plan)).not.toContain("SECRETVAL");
  });
});

describe("ImporterService.connect — coolify", () => {
  it("verifies, stores an ENCRYPTED session, audits without the token, returns the id", async () => {
    const { svc, importSession, crypto, access, audit } = make();
    const res = await svc.connect("u1", { sourceKind: "coolify", teamId: "t1", baseUrl: "https://coolify.example.com", token: "COOLIFY_TOKEN" });
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(crypto.encrypt).toHaveBeenCalledWith("COOLIFY_TOKEN");
    const stored = importSession.create.mock.calls[0][0].data;
    expect(stored.tokenEnc).toBe("enc(COOLIFY_TOKEN)"); // the stored value is the crypto output, not the raw token
    expect(stored.baseUrl).toBe("https://coolify.example.com");
    expect(res.sessionId).toBe("sess-1");
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("COOLIFY_TOKEN");
  });

  it("rejects when the instance is unreachable / token invalid (no session stored)", async () => {
    const { svc, importSession } = make({ clientGet: jest.fn().mockRejectedValue(new Error("401")) });
    await expect(
      svc.connect("u1", { sourceKind: "coolify", teamId: "t1", baseUrl: "https://coolify.example.com", token: "bad" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(importSession.create).not.toHaveBeenCalled();
  });

  it("rejects a non-http(s) / credential-bearing / loopback-literal base URL as a 400", async () => {
    const { svc } = make();
    for (const baseUrl of ["file:///etc/passwd", "https://user:pass@c.example.com", "http://169.254.169.254/", "http://127.0.0.1:5432/"]) {
      await expect(svc.connect("u1", { sourceKind: "coolify", teamId: "t1", baseUrl, token: "x" })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it("forbids a caller without apps:config before any network call", async () => {
    const { svc, sources } = make();
    (svc as unknown as { access: { requirePermission: jest.Mock } }).access.requirePermission.mockRejectedValue(new ForbiddenException("no"));
    await expect(svc.connect("u1", { sourceKind: "coolify", teamId: "t1", baseUrl: "https://c.example.com", token: "x" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(sources.create).not.toHaveBeenCalled();
  });
});

describe("ImporterService.plan — coolify session", () => {
  const liveSession = { id: "sess-1", sourceKind: "coolify", actorId: "u1", teamId: "t1", baseUrl: "https://c.example.com", tokenEnc: "enc(TOK)", status: "active", expiresAt: new Date(Date.now() + 60_000) };

  it("resolves the owned session, decrypts the token, discovers, and plans", async () => {
    const { svc, crypto, sources, importSession } = make({ session: liveSession });
    const plan = await svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    expect(crypto.decrypt).toHaveBeenCalledWith("enc(TOK)");
    expect(sources.create).toHaveBeenCalledWith("coolify", "https://c.example.com", "TOK");
    expect(plan.sourceKind).toBe("coolify");
    expect(plan.items.some((i) => i.itemRef === "app:srv-a:app-1")).toBe(true);
    expect(importSession.update).toHaveBeenCalled(); // lastUsedAt bumped
  });

  it("404s an unknown session, forbids another user's, rejects an expired one", async () => {
    await expect(make({ session: null }).svc.plan("u1", { sourceKind: "coolify", sessionId: "x" })).rejects.toBeInstanceOf(NotFoundException);
    await expect(make({ session: { ...liveSession, actorId: "u2" } }).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      make({ session: { ...liveSession, expiresAt: new Date(Date.now() - 1000) } }).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("404s a session whose stored kind is not a remote source (a local-docker session can't be opened as a remote plan)", async () => {
    const { svc, sources } = make({ session: { ...liveSession, sourceKind: "local-docker" } });
    await expect(svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" })).rejects.toBeInstanceOf(NotFoundException);
    expect(sources.create).not.toHaveBeenCalled();
  });
});

describe("ImporterService.plan — which source servers are already in Tugra", () => {
  const liveSession = { id: "sess-1", sourceKind: "coolify", actorId: "u1", teamId: "t1", baseUrl: "https://coolify.example.com", tokenEnc: "enc(TOK)", status: "active", expiresAt: new Date(Date.now() + 60_000) };
  const reg = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `tugra-${id}`, teamId: "t1", publicIp: null, publicIpv6: null, hostname: null, reportedIps: [], ...over });
  const routes: Record<string, unknown> = {
    "/servers": [
      { uuid: "srv-a", name: "box-a", ip: "203.0.113.7" },
      { uuid: "srv-b", name: "box-b", ip: "198.51.100.9" },
      { uuid: "srv-c", name: "coolify-box", ip: "host.docker.internal", is_coolify_host: true },
    ],
    "/servers/srv-a/resources": [{ uuid: "app-1" }],
    "/servers/srv-b/resources": [],
    "/servers/srv-c/resources": [],
    "/applications": [{ uuid: "app-1", name: "web", build_pack: "nixpacks", git_repository: "o/r", destination: { server: { uuid: "srv-a" } } }],
    "/databases": [],
    "/teams/current": { name: "Northwind" },
  };
  const build = (registered: unknown[], perms: Map<string, Set<string>>) => {
    const base = make({ session: liveSession, clientGet: jest.fn(async (p: string) => { if (p in routes) return routes[p]; throw new Error(`404 ${p}`); }) });
    const prisma = { importSession: base.importSession, server: { findMany: jest.fn().mockResolvedValue(registered) } } as never;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), permissionsByTeam: jest.fn().mockResolvedValue(perms) };
    const svc = new ImporterService({} as never, prisma, base.crypto as never, access as never, base.audit as never, base.sources as never);
    return { svc, prisma, access };
  };
  const perms = new Map([["t1", new Set(["apps:config"])], ["t2", new Set(["apps:read"])]]);

  it("each source server gets a verdict (the Tugra server, how it matched, how sure) and no address; the control-plane box matches through the panel URL", async () => {
    const { svc, prisma } = build([reg("a", { publicIp: "203.0.113.7" }), reg("c", { hostname: "coolify.example.com" })], perms);
    const plan = await svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    const hosts = plan.preflight?.hosts ?? [];
    expect(hosts.find((h) => h.ref === "srv-a")?.tugra).toEqual({ serverId: "a", name: "tugra-a", teamId: "t1", via: "public-ip", confidence: "certain" });
    expect(hosts.find((h) => h.ref === "srv-b")?.tugra).toBeUndefined();
    expect(hosts.find((h) => h.ref === "srv-c")?.tugra).toMatchObject({ serverId: "c", via: "hostname", confidence: "probable" });
    expect(plan.preflight?.sourceTeam).toBe("Northwind");
    expect(JSON.stringify(plan.preflight)).not.toContain("203.0.113.7");
    // only the teams the caller can configure are searched
    expect((prisma as { server: { findMany: jest.Mock } }).server.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { teamId: { in: ["t1"] } } }));
  });

  it("says whether each source server's agent is online: matched and ONLINE yes, matched but offline or pending no, unmatched no", async () => {
    const { svc } = build([reg("a", { publicIp: "203.0.113.7", status: "ONLINE" }), reg("c", { hostname: "coolify.example.com", status: "PENDING" })], perms);
    const hosts = (await svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" })).preflight?.hosts ?? [];
    expect(hosts.find((h) => h.ref === "srv-a")?.agentOnline).toBe(true);
    expect(hosts.find((h) => h.ref === "srv-c")?.agentOnline).toBe(false); // matched, but its agent never connected
    expect(hosts.find((h) => h.ref === "srv-b")?.agentOnline).toBe(false); // no registered server at that address
    const off = await build([reg("a", { publicIp: "203.0.113.7", status: "OFFLINE" })], perms).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    expect(off.preflight?.hosts?.find((h) => h.ref === "srv-a")?.agentOnline).toBe(false);
  });

  it("the match is outside planHash: the same source plans the same hash with or without registered servers", async () => {
    const a = await build([reg("a", { publicIp: "203.0.113.7" })], perms).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    const b = await build([], new Map()).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    expect(a.planHash).toBe(b.planHash);
    expect(b.preflight?.hosts?.every((h) => !h.tugra)).toBe(true);
  });

  it("a panel opened by its domain is the server its DNS records point at, and no server when they point at several or at a proxy", async () => {
    const { svc } = build([], perms);
    const s = svc as unknown as { panelByDns(h: string, r: unknown[]): Promise<unknown>; resolveHost: jest.Mock };
    const registered = [reg("a", { publicIp: "203.0.113.7" }), reg("b", { publicIp: "198.51.100.9" })];
    const at = (ips: string[], host = "dokploy.example.com") => { s.resolveHost = jest.fn(async () => ips); return s.panelByDns(host, registered); };
    expect(await at(["203.0.113.7"])).toMatchObject({ serverId: "a", confidence: "probable" });
    expect(await at(["203.0.113.7", "198.51.100.9"])).toBeNull();
    expect(await at(["192.0.2.1"])).toBeNull();
    expect(await at([])).toBeNull();
    expect(await at(["203.0.113.7"], "192.0.2.1")).toBeNull();
    expect(s.resolveHost).not.toHaveBeenCalled(); // an address is matched as it is
  });

  it("a failing lookup leaves the plan without matches instead of failing it", async () => {
    const b = build([], perms);
    (b.prisma as unknown as { server: { findMany: jest.Mock } }).server.findMany.mockRejectedValue(new Error("db down"));
    const plan = await b.svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    expect(plan.items.length).toBeGreaterThan(0);
    expect(plan.preflight?.hosts?.some((h) => h.tugra)).toBeFalsy();
  });
});

describe("ImporterService.revokeSession", () => {
  const live = { id: "sess-1", sourceKind: "coolify", actorId: "u1", teamId: "t1", baseUrl: "https://c.example.com", tokenEnc: "enc(TOK)", status: "active", expiresAt: new Date(Date.now() + 60_000) };
  it("marks the owner's session revoked, so it can no longer be opened", async () => {
    const { svc, importSession, audit } = make({ session: live });
    await expect(svc.revokeSession("u1", "sess-1")).resolves.toEqual({ ok: true });
    expect(importSession.update).toHaveBeenCalledWith({ where: { id: "sess-1" }, data: { status: "revoked" } });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "import.session.revoke", target: "sess-1" }));
  });
  it("is idempotent, and refuses another user's or an unknown session", async () => {
    const done = make({ session: { ...live, status: "revoked" } });
    await expect(done.svc.revokeSession("u1", "sess-1")).resolves.toEqual({ ok: true });
    expect(done.importSession.update).not.toHaveBeenCalled();
    await expect(make({ session: live }).svc.revokeSession("u2", "sess-1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ session: null }).svc.revokeSession("u1", "x")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("ImporterService.plan — coverage (G3-C)", () => {
  const session = (kind: string) => ({ id: "sess-1", sourceKind: kind, actorId: "u1", teamId: "t1", baseUrl: "https://c.example.com", tokenEnc: "enc(TOK)", status: "active", expiresAt: new Date(Date.now() + 60_000) });
  const app = { sourceRef: "web-1", name: "web", kind: "git" as const, buildPack: "nixpacks" as const, git: { url: "https://git/x" }, serverRef: "s1", notCarried: [{ field: "registry", level: "info" as const, reason: "r" }] };
  const stubSource = () => ({
    discover: jest.fn().mockResolvedValue({ servers: [], apps: [app], databases: [], services: [], volumes: [], sharedEnv: [], warnings: [] }),
    close: jest.fn().mockResolvedValue(undefined),
  });

  it.each(["coolify", "dokploy"] as const)("a %s plan carries preflight.coverage (presence-only, per app) and the planHash ignores it", async (kind) => {
    const { svc, sources } = make({ session: session(kind) });
    (sources.create as jest.Mock).mockReturnValue(stubSource());
    const plan = await svc.plan("u1", { sourceKind: kind, sessionId: "sess-1" });
    expect(plan.preflight?.coverage).toEqual({
      apps: [{ itemRef: "app:s1:web-1", name: "web", notCarried: [{ field: "registry", reason: "r", level: "info" }] }],
      // Coolify only: the repo-shape summary (Dokploy's coverage stays byte-identical)
      ...(kind === "coolify" ? { git: { apps: 1, https: 1, ssh: 0, githubApp: 0 } } : {}),
    });
    // same fleet without notCarried → identical hash
    const { svc: svc2, sources: sources2 } = make({ session: session(kind) });
    const bare = stubSource();
    bare.discover.mockResolvedValue({ servers: [], apps: [{ ...app, notCarried: undefined }], databases: [], services: [], volumes: [], sharedEnv: [], warnings: [] });
    (sources2.create as jest.Mock).mockReturnValue(bare);
    expect((await svc2.plan("u1", { sourceKind: kind, sessionId: "sess-1" })).planHash).toBe(plan.planHash);
  });

  it("omits coverage when nothing is not carried, and for local-docker", async () => {
    const { svc, sources } = make({ session: session("coolify") });
    (sources.create as jest.Mock).mockReturnValue({ discover: jest.fn().mockResolvedValue({ servers: [], apps: [{ ...app, notCarried: undefined }], databases: [], services: [], volumes: [], sharedEnv: [], warnings: [] }), close: jest.fn() });
    // Coolify: only the repo-shape summary remains (no notCarried entries, no env report)
    expect((await svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" })).preflight?.coverage).toEqual({ apps: [], git: { apps: 1, https: 1, ssh: 0, githubApp: 0 } });
    const { svc: dk, sources: dkSources } = make({ session: session("dokploy") });
    (dkSources.create as jest.Mock).mockReturnValue({ discover: jest.fn().mockResolvedValue({ servers: [], apps: [{ ...app, notCarried: undefined }], databases: [], services: [], volumes: [], sharedEnv: [], warnings: [] }), close: jest.fn() });
    expect((await dk.plan("u1", { sourceKind: "dokploy", sessionId: "sess-1" })).preflight).not.toHaveProperty("coverage");
    const local = await make().svc.plan("u1", { sourceKind: "local-docker", serverId: "srv1" });
    expect(local.preflight).not.toHaveProperty("coverage");
  });

  it("a session minted for one source still 404s through the other source's plan", async () => {
    const { svc, sources } = make({ session: session("dokploy") });
    await expect(svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" })).rejects.toBeInstanceOf(NotFoundException);
    expect(sources.create).not.toHaveBeenCalled();
  });
});

describe("ImporterService.previewServices", () => {
  const liveSession = { id: "sess-1", sourceKind: "coolify", actorId: "u1", teamId: "t1", baseUrl: "https://c.example.com", tokenEnc: "enc(TOK)", status: "active", expiresAt: new Date(Date.now() + 60_000) };
  const SECRET = "SYNTH-SECRET-VALUE";
  const raw = "services:\n  meilisearch:\n    image: 'getmeili/meilisearch:latest'\n    environment:\n      - SERVICE_URL_MEILISEARCH_7700\n      - 'MEILI_MASTER_KEY=${SERVICE_PASSWORD_MEILISEARCH}'\n    volumes:\n      - 'meilisearch-data:/meili_data'\n";
  const routes = (envs: unknown): Record<string, unknown> => ({
    "/servers": [{ uuid: "srv-a", name: "box" }],
    "/servers/srv-a/resources": [{ uuid: "svc1" }],
    "/applications": [],
    "/databases": [],
    "/services": [{ uuid: "svc1", name: "search", service_type: "meilisearch", docker_compose_raw: raw, applications: [{ uuid: "m1", name: "meilisearch", fqdn: null }], databases: [] }],
    "/services/svc1/envs": envs,
    "/services/svc1/storages": { file_storages: [] },
  });
  const getFrom = (r: Record<string, unknown>) => jest.fn(async (p: string) => {
    if (p in r) {
      if (r[p] instanceof Error) throw r[p];
      return r[p];
    }
    throw new Error(`404 ${p}`);
  });

  it("returns a secret-free card per service: verdict, members, env NAMES resolved, volumes, hints", async () => {
    const { svc } = make({ session: liveSession, clientGet: getFrom(routes([{ key: "SERVICE_PASSWORD_MEILISEARCH", value: SECRET }])) });
    const res = await svc.previewServices("u1", { sessionId: "sess-1" });
    expect(res.services).toHaveLength(1);
    const card = res.services[0];
    expect(card).toMatchObject({ name: "search", verdict: "importable", compat: "template", hold: false, floating: ["meilisearch"] });
    expect(card.env).toEqual({ resolved: ["SERVICE_PASSWORD_MEILISEARCH"], missing: [], secretsAvailable: true });
    expect(card.members).toEqual([{ name: "meilisearch", status: "kept" }]);
    expect(card.volumes).toEqual([{ key: "meilisearch-data", origin: "named", policy: "copy", dataPlane: "hub-staged", mounts: [{ service: "meilisearch", path: "/meili_data" }] }]);
    expect(card.domainHints).toEqual([{ service: "meilisearch", port: 7700 }]);
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("reads and answers only the stacks it is asked for: a stack outside the scope costs no read of its variables", async () => {
    const get = getFrom(routes([{ key: "SERVICE_PASSWORD_MEILISEARCH", value: SECRET }]));
    const { svc } = make({ session: liveSession, clientGet: get });
    const all = await svc.previewServices("u1", { sessionId: "sess-1" });
    const ref = all.services[0].itemRef;
    get.mockClear();
    const none = await svc.previewServices("u1", { sessionId: "sess-1", itemRefs: ["service:other:elsewhere"] });
    expect(none.services).toEqual([]);
    expect(get.mock.calls.map((c) => c[0])).not.toContain("/services/svc1/envs");
    const one = await svc.previewServices("u1", { sessionId: "sess-1", itemRefs: [ref] });
    expect(one.services.map((c) => c.itemRef)).toEqual([ref]);
  });

  it("a name the target team already has is flagged on the card, before the import starts", async () => {
    const { svc } = make({ session: liveSession, clientGet: getFrom(routes([{ key: "SERVICE_PASSWORD_MEILISEARCH", value: SECRET }])), teamApps: [{ teamId: "t1", name: "search" }] });
    expect((await svc.previewServices("u1", { sessionId: "sess-1" })).services[0].nameClash).toBe("team");
    const free = make({ session: liveSession, clientGet: getFrom(routes([{ key: "SERVICE_PASSWORD_MEILISEARCH", value: SECRET }])) });
    expect((await free.svc.previewServices("u1", { sessionId: "sess-1" })).services[0].nameClash).toBeUndefined();
  });

  it("speaks of the apps on a target server only where the caller may import", async () => {
    const compose = "services:\n  web:\n    image: 'nginx:1.27'\n    ports: ['8080:80']\n";
    const source = { ...routes([]), "/services": [{ uuid: "svc1", name: "search", service_type: null, docker_compose_raw: compose, applications: [{ uuid: "m1", name: "web", fqdn: null }], databases: [] }] };
    const at = async (held: Array<[string, string[]]>) => {
      const teamApps = [{ teamId: "t2", name: "search", serverId: "srv-2", hostPort: 8080 }];
      const { svc, sources } = make({ session: liveSession, clientGet: getFrom(source), teamApps, held, servers: [{ id: "srv-2", teamId: "t2" }] });
      const create = sources.create.getMockImplementation()!;
      sources.create.mockImplementation((kind) => {
        const s = create(kind);
        const discover = s.discover.bind(s);
        s.discover = async () => {
          const fleet = await discover();
          return { ...fleet, services: fleet.services.map((x) => ({ ...x, keepPorts: true })) }; // a source whose ports come along
        };
        return s;
      });
      return (await svc.previewServices("u1", { sessionId: "sess-1", choices: { "service:srv-a:svc1": { targetServerId: "srv-2" } } })).services[0];
    };
    const own = await at([["t1", ["apps:config"]], ["t2", ["apps:config"]]]);
    expect(own.nameClash).toBe("team");
    expect(own.ports).toEqual([{ service: "web", hostPort: 8080, protocol: "tcp", inUse: true, usedBy: "search" }]);
    for (const limited of [[], ["apps:deploy"]]) {
      const card = await at([["t1", ["apps:config"]], ["t2", limited]]);
      expect(card.nameClash).toBeUndefined();
      expect(card.ports).toEqual([{ service: "web", hostPort: 8080, protocol: "tcp" }]);
    }
  });

  it("when the token cannot read the variables the card says so and lists the NAMES it would need", async () => {
    const { svc } = make({ session: liveSession, clientGet: getFrom(routes(Object.assign(new Error("Coolify API error 403"), { status: 403 }))) });
    const card = (await svc.previewServices("u1", { sessionId: "sess-1" })).services[0];
    expect(card.env).toEqual({ resolved: [], missing: ["SERVICE_PASSWORD_MEILISEARCH"], secretsAvailable: false });
  });

  it("a read error degrades to secretsAvailable:false and never echoes the error text", async () => {
    const { svc } = make({ session: liveSession, clientGet: getFrom(routes(new Error(`boom ${SECRET}`))) });
    const res = await svc.previewServices("u1", { sessionId: "sess-1" });
    expect(res.services[0].env.secretsAvailable).toBe(false);
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("applies the choices (rename, volume policy, hostname rows) and rejects unknown keys with a 400", async () => {
    const { svc } = make({ session: liveSession, clientGet: getFrom(routes([])) });
    const ref = "service:srv-a:svc1";
    const card = (await svc.previewServices("u1", { sessionId: "sess-1", choices: { [ref]: { name: "My Search", volumes: { "meilisearch-data": { policy: "skip" } }, serviceDomains: [{ service: "meilisearch", hostname: "s.example.test", port: 7700 }] } } })).services[0];
    expect(card.name).toBe("My Search");
    expect(card.verdict).toBe("partial");
    expect(card.volumes[0]).toMatchObject({ policy: "skip", dataPlane: "not-carried" });
    expect(card.domains).toEqual([{ service: "meilisearch", hostname: "s.example.test", port: 7700 }]);
    await expect(svc.previewServices("u1", { sessionId: "sess-1", choices: { "service:x:y": { skip: true } } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.previewServices("u1", { sessionId: "sess-1", choices: { [ref]: { volumes: { nope: { policy: "skip" } } } } })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("enforces session ownership like plan", async () => {
    await expect(make({ session: { ...liveSession, actorId: "u2" }, clientGet: getFrom(routes([])) }).svc.previewServices("u1", { sessionId: "sess-1" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ session: null }).svc.previewServices("u1", { sessionId: "x" })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("ImporterService — editable mapping (additive)", () => {
  const liveSession = { id: "sess-1", sourceKind: "coolify", actorId: "u1", teamId: "t1", baseUrl: "https://c.example.com", tokenEnc: "enc(TOK)", status: "active", scopeKey: "team-3", expiresAt: new Date(Date.now() + 60_000) };
  const withMappings = (mappings: unknown, session: unknown = liveSession) => {
    const base = make({ session });
    const svc = new ImporterService({} as never, { importSession: base.importSession, server: { findUnique: jest.fn().mockResolvedValue({ id: "srv", teamId: "t1" }), findMany: jest.fn().mockResolvedValue([]) } } as never, base.crypto as never, base.access as never, base.audit as never, base.sources as never, mappings as never);
    return { ...base, svc };
  };

  it("connect stores the optional scope label as the session scopeKey (absent => not written)", async () => {
    const { svc, importSession } = make();
    await svc.connect("u1", { sourceKind: "coolify", teamId: "t1", baseUrl: "https://coolify.example.com", token: "T", scopeLabel: "team-3" });
    expect(importSession.create.mock.calls[0][0].data.scopeKey).toBe("team-3");
    await svc.connect("u1", { sourceKind: "coolify", teamId: "t1", baseUrl: "https://coolify.example.com", token: "T" });
    expect(importSession.create.mock.calls[1][0].data).not.toHaveProperty("scopeKey");
  });

  it("plan adds ONLY an additive mapping block, outside the planHash", async () => {
    const block = { features: ["mapping-v1"], stored: { version: 1, items: {} }, storedVersion: 2, scopeKey: "team-3" };
    const mappings = { planBlock: jest.fn().mockResolvedValue(block) };
    const { svc } = withMappings(mappings);
    const withBlock = await svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    expect(withBlock.mapping).toEqual(block);
    expect(mappings.planBlock).toHaveBeenCalledWith(expect.objectContaining({ id: "sess-1", teamId: "t1", scopeKey: "team-3", baseUrl: "https://c.example.com" }));
    const plain = await make({ session: liveSession }).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    expect(plain).not.toHaveProperty("mapping");
    expect(withBlock.planHash).toBe(plain.planHash); // a stored profile never moves the hash
    const { mapping: _m, ...rest } = withBlock;
    void _m;
    expect(rest).toEqual(plain);
  });

  it("resolveMapping re-plans, refuses a stale planHash (409) before touching the target, and resolves otherwise", async () => {
    const resolve = jest.fn().mockResolvedValue({ mappingHash: "m" });
    const { svc } = withMappings({ planBlock: jest.fn(), resolve });
    const plain = await make({ session: liveSession }).svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
    const body = { sessionId: "sess-1", sourceKind: "coolify" as const, planHash: "f".repeat(32), targetServerId: "srv", mapping: { version: 1 as const, items: {}, projects: {}, gitSources: {}, acks: [] } };
    await expect(svc.resolveMapping("u1", body)).rejects.toBeInstanceOf(ConflictException);
    expect(resolve).not.toHaveBeenCalled();
    const good = { ...body, planHash: plain.planHash };
    await expect(svc.resolveMapping("u1", good)).resolves.toEqual({ mappingHash: "m" });
    expect(resolve).toHaveBeenCalledWith("u1", expect.objectContaining({ id: "sess-1", scopeKey: "team-3" }), expect.anything(), expect.objectContaining({ planHash: plain.planHash }), { id: "srv", teamId: "t1" }, good);
  });

  it("resolveMapping re-plans with the plan's dbDataModes: a volume-mode plan resolves with them and 409s without", async () => {
    const resolve = jest.fn().mockResolvedValue({ mappingHash: "m" });
    const base = make({ session: liveSession });
    const pgFleet = { servers: [], apps: [], databases: [{ sourceRef: "pg", name: "pg", engine: "POSTGRES", version: "16", image: "postgres:16", serverRef: "srv-a" }], services: [], volumes: [], sharedEnv: [], warnings: [] };
    (base.sources.create as jest.Mock).mockReturnValue({ discover: jest.fn().mockResolvedValue(pgFleet), close: jest.fn() });
    const svc = new ImporterService({} as never, { importSession: base.importSession, server: { findUnique: jest.fn().mockResolvedValue({ id: "srv", teamId: "t1" }), findMany: jest.fn().mockResolvedValue([]) } } as never, base.crypto as never, base.access as never, base.audit as never, base.sources as never, { planBlock: jest.fn(), resolve } as never);
    const dbDataModes = { "database:srv-a:pg": "volume" as const };
    const volPlan = await svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1", dbDataModes });
    const body = { sessionId: "sess-1", sourceKind: "coolify" as const, planHash: volPlan.planHash, targetServerId: "srv", mapping: { version: 1 as const, items: {}, projects: {}, gitSources: {}, acks: [] } };
    await expect(svc.resolveMapping("u1", { ...body, dbDataModes })).resolves.toEqual({ mappingHash: "m" });
    await expect(svc.resolveMapping("u1", body)).rejects.toBeInstanceOf(ConflictException);
  });

  it("requireSession enforces ownership, kind and expiry exactly like openSession, without building a source client", async () => {
    const { svc, sources } = withMappings({});
    await expect(svc.requireSession("u1", "sess-1")).resolves.toMatchObject({ teamId: "t1", scopeKey: "team-3" });
    expect(sources.create).not.toHaveBeenCalled();
    await expect(withMappings({}, { ...liveSession, actorId: "u2" }).svc.requireSession("u1", "sess-1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(withMappings({}, null).svc.requireSession("u1", "x")).rejects.toBeInstanceOf(NotFoundException);
    await expect(withMappings({}, { ...liveSession, expiresAt: new Date(0) }).svc.requireSession("u1", "sess-1")).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("ImporterService.test — the connection test", () => {
  const input = { sourceKind: "coolify" as const, teamId: "t1", baseUrl: "https://coolify.example.com", token: "tok-123456" };
  const cfg = (extra: Record<string, unknown> = {}) => ({
    "/servers": [],
    "/applications": [{ uuid: "a1", build_command: null }, { uuid: "a2", build_command: "npm run build" }],
    "/databases": [{ uuid: "d1" }],
    "/services": [],
    "/teams/current": { id: 1, name: "Acme Team" },
    ...extra,
  });
  const routed = (routes: Record<string, unknown>) =>
    jest.fn(async (p: string) => {
      if (p in routes) {
        const v = routes[p];
        if (v instanceof Error) throw v;
        return v;
      }
      throw new Error(`404 ${p}`);
    });

  it("returns the team, counts, read:sensitive and a suggested label, and stores nothing", async () => {
    const { svc, access, importSession } = make({ clientGet: routed(cfg()) });
    const r = await svc.test("u1", input);
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(r).toEqual({ ok: true, team: "Acme Team", suggestedLabel: "acme-team", apps: 2, databases: 1, services: 0, sensitive: true });
    expect(importSession.create).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).not.toContain("tok-123456");
  });

  it("says sensitive=false when no row carries a sensitive field, and null when there is no row to tell", async () => {
    const { svc } = make({ clientGet: routed(cfg({ "/applications": [{ uuid: "a1" }], "/databases": [] })) });
    expect((await svc.test("u1", input))).toMatchObject({ ok: true, sensitive: false, apps: 1 });
    const empty = make({ clientGet: routed(cfg({ "/applications": [], "/databases": [] })) });
    expect((await empty.svc.test("u1", input))).toMatchObject({ ok: true, sensitive: null, apps: 0, databases: 0 });
  });

  it("an older Coolify without /teams/current still passes, just without a team name", async () => {
    const { svc } = make({ clientGet: routed(cfg({ "/teams/current": new Error("404") })) });
    const r = await svc.test("u1", input);
    expect(r).toMatchObject({ ok: true, apps: 2 });
    expect(r).not.toHaveProperty("team");
  });

  it("a refusal is an answer with a stable code, not an exception", async () => {
    const e = new Error('Coolify API error 403: "You are not allowed to access the API." (hint)');
    const { svc } = make({ clientGet: routed({ "/servers": e }) });
    const r = await svc.test("u1", input);
    expect(r).toMatchObject({ ok: false, code: "allowed-ips" });
    expect((r as { message: string }).message).toContain("could not reach Coolify");
  });

  it("is team-scoped: a caller without apps:config is refused before any request is made", async () => {
    const { svc, access, sources } = make({ clientGet: routed(cfg()) });
    access.requirePermission.mockRejectedValue(new ForbiddenException());
    await expect(svc.test("u1", input)).rejects.toBeInstanceOf(ForbiddenException);
    expect(sources.create).not.toHaveBeenCalled();
  });

  it("a blocked URL is a 400", async () => {
    const { svc } = make({ clientGet: routed(cfg()) });
    await expect(svc.test("u1", { ...input, baseUrl: "http://169.254.169.254" })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("connect failures carry the same stable code", async () => {
    const e = new Error('Coolify API error 403: "API is disabled." (hint)');
    const { svc } = make({ clientGet: routed({ "/servers": e }) });
    await expect(svc.connect("u1", input)).rejects.toMatchObject({ response: { code: "api-disabled" } });
  });
});
