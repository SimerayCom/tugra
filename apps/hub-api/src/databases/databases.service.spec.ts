import { BadRequestException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { Role } from "@prisma/client";
import { DatabasesService } from "./databases.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CryptoService } from "../crypto/crypto.service";

const audit = { log: jest.fn() } as unknown as AuditService;
const crypto = {
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.replace(/^enc:/, ""),
} as unknown as CryptoService;

// OWNER/ADMIN hold every granular permission; VIEWER holds none.
const ALL_PERMS = [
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
];

// Permissive per-resource-scoping defaults so non-scoping tests stay green; overridden per test.
function accessWith(access: Partial<TeamAccessService>): TeamAccessService {
  return {
    requireResourceAccess: jest.fn().mockResolvedValue(undefined),
    grantResourceAccess: jest.fn().mockResolvedValue(undefined),
    membershipAccess: jest.fn().mockResolvedValue(null),
    accessByTeam: jest.fn().mockResolvedValue(new Map()),
    ...access,
  } as unknown as TeamAccessService;
}

function make(
  prisma: Partial<PrismaService>,
  access: Partial<TeamAccessService>,
  agentWs: Partial<AgentWsServer> = {},
  teamDefaults: { resolveDefaultEnvironmentId: jest.Mock } = {
    resolveDefaultEnvironmentId: jest.fn().mockResolvedValue("env-default"),
  },
  logStream: { stream: jest.Mock } = { stream: jest.fn() },
  containerMetricsSvc: { forApp: jest.Mock } = { forApp: jest.fn() },
  secretStores: { readOnce: jest.Mock } = { readOnce: jest.fn() },
) {
  return new DatabasesService(
    prisma as PrismaService,
    accessWith(access),
    audit,
    agentWs as AgentWsServer,
    logStream as unknown as import("../agent-gateway/log-stream.service").LogStreamService,
    containerMetricsSvc as unknown as import("../metrics/container-metrics.service").ContainerMetricsService,
    crypto,
    teamDefaults as unknown as import("../teams/team-defaults.service").TeamDefaultsService,
    secretStores as unknown as import("../secret-providers/secret-providers.service").SecretProvidersService,
  );
}

const db = {
  id: "db1",
  teamId: "t1",
  serverId: "s1",
  name: "main",
  engine: "POSTGRES",
  version: "16",
  image: "postgres:16",
  port: 5432,
  hostPort: null,
  credentials: `enc:${JSON.stringify({ username: "tugra", password: "pw", database: "main" })}`,
  status: "NEW",
  createdAt: new Date(),
};

describe("DatabasesService", () => {
  it("list() labels each database with its project/environment (batched, no N+1)", async () => {
    const envFindMany = jest.fn().mockResolvedValue([
      { id: "e1", name: "production", project: { id: "p1", name: "Default" } },
    ]);
    const prisma = {
      database: { findMany: jest.fn().mockResolvedValue([{ ...db, environmentId: "e1" }]) },
      environment: { findMany: envFindMany },
    } as unknown as PrismaService;
    const access = {
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: "OWNER", restrictedAccess: false, accessedProjects: [], accessedResources: [] }]])),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
    } as unknown as TeamAccessService;
    const out = await make(prisma, access).list("u1");
    expect(envFindMany).toHaveBeenCalledTimes(1);
    expect(out[0].projectName).toBe("Default");
    expect(out[0].environmentName).toBe("production");
  });

  describe("list(?q)", () => {
    const twoDbs = () => {
      const prisma = {
        database: {
          findMany: jest.fn().mockResolvedValue([
            { ...db, id: "db1", name: "main", engine: "POSTGRES", version: "16", environmentId: "e1" },
            { ...db, id: "db2", name: "cache", engine: "REDIS", version: "7", environmentId: "e1" },
          ]),
        },
        environment: { findMany: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService;
      const access = {
        accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: "OWNER", restrictedAccess: false, accessedProjects: [], accessedResources: [] }]])),
        permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
      } as unknown as TeamAccessService;
      return make(prisma, access);
    };

    it("returns ALL databases when q is absent (non-breaking)", async () => {
      expect((await twoDbs().list("u1")).map((d) => d.name).sort()).toEqual(["cache", "main"]);
    });

    it("filters by name or engine (case-insensitive)", async () => {
      expect((await twoDbs().list("u1", "redis")).map((d) => d.name)).toEqual(["cache"]);
      expect((await twoDbs().list("u1", "MAIN")).map((d) => d.name)).toEqual(["main"]);
    });

    it("NEVER matches on secret fields — a query equal to the password returns nothing", async () => {
      // credentials carry password "pw"; it is decrypted into the view but must not be searchable.
      expect(await twoDbs().list("u1", "pw")).toEqual([]);
    });
  });

  it("forbids creating a database for a team the user can't write to", async () => {
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")),
    } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    await expect(
      svc.create("u1", { name: "main", serverId: "s1", engine: "POSTGRES" }),
    ).rejects.toThrow(/nope/);
  });

  it("resolves to the team default environment when none is given (never orphan)", async () => {
    const create = jest.fn().mockResolvedValue({ ...db });
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
      database: { create },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue("OWNER"),
    } as unknown as TeamAccessService;
    const teamDefaults = { resolveDefaultEnvironmentId: jest.fn().mockResolvedValue("env-default") };
    await make(prisma, access, {}, teamDefaults).create("u1", { name: "main", serverId: "s1", engine: "POSTGRES" });
    expect(teamDefaults.resolveDefaultEnvironmentId).toHaveBeenCalledWith("t1");
    expect(create.mock.calls[0][0].data.environmentId).toBe("env-default");
  });

  describe("createForImport", () => {
    const setup = () => {
      const create = jest.fn().mockImplementation(({ data }) => ({ id: "dbi", createdAt: new Date(), ...data }));
      const prisma = {
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
        database: { create },
      } as unknown as PrismaService;
      const access = {
        requirePermission: jest.fn().mockResolvedValue(undefined),
        teamRole: jest.fn().mockResolvedValue("OWNER"),
      } as unknown as TeamAccessService;
      return { svc: make(prisma, access), create };
    };
    const input = {
      name: "orders", serverId: "s1", engine: "POSTGRES" as const,
      username: "app_user", password: "app_pw", database: "app_db",
    };

    it("persists CALLER-SUPPLIED credentials (not random) so the app's DATABASE_URL keeps working", async () => {
      const { svc, create } = setup();
      const view = await svc.createForImport("u1", input);
      // the writer view decrypts the stored credentials — they are exactly what was supplied
      expect(view.username).toBe("app_user");
      expect(view.password).toBe("app_pw");
      expect(view.database).toBe("app_db");
      expect(create.mock.calls[0][0].data.credentials).toBe(
        `enc:${JSON.stringify({ username: "app_user", password: "app_pw", database: "app_db" })}`,
      );
    });

    it("ssl: persists the TLS flag for PostgreSQL only, default off", async () => {
      const { svc, create } = setup();
      await svc.createForImport("u1", { ...input, ssl: true });
      expect(create.mock.calls[0][0].data.ssl).toBe(true);
      const { svc: s2, create: c2 } = setup();
      await s2.createForImport("u1", input);
      expect(c2.mock.calls[0][0].data.ssl).toBeUndefined();
      const { svc: s3, create: c3 } = setup();
      await s3.createForImport("u1", { ...input, engine: "REDIS" as never, ssl: true });
      expect(c3.mock.calls[0][0].data.ssl).toBeUndefined();
    });

    it("keeps a custom image when supplied, and defaults to the resolved engine image otherwise", async () => {
      const { svc, create } = setup();
      await svc.createForImport("u1", { ...input, image: "pgvector/pgvector:pg16" });
      expect(create.mock.calls[0][0].data.image).toBe("pgvector/pgvector:pg16");

      const { svc: svc2, create: create2 } = setup();
      await svc2.createForImport("u1", input); // no image
      expect(create2.mock.calls[0][0].data.image).toMatch(/postgres/);
    });

    it("rejects an image reference with shell metacharacters (injection guard)", async () => {
      const { svc, create } = setup();
      await expect(
        svc.createForImport("u1", { ...input, image: "postgres:16; rm -rf /" }),
      ).rejects.toThrow(BadRequestException);
      expect(create).not.toHaveBeenCalled();
    });

    it("accepts a private-registry image with a host:port", async () => {
      const { svc, create } = setup();
      await svc.createForImport("u1", { ...input, image: "registry.internal:5000/pg:16" });
      expect(create.mock.calls[0][0].data.image).toBe("registry.internal:5000/pg:16");
    });

    it("rejects an unsafe database name or username (ClickHouse-injection guard)", async () => {
      const { svc, create } = setup();
      await expect(svc.createForImport("u1", { ...input, database: 'x" ; SELECT 1' })).rejects.toThrow(BadRequestException);
      await expect(svc.createForImport("u1", { ...input, username: "u`whoami`" })).rejects.toThrow(BadRequestException);
      expect(create).not.toHaveBeenCalled();
    });

    it("requires apps:config (not just databases) for a custom image", async () => {
      const create = jest.fn();
      const prisma = {
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
        database: { create },
      } as unknown as PrismaService;
      const access = {
        requirePermission: jest.fn().mockImplementation((_u: string, _t: string, perm: string) =>
          perm === "apps:config" ? Promise.reject(new ForbiddenException("no apps:config")) : Promise.resolve(undefined),
        ),
        teamRole: jest.fn().mockResolvedValue("OWNER"),
      } as unknown as TeamAccessService;
      await expect(
        make(prisma, access).createForImport("u1", { ...input, image: "pgvector/pgvector:pg16" }),
      ).rejects.toThrow(/no apps:config/);
      expect(create).not.toHaveBeenCalled();
    });

    it("still enforces the databases permission", async () => {
      const prisma = {
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
      } as unknown as PrismaService;
      const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
      await expect(make(prisma, access).createForImport("u1", input)).rejects.toThrow(/nope/);
    });
  });

  it("uses the chosen environment and validates it, without resolving a default", async () => {
    const create = jest.fn().mockResolvedValue({ ...db });
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
      environment: { findUnique: jest.fn().mockResolvedValue({ id: "e1", project: { teamId: "t1" } }) },
      database: { create },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue("OWNER"),
    } as unknown as TeamAccessService;
    const teamDefaults = { resolveDefaultEnvironmentId: jest.fn() };
    await make(prisma, access, {}, teamDefaults).create("u1", {
      name: "main",
      serverId: "s1",
      engine: "POSTGRES",
      environmentId: "e1",
    });
    expect(teamDefaults.resolveDefaultEnvironmentId).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].data.environmentId).toBe("e1");
  });

  it("provisions via the agent and records RUNNING on exit 0", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, status: "RUNNING" });
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db), update },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue("OWNER"),
    } as unknown as TeamAccessService;
    const agentWs = {
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "Up" }),
    } as unknown as AgentWsServer;

    const svc = make(prisma, access, agentWs);
    const view = await svc.provision("u1", "db1");

    expect(agentWs.sendCommand).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "RUNNING" } }),
    );
    expect(view.status).toBe("RUNNING");
    // owner (write) sees the connection details
    expect(view.connectionUri).toContain("postgresql://tugra:pw@tugra_db_db1:5432/main");
  });

  it("streamLogs follows this db's own container (writer-only) and audits", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(true) } as unknown as AgentWsServer;
    const observable = { pipe: jest.fn() } as never;
    const logStream = { stream: jest.fn().mockReturnValue(observable) };
    (audit.log as jest.Mock).mockClear();

    const result = await make(prisma, access, agentWs, undefined, logStream).streamLogs("u1", "db1", { tail: 50 });

    // Target is server-derived (tugra_db_<id>) — never from the client, so nothing to inject.
    expect(logStream.stream).toHaveBeenCalledWith("s1", "tugra_db_db1", expect.objectContaining({ follow: true }));
    expect(result).toBe(observable);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.logs.stream", target: "db1" }));
  });

  it("streamLogs rejects when the agent is offline (no stream started)", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(false) } as unknown as AgentWsServer;
    const logStream = { stream: jest.fn() };

    await expect(make(prisma, access, agentWs, undefined, logStream).streamLogs("u1", "db1", {})).rejects.toThrow();
    expect(logStream.stream).not.toHaveBeenCalled();
  });

  it("streamLogs rejects a non-writer (databases permission required)", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException()) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(true) } as unknown as AgentWsServer;
    const logStream = { stream: jest.fn() };

    await expect(
      make(prisma, access, agentWs, undefined, logStream).streamLogs("u1", "db1", {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(logStream.stream).not.toHaveBeenCalled();
  });

  it("downloadLogs streams this db's whole container log and audits", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(true) } as unknown as AgentWsServer;
    (audit.log as jest.Mock).mockClear();
    const stream = jest.fn().mockReturnValue("S");
    const svc = make(prisma, access, agentWs, undefined, { stream });

    const out = await svc.downloadLogs("u1", "db1", { since: "1h" });

    expect(stream).toHaveBeenCalledWith("s1", "tugra_db_db1", expect.objectContaining({ follow: false, since: "1h", tail: 100_000_000 }));
    expect(out.stream).toBe("S");
    expect(out.name).toMatch(/\.log$/);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.logs.download", target: "db1" }));
  });

  it("containerMetrics queries this db's container by its deterministic name prefix (read-level)", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db) } } as unknown as PrismaService;
    // read-level: require() needs team membership + per-resource access, not the write permission
    const access = {
      teamRole: jest.fn().mockResolvedValue("OWNER"),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
    } as unknown as TeamAccessService;
    const metrics = { forApp: jest.fn().mockResolvedValue({ containers: [] }) };

    const out = await make(prisma, access, {}, undefined, undefined, metrics).containerMetrics("u1", "db1", "1h");

    expect(metrics.forApp).toHaveBeenCalledWith("s1", "tugra_db_db1", "1h");
    expect(out).toEqual({ containers: [] });
  });

  it("normalizes and stores tags on setTags", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access).setTags("u1", "db1", ["Prod", "prod", " cache "]);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { tags: ["cache", "prod"] } }),
    );
  });

  it("forbids a non-writer from setting resource limits", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")),
    } as unknown as TeamAccessService;
    await expect(make(prisma, access).setLimits("u1", "db1", { memoryMb: 512 })).rejects.toThrow(/nope/);
  });

  it("persists resource limits + health-check for a writer", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access).setLimits("u1", "db1", { healthCmd: "pg_isready", memoryMb: 512, cpus: 1 });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { healthCmd: "pg_isready", memoryMb: 512, cpus: 1 } }),
    );
  });

  it("renames a database for a writer", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access).rename("u1", "db1", "renamed");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { name: "renamed" } }));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.name.update" }));
  });

  it("forbids a non-writer from changing the public port", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")),
    } as unknown as TeamAccessService;
    await expect(make(prisma, access).setPort("u1", "db1", 15432)).rejects.toThrow(/nope/);
  });

  it("sets and clears the public host port for a writer", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    await svc.setPort("u1", "db1", 15432);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { hostPort: 15432 } }));
    await svc.setPort("u1", "db1", null);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { hostPort: null } }));
  });

  it("keeps the names a database answered to at its source as network aliases (validated, audited by count)", async () => {
    const update = jest.fn().mockResolvedValue({});
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    await svc.setNetworkAliases("u1", "db1", ["Kzq3x1m9a0c8v7b6n5l4p2o1", "kzq3x1m9a0c8v7b6n5l4p2o1"]);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { networkAliases: ["kzq3x1m9a0c8v7b6n5l4p2o1"] } }));
    await expect(svc.setNetworkAliases("u1", "db1", ["tugra-db"])).rejects.toThrow(/DNS name/);
    await expect(svc.setNetworkAliases("u1", "db1", ["a b"])).rejects.toThrow(/DNS name/);
    void audit;
  });

  it("hides connection details from non-write (viewer) members", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      // canWrite derives from the member's effective 'databases' permission (a VIEWER holds none).
      membership: { findUnique: jest.fn().mockResolvedValue({ role: "VIEWER", teamRole: null }) },
    } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue("VIEWER"),
    } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    const view = await svc.get("u1", "db1");
    expect(view.canWrite).toBe(false);
    expect(view.connectionUri).toBeNull();
    expect(view.password).toBeNull();
  });
});

