import { spawnSync } from "node:child_process";
import { BadRequestException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import { AppDatabaseLinksService } from "./app-database-links.service";
import { connectionInfo } from "../databases/database-script";
import { redisDbIndexOf, redisDbIndexUnkeepable, withRedisDbIndex } from "./db-link";
import { LinkDatabaseSchema } from "./dto";
import { RedisRealLab, haveRedisServer } from "../backups/testing/redis-real-lab";
import type { PrismaService } from "../prisma/prisma.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { AuditService } from "../audit/audit.service";
import type { DatabasesService } from "../databases/databases.service";
import type { CryptoService } from "../crypto/crypto.service";

/**
 * Row R10 of the project-move matrix: an app that connects with `redis://…/3` keeps database 3 when its connection string is rewritten for the
 * copy. The string a link injects is built from the database (it has no path), so the number lives on the LINK; the project move's relink
 * hands it on (project-move-runner.service.spec.ts); here: the link remembers it (also from the variable it takes over), and the string it builds
 * puts the data in database 3 of a REAL redis-server.
 */
const app = { id: "app1", teamId: "t1", serverId: "s1", clusterId: null, source: "IMAGE", dockerOptions: null, isPreview: false } as unknown as Application;
const redisRow = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  name: "cache",
  teamId: "t1",
  serverId: "s1",
  engine: "REDIS",
  image: "redis:7",
  port: 6379,
  hostPort: null,
  credentials: "enc-creds",
  networkAliases: [],
  ...over,
});
const creds = { username: "default", password: "p4ssw0rdOK", database: "0" };

describe("the logical database of a Redis connection string", () => {
  it("is read from the path or the db= parameter, and written back after the host and port", () => {
    expect(redisDbIndexOf("redis://:pw@tugra_db_x:6379/3")).toBe(3);
    expect(redisDbIndexOf("redis://:pw@10.0.0.4:6379/12?timeout=5")).toBe(12);
    expect(redisDbIndexOf("rediss://:pw@h:6379?db=7")).toBe(7);
    expect(redisDbIndexOf("redis://:pw@h:6379")).toBeNull();
    expect(redisDbIndexOf("redis://:pw@h:6379/0")).toBeNull();
    expect(redisDbIndexOf("redis://:pw@h:6379/99999")).toBe(99999); // any non-negative number: the server's `databases` setting may be raised far past 16
    expect(redisDbIndexOf("postgres://u:p@h:5432/3")).toBeNull();
    expect(withRedisDbIndex("REDIS", "redis://:pw@tugra_db_x:6379", 3)).toBe("redis://:pw@tugra_db_x:6379/3");
    expect(withRedisDbIndex("KEYDB", "redis://:pw@tugra_db_x:6379", 15)).toBe("redis://:pw@tugra_db_x:6379/15");
    expect(withRedisDbIndex("REDIS", "redis://:pw@tugra_db_x:6379", null)).toBe("redis://:pw@tugra_db_x:6379");
    expect(withRedisDbIndex("REDIS", "redis://:pw@tugra_db_x:6379", 0)).toBe("redis://:pw@tugra_db_x:6379");
    expect(withRedisDbIndex("POSTGRES", "postgresql://u:p@h:5432/app", 3)).toBe("postgresql://u:p@h:5432/app");
  });
});

describe("a logical database above the default 16 (a server started with `databases 2048`)", () => {
  it("is read from the path and from db=, written back, and accepted by the link's own input schema", () => {
    expect(redisDbIndexOf("redis://:pw@h:6379/1024")).toBe(1024);
    expect(redisDbIndexOf("redis://:pw@h:6379/2047?timeout=5")).toBe(2047);
    expect(redisDbIndexOf("rediss://:pw@h:6379?db=1500")).toBe(1500);
    expect(withRedisDbIndex("REDIS", "redis://:pw@tugra_db_x:6379", 1024)).toBe("redis://:pw@tugra_db_x:6379/1024");
    expect(LinkDatabaseSchema.safeParse({ databaseId: "d", dbIndex: 2047 }).success).toBe(true);
    expect(LinkDatabaseSchema.safeParse({ databaseId: "d", dbIndex: -1 }).success).toBe(false);
  });
  it("`/?db=7` has an empty path: the query names the database (final review)", () => {
    expect(redisDbIndexOf("redis://:pw@h:6379/?db=7")).toBe(7);
    expect(redisDbIndexOf("redis://:pw@h:6379/?timeout=5&db=1500")).toBe(1500);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/?db=7")).toBe(false);
  });
  it("a path and a query that agree name that database; ones that differ cannot be determined, and a value that is not a Redis address says nothing (final review)", () => {
    expect(redisDbIndexOf("redis://:pw@h:6379/3?db=3")).toBe(3);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/3?db=3")).toBe(false);
    expect(redisDbIndexOf("redis://:pw@h:6379/3?db=5")).toBeNull();
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/3?db=5")).toBe(true);
    expect(redisDbIndexUnkeepable("oldhost:6379/5")).toBe(true);
    expect(redisDbIndexUnkeepable("")).toBe(true);
  });
  it("a value that names a database number the link cannot keep is said so (a path that is not a number, a number past what a column holds)", () => {
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/1024")).toBe(false);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/0")).toBe(false);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379")).toBe(false);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/")).toBe(false);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/cache")).toBe(true);
    expect(redisDbIndexUnkeepable("redis://:pw@h:6379/99999999999")).toBe(true);
    expect(redisDbIndexUnkeepable("rediss://:pw@h:6379?db=abc")).toBe(true);
    expect(redisDbIndexOf("redis://:pw@h:6379/99999999999")).toBeNull();
  });
});

