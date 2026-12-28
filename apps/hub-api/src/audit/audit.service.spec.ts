import { Role } from "@prisma/client";
import { AuditService } from "./audit.service";
import { auditContext } from "./audit-context";
import { PrismaService } from "../prisma/prisma.service";

function make(prisma: Partial<PrismaService>) {
  return new AuditService(prisma as PrismaService);
}

describe("AuditService.log auth-context stamping", () => {
  it("stamps via + tokenId from the request context onto meta", async () => {
    const create = jest.fn().mockResolvedValue({});
    const svc = make({ auditLog: { create } } as unknown as PrismaService);
    await auditContext.run({ via: "pat", tokenId: "tok1" }, () => svc.log({ actor: "u1", action: "app.deploy", target: "a1", meta: { n: 1 } }));
    expect(create.mock.calls[0][0].data.meta).toEqual({ n: 1, via: "pat", tokenId: "tok1" });
  });

  it("stamps via:session (no tokenId) for a browser session", async () => {
    const create = jest.fn().mockResolvedValue({});
    const svc = make({ auditLog: { create } } as unknown as PrismaService);
    await auditContext.run({ via: "session" }, () => svc.log({ actor: "u1", action: "x" }));
    expect(create.mock.calls[0][0].data.meta).toEqual({ via: "session" });
  });

  it("records no via outside a request context (fire-and-forget log)", async () => {
    const create = jest.fn().mockResolvedValue({});
    const svc = make({ auditLog: { create } } as unknown as PrismaService);
    await svc.log({ actor: "u1", action: "x" });
    expect(create.mock.calls[0][0].data.meta).toBeUndefined();
  });
});

describe("AuditService.list filters", () => {
  it("applies action + date filters alongside the actor scope", async () => {
    const find = jest.fn().mockResolvedValue([]);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: find },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);
    await svc.list("u1", undefined, undefined, { action: "app.deploy", to: new Date("2026-10-10") });
    const where = find.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({ actor: "u1" });
    expect(where.AND[1].action).toBe("app.deploy");
    expect(where.AND[1].createdAt).toMatchObject({ lte: expect.any(Date) });
  });
});

describe("AuditService.listForTarget", () => {
  it("filters by target id + action/date, paginates, and sanitizes meta", async () => {
    const find = jest.fn().mockResolvedValue([
      { id: "l1", actor: "u1", action: "app.deploy", target: "a1", meta: { resetUrl: "SECRET", via: "pat" }, createdAt: new Date() },
    ]);
    const svc = make({
      auditLog: { findMany: find },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", email: "me@x.io" }]) },
    } as unknown as PrismaService);
    const page = await svc.listForTarget("a1", { action: "app.deploy", from: new Date("2026-10-01"), cursor: "c1" });
    const arg = find.mock.calls[0][0];
    expect(arg.where).toMatchObject({ target: "a1", action: "app.deploy", createdAt: { gte: expect.any(Date) } });
    expect(arg.cursor).toEqual({ id: "c1" });
    expect(page.entries[0].meta).toEqual({ via: "pat" }); // resetUrl stripped, actor resolved to email
    expect(page.entries[0].actor).toBe("me@x.io");
  });

  it("narrows to one actor when asked", async () => {
    const find = jest.fn().mockResolvedValue([]);
    await make({ auditLog: { findMany: find }, user: { findMany: jest.fn().mockResolvedValue([]) } } as unknown as PrismaService).listForTarget("s1", { actor: "u1" });
    expect(find.mock.calls[0][0].where).toMatchObject({ target: "s1", actor: "u1" });
  });
});

/** The team's resources the admin's view is narrowed to (one server, one app). */
function teamModels() {
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  return {
    server: { findMany: jest.fn().mockResolvedValue([{ id: "srv1" }]) },
    application: { findMany: jest.fn().mockResolvedValue([{ id: "app1" }]) },
    database: none, project: none, monitor: none, notificationChannel: none, backupDestination: none, gitSource: none,
    dnsCredential: none, registry: none, cloudCredential: none, statusPage: none, cluster: none, testProfile: none, testRun: none, observeSource: none, environment: none,
  };
}