describe("DatabasesService - custom icon", () => {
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
  const dbRow = { id: "db1", teamId: "t1", environmentId: "e1" };
  const okAccess = {
    teamRole: jest.fn().mockResolvedValue(Role.OWNER),
    requirePermission: jest.fn().mockResolvedValue(undefined),
    requireResourceAccess: jest.fn().mockResolvedValue(undefined),
  };

  it("setIcon validates the PNG and persists the icon + marker", async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbRow), update },
      databaseIcon: { upsert },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).setIcon("u1", "db1", pngB64());
    expect(upsert).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { iconUpdatedAt: expect.any(Date), iconKey: null } }));
  });

  it("setIconKey stores a known key and drops an uploaded icon", async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbRow), update },
      databaseIcon: { deleteMany },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).setIconKey("u1", "db1", "valkey");
    expect(deleteMany).toHaveBeenCalledWith({ where: { databaseId: "db1" } });
    expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { iconKey: "valkey", iconUpdatedAt: null } });
  });

  it("setIconKey rejects an unknown key and clears with null", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(dbRow), update } } as unknown as PrismaService;
    await expect(make(prisma, okAccess).setIconKey("u1", "db1", "nope")).rejects.toThrow(/unknown icon/);
    expect(update).not.toHaveBeenCalled();
    await make(prisma, okAccess).setIconKey("u1", "db1", null);
    expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { iconKey: null } });
  });

  it("setIcon rejects a non-PNG payload", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(dbRow) } } as unknown as PrismaService;
    await expect(make(prisma, okAccess).setIcon("u1", "db1", Buffer.from("not a png").toString("base64"))).rejects.toThrow(/PNG/);
  });

  it("getIcon 404s when the database has no icon", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbRow) },
      databaseIcon: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    await expect(make(prisma, okAccess).getIcon("u1", "db1")).rejects.toThrow(/no icon/);
  });

  it("deleteIcon is idempotent and clears the marker", async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbRow), update },
      databaseIcon: { deleteMany },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).deleteIcon("u1", "db1");
    expect(deleteMany).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { iconUpdatedAt: null } }));
  });

  describe("clone", () => {
    const src = {
      id: "db1",
      teamId: "t1",
      serverId: "s1",
      environmentId: "e1",
      name: "main",
      engine: "POSTGRES",
      version: "16",
      image: "postgres:16",
      port: 5432,
      hostPort: 5433,
      credentials: `enc:${JSON.stringify({ username: "tugra", password: "secret-source-pw", database: "main" })}`,
      status: "RUNNING",
      healthCmd: "pg_isready",
      memoryMb: 512,
      cpus: 1.5,
      tags: ["prod", "eu"],
      envEnc: `enc:${JSON.stringify({ TZ: "Europe/Istanbul" })}`,
      volumes: [{ name: "cache", path: "/cache" }],
    };

    function cloneSetup(srcRow: Record<string, unknown>, access: Partial<TeamAccessService> = {}) {
      const create = jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => ({ ...data, id: "db-clone" }));
      const grantResourceAccess = jest.fn().mockResolvedValue(undefined);
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(srcRow), create } } as unknown as PrismaService;
      const svc = make(prisma, {
        requirePermission: jest.fn().mockResolvedValue(undefined),
        teamRole: jest.fn().mockResolvedValue("OWNER"),
        grantResourceAccess,
        ...access,
      });
      return { svc, create, grantResourceAccess };
    }

    it("a project move's copy keeps the source's login and answers to the source's names; a plain clone gets a fresh login and no names", async () => {
      const moved = cloneSetup({ ...src, networkAliases: ["kzq3x1m9a0c8v7b6n5l4p2o1"] });
      await moved.svc.clone("u1", "db1", { sameLogin: true, keepNames: true });
      const d = moved.create.mock.calls[0][0].data;
      expect(d.credentials).toBe(src.credentials);
      expect(d.networkAliases).toEqual(["tugra_db_db1", "kzq3x1m9a0c8v7b6n5l4p2o1"]);
      const plain = cloneSetup(src);
      await plain.svc.clone("u1", "db1", {});
      const p = plain.create.mock.calls[0][0].data;
      expect(p.credentials).not.toBe(src.credentials);
      expect(p.networkAliases).toBeUndefined();
    });

    it("copies config (never data): engine/version/image/port/limits/health/tags carried, host port and status reset", async () => {
      const { svc, create, grantResourceAccess } = cloneSetup(src);
      (audit.log as jest.Mock).mockClear();

      const out = await svc.clone("u1", "db1", {});

      const data = create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        engine: "POSTGRES",
        version: "16",
        image: "postgres:16",
        port: 5432,
        healthCmd: "pg_isready",
        memoryMb: 512,
        cpus: 1.5,
        tags: ["prod", "eu"],
        teamId: "t1",
        serverId: "s1",
        environmentId: "e1",
        envEnc: `enc:${JSON.stringify({ TZ: "Europe/Istanbul" })}`, // user env is config → carried
        volumes: [{ name: "cache", path: "/cache" }], // volume definitions are config → carried (fresh empty volume via new id)
      });
      // Collision-prone + runtime state are reset, not copied.
      expect(data.hostPort).toBeNull();
      expect(data.status).toBe("NEW");
      expect(data.name).toBe("main (copy)");
      // Grant-on-create keeps the cloner's access to the new resource.
      expect(grantResourceAccess).toHaveBeenCalledWith("u1", "t1", "db-clone");
      // Flat response (view fields at top level, not nested under a `database` key) so the secret-redaction
      // interceptor, which only nulls top-level fields, masks the clone's credentials for scope-limited PATs.
      expect(out.id).toBe("db-clone");
      expect(typeof out.database).toBe("string"); // the view's db-name field, not a nested view object
      expect(out.warnings).toEqual(["data_not_copied", "host_port_reset"]);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: "database.clone", target: "db-clone", meta: { from: "db1" } }),
      );
    });

    it("mints fresh credentials — never reuses the source password", async () => {
      const { svc, create } = cloneSetup(src);
      await svc.clone("u1", "db1", {});
      const creds = JSON.parse((create.mock.calls[0][0].data.credentials as string).replace(/^enc:/, ""));
      expect(creds.username).toBe("tugra");
      expect(creds.password).not.toBe("secret-source-pw");
      expect(creds.password.length).toBeGreaterThan(20);
    });

    it("omits host_port_reset when the source has no external port", async () => {
      const { svc } = cloneSetup({ ...src, hostPort: null });
      const out = await svc.clone("u1", "db1", {});
      expect(out.warnings).toEqual(["data_not_copied"]);
    });

    it("keeps the (copy) suffix for a long source name, within the 60-char cap", async () => {
      const longName = "x".repeat(70);
      const { svc, create } = cloneSetup({ ...src, name: longName });
      await svc.clone("u1", "db1", {});
      const cloneName = create.mock.calls[0][0].data.name as string;
      expect(cloneName.endsWith(" (copy)")).toBe(true);
      expect(cloneName.length).toBeLessThanOrEqual(60);
    });

    it("honors a custom name (clamped) and validates a target environment in the same team", async () => {
      const assertEnv = jest.spyOn(DatabasesService.prototype as unknown as { assertEnvInTeam: () => Promise<void> }, "assertEnvInTeam").mockResolvedValue(undefined);
      const { svc, create } = cloneSetup(src);
      await svc.clone("u1", "db1", { name: "  staging copy  ", environmentId: "e2" });
      expect(assertEnv).toHaveBeenCalledWith("e2", "t1");
      const data = create.mock.calls[0][0].data;
      expect(data.name).toBe("staging copy");
      expect(data.environmentId).toBe("e2");
      assertEnv.mockRestore();
    });

    it("rejects a non-writer (databases permission gate on the source)", async () => {
      const { svc } = cloneSetup(src, { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException()) });
      await expect(svc.clone("u1", "db1", {})).rejects.toThrow();
    });
  });

  describe("env vars", () => {
    const envRow = { id: "db1", teamId: "t1", engine: "POSTGRES", envEnc: `enc:${JSON.stringify({ TZ: "UTC", PGDATA: "/data" })}` };
    const okWrite = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;

    it("getEnv decrypts the stored vars (writer-only)", async () => {
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(envRow) } } as unknown as PrismaService;
      const out = await make(prisma, okWrite).getEnv("u1", "db1");
      expect(out).toEqual({ TZ: "UTC", PGDATA: "/data" });
    });

    it("getEnv returns {} when none are set", async () => {
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...envRow, envEnc: null }) } } as unknown as PrismaService;
      expect(await make(prisma, okWrite).getEnv("u1", "db1")).toEqual({});
    });

    it("getEnv rejects a non-writer (databases permission required)", async () => {
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(envRow) } } as unknown as PrismaService;
      const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException()) } as unknown as TeamAccessService;
      await expect(make(prisma, access).getEnv("u1", "db1")).rejects.toThrow();
    });

    it("setEnv encrypts the whole blob and audits", async () => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(envRow), update } } as unknown as PrismaService;
      (audit.log as jest.Mock).mockClear();
      await make(prisma, okWrite).setEnv("u1", "db1", { TZ: "Europe/Istanbul" });
      expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { envEnc: `enc:${JSON.stringify({ TZ: "Europe/Istanbul" })}` } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.env.update", target: "db1" }));
    });

    it("setEnv rejects a reserved engine credential key (no shadowing managed credentials)", async () => {
      const update = jest.fn();
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(envRow), update } } as unknown as PrismaService;
      await expect(make(prisma, okWrite).setEnv("u1", "db1", { POSTGRES_PASSWORD: "hijack" })).rejects.toThrow(/reserved/);
      expect(update).not.toHaveBeenCalled();
    });

    it("setEnv rejects an auth-subverting var that is not a literal credential key", async () => {
      const update = jest.fn();
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(envRow), update } } as unknown as PrismaService;
      // POSTGRES_HOST_AUTH_METHOD=trust would disable password auth on a published port — must be refused.
      await expect(make(prisma, okWrite).setEnv("u1", "db1", { POSTGRES_HOST_AUTH_METHOD: "trust" })).rejects.toThrow(/reserved/);
      // *_FILE / random-password overrides are refused for the engine that honours them.
      const mysqlRow = { ...envRow, engine: "MYSQL" };
      const mysqlPrisma = { database: { findUnique: jest.fn().mockResolvedValue(mysqlRow), update } } as unknown as PrismaService;
      await expect(make(mysqlPrisma, okWrite).setEnv("u1", "db1", { MYSQL_RANDOM_ROOT_PASSWORD: "1" })).rejects.toThrow(/reserved/);
      expect(update).not.toHaveBeenCalled();
    });

    it("setEnv accepts a legitimate non-credential var (TZ)", async () => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(envRow), update } } as unknown as PrismaService;
      await make(prisma, okWrite).setEnv("u1", "db1", { TZ: "UTC", PGDATA: "/data" });
      expect(update).toHaveBeenCalled();
    });
  });

  describe("setImage (the exact image an import keeps)", () => {
    const okWrite = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const REF = `postgres:16-alpine@sha256:${"c".repeat(64)}`;
    const row = (over: Record<string, unknown> = {}) => ({ id: "db1", teamId: "t1", serverId: "s1", status: "NEW", image: "postgres:16", ...over });

    it("writes the exact image of a database that was never started, audits it, and says it changed", async () => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(row()), update } } as unknown as PrismaService;
      (audit.log as jest.Mock).mockClear();
      await expect(make(prisma, okWrite).setImage("u1", "db1", REF)).resolves.toEqual({ changed: true });
      expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { image: REF } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "db.image.update", target: "db1" }));
    });

    it("the same image again changes nothing; a started database is never changed behind its owner's back", async () => {
      const update = jest.fn();
      const same = { database: { findUnique: jest.fn().mockResolvedValue(row({ image: REF })), update } } as unknown as PrismaService;
      await expect(make(same, okWrite).setImage("u1", "db1", REF)).resolves.toEqual({ changed: false });
      const started = { database: { findUnique: jest.fn().mockResolvedValue(row({ status: "RUNNING" })), update } } as unknown as PrismaService;
      await expect(make(started, okWrite).setImage("u1", "db1", REF)).rejects.toThrow(/has been started/);
      expect(update).not.toHaveBeenCalled();
    });

    it("needs write access and a shell-safe image reference", async () => {
      const update = jest.fn();
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(row()), update } } as unknown as PrismaService;
      const denied = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
      await expect(make(prisma, denied).setImage("u1", "db1", REF)).rejects.toThrow(/nope/);
      await expect(make(prisma, okWrite).setImage("u1", "db1", "postgres:16; rm -rf /")).rejects.toBeInstanceOf(BadRequestException);
      expect(update).not.toHaveBeenCalled();
    });

    it("a move to another server leaves the stored image alone, so the target pulls the same digest", async () => {
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const prisma = {
        database: { findUnique: jest.fn().mockResolvedValue(row({ image: REF, hostPort: 5433 })), updateMany },
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s2", teamId: "t1" }) },
      } as unknown as PrismaService;
      await make(prisma, okWrite).moveToServer("u1", "db1", "s2");
      expect(updateMany.mock.calls[0][0].data).toEqual({ serverId: "s2", hostPort: null });
      expect(Object.keys(updateMany.mock.calls[0][0].data)).not.toContain("image");
    });
  });

  describe("moveToServer", () => {
    const okWrite = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const srcRow = { id: "db1", teamId: "t1", serverId: "s1", status: "NEW", hostPort: 5433 };

    it("moves a NEW database to another same-team server (atomic NEW+server guard) and resets the host port", async () => {
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const prisma = {
        database: { findUnique: jest.fn().mockResolvedValue(srcRow), updateMany },
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s2", teamId: "t1" }) },
      } as unknown as PrismaService;
      (audit.log as jest.Mock).mockClear();
      await make(prisma, okWrite).moveToServer("u1", "db1", "s2");
      expect(updateMany).toHaveBeenCalledWith({ where: { id: "db1", status: "NEW", serverId: "s1" }, data: { serverId: "s2", hostPort: null } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.server.update", target: "db1", meta: { to: "s2" } }));
    });

    it("refuses a move that raced a deploy (atomic update matched nothing → count 0)", async () => {
      const updateMany = jest.fn().mockResolvedValue({ count: 0 }); // provision flipped it to PROVISIONING
      const prisma = {
        database: { findUnique: jest.fn().mockResolvedValue(srcRow), updateMany },
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s2", teamId: "t1" }) },
      } as unknown as PrismaService;
      await expect(make(prisma, okWrite).moveToServer("u1", "db1", "s2")).rejects.toThrow(/started deploying while being moved/);
    });

    it("refuses to move a provisioned (non-NEW) database — data can't cross servers", async () => {
      const updateMany = jest.fn();
      const prisma = {
        database: { findUnique: jest.fn().mockResolvedValue({ ...srcRow, status: "RUNNING" }), updateMany },
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s2", teamId: "t1" }) },
      } as unknown as PrismaService;
      await expect(make(prisma, okWrite).moveToServer("u1", "db1", "s2")).rejects.toThrow(/hasn't been deployed|back this one up/);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("refuses a target server in another team", async () => {
      const updateMany = jest.fn();
      const prisma = {
        database: { findUnique: jest.fn().mockResolvedValue(srcRow), updateMany },
        server: { findUnique: jest.fn().mockResolvedValue({ id: "s2", teamId: "t2" }) },
      } as unknown as PrismaService;
      await expect(make(prisma, okWrite).moveToServer("u1", "db1", "s2")).rejects.toBeInstanceOf(ForbiddenException);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("is a no-op when the target is the current server (no server lookup, no write)", async () => {
      const updateMany = jest.fn();
      const findServer = jest.fn();
      const prisma = {
        database: { findUnique: jest.fn().mockResolvedValue({ ...srcRow, status: "RUNNING" }), updateMany },
        server: { findUnique: findServer },
      } as unknown as PrismaService;
      await make(prisma, okWrite).moveToServer("u1", "db1", "s1");
      expect(findServer).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("rejects a non-writer (databases permission required)", async () => {
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(srcRow) } } as unknown as PrismaService;
      const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException()) } as unknown as TeamAccessService;
      await expect(make(prisma, access).moveToServer("u1", "db1", "s2")).rejects.toThrow();
    });
  });

  describe("volumes", () => {
    const volRow = { id: "db1", teamId: "t1", engine: "POSTGRES" };
    const okWrite = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;

    it("setVolumes persists the list and audits (writer-only)", async () => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(volRow), update } } as unknown as PrismaService;
      (audit.log as jest.Mock).mockClear();
      await make(prisma, okWrite).setVolumes("u1", "db1", [{ name: "cache", path: "/cache" }]);
      expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { volumes: [{ name: "cache", path: "/cache" }] } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.volumes.update", target: "db1" }));
    });

    it("setVolumes rejects a mount that overlaps the managed data dir (exact / under / over)", async () => {
      const update = jest.fn();
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(volRow), update } } as unknown as PrismaService;
      const svc = () => make(prisma, okWrite);
      // exact — shadows the managed data volume
      await expect(svc().setVolumes("u1", "db1", [{ name: "x", path: "/var/lib/postgresql/data" }])).rejects.toThrow(/overlaps the managed data volume/);
      // nested UNDER — leaves the data dir non-empty before init (corrupts initdb)
      await expect(svc().setVolumes("u1", "db1", [{ name: "x", path: "/var/lib/postgresql/data/pgdata" }])).rejects.toThrow(/overlaps the managed data volume/);
      // ancestor OVER — would hide the managed mount's siblings
      await expect(svc().setVolumes("u1", "db1", [{ name: "x", path: "/var/lib" }])).rejects.toThrow(/overlaps the managed data volume/);
      expect(update).not.toHaveBeenCalled();
    });

    it("setVolumes rejects a non-writer (databases permission required)", async () => {
      const prisma = { database: { findUnique: jest.fn().mockResolvedValue(volRow) } } as unknown as PrismaService;
      const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException()) } as unknown as TeamAccessService;
      await expect(make(prisma, access).setVolumes("u1", "db1", [])).rejects.toThrow();
    });
  });
});

