import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import { ProjectsService } from "./projects.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { ApplicationsService } from "../applications/applications.service";
import { DatabasesService } from "../databases/databases.service";

const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
// Catalog is only consulted to resolve an app's template logo; default to "no template known".
const catalog = { get: jest.fn().mockReturnValue(undefined) } as unknown as TemplateCatalogService;

// OWNER/ADMIN hold every granular permission; VIEWER holds none.
const ALL_PERMS = [
  "apps:deploy", "apps:config", "databases", "backups", "servers:manage",
  "servers:ops", "terminal", "bulk", "monitors", "projects", "integrations", "variables",
];

// Permissive per-resource-scoping defaults so non-scoping tests stay green; overridden per test.
function accessWith(access: Partial<TeamAccessService>): TeamAccessService {
  return {
    requireProjectAccess: jest.fn().mockResolvedValue(undefined),
    grantProjectAccess: jest.fn().mockResolvedValue(undefined),
    membershipAccess: jest.fn().mockResolvedValue(null),
    accessByTeam: jest.fn().mockResolvedValue(new Map()),
    ...access,
  } as unknown as TeamAccessService;
}

function make(
  prisma: Partial<PrismaService>,
  access: Partial<TeamAccessService>,
  apps: Partial<ApplicationsService> = {},
  databases: Partial<DatabasesService> = {},
) {
  return new ProjectsService(
    prisma as PrismaService,
    accessWith(access),
    audit,
    catalog,
    apps as ApplicationsService,
    databases as DatabasesService,
  );
}