describe("AuditService.list", () => {
  it("non-admins only see their own actions", async () => {
    const auditFind = jest.fn().mockResolvedValue([
      { id: "l1", actor: "u1", action: "app.deploy", target: "a1", meta: null, createdAt: new Date() },
    ]);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", email: "me@x.io" }]) },
    } as unknown as PrismaService);

    const { entries } = await svc.list("u1", "t1");
    expect(auditFind.mock.calls[0][0].where).toEqual({ AND: [{ actor: "u1" }, {}] });
    expect(entries[0].actor).toBe("me@x.io"); // resolved to email
  });

  it("strips sensitive keys from meta on read (a stray reset-link URL must not leak via the API)", async () => {
    const auditFind = jest.fn().mockResolvedValue([
      { id: "l1", actor: "u1", action: "auth.password.forgot", target: null, meta: { delivered: false, resetUrl: "https://x/reset?token=SECRET", email: "me@x.io" }, createdAt: new Date() },
    ]);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", email: "me@x.io" }]) },
    } as unknown as PrismaService);
    const { entries } = await svc.list("u1");
    expect(entries[0].meta).toEqual({ delivered: false, email: "me@x.io" }); // resetUrl stripped, rest kept
    expect(JSON.stringify(entries[0])).not.toContain("SECRET");
  });

  it("team admins see the other members' actions on this team only (never what a shared member did in another team), and all of their own", async () => {
    const membershipFind = jest
      .fn()
      .mockResolvedValueOnce([{ teamId: "t1", userId: "u1", role: Role.OWNER }]) // caller's memberships
      .mockResolvedValueOnce([{ userId: "u1" }, { userId: "u2" }]); // team members
    const auditFind = jest.fn().mockResolvedValue([
      { id: "l1", actor: "system", action: "notification.failed", target: "c1", meta: null, createdAt: new Date() },
    ]);
    const svc = make({
      membership: { findMany: membershipFind },
      ...teamModels(),
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);

    const { entries } = await svc.list("u1", "t1");
    expect(auditFind.mock.calls[0][0].where).toEqual({ AND: [{ OR: [{ actor: "u1" }, { actor: { in: ["u2"] }, target: { in: ["t1", "srv1", "app1"] } }] }, {}] });
    expect(entries[0].actor).toBe("system"); // non-user actor stays raw
  });

  it("falls back to own actions when not an admin of the requested team", async () => {
    const auditFind = jest.fn().mockResolvedValue([]);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);

    await svc.list("u1", "t1");
    expect(auditFind.mock.calls[0][0].where).toEqual({ AND: [{ actor: "u1" }, {}] });
  });

  it("returns nextCursor=null for a partial page (no more)", async () => {
    const auditFind = jest.fn().mockResolvedValue([
      { id: "l1", actor: "u1", action: "x", target: null, meta: null, createdAt: new Date() },
    ]);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);
    const page = await svc.list("u1", "t1");
    expect(page.nextCursor).toBeNull();
    expect(auditFind.mock.calls[0][0].take).toBe(100);
    expect(auditFind.mock.calls[0][0].cursor).toBeUndefined();
  });

  it("paginates with a cursor and returns the last id as nextCursor on a full page", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: `l${i}`, actor: "u1", action: "x", target: null, meta: null, createdAt: new Date() }));
    const auditFind = jest.fn().mockResolvedValue(full);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);
    const page = await svc.list("u1", "t1", "l50");
    expect(auditFind.mock.calls[0][0]).toMatchObject({ cursor: { id: "l50" }, skip: 1, take: 100 });
    expect(page.nextCursor).toBe("l99"); // last id of the full page
  });
});

describe("AuditService.exportEntries", () => {
  it("reads the first keyset batch with the actor scope + filters, no cursor, and sanitizes meta", async () => {
    const auditFind = jest.fn().mockResolvedValue([
      { id: "l1", actor: "u1", action: "instance.license", target: "singleton", meta: { resetUrl: "SECRET", via: "session" }, createdAt: new Date() },
    ]);
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", email: "me@x.io" }]) },
    } as unknown as PrismaService);
    const { entries, truncated } = await svc.exportEntries("u1", "t1", { action: "instance.license" });
    const arg = auditFind.mock.calls[0][0];
    expect(arg.where).toEqual({ AND: [{ actor: "u1" }, { action: "instance.license" }] }); // non-admin → self only
    expect(arg.take).toBe(1_000); // EXPORT_BATCH
    expect(arg.cursor).toBeUndefined(); // first batch has no cursor
    expect(truncated).toBe(false); // a partial batch means the table is exhausted
    expect(entries[0].meta).toEqual({ via: "session" }); // resetUrl stripped
    expect(entries[0].actor).toBe("me@x.io");
  });

  it("team admins export every member's actions", async () => {
    const membershipFind = jest
      .fn()
      .mockResolvedValueOnce([{ teamId: "t1", userId: "u1", role: Role.ADMIN }])
      .mockResolvedValueOnce([{ userId: "u1" }, { userId: "u2" }]);
    const auditFind = jest.fn().mockResolvedValue([]);
    const svc = make({
      membership: { findMany: membershipFind },
      ...teamModels(),
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);
    await svc.exportEntries("u1", "t1");
    expect(auditFind.mock.calls[0][0].where).toEqual({ AND: [{ OR: [{ actor: "u1" }, { actor: { in: ["u2"] }, target: { in: ["t1", "srv1", "app1"] } }] }, {}] });
  });

  it("advances the keyset cursor across full batches until the table is exhausted", async () => {
    const full = Array.from({ length: 1_000 }, (_, i) => ({ id: `a${i}`, actor: "u1", action: "x", target: null, meta: null, createdAt: new Date() }));
    const auditFind = jest
      .fn()
      .mockResolvedValueOnce(full) // a full batch → there may be more
      .mockResolvedValueOnce([]); // …then empty → done
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: auditFind },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", email: "me@x.io" }]) },
    } as unknown as PrismaService);
    const { entries, truncated } = await svc.exportEntries("u1");
    expect(auditFind).toHaveBeenCalledTimes(2);
    expect(auditFind.mock.calls[1][0]).toMatchObject({ cursor: { id: "a999" }, skip: 1 }); // keyset from last id
    expect(entries).toHaveLength(1_000);
    expect(truncated).toBe(false);
  });

  it("stops at the byte budget (not just the row cap) and flags truncated when rows carry large meta", async () => {
    const big = "x".repeat(1_000_000); // ~1 MB each → the ~25 MB budget trips well before any row cap
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: `b${i}`, actor: "u1", action: "x", target: null, meta: { blob: big }, createdAt: new Date() }));
    const svc = make({
      membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "t1", userId: "u1", role: Role.VIEWER }]) },
      auditLog: { findMany: jest.fn().mockResolvedValue(rows) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", email: "me@x.io" }]) },
    } as unknown as PrismaService);
    const { entries, truncated } = await svc.exportEntries("u1");
    expect(truncated).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.length).toBeLessThan(40); // budget stopped it before consuming all rows
  });
});

