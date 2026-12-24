import { ImportExecutorService, IMPORT_CARRY_VERSION } from "./import-executor.service";
import type { ForeignApp, ForeignDb, ForeignFleet } from "./foreign-fleet";

const APP_UUID = "aabbccddeeff00112233aabb";
const DB_UUID = "ddeeff00112233aabbccddee";
const APP_REF = `app:srv-a:${APP_UUID}`;
const DB_REF = `database:srv-a:${DB_UUID}`;

type Task = { id: string; opId: string; serverId: string; itemRef: string | null; kind: string; status: string; resourceType: string | null; resourceId: string | null; result?: unknown; output?: string | null };

const app = (over: Partial<ForeignApp> = {}): ForeignApp =>
  ({
    sourceRef: APP_UUID,
    name: "shop-web",
    kind: "image",
    image: "nginx:1",
    serverRef: "srv-a",
    internalHost: APP_UUID,
    limits: { memoryMb: 512, cpus: 1 },
    publishedPorts: [{ hostPort: 8080, containerPort: 80, protocol: "tcp" }],
    healthcheck: { type: "http", path: "/up", port: 80 },
    ...over,
  }) as ForeignApp;

const db = (over: Partial<ForeignDb> = {}): ForeignDb =>
  ({ sourceRef: DB_UUID, name: "shop-db", engine: "POSTGRES", version: "17", serverRef: "srv-a", hostInternal: DB_UUID, limits: { memoryMb: 1024 }, ...over }) as ForeignDb;

function harness(over: { fleet?: Partial<ForeignFleet>; tasks?: Task[]; sourceKind?: string; sessionFails?: boolean; beginFails?: boolean; creds?: Array<{ user: string; password: string }> | undefined; extras?: unknown; rolledBack?: boolean; recordAliases?: string[]; record?: Record<string, unknown> | null; buildArgs?: Record<string, string> } = {}) {
  const tasks: Task[] = over.tasks ?? [
    { id: "t-app", opId: "op-1", serverId: "tgt-1", itemRef: APP_REF, kind: "app", status: "DONE", resourceType: "application", resourceId: "app-1", result: { name: "shop-web", appId: "app-1" }, output: null },
    { id: "t-db", opId: "op-1", serverId: "tgt-1", itemRef: DB_REF, kind: "database", status: "DONE", resourceType: "database", resourceId: "db-1", result: { name: "shop-db", databaseId: "db-1" }, output: null },
  ];
  const op = { id: "op-1", kind: "import", actorId: "user-1", meta: { sourceKind: over.sourceKind ?? "coolify", serverId: "tgt-1", ...(over.rolledBack ? { rolledBackAt: "2026-11-20T10:00:00.000Z" } : {}) }, cancelRequestedAt: null, tasks };
  const prisma = {
    bulkTask: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Task> }) => {
        const t = tasks.find((x) => x.id === where.id)!;
        Object.assign(t, data);
        return t;
      }),
    },
    bulkOperation: { findUnique: jest.fn(async () => op) },
    application: { findUnique: jest.fn(async () => over.record === null ? null : ({ networkAliases: over.recordAliases ?? [APP_UUID], ...over.record })) },
  };
  const fleet = { servers: [], apps: [app()], databases: [db()], services: [], volumes: [], warnings: [], ...over.fleet } as unknown as ForeignFleet;
  const source = {
    kind: "coolify",
    beginApply: over.beginFails ? jest.fn().mockRejectedValue(new Error("consent")) : jest.fn().mockResolvedValue(undefined),
    finishApply: jest.fn().mockResolvedValue(undefined),
    discover: jest.fn().mockResolvedValue(fleet),
    close: jest.fn().mockResolvedValue(undefined),
    fetchBasicAuthCredentials: jest.fn().mockImplementation(async () => over.creds),
    fetchAppExtras: jest.fn().mockImplementation(async () => over.extras ?? { unmapped: [] }),
  };
  const importer = { openSession: over.sessionFails ? jest.fn().mockRejectedValue(new Error("ended")) : jest.fn().mockResolvedValue({ source, session: { id: "s-1" } }) };
  const apps = {
    setLimits: jest.fn().mockResolvedValue(undefined),
    setHealthCheck: jest.fn().mockResolvedValue(undefined),
    setDockerOptions: jest.fn().mockResolvedValue(undefined),
    setDeployHooks: jest.fn().mockResolvedValue(undefined),
    setNetworkAliases: jest.fn().mockResolvedValue(undefined),
    setExtraPorts: jest.fn().mockResolvedValue(undefined),
    setBasicAuth: jest.fn().mockResolvedValue(undefined),
    setAutoDeploy: jest.fn().mockResolvedValue(undefined),
    setBuild: jest.fn().mockResolvedValue(undefined),
    setSource: jest.fn().mockResolvedValue({ warnings: [] }),
    getBuildArgs: jest.fn(async () => over.buildArgs ?? {}),
    setBuildArgs: jest.fn().mockResolvedValue(undefined),
    setExtraDomains: jest.fn().mockResolvedValue(undefined),
    setDomainOptions: jest.fn().mockResolvedValue(undefined),
  };
  const dbs = { setLimits: jest.fn().mockResolvedValue(undefined), setNetworkAliases: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new ImportExecutorService(prisma as never, {} as never, {} as never, audit as never, importer as never, apps as never, dbs as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, prisma, tasks, source, importer, apps, dbs, audit };
}