describe("ProjectsService", () => {
  it("creates a project with a default production environment", async () => {
    const create = jest.fn().mockResolvedValue({ id: "p1" });
    const prisma = {
      project: {
        create,
        findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1", name: "web", environments: [{ id: "e1", name: "production", createdAt: new Date(), _count: { variables: 2 } }], _count: { variables: 3 }, createdAt: new Date() }),
      },
      application: { findMany: jest.fn().mockResolvedValue([]) },
      database: { findMany: jest.fn().mockResolvedValue([]) },
      server: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue(Role.OWNER),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
    } as unknown as TeamAccessService;
    const view = await make(prisma, access).create("u1", "t1", "web");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          teamId: "t1",
          name: "web",
          environments: { create: { name: "production", isDefault: true } },
        }),
      }),
    );
    expect(view.environments[0].name).toBe("production");
  });

  it("promotes the oldest surviving env to default when the default env is removed", async () => {
    const del = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      environment: {
        findUnique: jest.fn().mockResolvedValue({ id: "e1", projectId: "p1", isDefault: true, project: { teamId: "t1" } }),
        delete: del,
        findFirst: jest.fn().mockResolvedValue({ id: "e2" }),
        update,
      },
      application: { count: jest.fn().mockResolvedValue(0) },
      database: { count: jest.fn().mockResolvedValue(0) },
      environmentVariable: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access).removeEnvironment("u1", "e1");
    expect(del).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ where: { id: "e2" }, data: { isDefault: true } });
  });

  it("does not promote a sibling when a non-default env is removed", async () => {
    const findFirst = jest.fn();
    const prisma = {
      environment: {
        findUnique: jest.fn().mockResolvedValue({ id: "e2", projectId: "p1", isDefault: false, project: { teamId: "t1" } }),
        delete: jest.fn().mockResolvedValue({}),
        findFirst,
        update: jest.fn(),
      },
      application: { count: jest.fn().mockResolvedValue(0) },
      database: { count: jest.fn().mockResolvedValue(0) },
      environmentVariable: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access).removeEnvironment("u1", "e2");
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("forbids creating a project for a team the user can't write to", async () => {
    const access = {
      requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")),
    } as unknown as TeamAccessService;
    await expect(make({} as PrismaService, access).create("u1", "t1", "web")).rejects.toThrow(/nope/);
  });

  it("get() returns resources enriched with url, server name, tags and engine", async () => {
    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1", teamId: "t1", name: "web",
          environments: [{ id: "e1", name: "production", createdAt: new Date(), _count: { variables: 2 } }], _count: { variables: 3 }, createdAt: new Date(),
        }),
      },
      application: {
        findMany: jest.fn().mockResolvedValue([
          { id: "a1", name: "api", status: "RUNNING", environmentId: "e1", source: "GIT", domain: "x.com", https: true, tags: ["prod"], serverId: "s1" },
          { id: "a2", name: "stack", status: "RUNNING", environmentId: "e1", source: "COMPOSE", domain: null, https: true, hostPort: 9000, tags: [], serverId: "s1" },
        ]),
      },
      database: {
        findMany: jest.fn().mockResolvedValue([
          { id: "d1", name: "pg", status: "RUNNING", environmentId: "e1", engine: "POSTGRES", tags: [], serverId: "s1" },
        ]),
      },
      server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", name: "web-1", publicIp: "203.0.113.7", publicIpv6: null }]) },
    } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue(Role.OWNER),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
    } as unknown as TeamAccessService;
    const out = await make(prisma, access).get("u1", "p1");
    const res = out.environments[0].resources!;
    // what deleting the environment / the project takes with it
    expect([out.environments[0].variableCount, out.variableCount]).toEqual([2, 3]);
    const app = res.find((r) => r.id === "a1")!;
    expect(app.url).toBe("https://x.com");
    expect(app.serverName).toBe("web-1");
    expect(app.tags).toEqual(["prod"]);
    expect(app.source).toBe("GIT");
    const service = res.find((r) => r.id === "a2")!;
    expect(service.source).toBe("COMPOSE"); // grouped as a Service in the UI
    // Domainless but publishes a host port → reachable http://<serverIp>:<hostPort>.
    expect(service.url).toBe("http://203.0.113.7:9000");
    const db = res.find((r) => r.kind === "database")!;
    expect(db.engine).toBe("POSTGRES");
    expect(db.source).toBeNull();
    expect(db.serverName).toBe("web-1");
  });

  it("lists projects grouped by the user's teams with resource counts", async () => {
    const prisma = {
      project: {
        findMany: jest.fn().mockResolvedValue([
          { id: "p1", teamId: "t1", name: "web", environments: [{ id: "e1", name: "production", createdAt: new Date() }], createdAt: new Date() },
        ]),
      },
      application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", environmentId: "e1" }]) },
      database: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const access = {
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: Role.ADMIN, restrictedAccess: false, accessedProjects: [], accessedResources: [] }]])),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
    } as unknown as TeamAccessService;
    const out = await make(prisma, access).list("u1");
    expect(out[0].environments[0].appCount).toBe(1);
    expect(out[0].canWrite).toBe(true);
  });

  it("the list counts what runs and what failed per environment, databases included", async () => {
    const env = (id: string) => ({ id, name: id, createdAt: new Date() });
    const prisma = {
      project: { findMany: jest.fn().mockResolvedValue([{ id: "p1", teamId: "t1", name: "web", environments: [env("e1"), env("e2")], createdAt: new Date() }]) },
      application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", environmentId: "e1", status: "RUNNING" }, { id: "a2", environmentId: "e1", status: "FAILED" }, { id: "a3", environmentId: "e1", status: "STOPPED" }, { id: "a4", environmentId: "e1", status: "FAILED", isPreview: true }, { id: "a5", environmentId: "e1", status: "NEW" }]) },
      database: { findMany: jest.fn().mockResolvedValue([{ id: "d1", environmentId: "e1", status: "RUNNING" }, { id: "d2", environmentId: "e2", status: "PROVISIONING" }]) },
    } as unknown as PrismaService;
    const access = {
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: Role.ADMIN, restrictedAccess: false, accessedProjects: [], accessedResources: [] }]])),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
    } as unknown as TeamAccessService;
    const [e1, e2] = (await make(prisma, access).list("u1"))[0].environments;
    expect([e1.appCount, e1.dbCount, e1.statusCount, e1.runningCount, e1.failedCount]).toEqual([5, 1, 4, 2, 1]); // neither the failed preview nor the app that was never deployed
    expect([e2.appCount, e2.dbCount, e2.statusCount, e2.runningCount, e2.failedCount]).toEqual([0, 1, 1, 0, 0]);
  });

  describe("removing a project or an environment that holds shared variables", () => {
    const setup = (variables: number, perms: string[]) => {
      const delProject = jest.fn().mockResolvedValue({});
      const delEnv = jest.fn().mockResolvedValue({});
      const countVars = jest.fn().mockResolvedValue(variables);
      const countProject = jest.fn().mockResolvedValue(variables ? 1 : 0);
      const prisma = {
        project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), delete: delProject, count: countProject },
        environment: { findUnique: jest.fn().mockResolvedValue({ id: "e1", projectId: "p1", isDefault: false, project: { teamId: "t1" } }), findMany: jest.fn().mockResolvedValue([{ id: "e1" }]), delete: delEnv },
        environmentVariable: { count: countVars },
        application: { count: jest.fn().mockResolvedValue(0) },
        database: { count: jest.fn().mockResolvedValue(0) },
      } as unknown as PrismaService;
      const requirePermission = jest.fn(async (_u: string, team: string, perm: string) => {
        if (team !== "t1" || !perms.includes(perm)) throw new ForbiddenException(`no ${perm}`);
      });
      return { svc: make(prisma, { requirePermission } as unknown as TeamAccessService), delProject, delEnv, countVars, countProject };
    };

    it("needs the variables permission, because the delete removes them", async () => {
      const h = setup(2, ["projects"]);
      await expect(h.svc.remove("u1", "p1")).rejects.toThrow(/no variables/);
      await expect(h.svc.removeEnvironment("u1", "e1")).rejects.toThrow(/no variables/);
      expect(h.delProject).not.toHaveBeenCalled();
      expect(h.delEnv).not.toHaveBeenCalled();
      // the project's own variables and those of any of its environments count
      expect(h.countProject).toHaveBeenCalledWith({ where: { id: "p1", OR: [{ variables: { some: {} } }, { environments: { some: { variables: { some: {} } } } }] } });
      expect(h.countVars).toHaveBeenCalledWith({ where: { environmentId: "e1" } });
    });

    it.each([[2, ["projects", "variables"]], [0, ["projects"]]] as Array<[number, string[]]>)("goes through with %i variables and %j", async (n, perms) => {
      const h = setup(n, perms);
      await h.svc.remove("u1", "p1");
      await h.svc.removeEnvironment("u1", "e1");
      expect(h.delProject).toHaveBeenCalledTimes(1);
      expect(h.delEnv).toHaveBeenCalledTimes(1);
    });
  });

  it("refuses to remove a project whose environments still hold resources", async () => {
    const prisma = {
      project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }) },
      environment: { findMany: jest.fn().mockResolvedValue([{ id: "e1" }]) },
      application: { count: jest.fn().mockResolvedValue(1) },
      database: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await expect(make(prisma, access).remove("u1", "p1")).rejects.toThrow(ConflictException);
  });

  it("refuses to remove an environment that still holds resources", async () => {
    const prisma = {
      environment: { findUnique: jest.fn().mockResolvedValue({ id: "e1", projectId: "p1", project: { teamId: "t1" } }) },
      application: { count: jest.fn().mockResolvedValue(0) },
      database: { count: jest.fn().mockResolvedValue(2) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await expect(make(prisma, access).removeEnvironment("u1", "e1")).rejects.toThrow(ConflictException);
  });
});