describe("AuditService.log meta cap", () => {
  it("truncates an oversized meta at write, keeping only the auth stamps + a marker", async () => {
    const create = jest.fn().mockResolvedValue({});
    const svc = make({ auditLog: { create } } as unknown as PrismaService);
    const huge = "y".repeat(20_000); // > META_MAX_BYTES (16 KB)
    await auditContext.run({ via: "pat", tokenId: "tok1" }, () => svc.log({ actor: "u1", action: "mcp.tools_call", meta: { args: huge } }));
    expect(create.mock.calls[0][0].data.meta).toEqual({ _truncated: true, via: "pat", tokenId: "tok1" });
  });

  it("leaves a normal-sized meta untouched", async () => {
    const create = jest.fn().mockResolvedValue({});
    const svc = make({ auditLog: { create } } as unknown as PrismaService);
    await svc.log({ actor: "u1", action: "app.deploy", meta: { n: 1 } });
    expect(create.mock.calls[0][0].data.meta).toEqual({ n: 1 });
  });
});

describe("AuditService.count", () => {
  const setup = () => {
    const run = jest.fn().mockResolvedValue(1);
    const prisma = { $executeRaw: run, $queryRawUnsafe: jest.fn().mockResolvedValue([]), apiToken: { findUnique: jest.fn().mockResolvedValue({ name: "ci", prefix: "tugra_pat_ab" }) } };
    return { run, prisma, svc: make(prisma as unknown as PrismaService) };
  };
  const entry = { actor: "u1", action: "api_token.denied", target: "tok1", teamId: "t1", tokenId: "tok1", tally: { name: "attempts", key: "mcp deploy_application · scope (deploy)" } };

  it("the first one is written at once, names the token and adds itself to the hour's row", async () => {
    const { run, svc } = setup();
    await svc.count(entry);
    const q = run.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(q.sql).toContain('ON CONFLICT ("bucket") WHERE "bucket" IS NOT NULL');
    expect(q.sql).toContain('"count" = a."count" + EXCLUDED."count"');
    const meta = JSON.parse(q.values.find((v) => typeof v === "string" && v.startsWith("{")) as string);
    expect(meta).toEqual({ via: "pat", tokenId: "tok1", tokenName: "ci", tokenPrefix: "tugra_pat_ab", attempts: { "mcp deploy_application · scope (deploy)": 1 } });
    await svc.onModuleDestroy();
  });

  it("repeats wait and are written as one with their number when the hub stops", async () => {
    const { run, svc } = setup();
    for (let i = 0; i < 200; i++) await svc.count(entry);
    expect(run).toHaveBeenCalledTimes(1);
    await svc.onModuleDestroy();
    expect(run).toHaveBeenCalledTimes(2);
    expect((run.mock.calls[1][0] as { values: unknown[] }).values).toContain(199);
  });

  it("never throws: what it counts must go on", async () => {
    const { run, svc } = setup();
    run.mockRejectedValue(new Error("database is down"));
    await expect(svc.count(entry)).resolves.toBeUndefined();
    await svc.onModuleDestroy();
  });

  it("one row that cannot be written does not take the others with it", async () => {
    const { run, svc } = setup();
    const other = { ...entry, target: "tok2", tokenId: "tok2" };
    for (const e of [entry, other, entry, other]) await svc.count(e);
    run.mockReset().mockRejectedValueOnce(new Error("no")).mockResolvedValue(1);
    await svc.onModuleDestroy();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("takes the token and the way in from the request when the entry does not say", async () => {
    const { run, svc } = setup();
    await auditContext.run({ via: "session" }, () => svc.count({ actor: "u1", action: "secret.read.app.env", target: "a1", teamId: "t1", meta: { names: 2 } }));
    const q = run.mock.calls[0][0] as { values: unknown[] };
    expect(JSON.parse(q.values.find((v) => typeof v === "string" && v.startsWith("{")) as string)).toEqual({ names: 2, via: "session" });
    await svc.onModuleDestroy();
  });
});
