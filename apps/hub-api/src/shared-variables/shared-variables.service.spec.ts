import { SetSharedVarSchema } from "./dto";
import { setCountedSink, type CountedEntry } from "../audit/counted-entries";
import { ForbiddenException } from "@nestjs/common";
import { SharedVariablesService } from "./shared-variables.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";

const ALL_PERMS = new Set([
  "apps:deploy",
  "apps:config",
  "databases",
  "backups",
  "servers:manage",
  "servers:ops",
  "terminal",
  "bulk",
  "monitors",
  "projects",
  "integrations",
  "variables",
]);

const audit = { log: jest.fn() } as unknown as AuditService;
const crypto = {
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.replace(/^enc:/, ""),
} as unknown as CryptoService;

function make(prisma: Partial<PrismaService>, access: Partial<TeamAccessService>) {
  return new SharedVariablesService(prisma as PrismaService, access as TeamAccessService, audit, crypto);
}

describe("SharedVariablesService", () => {
  it("forbids a viewer from setting a variable", async () => {
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    await expect(make({}, access).upsert("u1", "t1", "FOO", "bar")).rejects.toThrow(/nope/);
  });

  it("encrypts the value on upsert", async () => {
    let saved: Record<string, unknown> = {};
    const prisma = {
      sharedVariable: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockImplementation(({ create }) => {
          saved = create;
          return Promise.resolve({ id: "v1", teamId: "t1", key: "FOO", createdAt: new Date(), ...create });
        }),
      },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const v = await make(prisma, access).upsert("u1", "t1", "FOO", "bar");
    expect(saved.valueEnc).toBe("enc:bar");
    expect(v.value).toBe("bar");
  });

  it("hides values AND reports canWrite=false for non-write members", async () => {
    const prisma = {
      sharedVariable: { findMany: jest.fn().mockResolvedValue([{ id: "v1", teamId: "t1", key: "FOO", valueEnc: "enc:bar", createdAt: new Date() }]) },
    } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set()]])) } as unknown as TeamAccessService;
    const list = await make(prisma, access).list("u1", "t1");
    expect(list[0].value).toBeNull();
    expect(list[0].canWrite).toBe(false);
  });

  it("reveals values AND reports canWrite=true for writers", async () => {
    const prisma = {
      sharedVariable: { findMany: jest.fn().mockResolvedValue([{ id: "v1", teamId: "t1", key: "FOO", valueEnc: "enc:bar", createdAt: new Date() }]) },
    } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])) } as unknown as TeamAccessService;
    const list = await make(prisma, access).list("u1", "t1");
    expect(list[0].value).toBe("bar");
    expect(list[0].canWrite).toBe(true);
  });

  describe("list(?q)", () => {
    // A WRITER (ALL_PERMS) so the decrypted `value` is actually populated in the view — the exact condition
    // under which a value-oracle would be possible if `value` were searchable.
    const twoVars = () => {
      const prisma = {
        sharedVariable: {
          findMany: jest.fn().mockResolvedValue([
            { id: "v1", teamId: "t1", key: "FOO", valueEnc: "enc:bar", createdAt: new Date() },
            { id: "v2", teamId: "t1", key: "DB_PASSWORD", valueEnc: "enc:supersecret", createdAt: new Date() },
          ]),
        },
      } as unknown as PrismaService;
      const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])) } as unknown as TeamAccessService;
      return make(prisma, access);
    };

    it("filters by KEY (case-insensitive)", async () => {
      expect((await twoVars().list("u1", "t1", "db")).map((v) => v.key)).toEqual(["DB_PASSWORD"]);
    });

    it("NEVER matches on the decrypted value — a query equal to a secret value returns nothing", async () => {
      expect(await twoVars().list("u1", "t1", "supersecret")).toEqual([]);
    });

    it("returns all when q is absent (non-breaking)", async () => {
      expect((await twoVars().list("u1", "t1")).length).toBe(2);
    });
  });

  it("resolvedMap decrypts all team variables", async () => {
    const prisma = {
      sharedVariable: { findMany: jest.fn().mockResolvedValue([
        { key: "A", valueEnc: "enc:1" },
        { key: "B", valueEnc: "enc:two" },
      ]) },
    } as unknown as PrismaService;
    expect(await make(prisma, {}).resolvedMap("t1")).toEqual({ A: "1", B: "two" });
  });
});