describe("DatabasesService.withSystemThrowaway (ungated system seam)", () => {
  const input = { name: "verify_db1_1", serverId: "s1", engine: "POSTGRES" as const, version: "16", username: "tugra", password: "pw", database: "verifydb" };

  function setup() {
    let row: Record<string, unknown> | null = null;
    const create = jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => { row = { id: "eph1", ...data }; return Promise.resolve(row); });
    const update = jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => { row = { ...row, ...data }; return Promise.resolve(row); });
    const findUnique = jest.fn().mockImplementation(() => Promise.resolve(row));
    const del = jest.fn().mockResolvedValue({});
    const linkFindMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
      database: { create, update, findUnique, delete: del },
      appDatabaseLink: { findMany: linkFindMany },
    } as unknown as PrismaService;
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const grantResourceAccess = jest.fn().mockResolvedValue(undefined);
    const svc = make(prisma, { grantResourceAccess }, { sendCommand });
    return { svc, create, update, del, sendCommand, grantResourceAccess };
  }

  it("creates + provisions a throwaway, runs fn against the live row, and ALWAYS reaps it", async () => {
    const { svc, create, del, grantResourceAccess } = setup();
    const seen: Array<{ id: string }> = [];
    const result = await svc.withSystemThrowaway(input, "actor1", async (eph) => { seen.push(eph as never); return "done"; });
    expect(result).toBe("done");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data.temporary).toBe(true); // what lets the clean-up remove it later
    expect(seen[0].id).toBe("eph1");
    expect(del).toHaveBeenCalledWith({ where: { id: "eph1" } }); // reaped
    // The ungated seam must NOT grant per-resource access (the row is reaped in seconds).
    expect(grantResourceAccess).not.toHaveBeenCalled();
  });

  it("throws 503 and does NOT run fn when the throwaway never reaches RUNNING, but still reaps", async () => {
    const { svc, del, sendCommand } = setup();
    sendCommand.mockImplementation(async (_s: string, script: string) => ({ exitCode: script.includes("docker ps -aq --filter") ? 0 : 1, output: "" }));
    const fn = jest.fn();
    await expect(svc.withSystemThrowaway(input, "actor1", fn)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fn).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith({ where: { id: "eph1" } });
  });

  it("tells whether the server confirmed the removal", async () => {
    const reaped = async (last: Promise<unknown>) => {
      const { svc, sendCommand } = setup();
      const seen: boolean[] = [];
      await svc.withSystemThrowaway(input, "actor1", async () => void sendCommand.mockReturnValue(last), (ok) => seen.push(ok));
      return seen;
    };
    expect(await reaped(Promise.resolve({ exitCode: 0, output: "" }))).toEqual([true]);
    expect(await reaped(Promise.resolve({ exitCode: 1, output: "" }))).toEqual([false]);
  });

  it("reaps and propagates when fn throws", async () => {
    const { svc, del } = setup();
    await expect(svc.withSystemThrowaway(input, "actor1", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(del).toHaveBeenCalledWith({ where: { id: "eph1" } });
  });

  it("removes what a stopped hub left behind, not what is in use, and waits for a server that is away", async () => {
    const rows = [{ id: "old", serverId: "s1" }, { id: "away", serverId: "s2" }].map((r) => ({ ...r, engine: "POSTGRES", version: "16", volumes: null, pitrEnabled: false, ssl: false }));
    const findMany = jest.fn().mockResolvedValue(rows);
    const del = jest.fn().mockResolvedValue({});
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const prisma = { database: { findMany, delete: del }, appDatabaseLink: { findMany: jest.fn().mockResolvedValue([]) } } as unknown as PrismaService;
    const svc = make(prisma, {}, { sendCommand, isOnline: (id: string) => id === "s1" });
    expect(await svc.reapThrowaways()).toBe(1);
    expect(findMany.mock.calls[0][0].where).toMatchObject({ temporary: true, createdAt: { lt: expect.any(Date) } });
    expect(del.mock.calls).toEqual([[{ where: { id: "old" } }]]);
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls[0][1]).toMatch(/docker ps -aq --filter 'name=\^\/\?tugra_db_old\$'.*docker volume ls -q --filter 'name=\^tugra_dbv_old\$'.*\[ -z "\$C\$V" \]$/);
  });

  it("keeps the row of a throwaway until the server shows that its container and volume are gone", async () => {
    const { svc, del, sendCommand } = setup();
    const inner = svc as unknown as { prisma: { database: { findMany: unknown } }; agentWs: { isOnline: unknown } };
    const seen: boolean[] = [];
    await svc.withSystemThrowaway(input, "actor1", async () => void sendCommand.mockRejectedValue(new Error("agent offline")), (ok) => seen.push(ok));
    expect(seen).toEqual([false]);
    expect(del).not.toHaveBeenCalled();
    inner.prisma.database.findMany = jest.fn().mockResolvedValue([{ id: "eph1", serverId: "s1", engine: "POSTGRES", version: "16", volumes: null }]);
    inner.agentWs.isOnline = () => true;
    sendCommand.mockResolvedValue({ exitCode: 1, output: "" });
    expect(await svc.reapThrowaways()).toBe(0);
    expect(del).not.toHaveBeenCalled();
    sendCommand.mockResolvedValue({ exitCode: 0, output: "" });
    expect(await svc.reapThrowaways()).toBe(1);
    expect(del).toHaveBeenCalledWith({ where: { id: "eph1" } });
  });

  it("leaves a throwaway alone while its own run uses it", async () => {
    const { svc, del } = setup();
    (svc as unknown as { prisma: { database: { findMany: unknown } } }).prisma.database.findMany = jest.fn().mockResolvedValue([{ id: "eph1", serverId: "s1", engine: "POSTGRES" }]);
    (svc as unknown as { agentWs: { isOnline: unknown } }).agentWs.isOnline = () => true;
    await svc.withSystemThrowaway(input, "actor1", async () => {
      expect(await svc.reapThrowaways()).toBe(0);
      expect(del).not.toHaveBeenCalled();
    });
  });

  it("re-asserts the identifier invariants and never creates a row for a bad database name", async () => {
    const { svc, create } = setup();
    await expect(svc.withSystemThrowaway({ ...input, database: "bad name" }, "actor1", jest.fn())).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("DatabasesService.setSsl (R22)", () => {
  const run = (row: Record<string, unknown>) => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ id: "d1", teamId: "t1", engine: "POSTGRES", status: "NEW", ssl: false, ...row }), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    return { svc: make(prisma, access), update, access };
  };

  it("flips the flag on a database that has not started: no restart needed; audited; needs the databases permission", async () => {
    const { svc, update, access } = run({});
    await expect(svc.setSsl("u1", "d1", true)).resolves.toEqual({ changed: true, restartRequired: false });
    expect(update).toHaveBeenCalledWith({ where: { id: "d1" }, data: { ssl: true } });
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "databases");
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.ssl.update", target: "d1" }));
  });

  it("a running (or provisioning) database is told to restart; nothing restarts it", async () => {
    for (const status of ["RUNNING", "PROVISIONING"]) {
      const { svc } = run({ status });
      await expect(svc.setSsl("u1", "d1", true)).resolves.toEqual({ changed: true, restartRequired: true });
    }
  });

  it("is idempotent and refuses a non-PostgreSQL engine", async () => {
    const same = run({ ssl: true });
    await expect(same.svc.setSsl("u1", "d1", true)).resolves.toEqual({ changed: false, restartRequired: false });
    expect(same.update).not.toHaveBeenCalled();
    await expect(run({ engine: "MYSQL" }).svc.setSsl("u1", "d1", true)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("DatabasesService: a new database's password from a secret store", () => {
  const PW = "from the store: p@ss/w#rd'";
  const from = { providerId: "sp1", remoteKey: "secret/orders#DB_PASSWORD" };
  const setup = (readOnce: jest.Mock, requirePermission: jest.Mock = jest.fn().mockResolvedValue(undefined)) => {
    const create = jest.fn().mockImplementation(({ data }) => ({ id: "dbs", createdAt: new Date(), ...data }));
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) }, database: { create } } as unknown as PrismaService;
    const access = { requirePermission, teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
    (audit.log as jest.Mock).mockClear();
    return { svc: make(prisma, access, undefined, undefined, undefined, undefined, { readOnce }), create };
  };
  const stored = (create: jest.Mock) => JSON.parse(crypto.decrypt(create.mock.calls[0][0].data.credentials)) as { password: string };

  it("keeps the store's value as the password, reads it for the server's team, and logs the store only", async () => {
    const readOnce = jest.fn().mockResolvedValue({ value: PW, provider: { id: "sp1", kind: "vault" } });
    const { svc, create } = setup(readOnce);
    await svc.create("u1", { name: "orders", serverId: "s1", engine: "POSTGRES", passwordFrom: from });
    expect(readOnce).toHaveBeenCalledTimes(1);
    expect(readOnce).toHaveBeenCalledWith("u1", "t1", from);
    expect(stored(create).password).toBe(PW);
    expect(audit.log).toHaveBeenCalledWith({ actor: "u1", action: "database.create", target: "dbs", meta: { passwordProviderId: "sp1", kind: "vault" } });
  });

  it("without it a password is generated and no store is asked", async () => {
    const readOnce = jest.fn();
    const { svc, create } = setup(readOnce);
    await svc.create("u1", { name: "orders", serverId: "s1", engine: "POSTGRES" });
    expect(readOnce).not.toHaveBeenCalled();
    expect(stored(create).password).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("creates nothing when the store cannot be read, the value is too long or too short, or the engine has no password", async () => {
    const failed = setup(jest.fn().mockRejectedValue(new BadRequestException("could not read the secret")));
    await expect(failed.svc.create("u1", { name: "o", serverId: "s1", engine: "MYSQL", passwordFrom: from })).rejects.toThrow("could not read the secret");
    const long = setup(jest.fn().mockResolvedValue({ value: "x".repeat(257), provider: { id: "sp1", kind: "vault" } }));
    await expect(long.svc.create("u1", { name: "o", serverId: "s1", engine: "REDIS", passwordFrom: from })).rejects.toThrow(/at most 256/);
    const short = setup(jest.fn().mockResolvedValue({ value: "hunter2", provider: { id: "sp1", kind: "vault" } }));
    await expect(short.svc.create("u1", { name: "o", serverId: "s1", engine: "REDIS", passwordFrom: from })).rejects.toThrow(/at least 8/);
    const asked = jest.fn();
    const none = setup(asked);
    await expect(none.svc.create("u1", { name: "o", serverId: "s1", engine: "LIBSQL", passwordFrom: from })).rejects.toThrow(/no password/);
    expect(asked).not.toHaveBeenCalled();
    for (const s of [failed, long, short, none]) expect(s.create).not.toHaveBeenCalled();
  });

  it("someone who may not create databases there never reaches the store", async () => {
    const readOnce = jest.fn();
    const { svc } = setup(readOnce, jest.fn().mockRejectedValue(new ForbiddenException("no")));
    await expect(svc.create("u1", { name: "o", serverId: "s1", engine: "POSTGRES", passwordFrom: from })).rejects.toBeInstanceOf(ForbiddenException);
    expect(readOnce).not.toHaveBeenCalled();
  });
});

describe("DatabasesService carry marker (R2)", () => {
  const setup = (rows: Array<{ id: string; name: string; tags: string[]; serverId: string }> = []) => {
    const create = jest.fn().mockImplementation(({ data }) => ({ id: "dbm", createdAt: new Date(), ...data }));
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) },
      database: {
        create,
        findFirst: jest.fn(async ({ where }: { where: { serverId: string; tags: { has: string } } }) => rows.find((r) => r.serverId === where.serverId && r.tags.includes(where.tags.has)) ?? null),
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: { tags: string[] } }) => Object.assign(rows.find((r) => r.id === where.id)!, data)),
      },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
    return { svc: make(prisma, access), create, prisma };
  };
  const marker = `import-${"a1".repeat(12)}`;

  it("createMarked inserts the row WITH the marker as its tag in the same insert", async () => {
    const { svc, create } = setup();
    await svc.createMarked("u1", { name: "carried", serverId: "s1", engine: "POSTGRES" as never }, marker);
    expect(create.mock.calls[0][0].data.tags).toEqual([marker]);
  });

  it("createMarked refuses a marker that is not a plain lower-case word, and create() sets no tag at all", async () => {
    const { svc, create } = setup();
    for (const bad of ["", "short", "UPPERCASE-MARKER-123", "has space in it 123", "x".repeat(41), "-leading-dash-marker"]) {
      await expect(svc.createMarked("u1", { name: "c", serverId: "s1", engine: "POSTGRES" as never }, bad)).rejects.toThrow("invalid database marker");
    }
    expect(create).not.toHaveBeenCalled();
    await svc.create("u1", { name: "c", serverId: "s1", engine: "POSTGRES" as never });
    expect(create.mock.calls[0][0].data.tags).toBeUndefined();
  });

  it("findMarked finds the row by its marker on that server only; dropMarker takes the marker off and keeps the other tags", async () => {
    const rows = [{ id: "d1", name: "n", tags: ["prod", marker], serverId: "s1" }];
    const { svc } = setup(rows);
    await expect(svc.findMarked("s1", marker)).resolves.toMatchObject({ id: "d1" });
    await expect(svc.findMarked("s2", marker)).resolves.toBeNull();
    await expect(svc.findMarked("s1", "not-a-marker-at-all-x")).resolves.toBeNull();
    await svc.dropMarker("d1", marker);
    expect(rows[0].tags).toEqual(["prod"]);
    await svc.dropMarker("d1", marker); // idempotent
    await svc.dropMarker("missing", marker);
  });
});

