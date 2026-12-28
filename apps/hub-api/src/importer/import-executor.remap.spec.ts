import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { ImportExecutorService } from "./import-executor.service";

const UUID = "3f1a9c0b2d4e6f8a1b3c5d7e";
const APPUUID = "aabbccddeeff00112233aabb";

type View = Record<string, unknown>;

function harness(opts: {
  op?: Record<string, unknown>;
  env?: Record<string, string>;
  apps?: Array<{ id: string; itemRef: string; name?: string; env: Record<string, string> }>;
  dbView?: View;
  dbGetError?: boolean;
  permissionThrows?: boolean;
  setEnvFailIds?: string[]; // appIds whose setEnv rejects (to exercise partial-write / undo-retry paths)
  appRows?: Record<string, { serverId?: string; clusterId?: string | null; source?: string; dockerOptions?: string | null; dbNetwork?: boolean; writeOnlyEnv?: string[] }>; // per-app eligibility overrides
  serverDbEngines?: string[]; // engines of the DBs on the server (exposure disclosure); default one POSTGRES
  setDbNetworkFailIds?: string[]; // appIds whose setDbNetwork rejects (link-failure path)
  dbTaskResult?: Record<string, unknown>; // the database task's result flags (credentialsCarried, ...)
  dbAliases?: string[]; // the Tugra database row's network aliases
  appTaskResult?: Record<string, unknown>; // extra fields of every app task's result (boundEnvKeys, ...)
} = {}) {
  const appList = opts.apps ?? [{ id: "app-1", itemRef: `app:_:${APPUUID}`, name: "web", env: opts.env ?? { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` } }];
  const op = {
    id: "op-1",
    kind: "import",
    actorId: "user-1",
    meta: { sourceKind: "coolify", serverId: "srv-1" },
    cancelRequestedAt: null,
    migrationTokenHash: null,
    migrationTokenExpiresAt: null,
    tasks: [
      { id: "t-db", status: "DONE", resourceType: "database", resourceId: "db-1", itemRef: `database:_:${UUID}`, result: opts.dbTaskResult ?? {} },
      ...appList.map((a) => ({ status: "DONE", resourceType: "application", resourceId: a.id, itemRef: a.itemRef, result: { name: a.name ?? a.id, ...opts.appTaskResult } })),
    ],
    ...opts.op,
  };
  const dbView: View = {
    id: "db-1",
    name: "appdb",
    engine: "POSTGRES",
    status: "NEW",
    port: 5432,
    internalHost: "tugra_db_1",
    username: "tugra",
    password: "NEWpw",
    database: "appdb",
    canWrite: true,
    ...opts.dbView,
  };
  const envById = new Map(appList.map((a) => [a.id, a.env]));
  const prisma = {
    bulkTask: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      update: jest.fn().mockImplementation(({ where, data }: { where: { id: string }; data: { result?: unknown } }) => {
        const t = (op.tasks as Array<{ id?: string; result?: unknown }>).find((x) => x.id === where.id);
        if (t && data.result !== undefined) t.result = data.result;
        return Promise.resolve(t);
      }),
    },
    bulkOperation: {
      findUnique: jest.fn().mockResolvedValue(op),
      update: jest.fn().mockImplementation(({ data }: { data: { meta: Record<string, unknown> } }) => {
        (op as { meta: unknown }).meta = data.meta;
        return Promise.resolve(op);
      }),
      // compare-and-set: apply only if where.meta.equals still matches the current op.meta (jsonb value
      // equality), mutating the shared `op` ref so a later read (undo after apply) sees the persisted record.
      updateMany: jest.fn().mockImplementation(({ where, data }: { where: { meta?: { equals?: unknown } }; data: { meta: Record<string, unknown> } }) => {
        const expected = where?.meta?.equals;
        if (expected !== undefined && JSON.stringify(expected) !== JSON.stringify(op.meta)) return Promise.resolve({ count: 0 });
        (op as { meta: unknown }).meta = data.meta;
        return Promise.resolve({ count: 1 });
      }),
    },
    server: { findUnique: jest.fn().mockResolvedValue({ id: "srv-1", teamId: "team-1" }) },
    // S4d-4 link eligibility: app rows (default co-located classic + unlinked) and the server's DB set.
    application: {
      findMany: jest.fn().mockImplementation(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            id,
            serverId: opts.appRows?.[id]?.serverId ?? "srv-1",
            clusterId: opts.appRows?.[id]?.clusterId ?? null,
            source: opts.appRows?.[id]?.source ?? "IMAGE",
            dockerOptions: opts.appRows?.[id]?.dockerOptions ?? null,
            dbNetwork: opts.appRows?.[id]?.dbNetwork ?? false,
            writeOnlyEnv: opts.appRows?.[id]?.writeOnlyEnv ?? [],
          })),
        ),
      ),
    },
    database: {
      findMany: jest.fn().mockImplementation((args?: { where?: { id?: unknown } }) =>
        Promise.resolve(args?.where?.id ? [{ id: "db-1", serverId: "srv-1", status: "RUNNING", ssl: false, networkAliases: opts.dbAliases ?? [] }] : (opts.serverDbEngines ?? ["POSTGRES"]).map((engine) => ({ engine }))),
      ),
    },
  };
  const access = {
    requirePermission: opts.permissionThrows
      ? jest.fn().mockRejectedValue(new ForbiddenException("denied"))
      : jest.fn().mockResolvedValue(undefined),
  };
  const apps = {
    getEnv: jest.fn().mockImplementation((_u: string, id: string) => Promise.resolve({ ...(envById.get(id) ?? {}) })),
    // write-through so an undo reads back exactly what the apply wrote (the real app store round-trips).
    setEnv: jest.fn().mockImplementation((_u: string, id: string, env: Record<string, string>) => {
      if (opts.setEnvFailIds?.includes(id)) return Promise.reject(new Error("write failed"));
      envById.set(id, { ...env });
      return Promise.resolve(undefined);
    }),
    setDbNetwork: jest.fn().mockImplementation((_u: string, id: string) =>
      opts.setDbNetworkFailIds?.includes(id) ? Promise.reject(new Error("link failed")) : Promise.resolve(undefined),
    ),
  };
  // the Tugra record's login, mutable: setLogin writes it and get() shows it (the real service decrypts the stored credentials)
  const rec = { username: dbView.username as string, password: dbView.password as string, database: dbView.database as string };
  const dbs = {
    get: opts.dbGetError ? jest.fn().mockRejectedValue(new Error("deleted")) : jest.fn().mockImplementation(() => Promise.resolve({ ...dbView, ...rec })),
    readLogin: jest.fn().mockImplementation(() => Promise.resolve({ ...rec })),
    setLogin: jest.fn().mockImplementation((_u: string, _id: string, l: { username: string; password: string; database: string }) => {
      if (rec.username === l.username && rec.password === l.password && rec.database === l.database) return Promise.resolve("same");
      Object.assign(rec, { username: l.username, password: l.password, database: l.database });
      return Promise.resolve("set");
    }),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  // an OPAQUE, reversible round-trip: the stored form hides the plaintext (base64) yet undo recovers it
  // exactly — faithful enough to prove the prior env is stored as ciphertext, not plaintext, in op.meta.
  const crypto = {
    encrypt: jest.fn((s: string) => `enc:${Buffer.from(s, "utf8").toString("base64")}`),
    decrypt: jest.fn((s: string) => Buffer.from(s.replace(/^enc:/, ""), "base64").toString("utf8")),
  };
  const svc = new ImportExecutorService(
    prisma as never,
    {} as never,
    access as never,
    audit as never,
    {} as never,
    apps as never,
    dbs as never,
    {} as never,
    crypto as never,
    {} as never, // gitSources (unused on this path)
    {} as never, // projects (unused on this path)
    {} as never, // gitLinkResolver (unused on this path)
  );
  return { svc, prisma, access, apps, dbs, audit, crypto, envById };
}

describe("ImportExecutorService.remapEnvPlan", () => {
  it("rotate: a fresh-cred Tugra DB → the app's DATABASE_URL is rewritten, secrets masked, planHash present", async () => {
    const { svc } = harness();
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.databases[0]).toMatchObject({ engine: "POSTGRES", mode: "rotate" });
    const change = plan.apps[0].changes.find((c) => c.key === "DATABASE_URL");
    expect(change?.rule).toBe("url");
    expect(change?.newMasked).toBe("postgres://tugra:***@tugra_db_1:5432/appdb");
    expect(change?.oldMasked).toBe(`postgres://appuser:***@${UUID}:5432/appdb`);
    expect(plan.planHash).toMatch(/^[a-f0-9]{64}$/);
    // NEVER leak a raw password
    expect(JSON.stringify(plan)).not.toContain("S3cr3t");
    expect(JSON.stringify(plan)).not.toContain("NEWpw");
  });

  it("a write-only variable is rewritten like the others and shown by its name only", async () => {
    const { svc } = harness({ appRows: { "app-1": { writeOnlyEnv: ["DATABASE_URL"] } } });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].changes).toEqual([expect.objectContaining({ key: "DATABASE_URL", oldMasked: "***", newMasked: "***" })]);
  });

  it("preserve: when the Tugra DB already carries the app's old creds, only the host is swapped", async () => {
    const { svc } = harness({ dbView: { username: "appuser", password: "S3cr3t", database: "appdb" } });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.databases[0].mode).toBe("preserve");
    const change = plan.apps[0].changes.find((c) => c.key === "DATABASE_URL");
    expect(change?.newMasked).toBe("postgres://appuser:***@tugra_db_1:5432/appdb");
    expect(JSON.stringify(plan)).not.toContain("S3cr3t");
  });

  it("reports a split *_PASSWORD it cannot confirm as needsManual (no half-rewrite)", async () => {
    const { svc } = harness({ env: { DB_HOST: UUID, DB_USER: "appuser", DB_PASSWORD: "S3cr3t" }, dbView: {} });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    const app = plan.apps[0];
    expect(app.changes.find((c) => c.key === "DB_HOST")?.newMasked).toBe("tugra_db_1");
    expect(app.needsManual).toContainEqual(expect.objectContaining({ key: "DB_PASSWORD" }));
  });

  it("the preview strips the raw newValue — a password carried in a URL QUERY never reaches the plan", async () => {
    // preserve keeps the app's own query creds in the RAW value; the preview must surface only the masked form.
    const { svc } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb?password=QueryPw` }, dbView: { username: "appuser", password: "S3cr3t", database: "appdb" } });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.databases[0].mode).toBe("preserve");
    expect(JSON.stringify(plan)).not.toContain("QueryPw");
    expect(JSON.stringify(plan)).not.toContain("newValue");
  });

  it("names a variable read from a secret store for a check by hand: it is not in the app env to be rewritten", async () => {
    const { svc } = harness({ env: { PLAIN: "x" }, appTaskResult: { boundEnvKeys: ["DATABASE_URL"] } });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].needsManual).toEqual([expect.objectContaining({ key: "DATABASE_URL", reason: "secret-store-bound" })]);
  });

  it("re-checks apps:config AND databases, and refuses when permission is denied", async () => {
    const { svc, access } = harness({ permissionThrows: true });
    await expect(svc.remapEnvPlan("user-1", "op-1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(access.requirePermission).toHaveBeenCalled();
  });

  it("refuses a non-Coolify (local-docker adopt) operation", async () => {
    const { svc } = harness({ op: { meta: { sourceKind: "local-docker", serverId: "srv-1" } } });
    await expect(svc.remapEnvPlan("user-1", "op-1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("two apps with DIFFERENT creds for the same DB → rotate (never a broken preserve from the first app)", async () => {
    // app-1 alone would preserve (its creds == the Tugra DB); app-2 carries a different role → forces rotate.
    const { svc } = harness({
      dbView: { username: "tugra", password: "NEWpw", database: "appdb" },
      apps: [
        { id: "app-1", itemRef: `app:_:${APPUUID}`, env: { DATABASE_URL: `postgres://tugra:NEWpw@${UUID}:5432/appdb` } },
        { id: "app-2", itemRef: "app:_:bbbb1111cccc2222dddd3333", env: { DATABASE_URL: `postgres://readonly:rpw@${UUID}:5432/appdb` } },
      ],
    });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.databases[0].mode).toBe("rotate");
  });

  it("R21: an env value pointing at a uuid-shaped container no plan item owns is needsManual, its own host and the plan's databases are not", async () => {
    const GHOST = "qrstuvwxyz0123456789abcd";
    const { svc } = harness({
      apps: [{ id: "app-1", itemRef: `app:_:${APPUUID}`, env: { DATABASE_URL: `postgres://appuser:pw@${UUID}:5432/appdb`, CACHE_URL: `redis://:pw@${GHOST}:6379/0`, SELF_URL: `http://${APPUUID}:3000` } }],
    });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    const keys = plan.apps[0].needsManual.map((n) => `${n.key}:${n.reason}`);
    expect(keys).toContain("CACHE_URL:unresolved-uuid-host");
    expect(keys.some((k) => k.startsWith("SELF_URL"))).toBe(false);
    expect(plan.apps[0].changes.map((c) => c.key)).toEqual(["DATABASE_URL"]);
    expect(JSON.stringify(plan)).not.toContain("pw@");
  });

  it("R2: an app's env that points at a CARRIED (previously unlisted) database container is rewritten to its new Tugra host, not reported", async () => {
    const GHOST = "qrstuvwxyz0123456789abcd";
    const { svc } = harness({
      op: {
        tasks: [
          { status: "DONE", resourceType: "database", resourceId: "db-1", itemRef: `database:srv-a:${GHOST}`, result: { carried: true, credentialsCarried: false } },
          { status: "DONE", resourceType: "application", resourceId: "app-1", itemRef: `app:srv-a:${APPUUID}`, result: { name: "web" } },
        ],
      },
      apps: [{ id: "app-1", itemRef: `app:srv-a:${APPUUID}`, name: "web", env: { DATABASE_URL: `postgres://appuser:S3cr3t@${GHOST}:5432/appdb`, REDIS_HOST: "zyxwvutsrq9876543210abcd" } }],
    });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].changes).toEqual([expect.objectContaining({ key: "DATABASE_URL", rule: "url", targetItemRef: `database:srv-a:${GHOST}`, newMasked: "postgres://tugra:***@tugra_db_1:5432/appdb" })]);
    // the container the plan still does not know is the one reported, with the stable code
    expect(plan.apps[0].needsManual).toEqual([expect.objectContaining({ key: "REDIS_HOST", reason: "unresolved-uuid-host" })]);
    expect(JSON.stringify(plan)).not.toContain("S3cr3t");
  });

  it("R2: a carried container with an operator-chosen (non-uuid) name is rewritten under a host-like key and reported under any other", async () => {
    const { svc } = harness({
      op: {
        tasks: [
          { status: "DONE", resourceType: "database", resourceId: "db-1", itemRef: "database:srv-a:redis-legacy", result: { carried: true, credentialsCarried: false } },
          { status: "DONE", resourceType: "application", resourceId: "app-1", itemRef: `app:srv-a:${APPUUID}`, result: { name: "web" } },
        ],
      },
      dbView: { engine: "REDIS", internalHost: "tugra_db_1", port: 6379 },
      apps: [{ id: "app-1", itemRef: `app:srv-a:${APPUUID}`, name: "web", env: { REDIS_HOST: "redis-legacy", REDIS_ADDR: "redis-legacy:6379", CACHE_DRIVER: "redis-legacy" } }],
    });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].changes.map((c) => `${c.key}:${c.rule}`).sort()).toEqual(["REDIS_ADDR:host-port", "REDIS_HOST:host"]);
    expect(plan.apps[0].needsManual).toEqual([expect.objectContaining({ key: "CACHE_DRIVER", reason: "contains-old-token", targetItemRef: "database:srv-a:redis-legacy" })]);
  });

  it("a DB that cannot be loaded is SKIPPED (preview does not throw) and its apps show target-unavailable", async () => {
    const { svc } = harness({ dbGetError: true });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.skipped).toContainEqual(expect.objectContaining({ itemRef: `database:_:${UUID}`, kind: "database", reason: "not-accessible" }));
    expect(plan.apps[0].needsManual).toContainEqual(expect.objectContaining({ key: "DATABASE_URL", reason: "target-unavailable" }));
  });

  it("is read-only: the preview reads env + DB facts but writes nothing (no setEnv, no meta update)", async () => {
    const { svc, apps, dbs, prisma } = harness();
    await svc.remapEnvPlan("user-1", "op-1");
    expect(apps.getEnv).toHaveBeenCalledWith("user-1", "app-1");
    expect(dbs.get).toHaveBeenCalledWith("user-1", "db-1");
    expect(apps.setEnv).not.toHaveBeenCalled();
    expect(prisma.bulkOperation.update).not.toHaveBeenCalled();
    expect(prisma.bulkOperation.updateMany).not.toHaveBeenCalled();
  });
});

