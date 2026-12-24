import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { ImportExecutorService, IMPORT_CARRY_VERSION } from "./import-executor.service";
import { planImport } from "./import-planner";
import type { ForeignApp, ForeignFleet } from "./foreign-fleet";
import * as applyMap from "./apply-map";

// Let the async fan-out (void this.fanout(...)) drain against immediately-resolving mocks.
const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};

function fleet(): ForeignFleet {
  return {
    servers: [{ ref: "srv-a", name: "box", ip: "1.2.3.4" }],
    apps: [{ sourceRef: "app-1", name: "web", kind: "git", buildPack: "nixpacks", git: { url: "o/r", branch: "main" }, ports: [3000], serverRef: "srv-a", env: [], volumes: [], domains: [] }],
    databases: [{ sourceRef: "db-1", name: "orders", engine: "POSTGRES", version: "16", serverRef: "srv-a" }],
    services: [],
    volumes: [],
    sharedEnv: [],
    warnings: [],
  };
}

const DB_ITEMREF = "database:srv-a:db-1";

function harness(over: { session?: Record<string, unknown>; dbConfigFile?: (ref: string) => Promise<string | undefined>; dbCreds?: (ref: string) => { user?: string; password?: string; rootPassword?: string; database?: string } | undefined | Promise<unknown>; takenHostPorts?: number[]; priorImported?: Array<{ itemRef: string; resourceId: string; resourceType: string }>; liveDbIds?: string[]; liveAppIds?: string[]; sourceKind?: string; agentWs?: { sendCommand: jest.Mock }; gitSources?: Array<{ id: string }>; fleet?: ForeignFleet; carriedSource?: { id: string } | null; clusterId?: string | null; upsert?: jest.Mock; secrets?: (ref: string) => { values: Record<string, string>; unresolved: [] }; findOrCreateProject?: jest.Mock; basicAuthCreds?: (ref: string) => Promise<Array<{ user: string; password: string }> | undefined>; appExtras?: (ref: string) => Promise<unknown>; gitLinkRows?: jest.Mock } = {}) {
  let seq = 0;
  const created: Array<{ id: string; data: Record<string, unknown> }> = [];
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue({ id: "srv-tugra", teamId: "team-1", clusterId: over.clusterId ?? null }) },
    bulkOperation: {
      findFirst: jest.fn().mockResolvedValue(null), // assertNoInflight: nothing in progress
      create: jest.fn().mockResolvedValue({ id: "op-1" }),
      findUnique: jest.fn().mockResolvedValue({ cancelRequestedAt: null }), // worker cancel check
      update: jest.fn().mockResolvedValue({}),
    },
    bulkTask: {
      findMany: jest.fn().mockResolvedValue(over.priorImported ?? []), // alreadyImported
      create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
        const t = { id: `task-${seq++}`, ...data };
        created.push({ id: t.id, data });
        return Promise.resolve(t);
      }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }), // claim succeeds
    },
    application: { findMany: jest.fn().mockResolvedValue((over.liveAppIds ?? []).map((id) => ({ id }))), findUnique: jest.fn().mockResolvedValue({ ipAllowlist: [] }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    database: {
      findMany: jest.fn().mockResolvedValue((over.liveDbIds ?? []).map((id) => ({ id }))),
      findFirst: jest.fn().mockImplementation(async ({ where }: { where: { hostPort: number } }) => ((over.takenHostPorts ?? []).includes(where.hostPort) ? { id: "db-other" } : null)),
    },
    gitSource: { findMany: jest.fn().mockResolvedValue(over.gitSources ?? []), findFirst: jest.fn().mockResolvedValue(over.carriedSource === undefined ? { id: "gs-new" } : over.carriedSource) }, // İş 2: team GitSources for private-repo auto-link
  };
  const source = {
    ...(over.sourceKind ? { kind: over.sourceKind } : {}),
    discover: jest.fn().mockResolvedValue(over.fleet ?? fleet()),
    fetchSecrets: jest.fn().mockImplementation(async (ref: string) => (over.secrets ? over.secrets(ref) : { values: {}, unresolved: [] })),
    close: jest.fn().mockResolvedValue(undefined),
    ...(over.dbConfigFile ? { fetchDbConfigFile: jest.fn().mockImplementation(async (ref: string) => over.dbConfigFile!(ref)) } : {}),
    ...(over.dbCreds ? { fetchDbCredentials: jest.fn().mockImplementation(async (ref: string) => over.dbCreds!(ref)) } : {}),
    ...(over.basicAuthCreds ? { fetchBasicAuthCredentials: jest.fn().mockImplementation(async (ref: string) => over.basicAuthCreds!(ref)) } : {}),
    ...(over.appExtras ? { fetchAppExtras: jest.fn().mockImplementation(async (ref: string) => over.appExtras!(ref)) } : {}),
  };
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const importer = { openSession: jest.fn().mockResolvedValue({ source, session: { id: "sess-1", teamId: "team-1", ...(over.session ?? {}) } }) };
  const apps = { create: jest.fn().mockResolvedValue({ id: "app-new", name: "web" }), setVolumes: jest.fn().mockResolvedValue(undefined), setBuildArgs: jest.fn(async () => undefined), setBuild: jest.fn().mockResolvedValue(undefined), setSource: jest.fn().mockResolvedValue({ warnings: [] }), setWatchPaths: jest.fn().mockResolvedValue(undefined), setAutoDeploy: jest.fn().mockResolvedValue(undefined), setLimits: jest.fn().mockResolvedValue(undefined), setContainerCommand: jest.fn().mockResolvedValue(undefined), setClusterConfig: jest.fn().mockResolvedValue(undefined), setExtraDomains: jest.fn().mockResolvedValue(undefined), setDomainOptions: jest.fn().mockResolvedValue(undefined), setContainerPort: jest.fn().mockResolvedValue(undefined), setExtraPorts: jest.fn().mockResolvedValue(undefined), setServiceDomains: jest.fn().mockResolvedValue(undefined), setRedirects: jest.fn().mockResolvedValue(undefined), setBasicAuth: jest.fn().mockResolvedValue(undefined), setCustomLabels: jest.fn().mockResolvedValue(undefined), setHealthCheck: jest.fn().mockResolvedValue(undefined), setRestartPolicy: jest.fn().mockResolvedValue(undefined), setDockerOptions: jest.fn().mockResolvedValue(undefined), setDeployHooks: jest.fn().mockResolvedValue(undefined) };
  const gitSources = { upsertForImport: over.upsert ?? jest.fn().mockResolvedValue("gs-new") };
  // Visibility resolver: tests that exercise linking inject rows; default = nothing resolved (apps are created unlinked).
  const gitLinks = { resolve: over.gitLinkRows ?? jest.fn().mockResolvedValue(new Map()) };
  // Tree find-or-create: in-memory + idempotent (same name → same ids), like the real ProjectsService.findOrCreateForImport.
  const treeIds = new Map<string, string>();
  const projects = {
    findOrCreateForImport: over.findOrCreateProject ?? jest.fn().mockImplementation(async (_u: string, _t: string, spec: { name: string; environments: Array<{ name: string }> }) => {
      const first = !treeIds.has(`p:${spec.name}`);
      const idOf = (k: string) => { if (!treeIds.has(k)) treeIds.set(k, `id-${treeIds.size}`); return treeIds.get(k)!; };
      const environments: Record<string, string> = {};
      const createdEnvironments: string[] = [];
      for (const e of spec.environments) { if (!treeIds.has(`e:${spec.name}:${e.name}`)) createdEnvironments.push(e.name); environments[e.name] = idOf(`e:${spec.name}:${e.name}`); }
      return { projectId: idOf(`p:${spec.name}`), created: first, environments, createdEnvironments };
    }),
  };
  const dbs = { create: jest.fn().mockResolvedValue({ id: "db-new", name: "orders" }), createForImport: jest.fn().mockResolvedValue({ id: "db-new", name: "orders" }), setLimits: jest.fn().mockResolvedValue(undefined), setNetworkAliases: jest.fn().mockResolvedValue(undefined), setConfigFile: jest.fn().mockResolvedValue({ restartRequired: false }) };
  const migrationTokens = { issue: jest.fn(), reissue: jest.fn(), revoke: jest.fn().mockResolvedValue(false), validate: jest.fn() };
  const svc = new ImportExecutorService(
    prisma as never,
    {} as never, // migrator (unused in coolify path)
    access as never,
    audit as never,
    importer as never,
    apps as never,
    dbs as never,
    migrationTokens as never,
    {} as never, // crypto (unused on this path)
    gitSources as never,
    projects as never,
    gitLinks as never,
    undefined,
    undefined,
    over.agentWs as never,
  );
  return { svc, prisma, audit, source: source as typeof source & { fetchDbCredentials?: jest.Mock; fetchDbConfigFile?: jest.Mock; fetchBasicAuthCredentials?: jest.Mock; fetchAppExtras?: jest.Mock }, apps, dbs, created, gitSources, projects, gitLinks };
}

function input(f: ForeignFleet = fleet()) {
  const planHash = planImport(f, { sourceKind: "coolify" }).planHash;
  return { sourceKind: "coolify" as const, sessionId: "sess-1", targetServerId: "srv-tugra", planHash };
}

describe("ImportExecutorService.applyRemote — database provisioning (S1)", () => {
  it("provisions an empty Tugra database for a coolify DB item and records the sourceRef→resourceId mapping", async () => {
    const { svc, dbs, apps, prisma, source } = harness();
    const res = await svc.apply("user-1", input());
    expect(res.opId).toBe("op-1");
    await flush();

    // The database is created (deploy:false path) with the source engine/version on the TARGET server.
    expect(dbs.create).toHaveBeenCalledTimes(1);
    expect(dbs.create).toHaveBeenCalledWith("user-1", expect.objectContaining({ name: "orders", serverId: "srv-tugra", engine: "POSTGRES", version: "16" }));
    // And the mapping row is persisted so the migrator can later restore INTO it.
    expect(prisma.bulkTask.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DONE", resourceType: "database", resourceId: "db-new" }) }));
    // The app is still copied in the same run.
    expect(apps.create).toHaveBeenCalledTimes(1);
    expect(prisma.bulkTask.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DONE", resourceType: "application", resourceId: "app-new" }) }));
    expect(source.close).toHaveBeenCalled();
  });

  it("is idempotent: a DB already provisioned by a prior run (still live) is SKIPPED, not duplicated", async () => {
    const { svc, dbs, created } = harness({
      priorImported: [{ itemRef: DB_ITEMREF, resourceId: "db-existing", resourceType: "database" }],
      liveDbIds: ["db-existing"],
    });
    await svc.apply("user-1", input());
    await flush();

    expect(dbs.create).not.toHaveBeenCalled();
    const dbTask = created.find((c) => c.data.itemRef === DB_ITEMREF)!;
    expect(dbTask.data.status).toBe("SKIPPED");
    expect(String(dbTask.data.output)).toMatch(/already imported/);
  });

  it("still provisions when the prior-run DB was deleted since (stale mapping does not block re-provision)", async () => {
    const { svc, dbs } = harness({
      priorImported: [{ itemRef: DB_ITEMREF, resourceId: "db-existing", resourceType: "database" }],
      liveDbIds: [], // the earlier DB no longer exists
    });
    await svc.apply("user-1", input());
    await flush();
    expect(dbs.create).toHaveBeenCalledTimes(1);
  });
});

describe("ImportExecutorService.applyRemote: the team mapping and the plan hash", () => {
  const teamed = (): ForeignFleet => {
    const f = fleet();
    return { ...f, servers: [{ ...f.servers[0], team: { ref: "7", name: "Acme" } }] };
  };

  it("a stale plan hash is a 409 with the stable code the wizard reads the source again on", async () => {
    const { svc } = harness();
    await expect(svc.apply("user-1", { ...input(), planHash: "stale" })).rejects.toMatchObject({ response: { code: "plan_changed" } });
    await expect(svc.apply("user-1", { ...input(), planHash: "stale" })).rejects.toBeInstanceOf(ConflictException);
  });

  it("refuses to create anything of a Coolify team the owner left out, whatever the screen offered", async () => {
    const f = teamed();
    const { svc, apps, dbs, prisma } = harness({ fleet: f, session: { teamMap: { "7": null } } });
    await expect(svc.apply("user-1", input(f))).rejects.toMatchObject({ response: { code: "import.team_left_out" } });
    expect(apps.create).not.toHaveBeenCalled();
    expect(dbs.create).not.toHaveBeenCalled();
    expect(prisma.bulkOperation.create).not.toHaveBeenCalled();
  });

  it("refuses a target server outside the Tugra team the Coolify team was mapped to", async () => {
    const f = teamed();
    const { svc, apps } = harness({ fleet: f, session: { teamMap: { "7": "team-other" } } });
    await expect(svc.apply("user-1", input(f))).rejects.toMatchObject({ response: { code: "import.team_mismatch" } });
    expect(apps.create).not.toHaveBeenCalled();
  });

  it("applies when the target server sits in the mapped team", async () => {
    const f = teamed();
    const { svc, apps } = harness({ fleet: f, session: { teamMap: { "7": "team-1" } } });
    await expect(svc.apply("user-1", input(f))).resolves.toMatchObject({ opId: "op-1" });
    await flush();
    expect(apps.create).toHaveBeenCalledTimes(1);
  });
});

function rollbackHarness(opts: { dbStatus?: string; restores?: number; backups?: number } = {}) {
  const dbTask = { id: "t-db", itemRef: DB_ITEMREF, kind: "database", status: "DONE", resourceType: "database", resourceId: "db-1", result: { name: "orders" }, output: null, startedAt: new Date(), finishedAt: new Date(), compensation: null };
  const op = { id: "op-1", kind: "import", actorId: "user-1", planId: "h", meta: { sourceKind: "coolify", serverId: "srv-tugra" }, cancelRequestedAt: null, createdAt: new Date(), tasks: [dbTask] };
  const prisma = {
    bulkTask: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), update: jest.fn().mockResolvedValue({}) },
    bulkOperation: { findUnique: jest.fn().mockResolvedValue(op), update: jest.fn().mockResolvedValue({}) },
    server: { findUnique: jest.fn().mockResolvedValue({ id: "srv-tugra", teamId: "team-1" }) },
    database: { findUnique: jest.fn().mockResolvedValue({ id: "db-1", status: opts.dbStatus ?? "NEW" }) },
    restore: { count: jest.fn().mockResolvedValue(opts.restores ?? 0) },
    backup: { count: jest.fn().mockResolvedValue(opts.backups ?? 0) },
  };
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const dbs = { remove: jest.fn().mockResolvedValue(undefined), create: jest.fn() };
  const migrationTokens = { revoke: jest.fn().mockResolvedValue(false) };
  const svc = new ImportExecutorService(prisma as never, {} as never, access as never, audit as never, {} as never, {} as never, dbs as never, migrationTokens as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, prisma, dbs, migrationTokens };
}