describe("DatabasesService custom config file", () => {
  const redis = { ...db, engine: "REDIS", image: "redis:7-alpine", port: 6379, credentials: `enc:${JSON.stringify({ username: "", password: "pw", database: "" })}` };
  const run = (row: Record<string, unknown>) => {
    const update = jest.fn().mockResolvedValue({ ...redis, ...row });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...redis, ...row }), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "Up" });
    return { svc: make(prisma, access, { sendCommand } as unknown as AgentWsServer), update, access, sendCommand };
  };

  it("stores the text encrypted, audits without it and needs the databases permission", async () => {
    const { svc, update, access } = run({});
    (audit.log as jest.Mock).mockClear();
    await expect(svc.setConfigFile("u1", "db1", "maxmemory 1gb\n")).resolves.toEqual({ restartRequired: false });
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "databases");
    expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { configFileEnc: "enc:maxmemory 1gb\n" } });
    const entry = (audit.log as jest.Mock).mock.calls[0][0];
    expect(entry).toMatchObject({ action: "database.configFile.update", target: "db1", meta: { set: true } });
    expect(JSON.stringify(entry)).not.toContain("maxmemory");
  });

  it("clears it with null or a blank text; a running database is told to restart", async () => {
    const a = run({ status: "RUNNING", configFileEnc: "enc:x" });
    await expect(a.svc.setConfigFile("u1", "db1", null)).resolves.toEqual({ restartRequired: true });
    expect(a.update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { configFileEnc: null } });
    const b = run({});
    await b.svc.setConfigFile("u1", "db1", "  \n ");
    expect(b.update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { configFileEnc: null } });
  });

  it("refuses an engine without support, a NUL byte and an oversized text", async () => {
    await expect(run({ engine: "DRAGONFLY" }).svc.setConfigFile("u1", "db1", "x")).rejects.toBeInstanceOf(BadRequestException);
    await expect(run({}).svc.setConfigFile("u1", "db1", "a\0b")).rejects.toBeInstanceOf(BadRequestException);
    await expect(run({}).svc.setConfigFile("u1", "db1", "x".repeat(64 * 1024 + 1))).rejects.toBeInstanceOf(BadRequestException);
    const ok = run({});
    await ok.svc.setConfigFile("u1", "db1", "x".repeat(64 * 1024));
    expect(ok.update).toHaveBeenCalled();
  });

  it("provision mounts the stored file (decrypted only into the run script)", async () => {
    const { svc, sendCommand } = run({ configFileEnc: "enc:appendonly yes\n" });
    await svc.provision("u1", "db1");
    const script = sendCommand.mock.calls[0][1] as string;
    expect(script).toContain("redis-server /usr/local/etc/redis/redis.conf --requirepass");
    expect(script).toContain(Buffer.from("appendonly yes\n").toString("base64"));
  });

  it("reads the decrypted text (writer-only) and says whether the engine takes one", async () => {
    const { svc, access } = run({ configFileEnc: "enc:appendonly yes\n" });
    await expect(svc.getConfigFile("u1", "db1")).resolves.toEqual({ supported: true, content: "appendonly yes\n" });
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "databases");
    await expect(run({}).svc.getConfigFile("u1", "db1")).resolves.toEqual({ supported: true, content: null });
    await expect(run({ engine: "DRAGONFLY" }).svc.getConfigFile("u1", "db1")).resolves.toEqual({ supported: false, content: null });
  });

  it("every engine with a config file accepts it and audits without the text", async () => {
    for (const engine of ["KEYDB", "POSTGRES", "MYSQL", "MARIADB", "MONGO"]) {
      const { svc, update } = run({ engine });
      (audit.log as jest.Mock).mockClear();
      await svc.setConfigFile("u1", "db1", "# custom\nsetting=1\n");
      expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { configFileEnc: "enc:# custom\nsetting=1\n" } });
      expect(JSON.stringify((audit.log as jest.Mock).mock.calls[0][0])).not.toContain("setting=1");
    }
  });

  it("provisioning a Postgres database mounts its stored postgresql.conf", async () => {
    const { svc, sendCommand } = run({ engine: "POSTGRES", image: "postgres:16", port: 5432, configFileEnc: "enc:max_connections = 50\n", credentials: `enc:${JSON.stringify({ username: "u", password: "pw", database: "d" })}` });
    await svc.provision("u1", "db1");
    const script = sendCommand.mock.calls[0][1] as string;
    expect(script).toContain("-c config_file=/etc/postgresql/postgresql.conf");
    expect(script).toContain(Buffer.from("max_connections = 50\n").toString("base64"));
  });

  it("the view carries a presence flag, never the text", async () => {
    const withConf = await run({ configFileEnc: "enc:maxmemory 1gb" }).svc.provision("u1", "db1");
    expect(withConf).toMatchObject({ hasConfigFile: true, configFileSupported: true });
    expect(JSON.stringify(withConf)).not.toContain("maxmemory");
    expect(await run({}).svc.provision("u1", "db1")).toMatchObject({ hasConfigFile: false, configFileSupported: true });
    expect(await run({ engine: "CLICKHOUSE", image: "clickhouse/clickhouse-server:24" }).svc.provision("u1", "db1")).toMatchObject({ hasConfigFile: false, configFileSupported: false });
  });

  it("a write-less member cannot set it", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(redis), update: jest.fn() } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("no")) } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    await expect(svc.setConfigFile("u1", "db1", "x")).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.database.update).not.toHaveBeenCalled();
  });
});