describe("ImportExecutorService.carryPending", () => {
  it("counts the apps and databases made before this release and nothing else", async () => {
    const h = harness();
    await expect(h.svc.carryPending("op-1")).resolves.toBe(2);
    h.tasks[0].result = { name: "x", carry: IMPORT_CARRY_VERSION };
    await expect(h.svc.carryPending("op-1")).resolves.toBe(1);
  });

  it("is 0 for another source, a rolled-back op and an op that is not an import", async () => {
    await expect(harness({ sourceKind: "dokploy" }).svc.carryPending("op-1")).resolves.toBe(0);
    await expect(harness({ rolledBack: true }).svc.carryPending("op-1")).resolves.toBe(0);
    const h = harness();
    h.prisma.bulkOperation.findUnique.mockResolvedValueOnce(null as never);
    await expect(h.svc.carryPending("op-x")).resolves.toBe(0);
  });
});

describe("ImportExecutorService.backfillCarry", () => {
  it("an op that is up to date is left alone and needs no session", async () => {
    const h = harness({ tasks: [{ id: "t", opId: "op-1", serverId: "tgt-1", itemRef: APP_REF, kind: "app", status: "DONE", resourceType: "application", resourceId: "app-1", result: { carry: IMPORT_CARRY_VERSION } }] });
    await expect(h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: null })).resolves.toMatchObject({ state: "current", carried: 0 });
    expect(h.importer.openSession).not.toHaveBeenCalled();
  });

  it("sets what this release newly carries on the existing app and database, then marks the tasks", async () => {
    const h = harness();
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r).toMatchObject({ state: "carried", carried: 2, blocked: [], failed: [] });
    expect(h.apps.setLimits).toHaveBeenCalledWith("user-1", "app-1", expect.objectContaining({ memoryMb: 512 }));
    expect(h.apps.setHealthCheck).toHaveBeenCalled();
    expect(h.apps.setExtraPorts).toHaveBeenCalledWith("user-1", "app-1", [{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]);
    expect(h.apps.setNetworkAliases).toHaveBeenCalledWith("user-1", "app-1", [APP_UUID]);
    expect(h.dbs.setLimits).toHaveBeenCalledWith("user-1", "db-1", { memoryMb: 1024, cpus: null });
    expect(h.dbs.setNetworkAliases).toHaveBeenCalledWith("user-1", "db-1", [DB_UUID]);
    expect(h.tasks.map((t) => (t.result as { carry?: number }).carry)).toEqual([IMPORT_CARRY_VERSION, IMPORT_CARRY_VERSION]);
    expect(h.source.beginApply).toHaveBeenCalled();
    expect(h.source.finishApply).toHaveBeenCalledWith({ keepConsent: true });
    expect(h.source.close).toHaveBeenCalled();
    // a second call finds nothing to do
    await expect(h.svc.carryPending("op-1")).resolves.toBe(0);
  });

  it("never touches push-to-deploy, the build or the domains of an app that exists", async () => {
    const h = harness({ fleet: { apps: [app({ autoDeploy: true, watchPaths: ["src/**"], dockerBuildTarget: "prod", domains: [{ host: "a.example.com", https: true }] as never })] } });
    await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(h.apps.setAutoDeploy).not.toHaveBeenCalled();
    expect(h.apps.setBuild).not.toHaveBeenCalled();
    expect(h.apps.setExtraDomains).not.toHaveBeenCalled();
  });

  it("routing options an older import missed (compression) are set, and a redirect the source no longer carries is cleared with an explicit null", async () => {
    // the record has gzip off and a www redirect (made before the mapping changed); the source compresses and lists no www host
    const h = harness({ fleet: { apps: [app({ gzip: true, domains: [{ host: "app.example.com", https: true, primary: true }] as never })] } });
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r.state).toBe("carried");
    expect(h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-1", { domainRedirect: null, gzip: true });
    expect(h.tasks[0].output).toContain("domainOptions");
  });

  it("a redirect the source still carries is set as it is, and path routing comes with it", async () => {
    const h = harness({ fleet: { apps: [app({ domainRedirect: "root", domains: [{ host: "example.com", https: true, primary: true }, { host: "www.example.com", https: true }] as never })] } });
    await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-1", { domainRedirect: "root" });
  });

  it("a routing option the app refuses is reported, not fatal", async () => {
    const h = harness();
    h.apps.setDomainOptions.mockRejectedValueOnce(new Error("no"));
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r.state).toBe("carried");
    expect(h.tasks[0].output).toContain("not carried: domainOptions");
  });

  it("a gated app gets its gate from the source's sealed read", async () => {
    const h = harness({ fleet: { apps: [app({ basicAuth: { users: ["admin"] } })] }, creds: [{ user: "admin", password: "pw-1" }] });
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r.state).toBe("carried");
    expect(h.apps.setBasicAuth).toHaveBeenCalledWith("user-1", "app-1", [{ user: "admin", password: "pw-1" }]);
    expect(JSON.stringify([h.tasks, h.audit.log.mock.calls])).not.toContain("pw-1");
  });

  it("a gate that cannot be read blocks the app by name, leaves it unmarked and writes no password", async () => {
    const h = harness({ fleet: { apps: [app({ basicAuth: { users: ["admin"] } })] }, creds: undefined });
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r).toMatchObject({ state: "blocked", carried: 1, blocked: [{ name: "shop-web", field: "basicAuth" }] });
    expect(h.apps.setBasicAuth).not.toHaveBeenCalled();
    expect((h.tasks[0].result as { carry?: number }).carry).toBeUndefined();
    await expect(h.svc.carryPending("op-1")).resolves.toBe(1);
  });

  it("a gate the source marks unreadable (no consent, no user name) blocks without trying", async () => {
    const h = harness({ fleet: { apps: [app({ basicAuth: { users: [], unreadable: true } })] } });
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r.blocked).toEqual([{ name: "shop-web", field: "basicAuth" }]);
    expect(h.source.fetchBasicAuthCredentials).not.toHaveBeenCalled();
  });

  it("a refused setting is recorded, not fatal: the task is still marked and names what was not carried", async () => {
    const h = harness({ fleet: { apps: [app()] } });
    h.apps.setLimits.mockRejectedValueOnce(new Error("too big"));
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r.state).toBe("carried");
    expect(h.tasks[0].output).toContain("not carried: limits");
    expect(JSON.stringify(h.tasks[0])).not.toContain("too big");
  });

  it("an app the source no longer lists, or a source read that fails, is a failure and stays unmarked", async () => {
    const h = harness({ fleet: { apps: [] } });
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r).toMatchObject({ state: "failed", failed: ["shop-web"] });
    const bad = harness({ extras: { unmapped: [{ field: "sourceExtras" }] }, fleet: { apps: [app({ sourceExtras: { runOptions: true } })] } });
    expect((await bad.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" })).failed).toContain("shop-web");
  });

  it("no session, an ended session and a missing consent change nothing and say which", async () => {
    const none = harness();
    await expect(none.svc.backfillCarry("user-1", { opId: "op-1", sessionId: null })).resolves.toMatchObject({ state: "session" });
    const ended = harness({ sessionFails: true });
    await expect(ended.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" })).resolves.toMatchObject({ state: "session" });
    const consent = harness({ beginFails: true });
    await expect(consent.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" })).resolves.toMatchObject({ state: "consent" });
    for (const h of [none, ended, consent]) {
      expect(h.apps.setLimits).not.toHaveBeenCalled();
      expect(h.dbs.setLimits).not.toHaveBeenCalled();
    }
    expect(consent.source.close).toHaveBeenCalled();
  });

  it("a source that cannot be read at all says so and changes nothing", async () => {
    const h = harness();
    h.source.discover.mockRejectedValueOnce(new Error("503"));
    await expect(h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" })).resolves.toMatchObject({ state: "source" });
    expect(h.source.close).toHaveBeenCalled();
  });
});

describe("ImportExecutorService.backfillCarry: a carry-3 import (custom network aliases read as none)", () => {
  const carry3 = (): Task[] => [
    { id: "t-app", opId: "op-1", serverId: "tgt-1", itemRef: APP_REF, kind: "app", status: "DONE", resourceType: "application", resourceId: "app-1", result: { name: "shop-web", carry: 3 }, output: null },
    { id: "t-db", opId: "op-1", serverId: "tgt-1", itemRef: DB_REF, kind: "database", status: "DONE", resourceType: "database", resourceId: "db-1", result: { name: "shop-db", carry: 3 }, output: null },
  ];
  const untouched = (h: ReturnType<typeof harness>) => {
    for (const f of ["setLimits", "setHealthCheck", "setDockerOptions", "setDeployHooks", "setExtraPorts", "setBasicAuth", "setDomainOptions", "setAutoDeploy", "setBuild"] as const) expect(h.apps[f]).not.toHaveBeenCalled();
    expect(h.dbs.setLimits).not.toHaveBeenCalled();
    expect(h.dbs.setNetworkAliases).not.toHaveBeenCalled();
  };

  it("adds the app's custom aliases to what its record has and sets nothing else, then records them for the env remap", async () => {
    const h = harness({ tasks: carry3(), recordAliases: [APP_UUID, "by-hand"], fleet: { apps: [app({ networkAliases: ["api.internal"] })] } });
    await expect(h.svc.carryPending("op-1")).resolves.toBe(2);
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r).toMatchObject({ state: "carried", carried: 2, blocked: [], failed: [] });
    expect(h.apps.setNetworkAliases).toHaveBeenCalledTimes(1);
    expect(h.apps.setNetworkAliases).toHaveBeenCalledWith("user-1", "app-1", [APP_UUID, "by-hand", "api.internal"]);
    untouched(h);
    expect(h.source.fetchAppExtras).not.toHaveBeenCalled();
    expect(h.tasks[0].result).toMatchObject({ carry: IMPORT_CARRY_VERSION, networkAliases: [{ from: APP_UUID, to: APP_UUID }, { from: "api.internal", to: "api.internal" }] });
    expect(h.tasks[1].result).toMatchObject({ carry: IMPORT_CARRY_VERSION });
    await expect(h.svc.carryPending("op-1")).resolves.toBe(0);
  });

  it("an app with no custom alias on the source is not written at all", async () => {
    const h = harness({ tasks: carry3() });
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r).toMatchObject({ state: "carried", carried: 2 });
    expect(h.apps.setNetworkAliases).not.toHaveBeenCalled();
    untouched(h);
    expect(h.tasks[0].output).toBeNull();
  });

  it("an app whose record already has them is not written again", async () => {
    const h = harness({ tasks: carry3(), recordAliases: [APP_UUID, "api.internal"], fleet: { apps: [app({ networkAliases: ["api.internal"] })] } });
    await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(h.apps.setNetworkAliases).not.toHaveBeenCalled();
    expect(h.tasks[0].result).toMatchObject({ carry: IMPORT_CARRY_VERSION });
  });

  it("an alias the app refuses is reported and the task still moves on", async () => {
    const h = harness({ tasks: carry3(), fleet: { apps: [app({ networkAliases: ["api.internal"] })] } });
    h.apps.setNetworkAliases.mockRejectedValueOnce(new Error("alias already in use on this server"));
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r.state).toBe("carried");
    expect(h.tasks[0].output).toContain("not carried: networkAliases");
  });
});