describe("ImportExecutorService.applyRemote — app volume declare (Portability-V1)", () => {
  // Single-app, no-DB coolify fleet whose app carries `volumes`; run apply and return the app's DONE payload.
  async function applyWithVolumes(
    volumes: unknown[],
    over: Parameters<typeof harness>[0] = {},
    appOver: Record<string, unknown> = {},
  ) {
    const h = harness(over);
    const base = fleet();
    const f = { ...base, databases: [], apps: [{ ...base.apps[0], volumes, ...appOver }] } as unknown as ForeignFleet;
    h.source.discover.mockResolvedValue(f);
    const planHash = planImport(f, { sourceKind: "coolify" }).planHash;
    await h.svc.apply("user-1", { sourceKind: "coolify" as const, sessionId: "sess-1", targetServerId: "srv-tugra", planHash });
    await flush();
    const appDone = h.prisma.bulkTask.update.mock.calls
      .map((c: unknown[]) => c[0] as { data: Record<string, unknown> })
      .find((a) => a.data.resourceType === "application");
    return { ...h, appDone, result: appDone?.data.result as Record<string, unknown> | undefined };
  }

  it("declares the app's named + bind volumes as empty named volumes after create (sorted, source paths/names dropped)", async () => {
    const { apps, result } = await applyWithVolumes([
      { name: "7f3e_X", mountPath: "/data", type: "named" },
      { hostPath: "/srv/media", mountPath: "/media", type: "bind" },
    ]);
    expect(apps.setVolumes).toHaveBeenCalledTimes(1);
    expect(apps.setVolumes).toHaveBeenCalledWith("user-1", "app-new", [
      { name: "data", path: "/data" },
      { name: "media", path: "/media" },
    ]);
    expect(result?.volumes).toMatchObject({ declared: 2, skipped: 0 });
  });

  it("leaves a volume-less app's result byte-identical and never calls setVolumes", async () => {
    const { apps, result } = await applyWithVolumes([]);
    expect(apps.setVolumes).not.toHaveBeenCalled();
    expect(result).toEqual({ name: "web", appId: "app-new", carry: IMPORT_CARRY_VERSION, unresolvedEnv: 0 });
  });

  it("never reflects a bind's source host path onto the target, and never uses host mounts", async () => {
    const { apps } = await applyWithVolumes([{ hostPath: "/var/run/docker.sock", mountPath: "/sock", type: "bind" }]);
    expect(apps.setVolumes).toHaveBeenCalledWith("user-1", "app-new", [{ name: "sock", path: "/sock" }]);
    expect(JSON.stringify(apps.setVolumes.mock.calls)).not.toContain("docker.sock");
    expect((apps as Record<string, unknown>).setHostMounts).toBeUndefined(); // this slice never calls setHostMounts
  });

  it("keeps the task DONE (not FAILED) and records the error if declaring volumes throws — no duplicate app on retry", async () => {
    const h = harness();
    h.apps.setVolumes.mockRejectedValueOnce(new Error("cluster has no swarm manager to pin this stateful app to"));
    const base = fleet();
    const f = { ...base, databases: [], apps: [{ ...base.apps[0], volumes: [{ mountPath: "/data", type: "named" }] }] } as unknown as ForeignFleet;
    h.source.discover.mockResolvedValue(f);
    const planHash = planImport(f, { sourceKind: "coolify" }).planHash;
    await h.svc.apply("user-1", { sourceKind: "coolify" as const, sessionId: "sess-1", targetServerId: "srv-tugra", planHash });
    await flush();
    expect(h.apps.create).toHaveBeenCalledTimes(1); // app created exactly once (no orphan/duplicate)
    const appDone = h.prisma.bulkTask.update.mock.calls
      .map((c: unknown[]) => c[0] as { data: Record<string, unknown> })
      .find((a) => a.data.resourceType === "application");
    expect(appDone?.data.status).toBe("DONE");
    expect(appDone?.data.resourceId).toBe("app-new");
    expect((appDone?.data.result as Record<string, unknown>).volumes).toMatchObject({ declared: 0, error: expect.stringMatching(/swarm/) });
    expect(appDone?.data.output).toMatch(/declare FAILED/); // the failure is surfaced on the task, not silently DONE
  });

  it("does not declare volumes for a compose-source app (they live in its compose file)", async () => {
    const { apps, result } = await applyWithVolumes(
      [{ mountPath: "/data", type: "named" }],
      {},
      { kind: "compose", buildPack: "dockercompose", composeFile: "services: {}", git: undefined },
    );
    expect(apps.setVolumes).not.toHaveBeenCalled();
    expect(result?.volumes).toMatchObject({ declared: 0, skipped: 1 });
  });

  it("records skipped file mounts and does not call setVolumes when nothing is declarable", async () => {
    const { apps, result } = await applyWithVolumes([{ mountPath: "/etc/app.conf", type: "file" }]);
    expect(apps.setVolumes).not.toHaveBeenCalled();
    expect(result?.volumes).toMatchObject({ declared: 0, skipped: 1 });
  });

  it("is idempotent: an app already imported (still live) is SKIPPED and setVolumes is not re-invoked", async () => {
    const h = harness({ priorImported: [{ itemRef: "app:srv-a:app-1", resourceId: "app-existing", resourceType: "application" }], liveAppIds: ["app-existing"] });
    const base = fleet();
    const f = { ...base, databases: [], apps: [{ ...base.apps[0], volumes: [{ mountPath: "/data", type: "named" }] }] } as unknown as ForeignFleet;
    h.source.discover.mockResolvedValue(f);
    const planHash = planImport(f, { sourceKind: "coolify" }).planHash;
    await h.svc.apply("user-1", { sourceKind: "coolify" as const, sessionId: "sess-1", targetServerId: "srv-tugra", planHash });
    await flush();
    expect(h.apps.create).not.toHaveBeenCalled();
    expect(h.apps.setVolumes).not.toHaveBeenCalled();
  });
});

describe("ImportExecutorService.rollback — database teardown guard (S1)", () => {
  it("tears down a still-EMPTY provisioned database (status NEW, no restores/backups) and revokes the migration token", async () => {
    const { svc, dbs, prisma, migrationTokens } = rollbackHarness();
    await svc.rollback("user-1", "op-1");
    expect(dbs.remove).toHaveBeenCalledWith("user-1", "db-1");
    expect(prisma.bulkTask.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "ROLLED_BACK" }) }));
    expect(migrationTokens.revoke).toHaveBeenCalledWith("op-1", "user-1"); // revoked under the acting user (visible in their audit log)
    // Persistent terminal marker so a token can never be minted/validated for a rolled-back op (even if revoke was missed).
    expect(prisma.bulkOperation.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ meta: expect.objectContaining({ rolledBackAt: expect.any(String) }) }) }));
  });

  it("NEVER tears down a database that has been started since import (status != NEW)", async () => {
    const { svc, dbs, prisma } = rollbackHarness({ dbStatus: "RUNNING" });
    await svc.rollback("user-1", "op-1");
    expect(dbs.remove).not.toHaveBeenCalled();
    expect(prisma.bulkTask.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ output: expect.stringMatching(/remove it manually/) }) }));
  });

  it("NEVER tears down a database that has data restored into it (restore history present)", async () => {
    const { svc, dbs } = rollbackHarness({ dbStatus: "NEW", restores: 1 });
    await svc.rollback("user-1", "op-1");
    expect(dbs.remove).not.toHaveBeenCalled();
  });
});

// S0 generalized the source-kind gate from `=== "coolify"` to a COPY_MODE_KINDS set. This pins the destructive
// branch: a copy-mode (remote) import created a FRESH app → remove it; a local-docker import adopted a live
// container in place → un-adopt it (rename back). A second remote source (dokploy) must take the remove branch,
// not the unadopt branch — the bug this refactor prevents.
function appRollbackHarness(sourceKind: string, compensation: unknown) {
  const appTask = { id: "t-app", itemRef: "app:srv-a:app-1", kind: "app", status: "DONE", resourceType: "application", resourceId: "app-1", result: { name: "web" }, output: null, startedAt: new Date(), finishedAt: new Date(), compensation };
  const op = { id: "op-1", kind: "import", actorId: "user-1", planId: "h", meta: { sourceKind, serverId: "srv-tugra" }, cancelRequestedAt: null, createdAt: new Date(), tasks: [appTask] };
  const prisma = {
    bulkTask: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), update: jest.fn().mockResolvedValue({}) },
    bulkOperation: { findUnique: jest.fn().mockResolvedValue(op), update: jest.fn().mockResolvedValue({}) },
    server: { findUnique: jest.fn().mockResolvedValue({ id: "srv-tugra", teamId: "team-1" }) },
    application: { findUnique: jest.fn().mockResolvedValue({ id: "app-1" }) },
    deployment: { count: jest.fn().mockResolvedValue(0) }, // not (re)deployed since import
  };
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const migrator = { unadopt: jest.fn().mockResolvedValue(undefined) };
  const apps = { remove: jest.fn().mockResolvedValue(undefined) };
  const migrationTokens = { revoke: jest.fn().mockResolvedValue(false) };
  const svc = new ImportExecutorService(prisma as never, migrator as never, access as never, audit as never, {} as never, apps as never, {} as never, migrationTokens as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, apps, migrator, prisma };
}

describe("ImportExecutorService.rollback — copy-mode vs adopt-in-place teardown (S0 source generalization)", () => {
  it("a copy-mode (coolify) app is fully removed via apps.remove, never un-adopted", async () => {
    const { svc, apps, migrator, prisma } = appRollbackHarness("coolify", null);
    await svc.rollback("user-1", "op-1");
    expect(apps.remove).toHaveBeenCalledWith("user-1", "app-1");
    expect(migrator.unadopt).not.toHaveBeenCalled();
    expect(prisma.bulkTask.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "ROLLED_BACK" }) }));
  });

  it("a local-docker (adopt-in-place) app is un-adopted via the migrator, never removed", async () => {
    const { svc, apps, migrator } = appRollbackHarness("local-docker", { originalName: "web-orig" });
    await svc.rollback("user-1", "op-1");
    expect(migrator.unadopt).toHaveBeenCalledWith("user-1", "srv-tugra", "app-1", "web-orig");
    expect(apps.remove).not.toHaveBeenCalled();
  });
});