describe("DatabasesService.stop: the grace of a stop", () => {
  const run = (sendCommand: jest.Mock) => {
    const update = jest.fn().mockResolvedValue({ ...db, status: "STOPPED" });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...db, status: "RUNNING" }), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
    return { svc: make(prisma, access, { sendCommand } as unknown as AgentWsServer), update };
  };

  it("by default the container gets docker's own grace and a failed command is swallowed, as before", async () => {
    const sendCommand = jest.fn().mockRejectedValue(new Error("agent offline"));
    const { svc, update } = run(sendCommand);
    await expect(svc.stop("u1", "db1")).resolves.toBeUndefined();
    expect(String(sendCommand.mock.calls[0][1])).not.toContain(" -t ");
    expect(sendCommand.mock.calls[0]).toHaveLength(3);
    expect(update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { status: "STOPPED" } });
  });

  it("with a grace the container gets `docker stop -t N` and the command lives longer than that, so the agent does not cut the stop short", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const { svc } = run(sendCommand);
    await svc.stop("u1", "db1", { graceSec: 120 });
    expect(String(sendCommand.mock.calls[0][1])).toContain("docker stop -t 120 tugra_db_db1");
    expect(sendCommand.mock.calls[0][3]).toBeGreaterThan(120_000);
  });

  it("with a grace a command that could not be delivered is an error and the database is not recorded as stopped", async () => {
    const { svc, update } = run(jest.fn().mockRejectedValue(new Error("agent offline")));
    await expect(svc.stop("u1", "db1", { graceSec: 120 })).rejects.toThrow("agent offline");
    expect(update).not.toHaveBeenCalled();
  });
});