describe("a Redis link keeps its logical database", () => {
  function deps(env: Record<string, string>, row: Record<string, unknown> = redisRow()) {
    const linkCreate = jest.fn().mockResolvedValue({});
    const tx = { application: { update: jest.fn().mockResolvedValue({}) }, appDatabaseLink: { create: linkCreate } };
    const prisma = {
      appMove: { findFirst: jest.fn().mockResolvedValue(null) },
      database: { findFirst: jest.fn().mockResolvedValue(row) },
      appDatabaseLink: {
        findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: "l1", envVar: "REDIS_URL", createdAt: new Date() }),
        findMany: jest.fn().mockResolvedValue([]),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: "l1", envVar: "REDIS_URL", createdAt: new Date(), dbIndex: null }),
      },
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const databases = { internalConnectionUri: (db: { id: string; engine: string }) => connectionInfo({ id: db.id, engine: db.engine, image: "redis:7", port: 6379, hostPort: null, credentials: creds } as never).uri } as unknown as DatabasesService;
    const svc = new AppDatabaseLinksService(prisma, access, audit, databases, { encrypt: (s: string) => s, decrypt: (s: string) => s } as unknown as CryptoService);
    jest.spyOn(svc as unknown as { loadApp: () => Promise<Application> }, "loadApp").mockResolvedValue({ ...app, environmentId: "e1", dbNetwork: true, envEnc: JSON.stringify(env) } as unknown as Application);
    jest.spyOn(svc as unknown as { requireDbAccess: () => Promise<void> }, "requireDbAccess").mockResolvedValue(undefined);
    return { svc, linkCreate };
  }

  it("a link made for a project move's copy carries the number it was given; a link that names none stores none", async () => {
    const a = deps({});
    await a.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", dbIndex: 3 });
    expect(a.linkCreate.mock.calls[0][0].data).toMatchObject({ appId: "app1", databaseId: "r1", envVar: "REDIS_URL", dbIndex: 3 });
    const b = deps({});
    await b.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL" });
    expect(b.linkCreate.mock.calls[0][0].data).not.toHaveProperty("dbIndex");
  });

  it("taking over the variable (adoptEnv) that said /3 keeps 3; an explicit number wins over it", async () => {
    const adopted = deps({ REDIS_URL: "redis://:old@oldhost:6379/3" });
    await adopted.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true });
    expect(adopted.linkCreate.mock.calls[0][0].data.dbIndex).toBe(3);
    const explicit = deps({ REDIS_URL: "redis://:old@oldhost:6379/3" });
    await explicit.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true, dbIndex: 5 });
    expect(explicit.linkCreate.mock.calls[0][0].data.dbIndex).toBe(5);
  });

  it("taking over a variable that says /1024 keeps 1024 (the old limit dropped it silently and deleted the variable)", async () => {
    const d = deps({ REDIS_URL: "redis://:old@oldhost:6379/1024" });
    await d.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true });
    expect(d.linkCreate.mock.calls[0][0].data.dbIndex).toBe(1024);
  });

  it("a variable whose database number cannot be kept is never deleted: the link is made beside it and nothing is adopted", async () => {
    const txUpdate = jest.fn().mockResolvedValue({});
    const d = deps({ REDIS_URL: "redis://:old@oldhost:6379/cache", OTHER: "1" });
    // the same harness, with the app update observed
    const prismaTx = (d.svc as unknown as { prisma: { $transaction: jest.Mock } }).prisma.$transaction;
    prismaTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn({ application: { update: txUpdate }, appDatabaseLink: { create: d.linkCreate } }));
    await d.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true });
    expect(txUpdate.mock.calls.filter((c) => "envEnc" in (c[0] as { data: object }).data)).toEqual([]); // the variables were not rewritten
    expect(d.linkCreate.mock.calls[0][0].data).not.toHaveProperty("dbIndex");
    // an explicit number says what to keep: then the variable is taken over as before
    const explicit = deps({ REDIS_URL: "redis://:old@oldhost:6379/cache" });
    const ptx = (explicit.svc as unknown as { prisma: { $transaction: jest.Mock } }).prisma.$transaction;
    const upd2 = jest.fn().mockResolvedValue({});
    ptx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn({ application: { update: upd2 }, appDatabaseLink: { create: explicit.linkCreate } }));
    await explicit.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true, dbIndex: 4 });
    expect(upd2.mock.calls.some((c) => "envEnc" in (c[0] as { data: object }).data)).toBe(true);
  });

  it("taking over `/?db=7` keeps 7; taking over an ambiguous or unreadable value deletes nothing (final review)", async () => {
    const d = deps({ REDIS_URL: "redis://:old@oldhost:6379/?db=7" });
    await d.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true });
    expect(d.linkCreate.mock.calls[0][0].data.dbIndex).toBe(7);
    for (const value of ["redis://:old@oldhost:6379/3?db=5", "oldhost:6379/5", ""]) {
      const x = deps({ REDIS_URL: value, OTHER: "1" });
      const upd = jest.fn().mockResolvedValue({});
      (x.svc as unknown as { prisma: { $transaction: jest.Mock } }).prisma.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn({ application: { update: upd }, appDatabaseLink: { create: x.linkCreate } }));
      await x.svc.create("u1", "app1", { databaseId: "r1", envVar: "REDIS_URL", adoptEnv: true });
      expect(upd.mock.calls.filter((c) => "envEnc" in (c[0] as { data: object }).data)).toEqual([]);
    }
  });

  it("a database number on a link to another engine is refused", async () => {
    const pg = deps({}, redisRow({ engine: "POSTGRES" }));
    await expect(pg.svc.create("u1", "app1", { databaseId: "r1", envVar: "DATABASE_URL", dbIndex: 3 })).rejects.toBeInstanceOf(BadRequestException);
    expect(pg.linkCreate).not.toHaveBeenCalled();
  });

  (haveRedisServer() ? it : it.skip)("the string the link injects puts an app's data in database 3 of a REAL server, and database 0 for a link without a number", async () => {
    const rl = new RedisRealLab();
    try {
      const port = rl.addServer("r1", { password: creds.password });
      const resolve = async (dbIndex: number | null) => {
        const prisma = { appDatabaseLink: { findMany: jest.fn().mockResolvedValue([{ envVar: "REDIS_URL", dbIndex, database: redisRow() }]) } } as unknown as PrismaService;
        const databases = { internalConnectionUri: (db: { id: string; engine: string }) => connectionInfo({ id: db.id, engine: db.engine, image: "redis:7", port: 6379, hostPort: null, credentials: creds } as never).uri } as unknown as DatabasesService;
        const svc = new AppDatabaseLinksService(prisma, {} as TeamAccessService, {} as AuditService, databases, {} as CryptoService);
        return (await svc.resolveLinkedEnv(app, new Set())).REDIS_URL;
      };
      const withNumber = await resolve(3);
      expect(withNumber).toMatch(/^redis:\/\/:p4ssw0rdOK@tugra_db_r1:6379\/3$/);
      // an app on the database's network reaches `tugra_db_r1:6379`; here the same string is pointed at the real server's port
      // (redis-cli sends an empty user name as `AUTH "" pw` and is refused; client libraries read `:pw@` as the default user, so the CLI is told it)
      const local = (u: string) => u.replace("tugra_db_r1:6379", `127.0.0.1:${port}`).replace("redis://:", "redis://default:");
      const run = (uri: string, ...cmd: string[]) => spawnSync(rl.cli, ["--no-auth-warning", "-u", local(uri), ...cmd], { encoding: "utf8" });
      expect(run(withNumber, "SET", "app-key", "v3").stdout.trim()).toBe("OK");
      expect(rl.run("r1", "-n", "3", "GET", "app-key").trim()).toBe("v3");
      expect(rl.run("r1", "-n", "0", "GET", "app-key").trim()).toBe("");
      const without = await resolve(null);
      expect(without).toMatch(/:6379$/);
      expect(run(without, "SET", "plain-key", "v0").stdout.trim()).toBe("OK");
      expect(rl.run("r1", "-n", "0", "GET", "plain-key").trim()).toBe("v0");
    } finally {
      rl.stop();
    }
  });
});