describe("SharedVariablesService: project and environment scopes", () => {
  const row = (o: object) => ({ id: "v1", key: "K", valueEnc: "enc:secret", createdAt: new Date(), ...o });
  function setup(opts: { reach?: boolean } = {}) {
    const prisma = {
      project: { findFirst: jest.fn(async ({ where }) => (where.id === "p1" && where.teamId === "t1" ? { id: "p1" } : null)) },
      environment: { findFirst: jest.fn(async ({ where }) => (where.id === "e1" && where.project.teamId === "t1" ? { projectId: "p1" } : null)) },
      sharedVariable: { findMany: jest.fn(), upsert: jest.fn(), delete: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
      projectVariable: { findMany: jest.fn().mockResolvedValue([row({ projectId: "p1" })]), upsert: jest.fn(async ({ create }) => row(create)), delete: jest.fn(), findUnique: jest.fn(async ({ where }) => (where.id === "pv" ? row({ projectId: "p1", project: { teamId: "t1" } }) : null)) },
      environmentVariable: { findMany: jest.fn().mockResolvedValue([row({ environmentId: "e1" })]), upsert: jest.fn(async ({ create }) => row(create)), delete: jest.fn(), findUnique: jest.fn(async ({ where }) => (where.id === "ev" ? row({ environmentId: "e1", environment: { project: { teamId: "t1" } } }) : null)) },
    };
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
      requirePermission: jest.fn().mockResolvedValue(undefined),
      requireProjectAccess: jest.fn(async () => { if (opts.reach === false) throw new ForbiddenException("no access to this project"); }),
    };
    return { prisma, access, svc: make(prisma as unknown as PrismaService, access as unknown as TeamAccessService) };
  }

  it("writes to the scope's own table, never to the team's", async () => {
    const { svc, prisma } = setup();
    expect(await svc.upsert("u1", "t1", "K", "v", { projectId: "p1" })).toMatchObject({ teamId: "t1", projectId: "p1", environmentId: null });
    expect(await svc.upsert("u1", "t1", "K", "v", { environmentId: "e1" })).toMatchObject({ projectId: null, environmentId: "e1" });
    expect(prisma.projectVariable.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { projectId: "p1", key: "K", valueEnc: "enc:v", valueChangedAt: expect.any(Date) } }));
    expect(prisma.environmentVariable.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { environmentId: "e1", key: "K", valueEnc: "enc:v", valueChangedAt: expect.any(Date) } }));
    expect(prisma.sharedVariable.upsert).not.toHaveBeenCalled();
  });

  it("refuses a project or environment of another team, on read and on write", async () => {
    const { svc, prisma } = setup();
    for (const scope of [{ projectId: "p-other" }, { environmentId: "e-other" }]) {
      await expect(svc.list("u1", "t1", undefined, scope)).rejects.toThrow(/not found in this team/);
      await expect(svc.upsert("u1", "t1", "K", "v", scope)).rejects.toThrow(/not found in this team/);
    }
    expect(prisma.projectVariable.upsert).not.toHaveBeenCalled();
    expect(prisma.environmentVariable.upsert).not.toHaveBeenCalled();
  });

  it("a member limited to other projects cannot list, set or delete", async () => {
    const { svc, prisma } = setup({ reach: false });
    await expect(svc.list("u1", "t1", undefined, { environmentId: "e1" })).rejects.toThrow(/no access/);
    await expect(svc.upsert("u1", "t1", "K", "v", { projectId: "p1" })).rejects.toThrow(/no access/);
    await expect(svc.remove("u1", "pv")).rejects.toThrow(/no access/);
    await expect(svc.remove("u1", "ev")).rejects.toThrow(/no access/);
    expect(prisma.projectVariable.delete).not.toHaveBeenCalled();
    expect(prisma.environmentVariable.delete).not.toHaveBeenCalled();
  });

  it("deletes by id from the table that holds it", async () => {
    const { svc, prisma } = setup();
    await svc.remove("u1", "ev");
    expect(prisma.environmentVariable.delete).toHaveBeenCalledWith({ where: { id: "ev" } });
    expect(prisma.sharedVariable.delete).not.toHaveBeenCalled();
    await expect(svc.remove("u1", "nope")).rejects.toThrow(/not found/);
  });

  it("the schema takes a project or an environment, not both", () => {
    expect(SetSharedVarSchema.safeParse({ teamId: "t", projectId: "p", environmentId: "e", key: "K", value: "v" }).success).toBe(false);
    expect(SetSharedVarSchema.safeParse({ teamId: "t", environmentId: "e", key: "K", value: "v" }).success).toBe(true);
  });
});