describe("ImportExecutorService.resolveGitSourceId — repo-visibility link policy (D7)", () => {
  const ghApp = { sourceRef: "a", name: "web", kind: "git", buildPack: "nixpacks", git: { url: "https://github.com/o/r.git", provider: "github" } };
  const row = (over: Record<string, unknown> = {}) => ({ itemRef: "app:srv-a:a", name: "web", repo: { host: "github.com", owner: "o", name: "r" }, status: "linked", sourceId: "gs-1", sourceName: "My App", reason: "r", ...over });
  // resolveGitSourceId is private — call it directly for a focused unit test of the link policy.
  const resolve = (svc: ImportExecutorService, app: unknown, link?: unknown): Promise<string | undefined> =>
    (svc as unknown as { resolveGitSourceId(s: string, a: unknown, m: Map<string, string>, l?: unknown): Promise<string | undefined> }).resolveGitSourceId("srv-tugra", app, new Map(), link);

  it("links to the source the resolver PROVED can see the repo", async () => {
    const { svc } = harness();
    await expect(resolve(svc, ghApp, row())).resolves.toBe("gs-1");
  });

  it("every non-linked status leaves the app unlinked, with no GitSource table lookup at all", async () => {
    const { svc, prisma } = harness({ gitSources: [{ id: "gs-only" }] });
    for (const status of ["public_ok", "needs_source", "ambiguous", "ssh_deploy_key", "unsupported_host", "unknown"]) {
      await expect(resolve(svc, ghApp, row({ status, sourceId: undefined }))).resolves.toBeUndefined();
    }
    expect(prisma.gitSource.findMany).not.toHaveBeenCalled();
  });

  it("NEVER falls back to the old exactly-one-installed heuristic: no resolver row => unlinked even with a single installed source (unrelated-App regression)", async () => {
    const { svc, prisma } = harness({ gitSources: [{ id: "gs-only" }] });
    await expect(resolve(svc, ghApp, undefined)).resolves.toBeUndefined();
    await expect(resolve(svc, ghApp, row({ status: "needs_source", sourceId: undefined }))).resolves.toBeUndefined();
    expect(prisma.gitSource.findMany).not.toHaveBeenCalled();
  });

  it("end-to-end: a linked resolver row passes the gitSourceId into apps.create, for an https repo that is NOT a bare owner/repo (provider unset)", async () => {
    const base = fleet();
    const f = { ...base, databases: [], apps: [{ ...base.apps[0], git: { url: "https://github.com/o/r.git" } }] };
    const rows = new Map([["app-1", row({ itemRef: "app:srv-a:app-1" })]]);
    const { svc, apps, gitLinks, writes } = (() => {
      const h = harness({ fleet: f, gitLinkRows: jest.fn().mockResolvedValue(rows) });
      return { ...h, writes: h.prisma.bulkTask.update.mock.calls };
    })();
    await svc.apply("user-1", input(f));
    await flush();
    expect(gitLinks.resolve).toHaveBeenCalledWith("team-1", f.apps);
    expect(apps.create).toHaveBeenCalledWith("user-1", expect.objectContaining({ gitSourceId: "gs-1" }));
    const done = writes.map((c) => c[0].data).find((d: { status?: string }) => d.status === "DONE");
    expect(done.result.git).toEqual({ status: "linked", sourceName: "My App" });
    expect(done.output).toBe('git: linked to "My App"');
  });

  it("R36: a git app's builds are pinned to the commit the source runs, recorded for release after the move; Coolify's own pin is kept for good", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    for (const [git, release] of [[{ url: "https://github.com/o/r.git", runningCommit: sha }, true], [{ url: "https://github.com/o/r.git", commit: sha }, false]] as const) {
      const base = fleet();
      const f = { ...base, databases: [], apps: [{ ...base.apps[0], git }] };
      const h = harness({ fleet: f });
      await h.svc.apply("user-1", input(f));
      await flush();
      expect(h.prisma.application.updateMany).toHaveBeenCalledWith({ where: { id: "app-new", source: { in: ["GIT", "COMPOSE"] }, gitUrl: { not: null } }, data: { gitCommit: sha } });
      const done = h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: { resourceType?: string }) => d.resourceType === "application");
      expect(done.result.commitPin).toEqual({ commit: sha, release });
      expect(done.output).toContain("0123456789ab");
    }
    // no commit known: nothing pinned, nothing recorded
    const h = harness();
    await h.svc.apply("user-1", input());
    await flush();
    expect(h.prisma.application.updateMany).not.toHaveBeenCalled();
  });

  it("end-to-end: an app the resolver could not link stays unlinked and the task says so loudly", async () => {
    const rows = new Map([["app-1", row({ itemRef: "app:srv-a:app-1", status: "needs_source", sourceId: undefined, sourceName: undefined })]]);
    const h = harness({ gitLinkRows: jest.fn().mockResolvedValue(rows) });
    await h.svc.apply("user-1", input());
    await flush();
    expect(h.apps.create.mock.calls[0][1].gitSourceId).toBeUndefined();
    const done = h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: { status?: string; resourceType?: string }) => d.resourceType === "application");
    expect(done.output).toBe("git: NOT LINKED (needs_source) - a private repo will fail its first clone; connect a GitHub source then use Re-check");
    expect(done.result.git).toEqual({ status: "needs_source" });
  });

  it("end-to-end: an ordinary import with no resolver rows never sends a gitSourceId and records no git outcome", async () => {
    const { svc, apps, prisma } = harness({ gitSources: [{ id: "gs-1" }] });
    await svc.apply("user-1", input());
    await flush();
    expect(apps.create).toHaveBeenCalledTimes(1);
    expect(apps.create.mock.calls[0][1].gitSourceId).toBeUndefined();
    const done = prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: { resourceType?: string }) => d.resourceType === "application");
    expect(done.result).not.toHaveProperty("git");
  });

  it("a resolver FAILURE degrades to unlinked apps plus a fixed op warning; the import still proceeds", async () => {
    const h = harness({ gitLinkRows: jest.fn().mockRejectedValue(new Error("boom: secret-ish")) });
    await h.svc.apply("user-1", input());
    await flush();
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    const meta = h.prisma.bulkOperation.create.mock.calls[0][0].data.meta;
    expect(meta.warnings).toEqual([expect.stringContaining("repository visibility could not be checked")]);
    expect(JSON.stringify(meta)).not.toContain("secret-ish");
  });

  it("rewriteUrl creates the app from the https twin WITHOUT mutating the shared fleet object", async () => {
    const base = fleet();
    const f = { ...base, databases: [], apps: [{ ...base.apps[0], git: { url: "git@github.com:o/r.git" } }] };
    const rows = new Map([["app-1", row({ itemRef: "app:srv-a:app-1", rewriteUrl: "https://github.com/o/r.git" })]]);
    const h = harness({ fleet: f, gitLinkRows: jest.fn().mockResolvedValue(rows) });
    const before = JSON.stringify(f);
    await h.svc.apply("user-1", input(f));
    await flush();
    expect(h.apps.create).toHaveBeenCalledWith("user-1", expect.objectContaining({ gitUrl: "https://github.com/o/r.git", gitSourceId: "gs-1" }));
    expect(JSON.stringify(f)).toBe(before);
    const done = h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: { resourceType?: string }) => d.resourceType === "application");
    expect(done.result.git).toEqual({ status: "linked", sourceName: "My App", rewritten: true });
    expect(done.output).toBe('git: linked to "My App" (ssh URL converted to https)');
  });

  it("an ssh deploy-key app reports the app's PUBLIC key only (never the private key)", async () => {
    const base = fleet();
    const f = { ...base, databases: [], apps: [{ ...base.apps[0], git: { url: "git@gitlab.example.com:o/r.git" } }] };
    const rows = new Map([["app-1", row({ itemRef: "app:srv-a:app-1", status: "ssh_deploy_key", sourceId: undefined, sourceName: undefined })]]);
    const h = harness({ fleet: f, gitLinkRows: jest.fn().mockResolvedValue(rows) });
    (h.prisma.application as unknown as { findUnique: jest.Mock }).findUnique = jest.fn().mockResolvedValue({ gitSshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPUBLICKEY tugra" });
    await h.svc.apply("user-1", input(f));
    await flush();
    expect((h.prisma.application as unknown as { findUnique: jest.Mock }).findUnique).toHaveBeenCalledWith({ where: { id: "app-new" }, select: { gitSshPublicKey: true } });
    const done = h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: { resourceType?: string }) => d.resourceType === "application");
    expect(done.result.git).toEqual({ status: "ssh_deploy_key", deployKeyPublic: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPUBLICKEY tugra" });
    expect(done.output).toContain("SSH deploy key generated - add this PUBLIC key to the repo: ssh-ed25519 AAAAC3");
  });
});


// ── L2-APPLY: GitHub-App carry + link, and post-create setters ─────────────────────────────────────────────
const PRIV = "-----BEGIN RSA PRIVATE KEY-----\nSECRET-PRIVATE-KEY-BODY\n-----END RSA PRIVATE KEY-----";
const CLIENT_SECRET = "SECRET-CLIENT-SECRET";
const WEBHOOK_SECRET = "SECRET-WEBHOOK-SECRET";
const providerSecrets = (ref: string): { values: Record<string, string>; unresolved: [] } =>
  ref === "gitProvider:gh-1"
    ? { values: { privateKey: PRIV, clientSecret: CLIENT_SECRET, webhookSecret: WEBHOOK_SECRET, clientId: "Iv1.abc" }, unresolved: [] }
    : { values: {}, unresolved: [] };

function ghFleet(appOver: Record<string, unknown> = {}, providers?: ForeignFleet["gitProviders"]): ForeignFleet {
  const base = fleet();
  return {
    ...base,
    databases: [],
    gitProviders: providers ?? [{ ref: "gh-1", kind: "github", appId: "4242", appSlug: "my-app", installationId: "777", htmlUrl: "https://github.com/apps/my-app", appName: "My App" }],
    apps: [{ ...base.apps[0], git: { url: "https://github.com/o/r.git", branch: "main", provider: "github" }, gitProviderRef: "gh-1", ...appOver }],
  };
}
const run = async (h: ReturnType<typeof harness>, f: ForeignFleet, opts: { inPlace?: boolean } = {}) => {
  await h.svc.apply("user-1", input(f), opts);
  await flush();
};

describe("ImportExecutorService — GitHub App carry + link (L2-APPLY)", () => {
  it("upserts the provider into a GitSource on the TARGET team and links the app by gitProviderRef", async () => {
    const f = ghFleet();
    const h = harness({ fleet: f, secrets: providerSecrets, gitSources: [{ id: "x1" }, { id: "x2" }] }); // 2 team sources → exactly-one heuristic would NOT link
    await run(h, f);
    expect(h.source.fetchSecrets).toHaveBeenCalledWith("gitProvider:gh-1");
    expect(h.gitSources.upsertForImport).toHaveBeenCalledTimes(1);
    expect(h.gitSources.upsertForImport).toHaveBeenCalledWith("user-1", "team-1", expect.objectContaining({ appId: "4242", appSlug: "my-app", installationId: "777", privateKey: PRIV, name: "My App" }));
    // verified on the target team + installed before linking
    expect(h.prisma.gitSource.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "gs-new", OR: [{ teamId: "team-1" }, { sharedAllTeams: true }] }) }));
    expect(h.apps.create).toHaveBeenCalledWith("user-1", expect.objectContaining({ gitSourceId: "gs-new" }));
  });

  it("a git-sourced COMPOSE with a gitProviderRef links to the carried GitSource and wires gitUrl + composePath (no composeFile/baseDirectory)", async () => {
    const f = ghFleet({ kind: "compose", buildPack: "dockercompose", git: { url: "https://github.com/o/r.git", branch: "main", composePath: "docker-compose.prod.yml", provider: "github" } });
    const h = harness({ fleet: f, secrets: providerSecrets, gitSources: [{ id: "x1" }, { id: "x2" }] });
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    const input = h.apps.create.mock.calls[0][1];
    expect(input).toMatchObject({ source: "COMPOSE", gitUrl: "https://github.com/o/r.git", composePath: "docker-compose.prod.yml", gitSourceId: "gs-new" });
    expect(input.composeFile).toBeUndefined();
    expect(input.baseDirectory).toBeUndefined();
  });

  it("no gitProviderRef: the exactly-one-installed heuristic is GONE (a lone installed source is not linked unless visibility is proven)", async () => {
    const f = ghFleet({ gitProviderRef: undefined }, []);
    const h = harness({ fleet: f, gitSources: [{ id: "gs-only" }] });
    await run(h, f);
    expect(h.gitSources.upsertForImport).not.toHaveBeenCalled();
    expect(h.apps.create.mock.calls[0][1].gitSourceId).toBeUndefined();
  });

  it("stays UNLINKED when a ref'd app's carried GitSource is not on the target team / not installed (never links to an unrelated App)", async () => {
    const f = ghFleet();
    const h = harness({ fleet: f, secrets: providerSecrets, carriedSource: null, gitSources: [{ id: "gs-only" }] });
    await run(h, f);
    // the app cloned through a SPECIFIC App we could not verify installed → unlinked, NOT linked to gs-only
    expect(h.apps.create.mock.calls[0][1].gitSourceId).toBeUndefined();
  });

  it("degrades gracefully when the source yields no private key: provider skipped, warning on the op, app still imported unlinked", async () => {
    const f = ghFleet();
    const h = harness({ fleet: f }); // fetchSecrets → {} (no privateKey)
    await run(h, f);
    expect(h.gitSources.upsertForImport).not.toHaveBeenCalled();
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    expect(h.apps.create.mock.calls[0][1].gitSourceId).toBeUndefined();
    const meta = h.prisma.bulkOperation.create.mock.calls[0][0].data.meta;
    expect(meta.warnings).toEqual([expect.stringMatching(/gh-1.*no private key/)]);
    expect(h.prisma.bulkTask.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DONE", resourceType: "application" }) }));
  });

  it("degrades gracefully when the upsert throws (never aborts the import, never echoes the error)", async () => {
    const f = ghFleet();
    const upsert = jest.fn().mockRejectedValue(new Error(`boom ${PRIV}`));
    const h = harness({ fleet: f, secrets: providerSecrets, upsert, gitSources: [] });
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    const meta = h.prisma.bulkOperation.create.mock.calls[0][0].data.meta;
    expect(JSON.stringify(meta.warnings)).not.toContain("SECRET");
    expect(meta.warnings).toEqual([expect.stringMatching(/could not be carried/)]);
  });

  it("is idempotent: a retry upserts again with the same (team, appId) input and the app-duplicate guard still holds", async () => {
    const f = ghFleet();
    const h1 = harness({ fleet: f, secrets: providerSecrets });
    await run(h1, f);
    // second apply: the app was already imported by a prior (live) op → SKIPPED, no duplicate; the provider upsert is idempotent by key
    const h2 = harness({ fleet: f, secrets: providerSecrets, priorImported: [{ itemRef: "app:srv-a:app-1", resourceId: "app-old", resourceType: "application" }], liveAppIds: ["app-old"] });
    await run(h2, f);
    expect(h2.apps.create).not.toHaveBeenCalled();
    expect(h2.gitSources.upsertForImport.mock.calls[0]).toEqual(h1.gitSources.upsertForImport.mock.calls[0]);
  });

  it("SECRET LEAK: privateKey/clientSecret/webhookSecret never appear in any BulkTask write, the op meta/plan, audit, or logger", async () => {
    const f = ghFleet();
    const h = harness({ fleet: f, secrets: providerSecrets });
    const logger = (h.svc as unknown as { logger: Record<string, (...a: unknown[]) => void> }).logger;
    const logSpies = (["log", "warn", "error", "debug", "verbose"] as const).map((m) => jest.spyOn(logger, m as never) as unknown as jest.SpyInstance);
    logSpies.forEach((sp) => sp.mockImplementation(() => undefined));
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    const everything = JSON.stringify({
      taskCreates: h.prisma.bulkTask.create.mock.calls,
      taskUpdates: h.prisma.bulkTask.update.mock.calls,
      opCreate: h.prisma.bulkOperation.create.mock.calls,
      opUpdate: h.prisma.bulkOperation.update.mock.calls,
      logs: logSpies.map((s) => s.mock.calls),
      appCreate: h.apps.create.mock.calls,
    });
    for (const needle of ["SECRET-PRIVATE-KEY-BODY", "BEGIN RSA PRIVATE KEY", CLIENT_SECRET, WEBHOOK_SECRET]) expect(everything).not.toContain(needle);
    // and the audit trail (op + import.apply) carries none either
    const auditCalls = (h.svc as unknown as { audit: { log: jest.Mock } }).audit.log.mock.calls;
    expect(JSON.stringify(auditCalls)).not.toContain("SECRET");
  });
});

