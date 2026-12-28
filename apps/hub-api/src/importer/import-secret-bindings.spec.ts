import { ForbiddenException, UnprocessableEntityException } from "@nestjs/common";
import { setLicensedEdition } from "../common/edition";
import { MCP_TOOLS, type McpDeps } from "../mcp/mcp-tools";
import { ImporterController } from "./importer.controller";
import { ImportExecutorService } from "./import-executor.service";
import { ImportMappingService } from "./import-mapping.service";
import { docHash, hasSecretBindings, ImportMappingDocSchema, type ImportMappingDoc } from "./import-mapping";
import { planImport } from "./import-planner";
import type { ForeignFleet } from "./foreign-fleet";

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const APP = "app:srv-a:app-1";
const DB = "database:srv-a:db-1";
const COPIED = "copied-source-value";
const STORED = "stored-password-123";
const LOCATOR = "secret/web#API_KEY";
const FROM = { providerId: "prov-1", remoteKey: LOCATOR };

const doc = (d: Record<string, unknown>): ImportMappingDoc => ImportMappingDocSchema.parse({ version: 1, ...d });
const bindApp = doc({ items: { [APP]: { secrets: { API_KEY: FROM } } } });
const bindDb = doc({ items: { [DB]: { passwordFrom: FROM } } });

function fleet(): ForeignFleet {
  return {
    servers: [{ ref: "srv-a", name: "box" }],
    apps: [{ sourceRef: "app-1", name: "web", kind: "image", buildPack: "image", image: "nginx:1", serverRef: "srv-a", env: [{ key: "API_KEY" }, { key: "PLAIN" }], volumes: [], domains: [] }],
    databases: [{ sourceRef: "db-1", name: "Orders DB", engine: "POSTGRES", version: "16", serverRef: "srv-a" }],
    services: [],
    volumes: [],
    sharedEnv: [],
    warnings: [],
  };
}

function harness(over: { perms?: string[]; stores?: Array<{ id: string; kind: string }> } = {}) {
  const f = fleet();
  let seq = 0;
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue({ id: "srv-tugra", teamId: "team-1", clusterId: null }), findMany: jest.fn().mockResolvedValue([]) },
    secretProvider: { findMany: jest.fn().mockResolvedValue(over.stores ?? [{ id: "prov-1", kind: "vault" }]) },
    bulkOperation: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: "op-1" }), findUnique: jest.fn().mockResolvedValue({ cancelRequestedAt: null }), update: jest.fn().mockResolvedValue({}) },
    bulkTask: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: `task-${seq++}`, ...data })),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    application: { findMany: jest.fn().mockResolvedValue([]) },
    database: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    gitSource: { findMany: jest.fn().mockResolvedValue([]) },
    project: { findMany: jest.fn().mockResolvedValue([]) },
    importMapping: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
  };
  const source = {
    discover: jest.fn().mockResolvedValue(f),
    fetchSecrets: jest.fn().mockResolvedValue({ values: { API_KEY: COPIED, PLAIN: "x" }, unresolved: [] }),
    fetchDbCredentials: jest.fn().mockResolvedValue({ user: "u", password: "source-password", database: "srcdb" }),
    close: jest.fn().mockResolvedValue(undefined),
  };
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined), membershipPermissions: jest.fn().mockResolvedValue(new Set(over.perms ?? ["apps:config", "projects", "integrations"])) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const session = { id: "sess-1", teamId: "team-1", sourceKind: "coolify", baseUrl: "https://c.example.com", scopeKey: "" };
  const importer = { openSession: jest.fn().mockResolvedValue({ source, session }) };
  const apps = {
    create: jest.fn().mockResolvedValue({ id: "app-new", name: "web" }),
    remove: jest.fn().mockResolvedValue(undefined),
    setVolumes: jest.fn().mockResolvedValue(undefined),
    setNetworks: jest.fn().mockResolvedValue(undefined),
    rename: jest.fn().mockResolvedValue(undefined),
    setEnvironment: jest.fn().mockResolvedValue(undefined),
  };
  const dbs = {
    create: jest.fn().mockResolvedValue({ id: "db-new", name: "Orders DB" }),
    createPinned: jest.fn().mockResolvedValue({ id: "db-new", name: "Orders DB" }),
    createForImport: jest.fn().mockResolvedValue({ id: "db-new", name: "Orders DB" }),
    setLimits: jest.fn().mockResolvedValue(undefined),
    setSsl: jest.fn().mockResolvedValue(undefined),
  };
  const secretStores = { readOnce: jest.fn().mockResolvedValue({ value: STORED, provider: { id: "prov-1", kind: "vault" } }) };
  const secretRefs = { create: jest.fn().mockResolvedValue({ id: "ref-1" }) };
  const mappings = new ImportMappingService(prisma as never, access as never, audit as never);
  const svc = new ImportExecutorService(prisma as never, {} as never, access as never, audit as never, importer as never, apps as never, dbs as never, { revoke: jest.fn() } as never, {} as never, { upsertForImport: jest.fn() } as never, {} as never, { resolve: jest.fn().mockResolvedValue(new Map()) } as never, mappings, undefined, undefined, secretStores as never, secretRefs as never);
  const plan = planImport(f, { sourceKind: "coolify" });
  const base = { sourceKind: "coolify" as const, sessionId: "sess-1", targetServerId: "srv-tugra", planHash: plan.planHash };
  const resolve = (d: ImportMappingDoc) => mappings.resolve("user-1", session, f, plan, { id: "srv-tugra", teamId: "team-1" }, { mapping: d });
  const apply = async (d: ImportMappingDoc, opts?: { keepConsent: boolean }) => {
    const res = await resolve(d);
    const out = await svc.apply("user-1", { ...base, mapping: d, mappingHash: res.mappingHash } as never, opts as never);
    await flush();
    return out;
  };
  const updates = () => prisma.bulkTask.update.mock.calls.map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data);
  return { prisma, apps, dbs, audit, secretStores, secretRefs, resolve, apply, updates };
}