describe("ImportExecutorService.remapEnvPlan — Dokploy host shape (L3)", () => {
  const DK_DB = "diesdigital-db-58tvyg";
  const DK_APP = "diesdigital-web-x1y2z3";
  const dokployOp = {
    meta: { sourceKind: "dokploy", serverId: "srv-1" },
    tasks: [
      { status: "DONE", resourceType: "database", resourceId: "db-1", itemRef: `database:_:${DK_DB}` },
      { status: "DONE", resourceType: "application", resourceId: "app-1", itemRef: `app:_:${DK_APP}`, result: { name: "web" } },
    ],
  };

  it("a Dokploy app's split DB_HOST=<appName> is rewritten to the Tugra DB internalHost (preview + apply)", async () => {
    const { svc, apps } = harness({
      op: dokployOp,
      apps: [{ id: "app-1", itemRef: `app:_:${DK_APP}`, name: "web", env: { DB_HOST: DK_DB, DB_PORT: "5432", DB_USER: "appuser", KEEP: "x" } }],
    });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    const change = plan.apps[0].changes.find((c) => c.key === "DB_HOST");
    expect(change).toMatchObject({ rule: "host", oldMasked: DK_DB, newMasked: "tugra_db_1" });
    const res = await svc.remapEnvApply("user-1", "op-1", plan.planHash);
    expect(res.applied).toBe(true);
    expect(apps.setEnv).toHaveBeenCalledWith("user-1", "app-1", expect.objectContaining({ DB_HOST: "tugra_db_1", KEEP: "x" }));
  });

  it("the SAME hyphenated env under sourceKind=coolify is NOT rewritten (uuid default shape preserved)", async () => {
    const { svc } = harness({
      op: { meta: { sourceKind: "coolify", serverId: "srv-1" }, tasks: dokployOp.tasks },
      apps: [{ id: "app-1", itemRef: `app:_:${DK_APP}`, name: "web", env: { DB_HOST: DK_DB } }],
    });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].changes.find((c) => c.key === "DB_HOST")).toBeUndefined();
  });
});