describe("ImportExecutorService — post-create setters (L2-APPLY)", () => {
  const cfgApp = {
    autoDeploy: false,
    watchPaths: ["apps/api/**"],
    limits: { memoryMb: 512, cpus: 1 },
    containerCommand: ["node", "server.js", "--token=SECRET-ARG"],
    dockerBuildTarget: "prod",
    buildPack: "dockerfile",
    replicas: 3,
  };
  const lastResult = (h: ReturnType<typeof harness>) => {
    const call = h.prisma.bulkTask.update.mock.calls.map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data).find((d: Record<string, unknown>) => d.status === "DONE" && d.resourceType === "application")!;
    return call as { result: { postCreate?: { applied: string[]; unmapped: Array<{ field: string; reason: string }> } }; output?: string };
  };

  it("applies the mapped setters on the created app and records applied + unmapped (names/reasons only)", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], ...cfgApp } as never] };
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setAutoDeploy).toHaveBeenCalledWith("user-1", "app-new", false);
    expect(h.apps.setWatchPaths).toHaveBeenCalledWith("user-1", "app-new", ["apps/api/**"]);
    expect(h.apps.setLimits).toHaveBeenCalledWith("user-1", "app-new", expect.objectContaining({ memoryMb: 512 }));
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-new", expect.objectContaining({ dockerBuildTarget: "prod" }));
    expect(h.apps.setContainerCommand).toHaveBeenCalledTimes(1);
    expect(h.apps.setClusterConfig).not.toHaveBeenCalled(); // no cluster target
    const r = lastResult(h);
    expect(r.result.postCreate!.applied.sort()).toEqual(["autoDeploy", "build", "containerCommand", "limits", "watchPaths"]);
    expect(r.result.postCreate!.unmapped).toEqual([expect.objectContaining({ field: "replicas" })]);
    expect(r.output).toMatch(/config not carried: replicas/);
    expect(JSON.stringify(r)).not.toContain("SECRET-ARG"); // argv values never recorded
  });

  it("turns on git submodules on the created app, and names the setting when Tugra refuses the call", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], buildPack: "dockerfile", gitSubmodules: true } as never] };
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setBuild).toHaveBeenCalledTimes(1);
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-new", expect.objectContaining({ buildType: "DOCKERFILE", gitSubmodules: true }));
    expect(lastResult(h).result.postCreate!.applied).toEqual(expect.arrayContaining(["build", "gitSubmodules"]));

    const h2 = harness({ fleet: f });
    h2.apps.setBuild.mockRejectedValue(new Error("nope"));
    await run(h2, f);
    const un = lastResult(h2).result.postCreate!.unmapped as Array<{ field: string; reasonCode?: string }>;
    expect(un).toEqual(expect.arrayContaining([expect.objectContaining({ field: "gitSubmodules", reasonCode: "dokploy_submodules" })]));
    expect(lastResult(h2).result.postCreate!.applied).not.toContain("gitSubmodules");
  });

  it("a Railpack app's own commands reach the app's build arguments", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], buildPack: "railpack", ownCommands: true, startCommand: "node a.js" } as never] };
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setBuildArgs).toHaveBeenCalledWith("user-1", "app-new", { RAILPACK_START_CMD: "node a.js" });
    expect(lastResult(h).result.postCreate!.applied).toContain("buildCommands");
  });

  it("the builder's own commands reach the app's build settings, and are named when the call is refused", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], buildPack: "nixpacks", ownCommands: true, startCommand: "npm run start:prod" } as never] };
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-new", expect.objectContaining({ buildType: "NIXPACKS", nixpacksStartCmd: "npm run start:prod" }));
    expect(lastResult(h).result.postCreate!.applied).toEqual(expect.arrayContaining(["build", "buildCommands"]));
    const h2 = harness({ fleet: f });
    h2.apps.setBuild.mockRejectedValue(new Error("no"));
    await run(h2, f);
    expect(lastResult(h2).result.postCreate!.unmapped).toEqual(expect.arrayContaining([expect.objectContaining({ field: "buildCommands", reasonCode: "build_commands" })]));
  });

  it("turns on git submodules on the source of a compose app from a repository, and names the setting when Tugra refuses", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], kind: "compose", buildPack: "dockercompose", git: { url: "https://git/x", composePath: "docker-compose.yml" }, gitSubmodules: true } as never] };
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setSource).toHaveBeenCalledWith("user-1", "app-new", { gitSubmodules: true });
    expect(h.apps.setBuild).not.toHaveBeenCalled();
    expect(lastResult(h).result.postCreate!.applied).toContain("gitSubmodules");

    const h2 = harness({ fleet: f });
    h2.apps.setSource.mockRejectedValue(new Error("nope"));
    await run(h2, f);
    expect(lastResult(h2).result.postCreate!.unmapped).toEqual(expect.arrayContaining([expect.objectContaining({ field: "gitSubmodules", reasonCode: "dokploy_compose_submodules" })]));
  });

  it("carries what the source ran: health check, restart policy, run options and deploy hooks, and says so when Tugra refuses one", async () => {
    const base = fleet();
    const f: ForeignFleet = {
      ...base,
      databases: [],
      apps: [{ ...base.apps[0], healthcheck: { type: "http", path: "/up", interval: 10 }, restart: "always", sourceExtras: { runOptions: true, hooks: true } } as never],
    };
    const h = harness({ fleet: f, appExtras: async () => ({ unmapped: [], runOptions: "--init", hooks: { before: "migrate", after: "warm" } }) });
    await run(h, f);
    expect(h.apps.setHealthCheck).toHaveBeenCalledWith("user-1", "app-new", expect.objectContaining({ type: "HTTP", path: "/up", interval: 10 }));
    expect(h.apps.setRestartPolicy).toHaveBeenCalledWith("user-1", "app-new", "always", undefined);
    expect(h.apps.setDockerOptions).toHaveBeenCalledWith("user-1", "app-new", "--init");
    expect(h.apps.setDeployHooks).toHaveBeenCalledWith("user-1", "app-new", "migrate", "warm");
    expect(lastResult(h).result.postCreate!.applied).toEqual(expect.arrayContaining(["healthcheck", "restartPolicy", "dockerOptions", "deployHooks"]));

    const h2 = harness({ fleet: f, appExtras: async () => ({ unmapped: [], runOptions: "--privileged" }) });
    h2.apps.setDockerOptions.mockRejectedValue(new Error("--privileged is not allowed"));
    await run(h2, f);
    const un = lastResult(h2).result.postCreate!.unmapped as Array<{ field: string; reasonCode?: string }>;
    expect(un).toEqual(expect.arrayContaining([expect.objectContaining({ field: "dockerOptions", reasonCode: "docker_options_rejected" })]));
    expect(JSON.stringify(lastResult(h2))).not.toContain("--privileged"); // the option text is never recorded
  });

  it("never auto-applies replicas (setClusterConfig would convert the app to a swarm service) — records it unmapped even with a cluster target", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], replicas: 3 } as never] };
    const h = harness({ fleet: f, clusterId: "cl-1" });
    await run(h, f);
    expect(h.apps.setClusterConfig).not.toHaveBeenCalled();
    expect(lastResult(h).result.postCreate!.unmapped).toEqual([expect.objectContaining({ field: "replicas" })]);
  });

  it("is best-effort: a setter failure never reaches the outer catch (task still DONE with the app id, no duplicate on retry)", async () => {
    const base = fleet();
    const f: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], ...cfgApp } as never] };
    const h = harness({ fleet: f, clusterId: "cl-1" });
    h.apps.setWatchPaths.mockRejectedValue(new Error("db error with SECRET-ARG"));
    h.apps.setLimits.mockRejectedValue(new Error("nope"));
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    const r = lastResult(h);
    expect(r.result.postCreate!.applied).not.toContain("watchPaths");
    expect(r.result.postCreate!.unmapped.map((u) => u.field)).toEqual(expect.arrayContaining(["watchPaths", "limits"]));
    expect(h.prisma.bulkTask.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    expect(JSON.stringify(r)).not.toContain("SECRET-ARG"); // setter error text is never copied
  });

  it("an app with nothing to configure leaves the task result byte-identical (no postCreate key)", async () => {
    const h = harness();
    await run(h, fleet());
    expect(lastResult(h).result).not.toHaveProperty("postCreate");
  });
});