describe("SetSharedVarSchema — single-line values", () => {
  it("rejects a newline / carriage return / NUL with the legacy message", () => {
    for (const value of ["a\nb", "a\rb", "a\u0000b"]) {
      const r = SetSharedVarSchema.safeParse({ teamId: "t", key: "K", value });
      expect(r.success).toBe(false);
      expect(r.success ? "" : r.error.issues[0].message).toBe("environment value must not contain a newline");
    }
    expect(SetSharedVarSchema.safeParse({ teamId: "t", key: "K", value: "plain value" }).success).toBe(true);
  });
});

describe("SharedVariablesService: write-only variables", () => {
  const seen: CountedEntry[] = [];
  beforeEach(() => {
    seen.length = 0;
    setCountedSink((e) => seen.push(e));
  });
  afterEach(() => setCountedSink(null));

  function setup(old: { valueEnc: string; writeOnly: boolean } | null) {
    const rows = [
      { id: "v1", teamId: "t1", key: "OPEN", valueEnc: "enc:readable", writeOnly: false, createdAt: new Date() },
      { id: "v2", teamId: "t1", key: "HIDDEN", valueEnc: "enc:nobody-reads-this", writeOnly: true, createdAt: new Date() },
    ];
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const upsert = jest.fn(async ({ create, update }) => ({ id: "v2", createdAt: new Date(), writeOnly: false, ...(old ? { ...old, key: create.key, ...update } : create) }));
    const prisma = { sharedVariable: { findMany: jest.fn().mockResolvedValue(rows), updateMany, upsert, findUnique: jest.fn().mockResolvedValue(old) } } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])), requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    return { updateMany, upsert, svc: make(prisma, access) };
  }

  it("the list names it without its value, and only a returned value counts as read", async () => {
    const { svc, updateMany } = setup(null);
    const list = await svc.list("u1", "t1");
    expect(list.map((v) => [v.key, v.value, v.writeOnly])).toEqual([["OPEN", "readable", false], ["HIDDEN", null, true]]);
    expect(updateMany).toHaveBeenCalledWith({ where: { id: { in: ["v1"] } }, data: { lastReadAt: expect.any(Date) } });
    expect(seen).toEqual([{ actor: "u1", action: "secret.read.variables", target: "t1", teamId: "t1", meta: { names: 1 } }]);
  });

  it("a token that gets the names only has read nothing", async () => {
    const { svc, updateMany } = setup(null);
    expect(await svc.list("u1", "t1", undefined, {}, { valuesLeave: false })).toHaveLength(2);
    expect(updateMany).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it("a date that cannot be written does not stop the list", async () => {
    const { svc, updateMany } = setup(null);
    updateMany.mockRejectedValue(new Error("down"));
    expect(await svc.list("u1", "t1")).toHaveLength(2);
  });

  it("setting it answers without the value, and the audit entry has none either", async () => {
    const { svc } = setup(null);
    (audit.log as jest.Mock).mockClear();
    expect(await svc.upsert("u1", "t1", "HIDDEN", "brand-new-value", {}, true)).toMatchObject({ key: "HIDDEN", value: null, writeOnly: true });
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("brand-new-value");
  });

  it("a client that knows nothing of the mark changes the value and keeps it hidden", async () => {
    const { svc, upsert } = setup({ valueEnc: "enc:old", writeOnly: true });
    expect(await svc.upsert("u1", "t1", "HIDDEN", "new")).toMatchObject({ value: null, writeOnly: true });
    expect(upsert.mock.calls[0][0].update).not.toHaveProperty("writeOnly");
  });

  it("the same value again does not make it younger", async () => {
    const { svc, upsert } = setup({ valueEnc: "enc:same", writeOnly: false });
    await svc.upsert("u1", "t1", "OPEN", "same");
    expect(upsert.mock.calls[0][0].update).not.toHaveProperty("valueChangedAt");
  });
});