beforeAll(() => setLicensedEdition({ edition: "pro", expiresAt: Date.now() + 3_600_000 }));
afterAll(() => setLicensedEdition(null));

describe("import mapping: values read from a secret store", () => {
  it("leaves the hash of a mapping without them unchanged, and binds it with them", () => {
    const plain = doc({ items: { [APP]: { name: "x" } } });
    const bound = doc({ items: { [APP]: { name: "x", secrets: { API_KEY: FROM } } } });
    expect(hasSecretBindings(plain)).toBe(false);
    expect(hasSecretBindings(bound)).toBe(true);
    expect(docHash(bound)).not.toBe(docHash(plain));
  });

  it("the preview names the variables and the store, never a value", async () => {
    const h = harness();
    const res = await h.resolve(bindApp);
    const item = res.effective.find((e) => e.itemRef === APP)!;
    expect(item.envKeys).toEqual(["API_KEY", "PLAIN"]);
    expect(item.secrets).toEqual({ API_KEY: FROM });
    expect(res.conflicts.filter((c) => c.level === "error")).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(COPIED);
    expect(h.secretStores.readOnce).not.toHaveBeenCalled();
  });

  it("refuses a store of another team, an unknown variable, and a person without the permission", async () => {
    const codes = async (h: ReturnType<typeof harness>, d: ImportMappingDoc) => (await h.resolve(d)).conflicts.map((c) => c.code);
    expect(await codes(harness({ stores: [] }), bindApp)).toContain("secret.unavailable");
    expect(await codes(harness(), doc({ items: { [APP]: { secrets: { NOPE: FROM } } } }))).toContain("secret.key_unknown");
    const noRight = harness({ perms: ["apps:config", "projects"] });
    expect(await codes(noRight, bindApp)).toContain("secret.unavailable");
    expect(noRight.prisma.secretProvider.findMany).not.toHaveBeenCalled();
    await expect(noRight.apply(bindApp)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(noRight.apps.create).not.toHaveBeenCalled();
  });

  it("creates the app without the bound variable and binds it like a hand binding", async () => {
    const h = harness();
    await h.apply(bindApp);
    const input = h.apps.create.mock.calls[0][1] as { env?: Record<string, string> };
    expect(input.env).toEqual({ PLAIN: "x" });
    expect(h.secretRefs.create).toHaveBeenCalledWith("user-1", "app-new", { providerId: "prov-1", remoteKey: LOCATOR, envVar: "API_KEY" });
    const done = h.updates().find((d) => d.resourceType === "application")!;
    expect(done.status).toBe("DONE");
    expect(done.result).toEqual(expect.objectContaining({ boundEnvKeys: ["API_KEY"] }));
    const written = JSON.stringify([h.updates(), h.audit.log.mock.calls]);
    expect(written).not.toContain(COPIED);
    expect(written).not.toContain(STORED);
  });

  it("creates no app when the reference cannot be read", async () => {
    const h = harness();
    h.secretStores.readOnce.mockRejectedValue(new Error('could not read the secret from "vault": not found'));
    await h.apply(bindApp);
    expect(h.apps.create).not.toHaveBeenCalled();
    expect(h.secretRefs.create).not.toHaveBeenCalled();
    expect(JSON.stringify(h.updates())).toContain("no app was created: API_KEY");
  });

  it("removes the new app when the binding itself fails", async () => {
    const h = harness();
    h.secretRefs.create.mockRejectedValue(new Error("refused"));
    await h.apply(bindApp);
    expect(h.apps.remove).toHaveBeenCalledWith("user-1", "app-new");
    expect(JSON.stringify(h.updates())).toContain("no app was created");
  });

  it("creates a database with the stored password, and marks the source login as not carried", async () => {
    const h = harness();
    await h.apply(bindDb);
    expect(h.dbs.createForImport).toHaveBeenCalledWith("user-1", expect.objectContaining({ password: STORED }));
    const done = h.updates().find((d) => d.resourceType === "database")!;
    expect(done.result).toEqual(expect.objectContaining({ credentialsCarried: false, passwordFromStore: true }));
    expect(done.output).toContain("read from the secret store, not the source's");
    expect(JSON.stringify([h.updates(), h.audit.log.mock.calls])).not.toContain(STORED);
  });

  it("creates no database when the stored password is too short", async () => {
    const h = harness();
    h.secretStores.readOnce.mockResolvedValue({ value: "short", provider: { id: "prov-1", kind: "vault" } });
    await h.apply(bindDb);
    expect(h.dbs.createForImport).not.toHaveBeenCalled();
    expect(h.dbs.create).not.toHaveBeenCalled();
    expect(h.dbs.createPinned).not.toHaveBeenCalled();
    expect(h.updates()).toContainEqual(expect.objectContaining({ status: "FAILED", output: expect.stringContaining("too short") }));
  });

  it("is refused in a guided move, before anything is created", async () => {
    const h = harness();
    const e = await h.apply(bindApp, { keepConsent: true }).catch((x) => x);
    expect((e as UnprocessableEntityException).getResponse()).toMatchObject({ code: "import.secret_bindings_guided" });
    expect(h.prisma.bulkOperation.create).not.toHaveBeenCalled();
    expect(h.apps.create).not.toHaveBeenCalled();
  });
});

describe("who may send a mapping that binds a store", () => {
  const body = { sourceKind: "coolify", sessionId: "s1", targetServerId: "t", planHash: "h", mapping: bindApp, mappingHash: "m".repeat(32) };

  it("a token needs the write scope as well as deploy", async () => {
    const executor = { apply: jest.fn().mockResolvedValue({ opId: "op-1" }) };
    const ctl = new ImporterController({} as never, executor as never, {} as never, {} as never, {} as never, {} as never);
    expect(() => ctl.apply({ userId: "u1", scopes: ["deploy"] } as never, body as never)).toThrow(ForbiddenException);
    expect(executor.apply).not.toHaveBeenCalled();
    await ctl.apply({ userId: "u1", scopes: ["deploy", "write"] } as never, body as never);
    expect(executor.apply).toHaveBeenCalledTimes(1);
  });

  it("a choice of a compose stack counts the same", () => {
    const executor = { apply: jest.fn() };
    const ctl = new ImporterController({} as never, executor as never, {} as never, {} as never, {} as never, {} as never);
    const { mapping: _m, mappingHash: _h, ...plain } = body;
    expect(() => ctl.apply({ userId: "u1", scopes: ["deploy"] } as never, { ...plain, serviceChoices: { "service:srv:x": { secrets: { API_KEY: FROM } } } } as never)).toThrow(ForbiddenException);
    expect(executor.apply).not.toHaveBeenCalled();
  });

  it("the MCP import tool takes one with the write scope only", async () => {
    const executor = { apply: jest.fn().mockResolvedValue({ opId: "op-1" }) };
    const tool = MCP_TOOLS.find((t) => t.name === "import_apply")!;
    const call = (scopes: string[]) => Promise.resolve().then(() => tool.execute({ executor } as unknown as McpDeps, "u1", body, { scopes } as never));
    await expect(call(["deploy"])).rejects.toThrow(/write scope/);
    await expect(Promise.resolve().then(() => tool.execute({ executor } as unknown as McpDeps, "u1", body))).rejects.toThrow(/write scope/);
    expect(executor.apply).not.toHaveBeenCalled();
    await call(["deploy", "write"]);
    expect(executor.apply).toHaveBeenCalledWith("u1", expect.objectContaining({ mapping: expect.objectContaining({ version: 1 }) }));
  });
});