describe("ImportExecutorService — ingress apply (L7)", () => {
  type Ingress = { applied: string[]; unmapped: Array<{ field: string; reason: string }> };
  const lastResult = (h: ReturnType<typeof harness>) => {
    const call = h.prisma.bulkTask.update.mock.calls.map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data).find((d: Record<string, unknown>) => d.status === "DONE" && d.resourceType === "application")!;
    return call as { result: { ingress?: Ingress }; output?: string };
  };
  const ingressApp: Partial<ForeignApp> = {
    domains: [
      { host: "app.example.com", https: true, port: 3000, certType: "le-http", primary: true, path: "/api" },
      { host: "alt.example.com", https: true, port: 3000, certType: "le-http", path: "/api" },
    ],
    ports: [3000],
    publishedPorts: [{ hostPort: 2222, containerPort: 22, protocol: "tcp" }],
  };
  const fleetWith = (over: Partial<ForeignApp>): ForeignFleet => {
    const base = fleet();
    return { ...base, databases: [], apps: [{ ...base.apps[0], ...over }] };
  };

  it("applies extra domains, path options and published ports through the setters, in order, and records the names", async () => {
    const f = fleetWith(ingressApp);
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setExtraDomains).toHaveBeenCalledWith("user-1", "app-new", ["alt.example.com"]);
    expect(h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-new", { pathPrefix: "/api", stripPrefix: false });
    expect(h.apps.setExtraPorts).toHaveBeenCalledWith("user-1", "app-new", [{ hostPort: 2222, containerPort: 22, protocol: "tcp" }]);
    expect(h.apps.setServiceDomains).not.toHaveBeenCalled();
    expect(lastResult(h).result.ingress).toEqual({ applied: ["extraDomains", "domainOptions", "extraPorts"], unmapped: [] });
  });

  it("the source's www / bare redirect is applied as the app's canonical host and nothing is left as a note", async () => {
    const f = fleetWith({ ...ingressApp, domainRedirect: "www", domains: [{ host: "example.com", https: true, primary: true, port: 3000 }] });
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-new", { domainRedirect: "www" });
    const ingress = lastResult(h).result.ingress!;
    expect(ingress.applied).toContain("domainOptions");
    expect(ingress.unmapped.map((u) => u.field)).not.toContain("redirectMode");
  });

  it("is best-effort: a throwing setter becomes unmapped, never fails the task, and its error text is never copied", async () => {
    const f = fleetWith(ingressApp);
    const h = harness({ fleet: f });
    h.apps.setExtraDomains.mockRejectedValue(new Error("hostname in use by SECRET-TEAM-APP"));
    h.apps.setDomainOptions.mockRejectedValue(new Error("boom"));
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    const r = lastResult(h);
    expect(r.result.ingress!.applied).toEqual(["extraPorts"]);
    expect(r.result.ingress!.unmapped.map((u) => u.field)).toEqual(expect.arrayContaining(["extraDomains:alt.example.com", "domainOptions"]));
    expect(r.output).toMatch(/ingress not carried:/);
    expect(JSON.stringify(r)).not.toContain("SECRET-TEAM-APP");
    expect(h.prisma.bulkTask.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
  });

  it("a batch rejection falls back per-host: the good hostnames still apply, only the clashing one is reported", async () => {
    const f = fleetWith({
      domains: [
        { host: "a.example.com", https: true, port: 80, certType: "le-http", primary: true },
        { host: "ok.example.com", https: true, port: 80, certType: "le-http" },
        { host: "taken.example.com", https: true, port: 80, certType: "le-http" },
      ],
      ports: [80],
    });
    const h = harness({ fleet: f });
    h.apps.setExtraDomains.mockImplementation(async (_u: string, _id: string, hosts: string[]) => {
      if (hosts.includes("taken.example.com")) throw new Error("in use");
    });
    await run(h, f);
    const r = lastResult(h);
    expect(r.result.ingress!.applied).toEqual(["extraDomains"]);
    expect(r.result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "extraDomains:taken.example.com" })]);
    // batch (rejected) → ok alone (kept) → ok+taken (rejected): the persisted set is ["ok.example.com"]
    expect(h.apps.setExtraDomains).toHaveBeenNthCalledWith(2, "user-1", "app-new", ["ok.example.com"]);
  });

  it("applies the setters in the documented order (extraDomains → domainOptions → containerPort → extraPorts → serviceDomains → redirects → basicAuth)", async () => {
    const f = fleetWith({
      ...ingressApp,
      ports: [8080], // create-time guess differs from the primary's routing port (3000) → setContainerPort
      redirects: [{ regex: "^https://a/(.*)", replacement: "https://b/$1", permanent: true }],
      basicAuth: { users: ["admin"] },
    });
    const h = harness({ fleet: f, basicAuthCreds: async () => [{ user: "admin", password: "pw" }] });
    await run(h, f);
    const order = [h.apps.setExtraDomains, h.apps.setDomainOptions, h.apps.setContainerPort, h.apps.setExtraPorts, h.apps.setRedirects, h.apps.setBasicAuth].map((m) => m.mock.invocationCallOrder[0]);
    expect(order.every((n) => typeof n === "number")).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(h.apps.setContainerPort).toHaveBeenCalledWith("user-1", "app-new", 3000);
    expect(lastResult(h).result.ingress!.applied).toEqual(["extraDomains", "domainOptions", "containerPort", "extraPorts", "redirects", "basicAuth"]);
  });

  it("applies per-service domains for a compose app, with the per-item fallback when the batch is rejected", async () => {
    const f = fleetWith({
      kind: "compose",
      buildPack: "dockercompose",
      domains: [
        { host: "a.example.com", primary: true, serviceRef: "web", port: 80 },
        { host: "api.example.com", serviceRef: "api", port: 8080 },
        { host: "bad.example.com", serviceRef: "worker", port: 9000 },
      ],
    });
    const h = harness({ fleet: f });
    h.apps.setServiceDomains.mockImplementation(async (_u: string, _id: string, rows: Array<{ hostname: string }>) => {
      if (rows.some((r) => r.hostname === "bad.example.com")) throw new Error("clash");
    });
    await run(h, f);
    const r = lastResult(h).result.ingress!;
    expect(r.applied).toContain("serviceDomains");
    expect(r.unmapped).toEqual(expect.arrayContaining([expect.objectContaining({ field: "serviceDomains:bad.example.com" })]));
    // batch (rejected) → api alone (kept) → api+bad (rejected): the persisted set is just the api row
    expect(h.apps.setServiceDomains).toHaveBeenNthCalledWith(2, "user-1", "app-new", [{ service: "api", hostname: "api.example.com", port: 8080 }]);
  });

  it("extraPorts falls back per item when the batch is rejected (only the refused mapping is reported)", async () => {
    const f = fleetWith({
      publishedPorts: [
        { hostPort: 2222, containerPort: 22, protocol: "tcp" },
        { hostPort: 9999, containerPort: 99, protocol: "tcp" },
      ],
    });
    const h = harness({ fleet: f });
    h.apps.setExtraPorts.mockImplementation(async (_u: string, _id: string, ports: Array<{ hostPort: number }>) => {
      if (ports.some((p) => p.hostPort === 9999)) throw new Error("port in use");
    });
    await run(h, f);
    const r = lastResult(h).result.ingress!;
    expect(r.applied).toEqual(["extraPorts"]);
    expect(r.unmapped).toEqual([expect.objectContaining({ field: "extraPorts:9999/tcp" })]);
  });

  it("a rejected setContainerPort is reported, not thrown", async () => {
    const f = fleetWith({ ports: [8080], domains: [{ host: "a.example.com", primary: true, port: 3000, https: true, certType: "le-http" }] });
    const h = harness({ fleet: f });
    h.apps.setContainerPort.mockRejectedValue(new Error("nope"));
    await run(h, f);
    expect(h.apps.setContainerPort).toHaveBeenCalledWith("user-1", "app-new", 3000);
    expect(lastResult(h).result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "containerPort" })]);
  });

  it("carries redirects through setRedirects (classic + compose); a rejected setter is reported", async () => {
    const redirects = [{ regex: "^http://a/(.*)", replacement: "https://a/$1", permanent: false }];
    for (const over of [{}, { kind: "compose" as const, buildPack: "dockercompose" as const }]) {
      const f = fleetWith({ redirects, ...over });
      const h = harness({ fleet: f });
      await run(h, f);
      expect(h.apps.setRedirects).toHaveBeenCalledWith("user-1", "app-new", redirects);
      expect(lastResult(h).result.ingress).toEqual({ applied: ["redirects"], unmapped: [] });
    }
    const f = fleetWith({ redirects });
    const h = harness({ fleet: f });
    h.apps.setRedirects.mockRejectedValue(new Error("db"));
    await run(h, f);
    expect(lastResult(h).result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "redirects" })]);
  });

  describe("basic-auth carry (secret-free fleet; passwords fetched server-side)", () => {
    const PW = "BASICAUTH-PW-SENTINEL-77e1";
    const gated = { basicAuth: { users: ["admin"] } } satisfies Partial<ForeignApp>;

    it("fetches the credentials from the source by sourceRef and applies them via setBasicAuth (names + counts recorded, never the password)", async () => {
      const f = fleetWith(gated);
      const h = harness({ fleet: f, basicAuthCreds: async () => [{ user: "admin", password: PW }] });
      await run(h, f);
      expect(h.source.fetchBasicAuthCredentials).toHaveBeenCalledWith("app-1");
      expect(h.apps.setBasicAuth).toHaveBeenCalledWith("user-1", "app-new", [{ user: "admin", password: PW }]);
      const r = lastResult(h);
      expect(r.result.ingress).toEqual({ applied: ["basicAuth"], unmapped: [] });
      expect(JSON.stringify(r)).not.toContain(PW);
      // the discovered fleet itself never carried the password
      expect(JSON.stringify(f)).not.toContain(PW);
    });

    it.each([
      ["undefined creds", async () => undefined],
      ["empty creds", async () => []],
      ["a read error that echoes a secret", async () => { throw new Error(`boom ${PW}`); }],
    ])("%s → unmapped 'basicAuth' with a FIXED reason, no password / error text leaked, task not failed", async (_n, creds) => {
      const f = fleetWith(gated);
      const h = harness({ fleet: f, basicAuthCreds: creds as never });
      await run(h, f);
      expect(h.apps.setBasicAuth).not.toHaveBeenCalled();
      expect(h.apps.create).toHaveBeenCalledTimes(1);
      const r = lastResult(h);
      expect(r.result.ingress!.applied).toEqual([]);
      expect(r.result.ingress!.unmapped).toMatchObject([{ field: "basicAuth", reasonCode: "basic_auth_closed" }]);
      expect(r.output).toMatch(/ingress not carried: basicAuth/);
      expect(JSON.stringify(r)).not.toContain(PW);
      expect(JSON.stringify(r)).not.toContain("boom");
      expect(h.prisma.bulkTask.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    });

    it("a source that cannot fetch basic-auth (no method) is reported unmapped, never silently public", async () => {
      const f = fleetWith(gated);
      const h = harness({ fleet: f });
      await run(h, f);
      expect(h.apps.setBasicAuth).not.toHaveBeenCalled();
      expect(lastResult(h).result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "basicAuth" })]);
    });

    it("an app whose password gate could not be carried arrives closed to visitors, and says so", async () => {
      const f = fleetWith(gated);
      const h = harness({ fleet: f, basicAuthCreds: async () => undefined });
      await run(h, f);
      expect(h.apps.setDomainOptions).toHaveBeenLastCalledWith("user-1", "app-new", { ipAllowlist: ["127.0.0.1/32"] });
      expect(lastResult(h).result.ingress!.unmapped).toMatchObject([{ field: "basicAuth", reasonCode: "basic_auth_closed" }]);
    });

    it("a gated app that cannot be closed either keeps the plain warning; one whose gate was carried is not closed", async () => {
      const f = fleetWith(gated);
      const h = harness({ fleet: f, basicAuthCreds: async () => undefined });
      h.apps.setDomainOptions.mockRejectedValue(new Error("no"));
      await run(h, f);
      expect(lastResult(h).result.ingress!.unmapped).toMatchObject([{ field: "basicAuth", reasonCode: "basic_auth_not_carried" }]);
      const ok = harness({ fleet: f, basicAuthCreds: async () => [{ user: "admin", password: PW }] });
      await run(ok, f);
      expect(ok.apps.setDomainOptions).not.toHaveBeenCalled();
    });

    it("an IP list the closed app already had is named, so the owner can put it back; one that cannot be read does not keep the app open", async () => {
      const f = fleetWith(gated);
      const h = harness({ fleet: f, basicAuthCreds: async () => undefined });
      h.prisma.application.findUnique.mockResolvedValue({ ipAllowlist: ["10.0.0.0/8", "192.0.2.4"] });
      await run(h, f);
      expect(h.apps.setDomainOptions).toHaveBeenLastCalledWith("user-1", "app-new", { ipAllowlist: ["127.0.0.1/32"] });
      expect(lastResult(h).result.ingress!.unmapped).toContainEqual(expect.objectContaining({ field: "ipAllowlist (10.0.0.0/8, 192.0.2.4)", reasonCode: "ip_allowlist_set_aside" }));
      const blind = harness({ fleet: f, basicAuthCreds: async () => undefined });
      blind.prisma.application.findUnique.mockRejectedValue(new Error("db"));
      await run(blind, f);
      expect(blind.apps.setDomainOptions).toHaveBeenLastCalledWith("user-1", "app-new", { ipAllowlist: ["127.0.0.1/32"] });
    });

    it("keeps the Tugra-storable users and reports the rest (a ':' username would corrupt the htpasswd line)", async () => {
      const f = fleetWith({ basicAuth: { users: ["ok", "bad:user"] } });
      const h = harness({ fleet: f, basicAuthCreds: async () => [{ user: "ok", password: PW }, { user: "bad:user", password: PW }] });
      await run(h, f);
      expect(h.apps.setBasicAuth).toHaveBeenCalledWith("user-1", "app-new", [{ user: "ok", password: PW }]);
      const r = lastResult(h);
      expect(r.result.ingress!.applied).toEqual(["basicAuth"]);
      expect(r.result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "basicAuth users" })]);
      expect(JSON.stringify(r)).not.toContain(PW);
    });

    it("caps the stored users at the controller limit (20) and reports the overflow — the app stays gated", async () => {
      const users = Array.from({ length: 22 }, (_, i) => `u${i}`);
      const f = fleetWith({ basicAuth: { users } });
      const h = harness({ fleet: f, basicAuthCreds: async () => users.map((u) => ({ user: u, password: PW })) });
      await run(h, f);
      const applied = h.apps.setBasicAuth.mock.calls[0][2] as { user: string }[];
      expect(applied).toHaveLength(20);
      const r = lastResult(h);
      expect(r.result.ingress!.applied).toEqual(["basicAuth"]);
      expect(r.result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "basicAuth users" })]);
      expect(JSON.stringify(r)).not.toContain(PW);
    });

    it("an app without basicAuth never calls the source or the setter", async () => {
      const f = fleetWith({});
      const h = harness({ fleet: f, basicAuthCreds: async () => [{ user: "x", password: PW }] });
      await run(h, f);
      expect(h.source.fetchBasicAuthCredentials).not.toHaveBeenCalled();
      expect(h.apps.setBasicAuth).not.toHaveBeenCalled();
    });
  });

  it("a throwing foreignAppToIngressPlan yields ONE 'ingress' unmapped entry and the task still succeeds", async () => {
    const spy = jest.spyOn(applyMap, "foreignAppToIngressPlan").mockImplementation(() => {
      throw new Error("kaboom");
    });
    try {
      const f = fleetWith(ingressApp);
      const h = harness({ fleet: f });
      await run(h, f);
      expect(h.apps.create).toHaveBeenCalledTimes(1);
      const r = lastResult(h);
      expect(r.result.ingress).toEqual({ applied: [], unmapped: [expect.objectContaining({ field: "ingress" })] });
      expect(JSON.stringify(r)).not.toContain("kaboom");
      expect(h.prisma.bulkTask.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    } finally {
      spy.mockRestore();
    }
  });

  it("reports honest unmapped notes (le-dns) without calling any setter, and omits the key for an app with no extra ingress", async () => {
    const f = fleetWith({ domains: [{ host: "a.example.com", https: true, port: 80, certType: "le-dns", primary: true }], ports: [80] });
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.setExtraDomains).not.toHaveBeenCalled();
    expect(lastResult(h).result.ingress!.unmapped).toEqual([expect.objectContaining({ field: "domain:a.example.com dns-01" })]);
    const h2 = harness();
    await run(h2, fleet());
    expect(lastResult(h2).result).not.toHaveProperty("ingress");
  });
});