describe("ImportExecutorService.backfillCarry: a carry-4 import (the builder's own commands, submodules and LFS were left behind)", () => {
  const carry4 = (): Task[] => [
    { id: "t-app", opId: "op-1", serverId: "tgt-1", itemRef: APP_REF, kind: "app", status: "DONE", resourceType: "application", resourceId: "app-1", result: { name: "shop-web", carry: 4 }, output: null },
    { id: "t-db", opId: "op-1", serverId: "tgt-1", itemRef: DB_REF, kind: "database", status: "DONE", resourceType: "database", resourceId: "db-1", result: { name: "shop-db", carry: 4 }, output: null },
  ];
  const git = { kind: "git", image: undefined, git: { url: "https://github.com/o/r.git" }, buildPack: "nixpacks" } as const;
  const row = {
    source: "GIT", buildType: "NIXPACKS", baseDirectory: "apps/web", dockerfilePath: null, dockerBuildTarget: null, inlineDockerfile: null, buildCommand: null, outputDir: null,
    nixpacksInstallCmd: null, nixpacksBuildCmd: null, nixpacksStartCmd: null, gitSubmodules: false, gitLfs: false,
  };
  const go = async (o: Parameters<typeof harness>[0]) => {
    const h = harness({ tasks: carry4(), ...o });
    return { h, r: await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" }) };
  };
  const OWN = { ...git, ownCommands: true as const, buildCommand: "npm run build:prod", startCommand: "npm run start:prod" };

  it("fills what the record lacks, keeps what it has, and touches nothing else", async () => {
    const { h, r } = await go({ record: { ...row, nixpacksStartCmd: "node by-hand.js" }, fleet: { apps: [app({ ...OWN, gitSubmodules: true })] } });
    expect(r).toMatchObject({ state: "carried", carried: 2 });
    expect(h.apps.setBuild).toHaveBeenCalledTimes(1);
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-1", { buildType: "NIXPACKS", baseDirectory: "apps/web", nixpacksInstallCmd: null, nixpacksBuildCmd: "npm run build:prod", nixpacksStartCmd: "node by-hand.js", gitSubmodules: true });
    for (const f of ["setLimits", "setHealthCheck", "setNetworkAliases", "setExtraPorts", "setBuildArgs", "setSource"] as const) expect(h.apps[f]).not.toHaveBeenCalled();
    expect(h.tasks[0].output).toContain("carried from Coolify: buildCommands, gitSubmodules");
    expect(h.tasks[0].result).toMatchObject({ carry: IMPORT_CARRY_VERSION });
  });

  it("the settings of a Dockerfile build are sent back as they are", async () => {
    const { h } = await go({ record: { ...row, buildType: "DOCKERFILE", dockerfilePath: "Dockerfile.prod", dockerBuildTarget: "prod" }, fleet: { apps: [app({ ...git, buildPack: "dockerfile", gitLfs: true })] } });
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-1", { buildType: "DOCKERFILE", baseDirectory: "apps/web", dockerfilePath: "Dockerfile.prod", dockerBuildTarget: "prod", inlineDockerfile: null, gitLfs: true });
  });

  it("nothing is written when the record has it all, or was given another build type since", async () => {
    for (const record of [{ ...row, nixpacksBuildCmd: "a", nixpacksStartCmd: "b" }, { ...row, buildType: "DOCKERFILE" }, { ...row, source: "IMAGE", buildType: null }]) {
      const { h, r } = await go({ record, fleet: { apps: [app(OWN)] } });
      expect(r.state).toBe("carried");
      expect(h.apps.setBuild).not.toHaveBeenCalled();
      expect(h.tasks[0].output).toBeNull();
    }
  });

  it("a Railpack app's commands join the build arguments it has; one set by hand stays", async () => {
    const { h } = await go({ record: { ...row, buildType: "RAILPACK" }, buildArgs: { A: "1", RAILPACK_START_CMD: "by hand" }, fleet: { apps: [app({ ...OWN, buildPack: "railpack" })] } });
    expect(h.apps.setBuildArgs).toHaveBeenCalledWith("user-1", "app-1", { A: "1", RAILPACK_START_CMD: "by hand", RAILPACK_BUILD_CMD: "npm run build:prod" });
    expect(h.apps.setBuild).not.toHaveBeenCalled();
  });

  it("a refused call leaves the app to be tried again: its next build would run without its commands", async () => {
    const h = harness({ tasks: carry4(), record: row, fleet: { apps: [app(OWN)] } });
    h.apps.setBuild.mockRejectedValueOnce(new Error("a deploy is running"));
    const r = await h.svc.backfillCarry("user-1", { opId: "op-1", sessionId: "s-1" });
    expect(r).toMatchObject({ state: "failed", failed: ["shop-web"] });
    expect(h.tasks[0].result).toMatchObject({ carry: 4 });
  });

  it("an app that was deleted since, here or on the source, holds nothing back", async () => {
    const here = await go({ record: null, fleet: { apps: [app({ ...OWN, gitSubmodules: true })] } });
    expect(here.r).toMatchObject({ state: "carried", carried: 2, failed: [] });
    expect(here.h.apps.setBuild).not.toHaveBeenCalled();
    await expect(here.h.svc.carryPending("op-1")).resolves.toBe(0);
    const there = await go({ record: row, fleet: { apps: [] } });
    expect(there.r).toMatchObject({ state: "carried", carried: 2, failed: [] });
    expect(there.h.tasks[0].output).toContain("not carried: build settings (the app is no longer on the source)");
    // still there, but its server could not be read: not gone, so it is tried again
    const unread = await go({ record: row, fleet: { apps: [app({ ...OWN, serverRef: undefined } as never)] } });
    expect(unread.r).toMatchObject({ state: "failed", failed: ["shop-web"] });
    expect(unread.h.tasks[0].result).toMatchObject({ carry: 4 });
    // one that may still lack its basic-auth gate is not waved through
    const tasks = carry4();
    tasks[0].result = { name: "shop-web" };
    expect((await go({ tasks, record: row, fleet: { apps: [] } })).r).toMatchObject({ state: "failed", failed: ["shop-web"] });
  });

  it("a compose app gets its submodules through its source settings", async () => {
    const { h } = await go({ record: { ...row, source: "COMPOSE", buildType: null }, fleet: { apps: [app({ ...git, kind: "compose", buildPack: "dockercompose", gitSubmodules: true } as never)] } });
    expect(h.apps.setSource).toHaveBeenCalledWith("user-1", "app-1", { gitSubmodules: true });
    expect(h.apps.setBuild).not.toHaveBeenCalled();
  });

  it("a gate made of labels: carried to a record without one, never over one, and an app whose gate is lost is held", async () => {
    const labels = (mw: string, more: Record<string, string> = {}) => ({ unmapped: [], labels: Object.entries({ "traefik.http.routers.r.rule": "x", "traefik.http.routers.r.middlewares": mw, ...more }).map(([key, value]) => ({ key, value })) });
    const ip = labels("o", { "traefik.http.middlewares.o.ipallowlist.sourcerange": "10.0.0.0/8" });
    const fleet = { apps: [app({ ...git, sourceExtras: { labels: true } })] };
    const open = { ...row, forwardAuth: null, ipAllowlist: [], basicAuthUsers: null };
    const set = await go({ record: open, fleet, extras: ip });
    expect(set.r.state).toBe("carried");
    expect(set.h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-1", { ipAllowlist: ["10.0.0.0/8"] });
    const has = await go({ record: { ...open, ipAllowlist: ["1.2.3.4"] }, fleet, extras: labels("authelia@docker") });
    expect(has.r.state).toBe("carried");
    expect(has.h.apps.setDomainOptions).not.toHaveBeenCalled();
    const lost = await go({ record: open, fleet, extras: labels("authelia@docker") });
    expect(lost.r).toMatchObject({ state: "blocked", blocked: [{ name: "shop-web", field: "accessControl" }] });
    expect(lost.h.apps.setDomainOptions).not.toHaveBeenCalled();
    expect(lost.h.tasks[0].result).toMatchObject({ carry: 4 });
    // with its password gate in place the list still comes along, and what is lost next to it is said
    const both = await go({ record: { ...open, basicAuthUsers: [{ user: "a", hash: "h" }] }, fleet: { apps: [app({ ...git, sourceExtras: { labels: true }, basicAuth: { users: ["a"] } })] }, extras: labels("o,authelia@docker", { "traefik.http.middlewares.o.ipallowlist.sourcerange": "10.0.0.0/8" }) });
    expect(both.h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-1", { ipAllowlist: ["10.0.0.0/8"] });
    expect(both.h.tasks[0].output).toContain("carried from Coolify: accessControl; not carried: accessControl");
    // Coolify has a password gate the record lacks: it does not stand in for the lost login
    const bare = await go({ record: open, fleet: { apps: [app({ ...git, sourceExtras: { labels: true }, basicAuth: { users: ["a"] } })] }, extras: labels("authelia@docker") });
    expect(bare.r.state).toBe("blocked");
    // labels that cannot be read can hold a gate: held as well, unless the record has one of its own
    const garbled = { unmapped: [{ field: "customLabels", reason: "x", reasonCode: "labels_unparsable" }] };
    expect((await go({ record: open, fleet, extras: garbled })).r).toMatchObject({ state: "blocked", blocked: [{ name: "shop-web", field: "accessControl" }] });
    expect((await go({ record: { ...open, ipAllowlist: ["1.2.3.4"] }, fleet, extras: garbled })).r.state).toBe("carried");
    const unknown = await go({ record: open, fleet, extras: labels("headers@file") });
    expect([unknown.r.state, unknown.h.tasks[0].output]).toEqual(["carried", "not carried: accessControl"]);
    const none = await go({ record: open, fleet, extras: labels("gzip", { "traefik.http.middlewares.gzip.compress": "true" }) });
    expect(none.r.state).toBe("carried");
    expect(none.h.apps.setDomainOptions).not.toHaveBeenCalled();
  });

  it("an older import gets them along with the rest", async () => {
    const tasks = carry4();
    tasks[0].result = { name: "shop-web", carry: 3 };
    const { h } = await go({ tasks, record: row, fleet: { apps: [app({ ...OWN, networkAliases: ["api.internal"] })] } });
    expect(h.apps.setNetworkAliases).toHaveBeenCalledWith("user-1", "app-1", [APP_UUID, "api.internal"]);
    expect(h.apps.setBuild).toHaveBeenCalledTimes(1);
  });
});