describe("DatabasesService.reset", () => {
  const run = (over: object = {}, answers: Array<string | Error> = ["TUGRA_DB_RESET done"], online = true, busy: Record<string, unknown> = {}) => {
    const count = (k: string) => ({ count: jest.fn().mockImplementation(() => Promise.resolve(busy[k] ? 1 : 0)) });
    const row = { ...db, status: "RUNNING", pitrEnabled: false, runSpecEnc: null, pgParentMount: false, volumes: null, networkAliases: [], tags: [], ...over };
    const update = jest.fn().mockImplementation(({ data }: { data: object }) => Promise.resolve({ ...row, ...data }));
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(row), update }, server: { findUnique: jest.fn().mockResolvedValue(null) }, environment: { findUnique: jest.fn().mockResolvedValue(null) },
      backup: count("backup"), baseBackup: count("baseBackup"), restore: count("restore"), projectMove: count("projectMove"), migrationRun: count("migrationRun"), migrationVolumeTransfer: count("transfer"),
      bulkTask: { ...count("task"), findMany: jest.fn().mockResolvedValue(busy.op ? [{ opId: "op1" }] : []) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
    const scripts: string[] = [];
    const sendCommand = jest.fn().mockImplementation((_s: string, script: string) => {
      scripts.push(script);
      const a = answers[scripts.length - 1] ?? "";
      return a instanceof Error ? Promise.reject(a) : Promise.resolve({ exitCode: 0, output: `${a}\n` });
    });
    return { svc: make(prisma, access, { sendCommand, isOnline: () => online } as unknown as AgentWsServer), update, scripts };
  };

  it("erases the data volume, then starts the database again with the same login", async () => {
    const t = run();
    await expect(t.svc.reset("u1", "db1", "main")).resolves.toMatchObject({ id: "db1", status: "RUNNING" });
    expect(t.scripts).toHaveLength(2);
    expect(t.scripts[0]).toContain("docker volume rm tugra_dbv_db1");
    expect(t.scripts[1]).toContain("docker run -d");
    expect(t.update.mock.calls.every(([a]) => !("credentials" in a.data))).toBe(true);
  });

  it("refuses before anything is sent: wrong name, never started, PITR on, taken-over data, PostgreSQL 18 without the managed volume, agent offline", async () => {
    const cases: Array<[ReturnType<typeof run>, string, RegExp]> = [
      [run(), "Main", /name does not match/],
      [run({ status: "NEW" }), "main", /never started/],
      [run({ pitrEnabled: true }), "main", /point-in-time/],
      [run({ runSpecEnc: "enc:{}" }), "main", /create a new database/],
      [run({ version: "18", image: "postgres:18" }), "main", /create a new database/],
      [run({}, [], false), "main", /agent offline/],
    ];
    for (const [t, name, why] of cases) {
      await expect(t.svc.reset("u1", "db1", name)).rejects.toThrow(why);
      expect(t.scripts).toHaveLength(0);
      expect(t.svc.isUnderMaintenance("db1")).toBe(false);
    }
  });

  it("refuses while a backup, a restore, a project move or the migration that brought it is at work, and says which", async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ backup: 1 }, /a backup of this database is running/],
      [{ baseBackup: 1 }, /a backup of this database is running/],
      [{ restore: 1 }, /a restore of this database is running/],
      [{ projectMove: 1 }, /a project is being moved/],
      [{ op: 1, task: 1 }, /import or migration/],
      [{ op: 1, transfer: 1 }, /import or migration/],
      [{ op: 1, migrationRun: 1 }, /import or migration/],
    ];
    for (const [busy, why] of cases) {
      const t = run({}, undefined, true, busy);
      await expect(t.svc.reset("u1", "db1", "main")).rejects.toThrow(why);
      expect(t.scripts).toHaveLength(0);
      expect(t.svc.isErasing("db1")).toBe(false);
    }
    // a finished import does not hold it
    await expect(run({}, undefined, true, { op: 1 }).svc.reset("u1", "db1", "main")).resolves.toMatchObject({ status: "RUNNING" });
  });

  it("says it is erasing before it looks for running backups, until the database is started again", async () => {
    const t = run();
    const seen: boolean[] = [];
    const count = (t.svc as unknown as { prisma: { backup: { count: jest.Mock } } }).prisma.backup.count;
    count.mockImplementation(() => { seen.push(t.svc.isErasing("db1")); return Promise.resolve(0); });
    await t.svc.reset("u1", "db1", "main");
    expect(seen).toEqual([true]);
    expect(t.svc.isErasing("db1")).toBe(false);
  });

  it("a volume that is not this database's own is refused and the status stays", async () => {
    for (const a of ["linked", "shared", "unsure"]) {
      const t = run({}, [`TUGRA_DB_RESET ${a}`]);
      await expect(t.svc.reset("u1", "db1", "main")).rejects.toMatchObject({ status: 409 });
      expect(t.update).not.toHaveBeenCalled();
      expect(t.scripts).toHaveLength(1);
    }
  });

  it("a reset that did not finish never starts the database on its own and says so", async () => {
    for (const a of ["TUGRA_DB_RESET failed", "", new Error("timeout")]) {
      const t = run({}, [a]);
      await expect(t.svc.reset("u1", "db1", "main")).rejects.toMatchObject({ status: 503 });
      expect(t.update).toHaveBeenCalledWith({ where: { id: "db1" }, data: { status: "FAILED" } });
      expect(t.scripts).toHaveLength(1);
    }
  });
});