describe("ImportExecutorService — DB credential carry (L4)", () => {
  const PW = "DB-PASSWORD-SENTINEL-4c1f";
  const ROOT_PW = "DB-ROOTPASSWORD-SENTINEL-9a7e";
  const dbFleet = (over: Record<string, unknown> = {}): ForeignFleet => ({
    ...fleet(),
    apps: [],
    databases: [{ sourceRef: "db-1", name: "orders", engine: "POSTGRES", version: "16", image: "pgvector/pgvector:pg16", externalPort: 5544, credentials: { username: "u", database: "ordersdb", secretRef: "db-1" }, serverRef: "srv-a", ...over }],
  });
  const creds = () => ({ user: "app_user", password: PW, rootPassword: undefined, database: "ordersdb" });
  const dbTaskUpdate = (h: ReturnType<typeof harness>) => h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: Record<string, unknown>) => d.resourceType === "database");

  it("keeps the name Coolify's container answered to (its uuid) as a network alias of the Tugra database", async () => {
    const f = dbFleet({ hostInternal: "db-1" });
    const h = harness({ fleet: f, dbCreds: creds });
    await run(h, f);
    expect(h.dbs.setNetworkAliases).toHaveBeenCalledWith("user-1", "db-new", ["db-1"]);
    h.dbs.setNetworkAliases.mockClear();
    const g = dbFleet({ hostInternal: "orders-host" }); // a host name that is no resource uuid is left to the env rewrite
    const h2 = harness({ fleet: g, dbCreds: creds });
    await run(h2, g);
    expect(h2.dbs.setNetworkAliases).not.toHaveBeenCalled();
  });

  it("creates through createForImport with the PRESERVED credentials, the verbatim image and the host port (no fresh mint)", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f, dbCreds: creds });
    await run(h, f);
    expect(h.dbs.create).not.toHaveBeenCalled();
    expect(h.source.fetchDbCredentials).toHaveBeenCalledWith("db-1");
    expect(h.dbs.createForImport).toHaveBeenCalledTimes(1);
    expect(h.dbs.createForImport).toHaveBeenCalledWith("user-1", {
      name: "orders",
      serverId: "srv-tugra",
      engine: "POSTGRES",
      version: "16",
      image: "pgvector/pgvector:pg16",
      username: "app_user",
      password: PW,
      database: "ordersdb",
      hostPort: 5544,
      environmentId: undefined,
    });
    const upd = dbTaskUpdate(h);
    expect(upd).toEqual(expect.objectContaining({ status: "DONE", resourceType: "database", resourceId: "db-new" }));
    expect(upd.result).toEqual({ name: "orders", databaseId: "db-new", carry: IMPORT_CARRY_VERSION, credentialsCarried: true, imageCarried: true, hostPortCarried: true });
    expect(upd.output).toBeUndefined();
  });

  it("carries the DB's hard CPU/memory limits (best-effort) onto the created database", async () => {
    const f = dbFleet({ limits: { memoryMb: 512, cpus: 1 } });
    const h = harness({ fleet: f, dbCreds: creds });
    await run(h, f);
    expect(h.dbs.setLimits).toHaveBeenCalledWith("user-1", "db-new", { memoryMb: 512, cpus: 1 });
    expect(dbTaskUpdate(h)).toEqual(expect.objectContaining({ status: "DONE" })); // a limits failure would NOT fail the task
  });

  describe("custom config file (redis.conf)", () => {
    const CONF = "maxmemory 1gb\nmasterauth CONF-SECRET-SENTINEL\n";
    const redisFleet = () => dbFleet({ engine: "REDIS", version: "7", image: undefined, externalPort: undefined, hasConfigFile: true });

    it("reads the text at apply time and sets it on the created database; the task row carries a flag, never the text", async () => {
      const f = redisFleet();
      const h = harness({ fleet: f, dbCreds: creds, dbConfigFile: async () => CONF });
      await run(h, f);
      expect(h.source.fetchDbConfigFile).toHaveBeenCalledWith("db-1", "REDIS");
      expect(h.dbs.setConfigFile).toHaveBeenCalledWith("user-1", "db-new", CONF);
      const upd = dbTaskUpdate(h);
      expect(upd.status).toBe("DONE");
      expect(upd.result).toMatchObject({ configFile: true });
      expect(JSON.stringify(h.prisma.bulkTask.update.mock.calls)).not.toContain("CONF-SECRET-SENTINEL");
      expect(JSON.stringify(h.audit.log.mock.calls)).not.toContain("CONF-SECRET-SENTINEL");
    });

    it("passes the engine, so a Postgres source's postgres_conf is the text that is fetched and set", async () => {
      const f = dbFleet({ engine: "POSTGRES", version: "16", image: undefined, externalPort: undefined, hasConfigFile: true });
      const h = harness({ fleet: f, dbCreds: creds, dbConfigFile: async () => "max_connections = 40\n" });
      await run(h, f);
      expect(h.source.fetchDbConfigFile).toHaveBeenCalledWith("db-1", "POSTGRES");
      expect(h.dbs.setConfigFile).toHaveBeenCalledWith("user-1", "db-new", "max_connections = 40\n");
      expect(dbTaskUpdate(h).result).toMatchObject({ configFile: true });
    });

    it("also works on the fresh-credentials path", async () => {
      const f = redisFleet();
      const h = harness({ fleet: f, dbConfigFile: async () => CONF });
      await run(h, f);
      expect(h.dbs.create).toHaveBeenCalled();
      expect(h.dbs.setConfigFile).toHaveBeenCalledWith("user-1", "db-new", CONF);
    });

    it("a database without the marker never asks the source", async () => {
      const f = dbFleet({ engine: "REDIS", image: undefined, externalPort: undefined });
      const h = harness({ fleet: f, dbCreds: creds, dbConfigFile: async () => CONF });
      await run(h, f);
      expect(h.source.fetchDbConfigFile).not.toHaveBeenCalled();
      expect(h.dbs.setConfigFile).not.toHaveBeenCalled();
    });

    it("an unreadable text, a source without the method, a source error or a refused text each leave a FIXED note and never fail the task", async () => {
      const cases: Array<[string, Parameters<typeof harness>[0], RegExp, (h: ReturnType<typeof harness>) => void]> = [
        ["token cannot read it", { dbConfigFile: async () => undefined }, /read:sensitive/, () => undefined],
        ["source has no method", {}, /read:sensitive/, () => undefined],
        ["source throws", { dbConfigFile: async () => { throw new Error("500 CONF-SECRET-SENTINEL"); } }, /was not carried/, () => undefined],
        ["Tugra refuses it", { dbConfigFile: async () => CONF }, /larger than/, (h) => h.dbs.setConfigFile.mockRejectedValue(new BadRequestException("the config file is larger than 64 KiB"))],
      ];
      for (const [, over, note, arrange] of cases) {
        const f = redisFleet();
        const h = harness({ fleet: f, dbCreds: creds, ...over });
        arrange(h);
        await run(h, f);
        const upd = dbTaskUpdate(h);
        expect(upd.status).toBe("DONE");
        expect(upd.output).toMatch(/custom config file/);
        expect(upd.output).toMatch(note);
        expect(upd.result.configFile).toBeUndefined();
        expect(JSON.stringify(upd)).not.toContain("CONF-SECRET-SENTINEL");
      }
    });
  });

  it("a custom image (pgvector) is kept when the credentials are not carried: created through createForImport with the image and a fresh password", async () => {
    const f = dbFleet({ version: "16", image: "pgvector/pgvector:0.8.0-pg16", externalPort: undefined });
    const h = harness({ fleet: f }); // coolify-style source: method absent
    await run(h, f);
    expect(h.dbs.create).not.toHaveBeenCalled();
    expect(h.dbs.createForImport).toHaveBeenCalledTimes(1);
    const input = h.dbs.createForImport.mock.calls[0][1];
    expect(input).toMatchObject({ name: "orders", engine: "POSTGRES", version: "16", image: "pgvector/pgvector:0.8.0-pg16", username: "tugra", database: "orders" });
    expect(input.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const upd = dbTaskUpdate(h);
    expect(upd.status).toBe("DONE");
    expect(upd.result).toEqual({ name: "orders", databaseId: "db-new", carry: IMPORT_CARRY_VERSION, credentialsCarried: false, imageCarried: true });
    expect(upd.output).toMatch(/fresh password minted/);
    expect(JSON.stringify(upd)).not.toContain(input.password);
  });

  it("a custom image kept without credentials still follows the TLS expectation and the mapped database identifier", async () => {
    const f = dbFleet({ version: "16", image: "timescale/timescaledb:2.17.2-pg16", externalPort: undefined, tls: { enabled: true } });
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.dbs.createForImport).toHaveBeenCalledWith("user-1", expect.objectContaining({ image: "timescale/timescaledb:2.17.2-pg16", ssl: true }));
  });

  it("falls back to fresh credentials + a warning when the source has no fetchDbCredentials", async () => {
    const f = dbFleet({ image: "postgres:16" });
    const h = harness({ fleet: f }); // coolify-style source: method absent
    await run(h, f);
    expect(h.dbs.createForImport).not.toHaveBeenCalled();
    expect(h.dbs.create).toHaveBeenCalledWith("user-1", expect.objectContaining({ name: "orders", engine: "POSTGRES", version: "16" }));
    const upd = dbTaskUpdate(h);
    expect(upd.status).toBe("DONE");
    expect(upd.result).toEqual({ name: "orders", databaseId: "db-new", carry: IMPORT_CARRY_VERSION, credentialsCarried: false });
    expect(upd.output).toBe("DB credentials not carried — fresh password minted; rewire the app DB_PASSWORD");
  });

  it.each([
    ["returns undefined", () => undefined],
    ["returns no password", () => ({ user: "u", rootPassword: ROOT_PW })],
  ])("falls back to fresh credentials when fetchDbCredentials %s", async (_n, dbCreds) => {
    const f = dbFleet({ image: "postgres:16" });
    const h = harness({ fleet: f, dbCreds: dbCreds as never });
    await run(h, f);
    expect(h.dbs.createForImport).not.toHaveBeenCalled();
    expect(h.dbs.create).toHaveBeenCalledTimes(1);
    expect(dbTaskUpdate(h).output).toMatch(/fresh password minted/);
  });

  it("FAILS the task (retryable, no fresh password) when fetchDbCredentials THROWS — a transient read error must not become a permanent wrong password", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f, dbCreds: (() => Promise.reject(new Error("boom " + PW))) as never });
    await run(h, f);
    expect(h.dbs.create).not.toHaveBeenCalled(); // no fresh mint
    expect(h.dbs.createForImport).not.toHaveBeenCalled();
    const upd = h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: Record<string, unknown>) => d.status === "FAILED");
    expect(upd?.resourceId).toBeUndefined(); // no resource recorded → a re-apply retries
    expect(JSON.stringify(h.prisma.bulkTask.update.mock.calls)).not.toContain(PW); // the thrown error text never echoes the password
  });

  it("drops a host port already published by another DB on the target server, with a note (DB still created)", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f, dbCreds: creds, takenHostPorts: [5544] });
    await run(h, f);
    expect(h.dbs.createForImport.mock.calls[0][1].hostPort).toBeUndefined();
    const upd = dbTaskUpdate(h);
    expect(upd.result.hostPortCarried).toBe(false);
    expect(upd.output).toMatch(/host port 5544 is already used/);
  });

  it("derives username/database from the discovered identity or a safe slug when the secret path omits them", async () => {
    const f = dbFleet({ credentials: undefined, name: "My Orders DB!", image: undefined, externalPort: undefined });
    const h = harness({ fleet: f, dbCreds: () => ({ password: PW }) });
    await run(h, f);
    expect(h.dbs.createForImport.mock.calls[0][1]).toEqual(expect.objectContaining({ username: "tugra", database: "my_orders_db", password: PW, image: undefined, hostPort: undefined }));
    expect(dbTaskUpdate(h).result).toEqual(expect.objectContaining({ credentialsCarried: true, imageCarried: false, hostPortCarried: false }));
  });

  it("carries a distinct MySQL root password as the database's own root password (no note, no value in any write)", async () => {
    const f = dbFleet({ engine: "MYSQL", version: "8", image: "mysql:8" });
    const h = harness({ fleet: f, dbCreds: () => ({ user: "u", password: PW, rootPassword: ROOT_PW, database: "shop" }) });
    await run(h, f);
    expect(h.dbs.createForImport).toHaveBeenCalledWith("user-1", expect.objectContaining({ username: "u", password: PW, rootPassword: ROOT_PW, database: "shop" }));
    const upd = dbTaskUpdate(h);
    expect(upd.output).toBeUndefined();
    expect(upd.result).toMatchObject({ credentialsCarried: true });
    expect(JSON.stringify(upd)).not.toContain(ROOT_PW);
  });

  describe("a Coolify database never gets a fresh login", () => {
    const coolifyFleet = () => dbFleet({ credentials: { username: "u", database: "ordersdb", secretRef: "db-1" } });
    const failed = (h: ReturnType<typeof harness>) => h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: Record<string, unknown>) => d.status === "FAILED");

    it("stops the database, naming it, when the source cannot give its login: nothing is created, no password is minted, the message holds no value", async () => {
      const f = coolifyFleet();
      const h = harness({ fleet: f, sourceKind: "coolify", dbCreds: () => undefined });
      await run(h, f);
      expect(h.dbs.create).not.toHaveBeenCalled();
      expect(h.dbs.createForImport).not.toHaveBeenCalled();
      const upd = failed(h);
      expect(upd.output).toMatch(/Coolify database "orders"/);
      expect(upd.output).toMatch(/never makes a new one/);
    });

    it("the same for a Coolify source that has no way to read a login at all", async () => {
      const f = coolifyFleet();
      const h = harness({ fleet: f, sourceKind: "coolify" });
      await run(h, f);
      expect(h.dbs.createForImport).not.toHaveBeenCalled();
      expect(failed(h).output).toMatch(/Coolify database "orders"/);
    });

    it("a source that cannot read any login (not Coolify) still falls back to a fresh one with the note", async () => {
      const f = dbFleet();
      const h = harness({ fleet: f, sourceKind: "dokploy" });
      await run(h, f);
      expect(dbTaskUpdate(h).result).toMatchObject({ credentialsCarried: false });
    });

    it("a user or database name Tugra cannot start a container with stops it by name (the login is never changed to fit)", async () => {
      const f = coolifyFleet();
      const { BadRequestException } = jest.requireActual("@nestjs/common");
      const h = harness({ fleet: f, sourceKind: "coolify", dbCreds: () => ({ user: "app user", password: PW, database: "ordersdb" }) });
      h.dbs.createForImport.mockRejectedValueOnce(new BadRequestException("invalid database username"));
      await run(h, f);
      expect(failed(h).output).toMatch(/database "orders" cannot be carried as it is/);
      expect(failed(h).output).not.toContain(PW);
    });

    it("a MySQL source that only has a root password carries it as the root login", async () => {
      const f = dbFleet({ engine: "MYSQL", version: "8", image: "mysql:8" });
      const h = harness({ fleet: f, sourceKind: "caprover", dbCreds: () => ({ rootPassword: ROOT_PW }) });
      await run(h, f);
      expect(h.dbs.createForImport).toHaveBeenCalledWith("user-1", expect.objectContaining({ username: "root", password: ROOT_PW }));
      expect(h.dbs.createForImport.mock.calls[0][1].rootPassword).toBeUndefined();
    });
  });

  describe("an in-place move reads the login from Coolify's own container first", () => {
    const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
    const containerOut = (ref: string) => [`TUGRA_DBLOGIN|${ref}|present`, `TUGRA_DBLOGIN|${ref}|env|POSTGRES_USER|${b64("cool_user")}`, `TUGRA_DBLOGIN|${ref}|env|POSTGRES_PASSWORD|${b64("cool-pw-canary")}`, `TUGRA_DBLOGIN|${ref}|env|POSTGRES_DB|${b64("cool_db")}`].join("\n");
    it("creates the record with exactly the container's login, never asks the source, and the host script reads only that container", async () => {
      const f = dbFleet({ sourceRef: "db-uuid-1", credentials: { username: "u", database: "ordersdb", secretRef: "db-uuid-1" } });
      const agentWs = { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: containerOut("db-uuid-1") }) };
      const h = harness({ fleet: f, sourceKind: "coolify", dbCreds: () => ({ user: "api", password: "api-pw", database: "apidb" }), agentWs });
      await run(h, f, { inPlace: true });
      expect(h.dbs.createForImport).toHaveBeenCalledWith("user-1", expect.objectContaining({ username: "cool_user", password: "cool-pw-canary", database: "cool_db" }));
      expect(h.source.fetchDbCredentials).not.toHaveBeenCalled();
      expect(agentWs.sendCommand).toHaveBeenCalledWith("srv-tugra", expect.stringContaining("read_one 'db-uuid-1'"), "deploy", expect.any(Number));
      expect(JSON.stringify([dbTaskUpdate(h), h.audit.log.mock.calls])).not.toContain("cool-pw-canary");
    });
    it("falls back to the source's own login when the container cannot be read (stopped, agent away), and stops when neither can say", async () => {
      const f = dbFleet({ sourceRef: "db-uuid-1" });
      const down = { sendCommand: jest.fn().mockRejectedValue(new Error("agent offline")) };
      const a = harness({ fleet: f, sourceKind: "coolify", dbCreds: () => ({ user: "api", password: "api-pw", database: "apidb" }), agentWs: down });
      await run(a, f, { inPlace: true });
      expect(a.dbs.createForImport).toHaveBeenCalledWith("user-1", expect.objectContaining({ username: "api", password: "api-pw" }));
      const b = harness({ fleet: f, sourceKind: "coolify", dbCreds: () => undefined, agentWs: down });
      await run(b, f, { inPlace: true });
      expect(b.dbs.createForImport).not.toHaveBeenCalled();
      expect(b.dbs.create).not.toHaveBeenCalled();
    });
  });

  it("surfaces a createForImport rejection as FAILED with its (fixed) message, no resource recorded", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f, dbCreds: creds });
    h.dbs.createForImport.mockRejectedValueOnce(new Error("invalid database image reference"));
    await run(h, f);
    const upd = dbTaskUpdate(h) ?? h.prisma.bulkTask.update.mock.calls.map((c) => c[0].data).find((d: Record<string, unknown>) => d.status === "FAILED");
    expect(upd).toEqual(expect.objectContaining({ status: "FAILED", output: "invalid database image reference" }));
    expect(upd.resourceId).toBeUndefined();
  });

  it("SECRET LEAK: the DB password / rootPassword never appear in any BulkTask write, the persisted plan/op meta, audit, logger or fleet", async () => {
    const f = dbFleet({ engine: "MYSQL", version: "8", image: "mysql:8" });
    const h = harness({ fleet: f, dbCreds: () => ({ user: "u", password: PW, rootPassword: ROOT_PW, database: "shop" }) });
    const logger = (h.svc as unknown as { logger: Record<string, (...a: unknown[]) => void> }).logger;
    const logSpies = (["log", "warn", "error", "debug", "verbose"] as const).map((m) => jest.spyOn(logger, m as never) as unknown as jest.SpyInstance);
    logSpies.forEach((sp) => sp.mockImplementation(() => undefined));
    await run(h, f);
    expect(h.dbs.createForImport).toHaveBeenCalledTimes(1); // the secret DID flow to the encrypting service...
    const everything = JSON.stringify({
      taskCreates: h.prisma.bulkTask.create.mock.calls,
      taskUpdates: h.prisma.bulkTask.update.mock.calls,
      opCreate: h.prisma.bulkOperation.create.mock.calls,
      opUpdate: h.prisma.bulkOperation.update.mock.calls,
      logs: logSpies.map((s) => s.mock.calls),
      audit: (h.svc as unknown as { audit: { log: jest.Mock } }).audit.log.mock.calls,
      discovered: await h.source.discover(),
    });
    for (const needle of [PW, ROOT_PW]) expect(everything).not.toContain(needle); // ...and nowhere else
  });

  it("is idempotent: a retry skips a DB a prior (live) op already imported — createForImport is not called again", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f, dbCreds: creds, priorImported: [{ itemRef: DB_ITEMREF, resourceId: "db-existing", resourceType: "database" }], liveDbIds: ["db-existing"] });
    await run(h, f);
    expect(h.dbs.createForImport).not.toHaveBeenCalled();
    expect(h.dbs.create).not.toHaveBeenCalled();
    expect(h.source.fetchDbCredentials).not.toHaveBeenCalled(); // the secret is not even fetched for a skipped DB
    expect(h.created.find((c) => c.data.itemRef === DB_ITEMREF)!.data.status).toBe("SKIPPED");
  });
});