describe("ImportExecutorService.remapEnvApply + remapEnvUndo (S4d-3 — the first WRITE, confirm-gated)", () => {
  it("writes the rewritten env (merged, other keys kept), stores an undo snapshot, and returns a secret-free summary", async () => {
    const { svc, apps } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb`, KEEP_ME: "x" } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    const res = await svc.remapEnvApply("user-1", "op-1", planHash);
    expect(res.applied).toBe(true);
    expect(res.apps[0]).toMatchObject({ appId: "app-1", written: 1, keys: ["DATABASE_URL"], needsRedeploy: true });
    // the app store now holds the ROTATED raw url + the untouched companion key
    expect(apps.setEnv).toHaveBeenCalledWith("user-1", "app-1", { DATABASE_URL: "postgres://tugra:NEWpw@tugra_db_1:5432/appdb", KEEP_ME: "x" });
    // response carries counts/keys only — never a raw secret
    expect(JSON.stringify(res)).not.toContain("S3cr3t");
    expect(JSON.stringify(res)).not.toContain("NEWpw");
  });

  it("REFUSES (409) when confirmToken does not equal the fresh planHash — a stale diff is never written", async () => {
    const { svc, apps } = harness();
    await expect(svc.remapEnvApply("user-1", "op-1", "f".repeat(64))).rejects.toBeInstanceOf(ConflictException);
    expect(apps.setEnv).not.toHaveBeenCalled();
  });

  it("apply then undo restores each app's env to the exact pre-remap snapshot", async () => {
    const { svc, apps } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb`, KEEP_ME: "x" } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    const undo = await svc.remapEnvUndo("user-1", "op-1");
    expect(undo.undone).toBe(true);
    expect(undo.apps).toContainEqual(expect.objectContaining({ appId: "app-1" }));
    // the LAST setEnv restored the ORIGINAL env verbatim (secret recovered from the encrypted snapshot)
    expect(apps.setEnv).toHaveBeenLastCalledWith("user-1", "app-1", { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb`, KEEP_ME: "x" });
  });

  it("refuses a second apply while an un-undone remap exists (the undo baseline is never clobbered)", async () => {
    const { svc } = harness();
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    // a fresh plan over the now-rewritten env would re-plan to no changes; but the guard trips first.
    await expect(svc.remapEnvApply("user-1", "op-1", planHash)).rejects.toBeInstanceOf(ConflictException);
  });

  it("refuses undo when nothing has been applied (409)", async () => {
    const { svc } = harness();
    await expect(svc.remapEnvUndo("user-1", "op-1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("refuses to apply a plan that proposes no automatic rewrites (409), so an empty confirm is never a silent no-op", async () => {
    // an env that references no migrated DB → zero changes → nothing to apply.
    const { svc, apps } = harness({ env: { LOG_LEVEL: "info" } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await expect(svc.remapEnvApply("user-1", "op-1", planHash)).rejects.toBeInstanceOf(ConflictException);
    expect(apps.setEnv).not.toHaveBeenCalled();
  });

  it("the stored undo snapshot is encrypted at rest — no raw secret sits in op.meta", async () => {
    const { svc, prisma, crypto } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    expect(crypto.encrypt).toHaveBeenCalled();
    const metaWritten = prisma.bulkOperation.updateMany.mock.calls.at(-1)?.[0].data.meta;
    expect(JSON.stringify(metaWritten)).not.toContain("S3cr3t"); // the prior env is ciphertext in meta, not plaintext
  });

  it("persists the undo record BEFORE writing, so a mid-loop write failure stays fully reversible (Fix A)", async () => {
    const { svc, prisma } = harness({
      setEnvFailIds: ["app-2"], // the 2nd app's write fails after the 1st already wrote
      apps: [
        { id: "app-1", itemRef: `app:_:${APPUUID}`, name: "web", env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` } },
        { id: "app-2", itemRef: "app:_:bbbb1111cccc2222dddd3333", name: "api", env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` } },
      ],
    });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    const res = await svc.remapEnvApply("user-1", "op-1", planHash);
    expect(res.applied).toBe(false); // partial
    expect(res.apps.map((a) => a.appId)).toEqual(["app-1"]);
    expect(res.failed).toContainEqual(expect.objectContaining({ appId: "app-2" }));
    // the undo commit (an atomic CAS, before any setEnv) already covers BOTH apps → reversible.
    const committed = prisma.bulkOperation.updateMany.mock.calls[0][0].data.meta;
    expect(committed.remapUndo.apps.map((a: { appId: string }) => a.appId).sort()).toEqual(["app-1", "app-2"]);
    expect(committed.remapUndo.undoneAt).toBeUndefined();
  });

  it("undo reverts ONLY the remapped keys, preserving env vars added after apply (Fix D)", async () => {
    const { svc, apps, envById } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb`, KEEP: "x" } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    envById.set("app-1", { ...(envById.get("app-1") as Record<string, string>), FEATURE_FLAG: "on" }); // operator edits AFTER apply
    await svc.remapEnvUndo("user-1", "op-1");
    const final = apps.setEnv.mock.calls.at(-1)?.[2] as Record<string, string>;
    expect(final.DATABASE_URL).toBe(`postgres://appuser:S3cr3t@${UUID}:5432/appdb`); // remapped key reverted
    expect(final.FEATURE_FLAG).toBe("on"); // the post-apply edit is KEPT (no blind whole-env replace)
    expect(final.KEEP).toBe("x");
  });

  it("undo that fails transiently keeps the app pending (undoneAt unset) and a retry restores it (Fix C)", async () => {
    const { svc, apps, prisma } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    apps.setEnv.mockRejectedValueOnce(new Error("blip")); // the undo's setEnv blips once
    const first = await svc.remapEnvUndo("user-1", "op-1");
    expect(first.undone).toBe(false);
    const meta1 = prisma.bulkOperation.updateMany.mock.calls.at(-1)?.[0].data.meta;
    expect(meta1.remapUndo.undoneAt).toBeUndefined(); // NOT consumed — apply stays blocked
    expect(meta1.remapUndo.apps).toHaveLength(1); // still pending for retry
    const second = await svc.remapEnvUndo("user-1", "op-1"); // retry
    expect(second.undone).toBe(true);
    const meta2 = prisma.bulkOperation.updateMany.mock.calls.at(-1)?.[0].data.meta;
    expect(meta2.remapUndo.undoneAt).toBeTruthy();
  });

  it("undo DROPS an app that no longer exists (NotFound) and still consumes the record (Fix C)", async () => {
    const { svc, apps } = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    apps.getEnv.mockRejectedValueOnce(new NotFoundException("app deleted")); // the app is gone at undo time
    const res = await svc.remapEnvUndo("user-1", "op-1");
    expect(res.undone).toBe(true); // a gone app has nothing to restore → record consumed, not stranded
    expect(res.failed).toContainEqual(expect.objectContaining({ appId: "app-1" }));
  });
});