describe("DatabasesService.setLogin: the login Coolify's container has", () => {
  const rowOf = (engine: string, creds: Record<string, string>, status = "NEW") => ({ ...db, engine, status, credentials: `enc:${JSON.stringify(creds)}` });
  const run = (row: Record<string, unknown>) => {
    const update = jest.fn().mockResolvedValue(row);
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(row), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    return { svc: make(prisma, access), update };
  };
  const stored = (update: jest.Mock): Record<string, string> => JSON.parse(String(update.mock.calls[0][0].data.credentials).replace(/^enc:/, ""));

  it.each(["REDIS", "KEYDB", "DRAGONFLY"])("%s has a password only: an empty user and database from the source set the password and keep the record's own names", async (engine) => {
    const { svc, update } = run(rowOf(engine, { username: "tugra", password: "fresh", database: "cache" }));
    (audit.log as jest.Mock).mockClear();
    await expect(svc.setLogin("u1", "db1", { username: "", password: "real-pw", database: "" })).resolves.toBe("set");
    expect(stored(update)).toEqual({ username: "tugra", password: "real-pw", database: "cache" });
    expect((audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ action: "database.login.align", meta: { fields: ["password"] } });
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("real-pw");
  });

  it("the same password again answers same and writes nothing", async () => {
    const { svc, update } = run(rowOf("REDIS", { username: "tugra", password: "real-pw", database: "cache" }));
    await expect(svc.setLogin("u1", "db1", { username: "", password: "real-pw", database: "" })).resolves.toBe("same");
    expect(update).not.toHaveBeenCalled();
  });

  it("an engine with a user and a database still refuses an empty one", async () => {
    const { svc, update } = run(rowOf("POSTGRES", { username: "tugra", password: "fresh", database: "main" }));
    await expect(svc.setLogin("u1", "db1", { username: "", password: "real-pw", database: "" })).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("DatabasesService.alignRunSpec: Tugra's container runs what the source's ran", () => {
  const spec = {
    v: 1 as const,
    image: "redis:7.2-alpine",
    env: ["REDIS_PASSWORD=coolify-pw"],
    exec: { entrypoint: ["docker-entrypoint.sh"], cmd: ["redis-server", "--requirepass", "coolify-pw", "--appendonly", "yes"] },
  };
  const rowOf = (over: Record<string, unknown> = {}) => ({
    ...db,
    engine: "REDIS",
    image: "redis:7.2-alpine",
    status: "NEW",
    credentials: `enc:${JSON.stringify({ username: "default", password: "coolify-pw", database: "0" })}`,
    ...over,
  });
  const run = (row: Record<string, unknown>) => {
    const update = jest.fn().mockResolvedValue(row);
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "Up" });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(row), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
    return { svc: make(prisma, access, { sendCommand } as unknown as Partial<AgentWsServer>), update, sendCommand };
  };

  it("records the spec encrypted, names nothing but a digest in the audit row, and answers that the container will run exactly the same", async () => {
    const { svc, update } = run(rowOf());
    (audit.log as jest.Mock).mockClear();
    await expect(svc.alignRunSpec("u1", "db1", spec)).resolves.toEqual({ result: "set", differs: [] });
    expect(String(update.mock.calls[0][0].data.runSpecEnc)).toMatch(/^enc:/);
    expect(JSON.parse(String(update.mock.calls[0][0].data.runSpecEnc).replace(/^enc:/, ""))).toEqual(spec);
    expect((audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ action: "database.runspec.align" });
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toMatch(/coolify-pw|appendonly/);
  });

  it("the same spec again writes nothing; a changed one while a container may be up is `running` (the caller stops it first)", async () => {
    const same = run(rowOf({ runSpecEnc: `enc:${JSON.stringify(spec)}` }));
    await expect(same.svc.alignRunSpec("u1", "db1", spec)).resolves.toMatchObject({ result: "same", differs: [] });
    expect(same.update).not.toHaveBeenCalled();
    const up = run(rowOf({ runSpecEnc: `enc:${JSON.stringify(spec)}`, status: "RUNNING" }));
    await expect(up.svc.alignRunSpec("u1", "db1", { ...spec, env: [] })).resolves.toEqual({ result: "running", differs: [] });
    expect(up.update).not.toHaveBeenCalled();
  });

  it("a spec recorded on another image is refused: another image's command never runs on this one", async () => {
    const { svc, update } = run(rowOf({ image: "redis:6" }));
    await expect(svc.alignRunSpec("u1", "db1", spec)).resolves.toEqual({ result: "refused", differs: [] });
    expect(update).not.toHaveBeenCalled();
  });

  it("the container is created from the recorded spec on every (re)provision, and not once the image is another", async () => {
    const withSpec = run(rowOf({ runSpecEnc: `enc:${JSON.stringify(spec)}` }));
    await withSpec.svc.provision("u1", "db1");
    const script = String(withSpec.sendCommand.mock.calls[0][1]);
    expect(script).toContain("'--appendonly' 'yes'");
    expect(script).toContain("--entrypoint 'docker-entrypoint.sh'");
    const moved = run(rowOf({ image: "redis:8", runSpecEnc: `enc:${JSON.stringify(spec)}` }));
    await moved.svc.provision("u1", "db1");
    expect(String(moved.sendCommand.mock.calls[0][1])).not.toContain("--appendonly");
  });

  it("a password changed in Tugra later still wins over the recorded command line", async () => {
    const { svc, sendCommand } = run(rowOf({ runSpecEnc: `enc:${JSON.stringify(spec)}`, credentials: `enc:${JSON.stringify({ username: "default", password: "rotated", database: "0" })}` }));
    await svc.provision("u1", "db1");
    const script = String(sendCommand.mock.calls[0][1]);
    expect(script).toContain("'--requirepass' 'rotated' '--appendonly' 'yes'");
    expect(script).not.toContain("coolify-pw");
  });
});