describe("ProjectsService - custom icon", () => {
  const IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  function pngB64(w = 128, h = 128): string {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "ascii");
    ihdr.writeUInt32BE(w, 8);
    ihdr.writeUInt32BE(h, 12);
    return Buffer.concat([sig, ihdr, IEND]).toString("base64");
  }
  const okAccess = {
    requirePermission: jest.fn().mockResolvedValue(undefined),
    teamRole: jest.fn().mockResolvedValue(Role.OWNER),
    requireProjectAccess: jest.fn().mockResolvedValue(undefined),
  };

  it("setIcon validates the PNG and persists the icon + marker", async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), update },
      projectIcon: { upsert },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).setIcon("u1", "p1", pngB64());
    expect(upsert).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { iconUpdatedAt: expect.any(Date) } }));
  });

  it("setIcon rejects a non-PNG payload", async () => {
    const prisma = { project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }) } } as unknown as PrismaService;
    await expect(make(prisma, okAccess).setIcon("u1", "p1", Buffer.from("not a png").toString("base64"))).rejects.toThrow(/PNG/);
  });

  it("getIcon 404s when the project has no icon", async () => {
    const prisma = {
      project: { findUnique: jest.fn().mockResolvedValue({ teamId: "t1" }) },
      projectIcon: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    await expect(make(prisma, okAccess).getIcon("u1", "p1")).rejects.toThrow(/no icon/);
  });

  it("deleteIcon is idempotent (deleteMany) and clears the marker", async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), update },
      projectIcon: { deleteMany },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).deleteIcon("u1", "p1");
    expect(deleteMany).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { iconUpdatedAt: null } }));
  });

  it("setColor stores the colour on a write-authorized project", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), update } } as unknown as PrismaService;
    await make(prisma, okAccess).setColor("u1", "p1", "#336699");
    expect(update).toHaveBeenCalledWith({ where: { id: "p1" }, data: { color: "#336699" } });
  });

  it("setColor(null) clears the colour", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), update } } as unknown as PrismaService;
    await make(prisma, okAccess).setColor("u1", "p1", null);
    expect(update).toHaveBeenCalledWith({ where: { id: "p1" }, data: { color: null } });
  });

  it("setColor is refused without the projects permission and writes nothing", async () => {
    const update = jest.fn();
    const prisma = { project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), update } } as unknown as PrismaService;
    const access = { ...okAccess, requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) };
    await expect(make(prisma, access).setColor("u1", "p1", "#336699")).rejects.toThrow(/nope/);
    expect(update).not.toHaveBeenCalled();
  });

  describe("moveToTeam", () => {
    function setup(opts: { used?: number; abort?: boolean; requirePermission?: jest.Mock; holdsVariables?: boolean } = {}) {
      const projectUpdate = jest.fn().mockReturnValue("project-update");
      const memberUpdate = jest.fn().mockReturnValue("member-update");
      const grant = jest.fn().mockResolvedValue(undefined);
      const prisma = {
        project: { findUnique: jest.fn().mockResolvedValue({ id: "p1", teamId: "t1" }), update: projectUpdate, count: jest.fn().mockResolvedValue(opts.holdsVariables ? 1 : 0) },
        membership: { updateMany: memberUpdate },
        environment: { findMany: jest.fn().mockResolvedValue([{ id: "e1" }]) },
        application: { count: jest.fn().mockResolvedValue(opts.used ?? 0) },
        database: { count: jest.fn().mockResolvedValue(0) },
      } as Record<string, unknown>;
      // The emptiness check and the update run in one interactive (serializable) transaction on the same client.
      const transaction = jest.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
        if (opts.abort) throw new Prisma.PrismaClientKnownRequestError("write conflict", { code: "P2034", clientVersion: "x" });
        return fn(prisma);
      });
      prisma.$transaction = transaction;
      const access = { ...okAccess, grantProjectAccess: grant, ...(opts.requirePermission ? { requirePermission: opts.requirePermission } : {}) };
      const svc = make(prisma as unknown as PrismaService, access);
      jest.spyOn(svc, "get").mockResolvedValue({ id: "p1" } as never);
      return { svc, projectUpdate, memberUpdate, transaction, grant };
    }

    it("moves an empty project, drops it as the target default and clears the old team's grants", async () => {
      const { svc, projectUpdate, memberUpdate, transaction, grant } = setup();
      await svc.moveToTeam("u1", "p1", "t2");
      expect(projectUpdate).toHaveBeenCalledWith({ where: { id: "p1" }, data: { teamId: "t2", isDefault: false } });
      expect(memberUpdate).toHaveBeenCalledWith({ where: { teamId: "t1", accessedProjects: { has: "p1" } }, data: { accessedProjects: [] } });
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
      expect(grant).toHaveBeenCalledWith("u1", "t2", "p1");
    });

    it("refuses while the project still has apps or databases", async () => {
      const { svc, projectUpdate, grant } = setup({ used: 2 });
      await expect(svc.moveToTeam("u1", "p1", "t2")).rejects.toThrow(ConflictException);
      expect(projectUpdate).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
    });

    it("reports a conflict when a concurrent write aborts the transaction", async () => {
      const { svc, grant } = setup({ abort: true });
      await expect(svc.moveToTeam("u1", "p1", "t2")).rejects.toThrow(ConflictException);
      expect(grant).not.toHaveBeenCalled();
    });

    it("needs the projects permission on the target team as well", async () => {
      const requirePermission = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ForbiddenException("nope"));
      const { svc, transaction } = setup({ requirePermission });
      await expect(svc.moveToTeam("u1", "p1", "t2")).rejects.toThrow(/nope/);
      expect(requirePermission).toHaveBeenNthCalledWith(2, "u1", "t2", "projects");
      expect(transaction).not.toHaveBeenCalled();
    });

    it.each(["t1", "t2"])("a project that holds variables needs the variables permission on both teams (missing on %s)", async (lacking) => {
      const requirePermission = jest.fn(async (_u: string, team: string, perm: string) => {
        if (perm === "variables" && team === lacking) throw new ForbiddenException("no variables");
      });
      const denied = setup({ requirePermission: requirePermission as jest.Mock, holdsVariables: true });
      await expect(denied.svc.moveToTeam("u1", "p1", "t2")).rejects.toThrow(/no variables/);
      expect(denied.projectUpdate).not.toHaveBeenCalled();
      const plain = setup({ requirePermission: requirePermission as jest.Mock });
      await plain.svc.moveToTeam("u1", "p1", "t2");
      expect(plain.projectUpdate).toHaveBeenCalled();
    });

    it("is a no-op when the project is already in that team", async () => {
      const { svc, transaction } = setup();
      await svc.moveToTeam("u1", "p1", "t1");
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  describe("empty Default projects", () => {
    const row = (id: string, teamId: string, envs: Array<{ id: string; name: string }>) => ({ id, teamId, createdAt: new Date(1), environments: envs });
    function setup(roles: Array<[string, Role]>, projects: ReturnType<typeof row>[], usedEnvIds: string[] = []) {
      const findMany = jest.fn().mockResolvedValue(projects);
      const del = jest.fn().mockResolvedValue({});
      const prisma = {
        project: { findMany, delete: del },
        application: { findMany: jest.fn().mockResolvedValue(usedEnvIds.map((environmentId) => ({ environmentId }))) },
        database: { findMany: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService;
      const svc = make(prisma, { ...okAccess, roleByTeam: jest.fn().mockResolvedValue(new Map(roles)) });
      return { svc, findMany, del };
    }

    it("offers only never-customised, resource-free Default projects of teams the caller owns", async () => {
      const { svc, findMany } = setup(
        [["t1", Role.OWNER], ["t2", Role.ADMIN]],
        [
          row("p-empty", "t1", [{ id: "e1", name: "production" }]),
          row("p-used", "t1", [{ id: "e2", name: "production" }]),
          row("p-staging", "t1", [{ id: "e3", name: "production" }, { id: "e4", name: "staging" }]),
          row("p-renamed-env", "t1", [{ id: "e5", name: "qa" }]),
        ],
        ["e2"],
      );
      const out = await svc.listEmptyDefaults("u1");
      expect(out.map((p) => p.id)).toEqual(["p-empty"]);
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ teamId: { in: ["t1"] }, name: "Default", description: null, color: null, iconUpdatedAt: null }),
      }));
    });

    it("offers nothing to a user who owns no team", async () => {
      const { svc, findMany } = setup([["t1", Role.ADMIN]], []);
      expect(await svc.listEmptyDefaults("u1")).toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    });

    it("removes only the ids that are still eligible and reports the rest as skipped", async () => {
      const { svc, del } = setup([["t1", Role.OWNER]], [row("p-empty", "t1", [{ id: "e1", name: "production" }])]);
      const r = await svc.removeEmptyDefaults("u1", ["p-empty", "p-other-team", "p-empty"]);
      expect(r).toEqual({ removed: ["p-empty"], skipped: ["p-other-team"] });
      expect(del).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledWith({ where: { id: "p-empty" } });
    });
  });

  describe("removeEmptyDefaults races", () => {
    it("reports an id whose delete fails as skipped and carries on with the rest", async () => {
      const row = (id: string) => ({ id, teamId: "t1", createdAt: new Date(1), environments: [{ id: `${id}-e`, name: "production" }] });
      const del = jest.fn().mockRejectedValueOnce(new Error("fk")).mockResolvedValueOnce({});
      const prisma = {
        project: { findMany: jest.fn().mockResolvedValue([row("a"), row("b")]), delete: del },
        application: { findMany: jest.fn().mockResolvedValue([]) },
        database: { findMany: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService;
      const svc = make(prisma, { ...okAccess, roleByTeam: jest.fn().mockResolvedValue(new Map([["t1", Role.OWNER]])) });
      expect(await svc.removeEmptyDefaults("u1", ["a", "b"])).toEqual({ removed: ["b"], skipped: ["a"] });
    });
  });

  describe("cloneEnvironment", () => {
    const envRow = { id: "e1", projectId: "p1", name: "production", project: { teamId: "t1" } };
    function setup(opts: {
      apps?: { id: string; name: string }[];
      dbs?: { id: string; name: string }[];
      requirePermission?: jest.Mock;
      appClone?: jest.Mock;
      dbClone?: jest.Mock;
      links?: { appId: string; databaseId: string; envVar: string }[];
      linkCreate?: jest.Mock;
      variables?: { key: string; valueEnc: string; writeOnly: boolean; valueChangedAt: Date | null }[];
    }) {
      const create = jest.fn().mockResolvedValue({ id: "e2", projectId: "p1", name: "production (copy)" });
      const linkCreate = opts.linkCreate ?? jest.fn().mockResolvedValue({});
      const prisma = {
        environment: { findUnique: jest.fn().mockResolvedValue(envRow), create },
        environmentVariable: { findMany: jest.fn().mockResolvedValue(opts.variables ?? []) },
        application: { findMany: jest.fn().mockResolvedValue(opts.apps ?? []) },
        database: { findMany: jest.fn().mockResolvedValue(opts.dbs ?? []) },
        appDatabaseLink: { findMany: jest.fn().mockResolvedValue(opts.links ?? []), create: linkCreate },
      } as unknown as PrismaService;
      const access = { requirePermission: opts.requirePermission ?? jest.fn().mockResolvedValue(undefined) };
      const apps = { clone: opts.appClone ?? jest.fn().mockResolvedValue({ app: {}, warnings: [] }) };
      const databases = { clone: opts.dbClone ?? jest.fn().mockResolvedValue({ id: "x", warnings: [] }) };
      const svc = make(prisma, access, apps as unknown as ApplicationsService, databases as unknown as DatabasesService);
      return { svc, create, access, apps, databases, linkCreate };
    }

    it("clones every app and database into a new same-project environment, keeping names", async () => {
      const appClone = jest.fn().mockResolvedValue({ app: {}, warnings: [] });
      const dbClone = jest.fn().mockResolvedValue({ id: "x", warnings: [] });
      const { svc, create } = setup({
        apps: [{ id: "a1", name: "web" }, { id: "a2", name: "api" }],
        dbs: [{ id: "d1", name: "pg" }],
        appClone,
        dbClone,
      });
      (audit.log as jest.Mock).mockClear();
      const res = await svc.cloneEnvironment("u1", "e1", {});
      expect(create).toHaveBeenCalledWith({ data: { projectId: "p1", name: "production (copy)" } });
      expect(appClone).toHaveBeenCalledWith("u1", "a1", { name: "web", environmentId: "e2" });
      expect(appClone).toHaveBeenCalledWith("u1", "a2", { name: "api", environmentId: "e2" });
      expect(dbClone).toHaveBeenCalledWith("u1", "d1", { name: "pg", environmentId: "e2" });
      expect(res).toEqual({ environmentId: "e2", projectId: "p1", apps: { cloned: 2, failed: [] }, databases: { cloned: 1, failed: [] }, relinked: 0 });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "environment.clone", target: "p1" }));
    });

    it("re-links a cloned app to its cloned database within the new environment (same env var)", async () => {
      // app a1 -> clone capp1, db d1 -> clone cdb1; source link a1->d1 under DATABASE_URL.
      const appClone = jest.fn().mockResolvedValue({ app: { id: "capp1" }, warnings: [] });
      const dbClone = jest.fn().mockResolvedValue({ id: "cdb1", warnings: [] });
      const { svc, linkCreate } = setup({
        apps: [{ id: "a1", name: "web" }],
        dbs: [{ id: "d1", name: "pg" }],
        appClone,
        dbClone,
        links: [{ appId: "a1", databaseId: "d1", envVar: "DATABASE_URL" }],
      });
      const res = await svc.cloneEnvironment("u1", "e1", {});
      expect(linkCreate).toHaveBeenCalledWith({ data: { appId: "capp1", databaseId: "cdb1", envVar: "DATABASE_URL", createdBy: "u1" } });
      expect(res.relinked).toBe(1);
    });

    it("does NOT re-link when the linked database is outside this environment (not cloned)", async () => {
      const appClone = jest.fn().mockResolvedValue({ app: { id: "capp1" }, warnings: [] });
      const { svc, linkCreate } = setup({
        apps: [{ id: "a1", name: "web" }],
        dbs: [], // the linked DB d9 lives in another environment
        appClone,
        links: [{ appId: "a1", databaseId: "d9", envVar: "DATABASE_URL" }],
      });
      const res = await svc.cloneEnvironment("u1", "e1", {});
      expect(linkCreate).not.toHaveBeenCalled();
      expect(res.relinked).toBe(0);
    });

    it("is best-effort: a resource that fails to clone is reported, the rest still clone", async () => {
      const appClone = jest.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ app: { id: "capp2" }, warnings: [] });
      const { svc } = setup({ apps: [{ id: "a1", name: "web" }, { id: "a2", name: "api" }], appClone });
      const res = await svc.cloneEnvironment("u1", "e1", {});
      expect(res.apps).toEqual({ cloned: 1, failed: ["web"] });
    });

    it("gates apps:config up front when the environment has apps (clean 403, no environment created)", async () => {
      const requirePermission = jest.fn().mockImplementation((_u: string, _t: string, perm: string) =>
        perm === "apps:config" ? Promise.reject(new ForbiddenException()) : Promise.resolve(),
      );
      const { svc, create } = setup({ apps: [{ id: "a1", name: "web" }], requirePermission });
      await expect(svc.cloneEnvironment("u1", "e1", {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(create).not.toHaveBeenCalled();
    });

    it("carries the environment's own variables, ciphertext, mark and age as they are", async () => {
      const variables = [
        { key: "REGION", valueEnc: "enc:eu", writeOnly: false, valueChangedAt: null },
        { key: "PW", valueEnc: "enc:x", writeOnly: true, valueChangedAt: new Date("2026-01-01T00:00:00Z") }, // stays hidden, and does not look new
      ];
      const { svc, create } = setup({ variables });
      await svc.cloneEnvironment("u1", "e1", {});
      expect(create).toHaveBeenCalledWith({ data: { projectId: "p1", name: "production (copy)", variables: { create: variables } } });
    });

    it("honors a custom target name", async () => {
      const { svc, create } = setup({});
      await svc.cloneEnvironment("u1", "e1", { name: "staging" });
      expect(create).toHaveBeenCalledWith({ data: { projectId: "p1", name: "staging" } });
    });
  });
});