describe("ImportExecutorService — DB-network link (S4d-4 part B)", () => {
  it("preview: an eligible co-located classic app WILL link, and discloses the server's DB exposure set", async () => {
    const { svc } = harness();
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    const dbn = plan.apps[0].dbNetwork!;
    expect(dbn).toMatchObject({ willLink: true, serverDbCount: 1, hasUnauthEngine: false });
    expect(dbn.databases).toContain(`database:_:${UUID}`);
    expect(dbn.reason).toBeUndefined();
  });

  it("preview: a swarm app will NOT link (reason=swarm) and is flagged needs-manual, env still rewritten", async () => {
    const { svc } = harness({ appRows: { "app-1": { clusterId: "c1" } } });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].dbNetwork).toMatchObject({ willLink: false, reason: "swarm" });
    expect(plan.apps[0].needsManual).toContainEqual(expect.objectContaining({ reason: "dbnet-unsupported-topology" }));
    expect(plan.apps[0].changes.find((c) => c.key === "DATABASE_URL")).toBeDefined(); // env is still rewritten
  });

  it("preview: a libSQL DB on the server raises the unauthenticated-engine exposure flag", async () => {
    const { svc } = harness({ serverDbEngines: ["POSTGRES", "LIBSQL"] });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.apps[0].dbNetwork).toMatchObject({ serverDbCount: 2, hasUnauthEngine: true });
  });

  it("apply: links an eligible app via setDbNetwork(true) and reports linked=true", async () => {
    const { svc, apps } = harness();
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    const res = await svc.remapEnvApply("user-1", "op-1", planHash);
    expect(apps.setDbNetwork).toHaveBeenCalledWith("user-1", "app-1", true);
    expect(res.apps[0].linked).toBe(true);
    expect(res.applied).toBe(true);
  });

  it("apply: a swarm app's env is written but it is NOT linked (setDbNetwork never called)", async () => {
    const { svc, apps } = harness({ appRows: { "app-1": { clusterId: "c1" } } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    const res = await svc.remapEnvApply("user-1", "op-1", planHash);
    expect(apps.setEnv).toHaveBeenCalled();
    expect(apps.setDbNetwork).not.toHaveBeenCalled();
    expect(res.apps[0].linked).toBe(false);
  });

  it("apply: a link failure is reported (linkFailed) but never discards the successful env write", async () => {
    const { svc, apps } = harness({ setDbNetworkFailIds: ["app-1"] });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    const res = await svc.remapEnvApply("user-1", "op-1", planHash);
    expect(apps.setEnv).toHaveBeenCalled(); // env written
    expect(res.linkFailed).toContainEqual(expect.objectContaining({ appId: "app-1" }));
    expect(res.applied).toBe(false);
    expect(res.apps[0].linked).toBe(false);
  });

  it("in place, an app whose database keeps the source's name joins the database network although no value is rewritten", async () => {
    const env = { DB_HOST: UUID, DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` };
    const h = harness({ env, dbAliases: [UUID], dbTaskResult: { credentialsCarried: true }, op: { meta: { sourceKind: "coolify", serverId: "srv-1", inPlace: true } } });
    const plan = await h.svc.remapEnvPlan("user-1", "op-1");
    const res = await h.svc.remapEnvApply("user-1", "op-1", plan.planHash);
    expect(h.apps.setDbNetwork).toHaveBeenCalledWith("user-1", "app-1", true);
    expect(h.apps.setEnv).not.toHaveBeenCalled(); // nothing to rewrite: the env is not touched
    expect(res.apps[0]).toMatchObject({ linked: true, written: 0 });
    expect(h.envById.get("app-1")).toEqual(env);
  });

  it("apply then undo reverses the link (restores the prior dbNetwork flag)", async () => {
    const { svc, apps } = harness(); // prior dbNetwork=false
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash);
    await svc.remapEnvUndo("user-1", "op-1");
    expect(apps.setDbNetwork).toHaveBeenCalledWith("user-1", "app-1", false); // restored to prior
  });

  it("planHash covers the link set: a change in the server's DB count yields a different hash (drift → 409 on apply)", async () => {
    const h1 = (await harness({ serverDbEngines: ["POSTGRES"] }).svc.remapEnvPlan("user-1", "op-1")).planHash;
    const h2 = (await harness({ serverDbEngines: ["POSTGRES", "REDIS"] }).svc.remapEnvPlan("user-1", "op-1")).planHash;
    expect(h1).not.toBe(h2);
  });

  it("planHash reflects the unauthenticated-engine exposure even at the SAME DB count (a libSQL appearing changes it)", async () => {
    const h1 = (await harness({ serverDbEngines: ["POSTGRES", "MYSQL"] }).svc.remapEnvPlan("user-1", "op-1")).planHash;
    const h2 = (await harness({ serverDbEngines: ["POSTGRES", "LIBSQL"] }).svc.remapEnvPlan("user-1", "op-1")).planHash;
    expect(h1).not.toBe(h2);
  });

  it("an app ALREADY linked before the apply is never reversed by undo (apply didn't change its flag)", async () => {
    const { svc, apps } = harness({ appRows: { "app-1": { dbNetwork: true } } });
    const { planHash } = await svc.remapEnvPlan("user-1", "op-1");
    await svc.remapEnvApply("user-1", "op-1", planHash); // setDbNetwork(true) is a no-op here
    await svc.remapEnvUndo("user-1", "op-1");
    // undo only ever UNLINKS what the apply linked; a pre-existing link is left intact → no false call.
    expect(apps.setDbNetwork).not.toHaveBeenCalledWith("user-1", "app-1", false);
  });
});

describe("a database created with the login it HAS at the source is only ever moved to its new host", () => {
  const REAL = { username: "appuser", password: "S3cr3t", database: "appdb" };

  it("credentialsCarried is preserve, whatever the apps' variables look like: split variables and a second role are never rotated", async () => {
    const env = { DATABASE_URL: `postgres://other:Pw2@${UUID}:5432/appdb`, DB_USER: "appuser", DB_PASSWORD: "S3cr3t", DB_HOST: UUID };
    const rotated = await harness({ env }).svc.remapEnvPlan("user-1", "op-1");
    expect(rotated.databases[0].mode).toBe("rotate"); // a fresh login: the apps are rewritten to it
    const { svc } = harness({ env, dbTaskResult: { credentialsCarried: true } });
    const plan = await svc.remapEnvPlan("user-1", "op-1");
    expect(plan.databases[0].mode).toBe("preserve");
    const rewritten = plan.apps[0].changes.map((c) => c.newMasked).join(" ");
    expect(rewritten).toContain("tugra_db_1");
    expect(rewritten).not.toContain("tugra:"); // user, password and database name stay exactly as they were
    expect(JSON.stringify(plan)).not.toMatch(/NEWpw|S3cr3t|Pw2/);
  });

  it("a copy names the app that signs in as a second role (the new database does not have that user); an in-place takeover, which keeps the data directory, does not", async () => {
    const env = { DATABASE_URL: `postgres://other:Pw2@${UUID}:5432/appdb` };
    const copy = await harness({ env, dbTaskResult: { credentialsCarried: true } }).svc.remapEnvPlan("user-1", "op-1");
    expect(copy.apps[0].needsManual).toEqual([expect.objectContaining({ key: "(db-role)", reason: "db-role-missing" })]);
    expect(copy.apps[0].changes).toHaveLength(1); // the host is still moved
    expect(JSON.stringify(copy)).not.toMatch(/Pw2|S3cr3t/);
    const inPlace = await harness({ env, dbTaskResult: { credentialsCarried: true }, op: { meta: { sourceKind: "coolify", serverId: "srv-1", inPlace: true } } }).svc.remapEnvPlan("user-1", "op-1");
    expect(inPlace.apps[0].needsManual).toEqual([]);
    // the database's own login is not a second role
    const own = await harness({ env: { DATABASE_URL: `postgres://tugra:NEWpw@${UUID}:5432/appdb` }, dbTaskResult: { credentialsCarried: true } }).svc.remapEnvPlan("user-1", "op-1");
    expect(own.apps[0].needsManual).toEqual([]);
  });

  it("in place, a database that still answers to the source's name keeps the app's host as it is (a tugra_db_ name would fail a strict host check)", async () => {
    const env = { DB_HOST: UUID, DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb` };
    const inPlace = await harness({ env, dbAliases: [UUID], dbTaskResult: { credentialsCarried: true }, op: { meta: { sourceKind: "coolify", serverId: "srv-1", inPlace: true } } }).svc.remapEnvPlan("user-1", "op-1");
    expect(inPlace.apps[0].changes).toEqual([]);
    // the app still reaches the database by that name, which only resolves on the database network: it joins it
    expect(inPlace.apps[0].dbNetwork).toMatchObject({ willLink: true });
    // without the alias the host moves to the Tugra container as before
    const moved = await harness({ env, dbTaskResult: { credentialsCarried: true }, op: { meta: { sourceKind: "coolify", serverId: "srv-1", inPlace: true } } }).svc.remapEnvPlan("user-1", "op-1");
    expect(moved.apps[0].changes.length).toBeGreaterThan(0);
    // and a copy (not in place) always moves it
    const copy = await harness({ env, dbAliases: [UUID], dbTaskResult: { credentialsCarried: true } }).svc.remapEnvPlan("user-1", "op-1");
    expect(copy.apps[0].changes.length).toBeGreaterThan(0);
  });

  it("repairs a run that is already past REMAP_ENV: the record gets the data's login, the remap is taken back and applied again host-only, the apps hold their own credentials", async () => {
    const h = harness();
    const plan = await h.svc.remapEnvPlan("user-1", "op-1");
    await h.svc.remapEnvApply("user-1", "op-1", plan.planHash);
    expect(h.envById.get("app-1")!.DATABASE_URL).toBe("postgres://tugra:NEWpw@tugra_db_1:5432/appdb"); // the live failure: the fresh login in the apps
    const r = await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL);
    expect(r).toEqual({ result: "aligned", staleApps: 0 });
    expect(h.envById.get("app-1")!.DATABASE_URL).toBe("postgres://appuser:S3cr3t@tugra_db_1:5432/appdb"); // original user and password, only the host moved
    expect((await h.dbs.readLogin()).password).toBe("S3cr3t");
    const task = (h.prisma.bulkOperation.findUnique as jest.Mock).mock.results[0].value;
    expect((await task).tasks[0].result).toMatchObject({ credentialsCarried: true, loginRepair: "done" });
    // the next plan is preserve, the remap is applied again (undoable), and nothing the audit holds is a value
    const after = await h.svc.remapEnvPlan("user-1", "op-1").catch(() => null);
    expect(after === null || after.databases[0].mode === "preserve").toBe(true);
    expect(JSON.stringify(h.audit.log.mock.calls)).not.toMatch(/NEWpw|S3cr3t/);
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "import.db_login_aligned", meta: expect.objectContaining({ databaseId: "db-1", remapRepaired: true, staleApps: 0 }) }));
  });

  it("an app whose variables were set back to the source's values gets the remap applied again, only to this import's own databases; with no remap applied nothing happens", async () => {
    const h = harness();
    expect(await h.svc.remapEnvReapply("user-1", "op-1")).toBe("nothing");
    expect(h.apps.setEnv).not.toHaveBeenCalled();
    const plan = await h.svc.remapEnvPlan("user-1", "op-1");
    await h.svc.remapEnvApply("user-1", "op-1", plan.planHash);
    // the owner's repair put the source's own value back (the Coolify host of THIS import's database), and a foreign host stays as it is
    h.envById.set("app-1", { ...h.envById.get("app-1")!, DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb`, FOREIGN_URL: "postgres://x:y@k60kmns0inotexx30ssmknw0:5432/other" });
    expect(await h.svc.remapEnvReapply("user-1", "op-1")).toBe("applied");
    expect(h.envById.get("app-1")!.DATABASE_URL).toContain("@tugra_db_1:5432/");
    expect(h.envById.get("app-1")!.FOREIGN_URL).toBe("postgres://x:y@k60kmns0inotexx30ssmknw0:5432/other");
  });

  it("what the repair writes goes in AFTER the undo and BEFORE the new plan: the undo's restore of the old value never wins, and a failing step is thrown after the remap is applied again", async () => {
    const h = harness();
    const plan = await h.svc.remapEnvPlan("user-1", "op-1");
    await h.svc.remapEnvApply("user-1", "op-1", plan.planHash);
    const seen: string[] = [];
    const own = `postgres://appuser:S3cr3t@${UUID}:5432/appdb`;
    // a value written BEFORE the call is put back to the snapshot by the undo (the record the remap was applied over: the wrong one too)
    h.envById.set("app-1", { ...h.envById.get("app-1")!, DATABASE_URL: "postgres://x:y@k60kmns0inotexx30ssmknw0:5432/other" });
    const res = await h.svc.remapEnvReapply("user-1", "op-1", async () => {
      seen.push(h.envById.get("app-1")!.DATABASE_URL);
      h.envById.set("app-1", { ...h.envById.get("app-1")!, DATABASE_URL: `${own}?sslmode=disable` });
    });
    expect(seen).toEqual([own]);
    expect(res).toBe("applied");
    expect(h.envById.get("app-1")!.DATABASE_URL).toMatch(/@tugra_db_1:5432\/appdb/);
    expect(h.envById.get("app-1")!.DATABASE_URL).toContain("sslmode=disable");
    // with no remap applied the step still runs, once, and nothing else happens
    const none = harness();
    let ran = 0;
    expect(await none.svc.remapEnvReapply("user-1", "op-1", async () => void (ran += 1))).toBe("nothing");
    expect(ran).toBe(1);
    // a step that throws: the plan is applied again first, then the error comes out
    await expect(h.svc.remapEnvReapply("user-1", "op-1", async () => { throw new Error("write failed"); })).rejects.toThrow("write failed");
  });

  it("is idempotent: the same login again, with the apps in order, writes nothing", async () => {
    const h = harness();
    const plan = await h.svc.remapEnvPlan("user-1", "op-1");
    await h.svc.remapEnvApply("user-1", "op-1", plan.planHash);
    await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL);
    const writes = h.apps.setEnv.mock.calls.length;
    expect(await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL)).toEqual({ result: "same", staleApps: 0 });
    expect(h.apps.setEnv.mock.calls.length).toBe(writes);
  });

  it("before any remap was applied nothing in the apps changes: the record is aligned and the task marks the login as carried, so the remap that comes is preserve", async () => {
    const h = harness();
    const r = await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL);
    expect(r.result).toBe("aligned");
    expect(h.apps.setEnv).not.toHaveBeenCalled();
    expect((await h.svc.remapEnvPlan("user-1", "op-1")).databases[0].mode).toBe("preserve");
  });

  it("a crash after the record was set resumes: the pending repair is finished by the next call", async () => {
    const h = harness();
    const plan = await h.svc.remapEnvPlan("user-1", "op-1");
    await h.svc.remapEnvApply("user-1", "op-1", plan.planHash);
    // the record was aligned and the task flagged, but the apps were not repaired yet
    await h.dbs.setLogin("u", "db-1", REAL);
    (h.prisma.bulkTask.update as jest.Mock)({ where: { id: "t-db" }, data: { result: { credentialsCarried: true, loginRepair: "pending" } } });
    const r = await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL);
    expect(r.result).toBe("aligned");
    expect(h.envById.get("app-1")!.DATABASE_URL).toBe("postgres://appuser:S3cr3t@tugra_db_1:5432/appdb");
  });

  it("an app that still holds the old fresh password after the repair is counted, never hidden", async () => {
    const h = harness({ env: { DATABASE_URL: `postgres://appuser:S3cr3t@${UUID}:5432/appdb`, EXTRA_SECRET: "NEWpw" } });
    const r = await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL);
    expect(r.staleApps).toBe(1);
  });

  it("a login with no user or database name (the Redis family) is set with the record's own names, and only the password counts as changed", async () => {
    const h = harness();
    const r = await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", { username: "", password: "S3cr3t", database: "" });
    expect(r.result).toBe("aligned");
    const sent = h.dbs.setLogin.mock.calls[0][2] as { username: string; database: string };
    expect(sent.username).toBe("tugra");
    expect(sent.database).not.toBe("");
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "import.db_login_aligned", meta: expect.objectContaining({ fields: ["password"] }) }));
  });

  it("refuses a database that is not in the op, and one whose record is up (nothing is written)", async () => {
    const h = harness();
    expect(await h.svc.alignDatabaseLogin("user-1", "op-1", "db-x", REAL)).toEqual({ result: "failed", staleApps: 0 });
    h.dbs.setLogin.mockResolvedValueOnce("running");
    expect((await h.svc.alignDatabaseLogin("user-1", "op-1", "db-1", REAL)).result).toBe("failed");
    expect(h.apps.setEnv).not.toHaveBeenCalled();
  });
});