describe("ImportExecutorService.applyRemote — project/environment tree (L5)", () => {
  const app = (sourceRef: string, name: string, tree: { projectRef?: string; environmentRef?: string } = {}) => ({
    sourceRef, name, kind: "git" as const, buildPack: "nixpacks" as const, git: { url: "o/r", branch: "main" }, ports: [3000], serverRef: "srv-a", env: [], volumes: [], domains: [], ...tree,
  });
  function treeFleet(): ForeignFleet {
    return {
      servers: [{ ref: "srv-a" }],
      apps: [app("laravel", "LaravelApp", { projectRef: "pj-dies", environmentRef: "env-dies" }), app("loose", "Loose")],
      databases: [{ sourceRef: "pg-1", name: "playdb", engine: "POSTGRES", version: "16", serverRef: "srv-a", projectRef: "pj-play", environmentRef: "env-play" }],
      services: [],
      volumes: [],
      sharedEnv: [],
      projects: [
        { ref: "pj-dies", name: "DiesDigital", tags: ["web"], description: "d", environments: [{ ref: "env-dies", name: "production", isDefault: true }] },
        { ref: "pj-play", name: "PlayTolk", tags: [], environments: [{ ref: "env-play", name: "production", isDefault: true }] },
      ],
      warnings: [],
    };
  }
  const dokployInput = (f: ForeignFleet) => ({ sourceKind: "dokploy" as const, sessionId: "sess-1", targetServerId: "srv-tugra", environmentId: "env-selected", planHash: planImport(f, { sourceKind: "dokploy" }).planHash });

  it("routes two projects' resources to two different environments; a ref-less resource uses input.environmentId", async () => {
    const f = treeFleet();
    const { svc, apps, dbs, projects, prisma } = harness({ fleet: f });
    await svc.apply("user-1", dokployInput(f));
    await flush();

    expect(projects.findOrCreateForImport).toHaveBeenCalledTimes(2);
    expect(projects.findOrCreateForImport).toHaveBeenCalledWith("user-1", "team-1", expect.objectContaining({ name: "DiesDigital", description: "d", tags: ["web"], environments: [{ name: "production", isDefault: true }] }));
    const envOf = (name: string) => (apps.create.mock.calls.find((c) => c[1].name === name)?.[1] as { environmentId?: string }).environmentId;
    const diesEnv = envOf("LaravelApp");
    const playEnv = (dbs.create.mock.calls[0][1] as { environmentId?: string }).environmentId;
    expect(diesEnv).toBeDefined();
    expect(playEnv).toBeDefined();
    expect(diesEnv).not.toBe(playEnv); // same env NAME "production", different projects → different Tugra environments
    expect(diesEnv).not.toBe("env-selected");
    expect(envOf("Loose")).toBe("env-selected"); // no ref → fallback
    // Names (never secrets) are recorded on op.meta.
    const meta = (prisma.bulkOperation.create.mock.calls[0][0] as { data: { meta: { projects: Array<{ project: string; projectCreated: boolean; environmentsCreated: string[] }> } } }).data.meta;
    expect(meta.projects.map((p) => p.project)).toEqual(["DiesDigital", "PlayTolk"]);
    expect(meta.projects[0]).toEqual(expect.objectContaining({ projectCreated: true, environmentsCreated: ["production"] }));
  });

  it("a source with no tree (coolify) never touches ProjectsService and keeps the single input.environmentId", async () => {
    const f = fleet();
    const { svc, apps, dbs, projects } = harness({ fleet: f });
    await svc.apply("user-1", { ...input(f), environmentId: "env-selected" });
    await flush();

    expect(projects.findOrCreateForImport).not.toHaveBeenCalled();
    expect((apps.create.mock.calls[0][1] as { environmentId?: string }).environmentId).toBe("env-selected");
    expect((dbs.create.mock.calls[0][1] as { environmentId?: string }).environmentId).toBe("env-selected");
  });

  it("a re-import REUSES the same projects/environments (no new ones created, same environment ids)", async () => {
    const f = treeFleet();
    const { svc, apps, projects, prisma } = harness({ fleet: f });
    await svc.apply("user-1", dokployInput(f));
    await flush();
    await svc.apply("user-1", dokployInput(f));
    await flush();

    const diesEnvs = apps.create.mock.calls.filter((c) => c[1].name === "LaravelApp").map((c) => (c[1] as { environmentId?: string }).environmentId);
    expect(diesEnvs).toHaveLength(2);
    expect(diesEnvs[0]).toBe(diesEnvs[1]);
    const metas = prisma.bulkOperation.create.mock.calls.map((c) => (c[0] as { data: { meta: { projects: Array<{ projectCreated: boolean; environmentsCreated: string[] }> } } }).data.meta.projects);
    expect(metas[0].every((p) => p.projectCreated)).toBe(true);
    expect(metas[1].every((p) => !p.projectCreated && p.environmentsCreated.length === 0)).toBe(true);
    expect(projects.findOrCreateForImport).toHaveBeenCalledTimes(4);
  });

  it("a project the caller cannot create DEGRADES: a fixed warning, its resources use input.environmentId", async () => {
    const f = treeFleet();
    const fail = jest.fn().mockRejectedValue(new Error("secret-ish prisma detail"));
    const { svc, apps, prisma } = harness({ fleet: f, findOrCreateProject: fail });
    await svc.apply("user-1", dokployInput(f));
    await flush();

    expect((apps.create.mock.calls.find((c) => c[1].name === "LaravelApp")![1] as { environmentId?: string }).environmentId).toBe("env-selected");
    const meta = (prisma.bulkOperation.create.mock.calls[0][0] as { data: { meta: { warnings: string[] } } }).data.meta;
    expect(meta.warnings).toHaveLength(2);
    expect(JSON.stringify(meta.warnings)).not.toContain("secret-ish");
  });
});

describe("ImportExecutorService.applyRemote — env flags", () => {
  async function applyWithSecrets(secrets: { values: Record<string, string>; flags?: Record<string, unknown> }) {
    const h = harness({ secrets: () => ({ ...secrets, unresolved: [] }) as never });
    const base = fleet();
    const f = { ...base, databases: [] } as unknown as ForeignFleet;
    h.source.discover.mockResolvedValue(f);
    const planHash = planImport(f, { sourceKind: "coolify" }).planHash;
    await h.svc.apply("user-1", { sourceKind: "coolify" as const, sessionId: "sess-1", targetServerId: "srv-tugra", planHash });
    await flush();
    const done = h.prisma.bulkTask.update.mock.calls.map((c: unknown[]) => c[0] as { data: Record<string, unknown> }).find((a) => a.data.resourceType === "application");
    const failed = h.prisma.bulkTask.update.mock.calls.map((c: unknown[]) => c[0] as { data: Record<string, unknown> }).find((a) => a.data.status === "FAILED");
    return { ...h, done, failed };
  }

  it("auto-flags a multiline value, carries Coolify's flags into create(), and notes dropped ones by key", async () => {
    const { apps, done } = await applyWithSecrets({ values: { PEM: "l1\nl2", API: "v", DOT: "x" }, flags: { API: { buildTime: true }, DOT: { runtime: false } } });
    const input = (apps.create as jest.Mock).mock.calls[0][1];
    expect(input.envFlags).toEqual({ PEM: { multiline: true }, API: { buildTime: true } });
    expect(String(done?.data.output)).toContain('env flags not carried: env var "DOT": runtime off flag not carried');
    expect(JSON.stringify(done?.data)).not.toContain("l1");
  });

  it("a line break on an unflaggable name FAILS the task naming the key only", async () => {
    const { apps, failed } = await applyWithSecrets({ values: { LD_PRELOAD: "SECRETVALUE\nx" } });
    expect(apps.create).not.toHaveBeenCalled();
    expect(String(failed?.data.output)).toContain('env var "LD_PRELOAD" has a line break but its name cannot be a multiline variable');
    expect(String(failed?.data.output)).not.toContain("SECRETVALUE");
  });
});


describe("ImportExecutorService — custom labels + inline Dockerfile (G3-C)", () => {
  const LEAK_DF = "FROM node:20\nRUN echo LEAK-DOCKERFILE-TEXT\n";
  const LEAK_VAL = "LEAK-LABEL-VALUE";
  const extrasFull = async () => ({
    unmapped: [],
    labels: [
      { key: "team", value: LEAK_VAL },
      { key: "traefik.http.middlewares.auth.basicauth.users", value: "admin:LEAK-HASH" },
      { key: "traefik.http.routers.web.middlewares", value: "auth" },
      { key: "traefik.enable", value: "true" },
    ],
    dockerfile: LEAK_DF,
  });
  const dockerApp = (over: Partial<ForeignApp> = {}): ForeignFleet => {
    const base = fleet();
    return {
      ...base,
      databases: [],
      apps: [{ ...base.apps[0], buildPack: "dockerfile", git: { url: "https://github.com/o/r.git", branch: "main", dockerfilePath: "/Dockerfile", baseDirectory: "/" }, dockerBuildTarget: "prod", sourceExtras: { labels: true, dockerfile: true }, ...over }],
    };
  };
  const doneTask = (h: ReturnType<typeof harness>) =>
    h.prisma.bulkTask.update.mock.calls.map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data).find((d: Record<string, unknown>) => d.status === "DONE" && d.resourceType === "application") as {
      result: { postCreate?: { applied: string[]; unmapped: Array<{ field: string; reason: string }> } } & Record<string, unknown>;
      output?: string;
    };

  it("an IP list Tugra refuses leaves the app closed to visitors, not open", async () => {
    const f = dockerApp();
    const labels = [{ key: "traefik.http.routers.r.middlewares", value: "ips" }, { key: "traefik.http.middlewares.ips.ipallowlist.sourcerange", value: "10.0.0.0/8" }];
    const h = harness({ fleet: f, appExtras: async () => ({ labels, unmapped: [] }) });
    h.apps.setDomainOptions.mockRejectedValueOnce(new Error("refused"));
    await run(h, f);
    expect(h.apps.setDomainOptions.mock.calls.map((c: unknown[]) => c[2])).toEqual([{ ipAllowlist: ["10.0.0.0/8"] }, { ipAllowlist: ["127.0.0.1/32"] }]);
    const r = doneTask(h);
    expect(r.result.postCreate!.applied).not.toContain("accessControl");
    expect(r.result.postCreate!.unmapped).toContainEqual(expect.objectContaining({ field: "accessControl", reasonCode: "access_control_closed" }));
  });

  it.each([
    ["could not be read", async () => { throw new Error("boom"); }],
    ["could not be parsed", async () => ({ unmapped: [{ field: "customLabels", reason: "x", reasonCode: "labels_unparsable" }] })],
  ])("labels that %s leave the app closed to visitors: nobody knows whether they limit who may open it", async (_n, appExtras) => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: appExtras as never });
    await run(h, f);
    expect(h.apps.setDomainOptions).toHaveBeenLastCalledWith("user-1", "app-new", { ipAllowlist: ["127.0.0.1/32"] });
    expect(doneTask(h).result.postCreate!.unmapped).toContainEqual(expect.objectContaining({ field: "accessControl", reasonCode: "access_control_unread" }));
    const open = harness({ fleet: f, appExtras: appExtras as never });
    open.apps.setDomainOptions.mockRejectedValue(new Error("no"));
    await run(open, f);
    expect(doneTask(open).result.postCreate!.unmapped).toContainEqual(expect.objectContaining({ field: "accessControl", reasonCode: "access_control_unread_open" }));
  });

  it("an app that could not be closed is never said to be closed", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: async () => ({ labels: [{ key: "traefik.http.routers.r.middlewares", value: "authelia@docker" }], unmapped: [] }) });
    h.apps.setDomainOptions.mockRejectedValue(new Error("no"));
    await run(h, f);
    const rows = doneTask(h).result.postCreate!.unmapped.filter((u) => u.field === "accessControl");
    expect(rows).toMatchObject([{ reasonCode: "access_control_dropped" }]);
  });

  it("a git+Dockerfile app gets ONE setBuild (inline + target + path + base) and setCustomLabels with only the filtered labels", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: extrasFull });
    await run(h, f);
    expect(h.source.fetchAppExtras).toHaveBeenCalledWith("app-1");
    expect(h.apps.setBuild).toHaveBeenCalledTimes(1);
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-new", { buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", dockerBuildTarget: "prod", baseDirectory: null, inlineDockerfile: LEAK_DF });
    expect(h.apps.setCustomLabels).toHaveBeenCalledTimes(1);
    expect(h.apps.setCustomLabels).toHaveBeenCalledWith("user-1", "app-new", { labels: { team: LEAK_VAL } });
    const r = doneTask(h);
    expect(r.result.postCreate!.applied).toEqual(expect.arrayContaining(["build", "inlineDockerfile", "customLabels"]));
    // dropped key NAMES are in the result and the note; values never
    const fields = r.result.postCreate!.unmapped.map((u) => u.field);
    expect(fields).toEqual(expect.arrayContaining(["customLabel:traefik.enable", "accessControl"]));
    // its password gate cannot be carried from a label: the app is closed to visitors instead of open to everyone
    expect(h.apps.setDomainOptions).toHaveBeenCalledWith("user-1", "app-new", { ipAllowlist: ["127.0.0.1/32"] });
    expect(r.output).toMatch(/config not carried: .*customLabel:traefik\.enable/);
  });

  const noRepo = () => dockerApp({ git: undefined, dockerBuildTarget: undefined, sourceExtras: { dockerfile: true }, autoDeploy: true });

  it("an app with no repository is created WITH its Dockerfile, and reads the source once", async () => {
    const f = noRepo();
    const h = harness({ fleet: f, appExtras: async () => ({ unmapped: [], dockerfile: LEAK_DF }) });
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledWith("user-1", expect.objectContaining({ source: "GIT", buildType: "DOCKERFILE", inlineDockerfile: LEAK_DF }));
    expect(h.apps.create.mock.calls[0][1]).not.toHaveProperty("gitUrl");
    expect(h.source.fetchAppExtras).toHaveBeenCalledTimes(1);
    expect(h.apps.setAutoDeploy).not.toHaveBeenCalled();
    expect(JSON.stringify(doneTask(h))).not.toContain("LEAK-DOCKERFILE-TEXT");
  });

  it.each([
    ["unreadable", undefined, "could not be read"],
    ["invalid", "RUN echo LEAK-DOCKERFILE-TEXT", "must be FROM"],
    ["oversized", `FROM a\n#${"x".repeat(49 * 1024)}`, "larger than 48 KiB"],
  ])("an app with no repository and an %s Dockerfile creates nothing and says why", async (_name, dockerfile, why) => {
    const f = noRepo();
    const h = harness({ fleet: f, appExtras: async () => ({ unmapped: [], ...(dockerfile ? { dockerfile } : {}) }) });
    await run(h, f);
    expect(h.apps.create).not.toHaveBeenCalled();
    const failed = h.prisma.bulkTask.update.mock.calls.map((c: unknown[]) => (c[0] as { data: { status?: string; output?: string } }).data).find((d: { status?: string }) => d.status === "FAILED");
    expect(failed?.output).toContain(why);
    expect(failed?.output).not.toContain("LEAK-DOCKERFILE-TEXT");
  });

  it("a rejected setBuild names the inlineDockerfile field with the fixed reason (task still DONE, no duplicate app)", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: extrasFull });
    h.apps.setBuild.mockRejectedValue(new Error(`boom ${LEAK_DF}`));
    await run(h, f);
    const r = doneTask(h);
    expect(r.result.postCreate!.unmapped).toEqual(expect.arrayContaining([
      { field: "build", reason: "Tugra rejected the setting — set it manually", reasonCode: "setting_rejected" },
      { field: "inlineDockerfile", reason: "Tugra rejected the setting. Set it manually", reasonCode: "inline_dockerfile_rejected" },
    ]));
    expect(r.result.postCreate!.applied).not.toContain("inlineDockerfile");
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(r)).not.toContain("LEAK-DOCKERFILE-TEXT");
  });

  it("setCustomLabels rejecting gives DONE + unmapped customLabels with the fixed reason", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: extrasFull });
    h.apps.setCustomLabels.mockRejectedValue(new Error(`bad ${LEAK_VAL}`));
    await run(h, f);
    const r = doneTask(h);
    expect(r.result.postCreate!.unmapped).toContainEqual({ field: "customLabels", reason: "Tugra rejected the setting — set it manually", reasonCode: "setting_rejected" });
    expect(JSON.stringify(r)).not.toContain(LEAK_VAL);
    expect(h.prisma.bulkTask.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
  });

  it("a fetchAppExtras failure still gives DONE + unmapped sourceExtras, one app, and no error text", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: async () => { throw new Error("GET https://coolify.internal/api/v1/applications/app-1 -> 403 LEAK-URL"); } });
    await run(h, f);
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    expect(h.apps.setCustomLabels).not.toHaveBeenCalled();
    const r = doneTask(h);
    expect(r.result.postCreate!.unmapped).toContainEqual({ field: "sourceExtras", reason: "could not read this app's labels or Dockerfile from the source; set them manually", reasonCode: "extras_read_failed" });
    expect(JSON.stringify(r)).not.toContain("LEAK-URL");
    // the target-only build is still applied from the fleet
    expect(h.apps.setBuild).toHaveBeenCalledWith("user-1", "app-new", expect.not.objectContaining({ inlineDockerfile: expect.anything() }));
  });

  it("no marker, a compose app, or a source without fetchAppExtras never calls it and leaves output/result byte-identical", async () => {
    // (a) no marker
    const f1 = dockerApp({ sourceExtras: undefined });
    const h1 = harness({ fleet: f1, appExtras: extrasFull });
    await run(h1, f1);
    expect(h1.source.fetchAppExtras).not.toHaveBeenCalled();
    // (b) compose app with a marker
    const base = fleet();
    const f2: ForeignFleet = { ...base, databases: [], apps: [{ ...base.apps[0], kind: "compose", buildPack: "dockercompose", composeFile: "services: {}", git: undefined, sourceExtras: { labels: true } }] };
    const h2 = harness({ fleet: f2, appExtras: extrasFull });
    await run(h2, f2);
    expect(h2.source.fetchAppExtras).not.toHaveBeenCalled();
    expect(doneTask(h2).result).not.toHaveProperty("postCreate");
    // (c) source without the method (Dokploy / local-docker)
    const f3 = dockerApp();
    const h3 = harness({ fleet: f3 });
    await run(h3, f3);
    const r3 = doneTask(h3);
    expect(r3.result.postCreate).toEqual({ applied: ["build"], unmapped: [] });
    expect(r3.output).toBeUndefined();
    expect(h3.apps.setCustomLabels).not.toHaveBeenCalled();
  });

  it("a retry after a failed create fetches extras and applies once (no duplicate setBuild)", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: extrasFull });
    h.apps.create.mockRejectedValueOnce(new Error("transient"));
    await run(h, f);
    expect(h.source.fetchAppExtras).not.toHaveBeenCalled(); // create failed first: nothing was fetched
    await run(h, f);
    expect(h.source.fetchAppExtras).toHaveBeenCalledTimes(1);
    expect(h.apps.setBuild).toHaveBeenCalledTimes(1);
    expect(h.apps.setCustomLabels).toHaveBeenCalledTimes(1);
  });

  it("LEAK: no label value, Dockerfile text or hash reaches the logger, the audit meta, or any task output/result", async () => {
    const f = dockerApp();
    const h = harness({ fleet: f, appExtras: extrasFull });
    const sinks = (["log", "warn", "error", "debug", "verbose"] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
    try {
      await run(h, f);
      const dump = JSON.stringify([
        h.prisma.bulkTask.create.mock.calls,
        h.prisma.bulkTask.update.mock.calls,
        h.prisma.bulkOperation.create.mock.calls,
        h.prisma.bulkOperation.update.mock.calls,
        h.audit.log.mock.calls,
        sinks.map((m) => m.mock.calls),
      ]);
      expect(dump).not.toMatch(/LEAK-LABEL-VALUE|LEAK-DOCKERFILE-TEXT|LEAK-HASH/);
      expect(dump).toContain("customLabel:traefik.enable"); // names are reported
    } finally {
      sinks.forEach((m) => m.mockRestore());
    }
  });
});

describe("ImportExecutorService — exact images (the image the source runs) in the apply input", () => {
  const D1 = `sha256:${"1".repeat(64)}`;
  const APP_REF = "app:srv-a:img-1";
  const imgFleet = (image = "getmeili/meilisearch:latest"): ForeignFleet => ({
    ...fleet(),
    databases: [],
    apps: [{ sourceRef: "img-1", name: "search", kind: "image", buildPack: "image", image, serverRef: "srv-a", env: [], volumes: [], domains: [] }],
  });
  const dbFleet = (over: Record<string, unknown> = {}): ForeignFleet => ({
    ...fleet(),
    apps: [],
    databases: [{ sourceRef: "db-1", name: "orders", engine: "POSTGRES", version: "16", serverRef: "srv-a", ...over }],
  });
  const withPins = (f: ForeignFleet, imagePins: Record<string, string>) => ({ ...input(f), imagePins });

  it("an image app is created on the exact image (repo:tag@sha256) it was given, and the plan hash the caller reviewed is untouched", async () => {
    const f = imgFleet();
    const h = harness({ fleet: f });
    const body = withPins(f, { [APP_REF]: `getmeili/meilisearch:latest@${D1}` });
    expect(body.planHash).toBe(input(f).planHash);
    await h.svc.apply("user-1", body);
    await flush();
    expect(h.apps.create).toHaveBeenCalledTimes(1);
    expect(h.apps.create.mock.calls[0][1]).toMatchObject({ source: "IMAGE", image: `getmeili/meilisearch:latest@${D1}` });
  });

  it("with no pin the image is exactly what the source writes (an old agent, an inventory without digests)", async () => {
    const f = imgFleet();
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.apps.create.mock.calls[0][1]).toMatchObject({ image: "getmeili/meilisearch:latest" });
  });

  it("a pin of another repository is never written into an app", async () => {
    const f = imgFleet();
    const h = harness({ fleet: f });
    await h.svc.apply("user-1", withPins(f, { [APP_REF]: `evil/other:latest@${D1}` }));
    await flush();
    expect(h.apps.create.mock.calls[0][1]).toMatchObject({ image: "getmeili/meilisearch:latest" });
  });

  it("a moving tag is pinned too: postgres:16-alpine of a database the source gives no image for is created on the exact image, not on the stock tag", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f });
    await h.svc.apply("user-1", withPins(f, { [DB_ITEMREF]: `postgres:16-alpine@${D1}` }));
    await flush();
    expect(h.dbs.create).not.toHaveBeenCalled();
    expect(h.dbs.createForImport).toHaveBeenCalledTimes(1);
    expect(h.dbs.createForImport.mock.calls[0][1]).toMatchObject({ engine: "POSTGRES", version: "16", image: `postgres:16-alpine@${D1}` });
  });

  it("a database whose credentials are carried keeps the exact image too, and its own custom image's repository is the only one a pin may replace", async () => {
    const f = dbFleet({ image: "pgvector/pgvector:pg16", credentials: { username: "u", database: "ordersdb", secretRef: "db-1" } });
    const creds = () => ({ user: "app_user", password: "pw-1", rootPassword: undefined, database: "ordersdb" });
    const ok = harness({ fleet: f, dbCreds: creds });
    await ok.svc.apply("user-1", withPins(f, { [DB_ITEMREF]: `pgvector/pgvector:pg16@${D1}` }));
    await flush();
    expect(ok.dbs.createForImport.mock.calls[0][1]).toMatchObject({ image: `pgvector/pgvector:pg16@${D1}`, password: "pw-1" });
    const other = harness({ fleet: f, dbCreds: creds });
    await other.svc.apply("user-1", withPins(f, { [DB_ITEMREF]: `postgres:16@${D1}` }));
    await flush();
    expect(other.dbs.createForImport.mock.calls[0][1]).toMatchObject({ image: "pgvector/pgvector:pg16" });
  });

  it("a database with no pin is created exactly as before (the engine's stock image)", async () => {
    const f = dbFleet();
    const h = harness({ fleet: f });
    await run(h, f);
    expect(h.dbs.create).toHaveBeenCalledTimes(1);
    expect(h.dbs.createForImport).not.toHaveBeenCalled();
  });

  it("the stale-plan guard still holds with exact images in the input: a changed source is a 409 and nothing is created", async () => {
    const f = imgFleet();
    const h = harness({ fleet: f });
    await expect(h.svc.apply("user-1", { ...withPins(f, { [APP_REF]: `getmeili/meilisearch:latest@${D1}` }), planHash: "0".repeat(32) })).rejects.toMatchObject({ response: { code: "plan_changed" } });
    expect(h.apps.create).not.toHaveBeenCalled();
  });

  it("a pin for an item that is not an app or a database of this plan is a 400 before anything is created", async () => {
    const f = imgFleet();
    const h = harness({ fleet: f });
    await expect(h.svc.apply("user-1", withPins(f, { "app:srv-a:nope": `x/y:1@${D1}` }))).rejects.toBeInstanceOf(BadRequestException);
    expect(h.apps.create).not.toHaveBeenCalled();
  });
});

describe("ImportExecutorService: GPU and compose deploy hooks", () => {
  const appWith = (over: Record<string, unknown>): ForeignFleet => {
    const base = fleet();
    return { ...base, databases: [], apps: [{ ...base.apps[0], ...over } as never] };
  };
  const outcome = (h: ReturnType<typeof harness>) => {
    const calls = (h.prisma.bulkTask.update as jest.Mock).mock.calls.map((c) => c[0].data).filter((d) => d.resourceType === "application");
    return calls[calls.length - 1].result.postCreate as { applied: string[]; unmapped: Array<{ field: string; reasonCode?: string; reasonParams?: Record<string, string> }> } | undefined;
  };
  const team = (h: ReturnType<typeof harness>, clusterId: string | null = null) => {
    Object.assign(h.prisma.application, { findUnique: jest.fn().mockResolvedValue({ clusterId, gpus: null }) });
  };

  it("sets the GPU access of the source through the limits setter", async () => {
    const f = appWith({ gpu: { deviceIds: "0,1" } });
    const h = harness({ fleet: f });
    team(h);
    await run(h, f);
    expect(h.apps.setLimits).toHaveBeenCalledWith("user-1", "app-new", { gpus: "device=0,1" });
    expect(outcome(h)!.applied).toContain("gpus");
  });

  it("does not store GPU access on a clustered app", async () => {
    const f = appWith({ gpu: {} });
    const h = harness({ fleet: f });
    team(h, "cluster-1");
    await run(h, f);
    expect(h.apps.setLimits).not.toHaveBeenCalled();
    expect(outcome(h)!.unmapped).toEqual([expect.objectContaining({ field: "gpus", reasonCode: "coolify_gpu_cluster" })]);
  });

  it("a back-fill keeps a GPU value set by hand (or one it cannot read), and fills an empty one", async () => {
    const f = appWith({ sourceExtras: { runOptions: true } });
    for (const [read, set] of [
      [() => Promise.resolve({ clusterId: null, gpus: "2" }), false],
      [() => Promise.reject(new Error("db")), false],
      [() => Promise.resolve({ clusterId: null, gpus: null }), true],
    ] as const) {
      const h = harness({ fleet: f });
      team(h);
      Object.assign(h.prisma.application, { findUnique: jest.fn().mockImplementation(read) });
      const res = await (h.svc as unknown as { applyPostCreateConfig: (...a: unknown[]) => Promise<{ unmapped: Array<{ field: string; reasonCode?: string }> }> }).applyPostCreateConfig(
        "user-1", "app-new", f.apps[0], "srv-1", { unmapped: [], runOptions: "--gpus device=0,1" }, new Set(["gpus"]),
      );
      if (set) expect(h.apps.setLimits).toHaveBeenCalledWith("user-1", "app-new", { gpus: "device=0,1" });
      else {
        expect(h.apps.setLimits).not.toHaveBeenCalled();
        expect(res.unmapped).toContainEqual(expect.objectContaining({ field: "gpus", reasonCode: "coolify_gpu_kept" }));
      }
    }
  });

  it("applies the deploy hooks of a compose app in its known service, carrying nothing else of the extras", async () => {
    const f = appWith({ kind: "compose", buildPack: "dockercompose", image: undefined, composeFile: "services:\n  web:\n    image: nginx\n", composeHookService: "web", sourceExtras: { hooks: true } });
    const h = harness({ fleet: f, appExtras: async () => ({ unmapped: [], runOptions: "--init", labels: [{ key: "a", value: "b" }], hooks: { before: "migrate" } }) });
    team(h);
    await run(h, f);
    expect(h.apps.setDeployHooks).toHaveBeenCalledWith("user-1", "app-new", "migrate", null, "web");
    expect(h.apps.setDockerOptions).not.toHaveBeenCalled();
    expect(outcome(h)).toEqual({ applied: expect.arrayContaining(["deployHooks"]), unmapped: [] });
  });
});
