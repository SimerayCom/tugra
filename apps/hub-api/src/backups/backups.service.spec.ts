import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { BackupsService } from "./backups.service";
import { resolveImage } from "../databases/database-script";
import { BackupRunnerService, DeadlinePassedError } from "./backup-runner.service";
import { BaseBackupRunnerService } from "./base-backup-runner.service";
import type { BackupAlertsService } from "./backup-alerts.service";
import { BackupSchedulerService } from "./backups.scheduler.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { BackupConfigSchema, VerifyConfigSchema } from "./dto";

describe("BackupConfigSchema — cron + age retention", () => {
  const ok = (o: Record<string, unknown>) => BackupConfigSchema.safeParse({ enabled: true, ...o }).success;
  it("accepts a 5-field cron, retentionDays, and null to clear", () => {
    expect(ok({ cron: "0 3 * * *", retentionDays: 30 })).toBe(true);
    expect(ok({ cron: null, retentionDays: null })).toBe(true);
    expect(ok({ intervalHours: 6, retention: 5 })).toBe(true);
  });
  it("rejects a non-5-field cron and out-of-range retentionDays", () => {
    expect(ok({ cron: "0 3 * *" })).toBe(false); // 4 fields
    expect(ok({ cron: "every day" })).toBe(false);
    expect(ok({ retentionDays: 0 })).toBe(false);
    expect(ok({ retentionDays: 99999 })).toBe(false);
  });
  it("rejects a 5-field cron whose fields are out of range (would crash BullMQ at schedule time)", () => {
    expect(ok({ cron: "0 25 * * *" })).toBe(false); // hour 25
    expect(ok({ cron: "60 * * * *" })).toBe(false); // minute 60
    expect(ok({ cron: "foo bar baz qux quux" })).toBe(false); // 5 tokens, all garbage
  });
});

describe("VerifyConfigSchema — 12h floor, cron, no retention/destination", () => {
  const ok = (o: Record<string, unknown>) => VerifyConfigSchema.safeParse({ enabled: true, ...o }).success;
  it("accepts a cron, an interval ≥ the 12h floor, and a bare enabled/disabled", () => {
    expect(ok({ cron: "0 4 * * 0" })).toBe(true);
    expect(ok({ intervalHours: 12 })).toBe(true);
    expect(ok({ intervalHours: 24 })).toBe(true);
    expect(VerifyConfigSchema.safeParse({ enabled: false }).success).toBe(true);
  });
  it("floors the interval FAR above the backup minimum (each run provisions a real DB)", () => {
    expect(ok({ intervalHours: 1 })).toBe(false);
    expect(ok({ intervalHours: 11 })).toBe(false);
  });
  it("floors the cron too, so a too-frequent cron cannot bypass the 12h minimum", () => {
    expect(ok({ cron: "0 4 * * 0" })).toBe(true); // weekly
    expect(ok({ cron: "0 */12 * * *" })).toBe(true); // every 12h — exactly the floor
    expect(ok({ cron: "* * * * *" })).toBe(false); // every minute — the bypass
    expect(ok({ cron: "0 */6 * * *" })).toBe(false); // every 6h — below the floor
  });
  it("rejects an out-of-range cron and does not accept retention/destination keys as meaningful", () => {
    expect(ok({ cron: "0 25 * * *" })).toBe(false);
    // retention/destination are not part of the verify schema (ignored by zod's default strip).
    const parsed = VerifyConfigSchema.parse({ enabled: true, intervalHours: 24, retention: 5, destinationId: "d1" } as never);
    expect("retention" in parsed).toBe(false);
    expect("destinationId" in parsed).toBe(false);
  });
});

const audit = { log: jest.fn() } as unknown as AuditService;

// OWNER/ADMIN hold every granular permission; VIEWER holds none.
const ALL_PERMS = new Set([
  "apps:deploy", "apps:config", "databases", "backups", "servers:manage",
  "servers:ops", "terminal", "bulk", "monitors", "projects", "integrations", "variables",
]);

const db = { id: "db1", teamId: "t1", serverId: "s1", engine: "POSTGRES", version: "16", image: resolveImage("POSTGRES", "16"), backupIntervalHours: 6, backupRetention: 7 };

function make(
  prisma: Partial<PrismaService>,
  access: Partial<TeamAccessService>,
  runner: Partial<BackupRunnerService> = {},
  scheduler: Partial<BackupSchedulerService> = {},
  agentWs: Partial<AgentWsServer> = {},
  notifications: Partial<NotificationsService> = { fireForEvent: jest.fn().mockResolvedValue(undefined) },
  baseRunner: Partial<BaseBackupRunnerService> = {},
) {
  return new BackupsService(
    prisma as PrismaService,
    access as TeamAccessService,
    audit,
    agentWs as AgentWsServer,
    runner as BackupRunnerService,
    scheduler as BackupSchedulerService,
    notifications as NotificationsService,
    { onScheduleChanged: jest.fn().mockResolvedValue(undefined) } as unknown as BackupAlertsService,
    baseRunner as BaseBackupRunnerService,
    { run: (...a: Parameters<BackupRunnerService["verifyBackup"]>) => (runner as BackupRunnerService).verifyBackup(...a) } as never, // the gate of a restore test has its own spec
  );
}

describe("BackupsService", () => {
  it("forbids backing up a database the user can't write to", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")),
    } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    await expect(svc.backupNow("u1", "db1")).rejects.toThrow(/nope/);
  });

  it("runs an on-demand backup via the runner and returns a view", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const runner = {
      runBackup: jest.fn().mockResolvedValue({
        id: "b1", status: "SUCCESS", filename: "t.sql", sizeBytes: 12345n,
        createdBy: "u1", createdAt: new Date(), completedAt: new Date(),
      }),
    } as unknown as BackupRunnerService;
    const svc = make(prisma, access, runner);
    const view = await svc.backupNow("u1", "db1");
    expect(runner.runBackup).toHaveBeenCalledWith("db1", "u1");
    expect(view.status).toBe("SUCCESS");
    expect(view.sizeBytes).toBe("12345"); // BigInt serialized to string
  });

  it("schedules a repeatable backup when enabled, unschedules otherwise", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, backupEnabled: true, backupIntervalHours: 6 });
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await svc.setSchedule("u1", "db1", { enabled: true, intervalHours: 6, retention: 5 });
    expect(scheduler.schedule).toHaveBeenCalledWith("db1", 6 * 3600);
  });

  it("a cron schedule drives scheduleCron and overrides the interval", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, backupEnabled: true, backupIntervalHours: 6, backupCron: "0 3 * * *" });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), scheduleCron: jest.fn(), unschedule: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await svc.setSchedule("u1", "db1", { enabled: true, cron: "0 3 * * *", intervalHours: 6, retention: 5, retentionDays: 30 });
    expect(scheduler.scheduleCron).toHaveBeenCalledWith("db1", "0 3 * * *");
    expect(scheduler.schedule).not.toHaveBeenCalled();
    expect(update.mock.calls[0][0].data).toMatchObject({ backupCron: "0 3 * * *", backupRetentionDays: 30 });
  });

  it("maxSizeGb: absent leaves backupMaxSizeGb, a value sets it, null clears it", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, backupEnabled: true, backupIntervalHours: 6 });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await svc.setSchedule("u1", "db1", { enabled: true, intervalHours: 6 });
    expect(update.mock.calls[0][0].data).not.toHaveProperty("backupMaxSizeGb");
    await svc.setSchedule("u1", "db1", { enabled: true, intervalHours: 6, maxSizeGb: 50 });
    expect(update.mock.calls[1][0].data.backupMaxSizeGb).toBe(50);
    await svc.setSchedule("u1", "db1", { enabled: true, intervalHours: 6, maxSizeGb: null });
    expect(update.mock.calls[2][0].data.backupMaxSizeGb).toBeNull();
  });

  it("refuses to enable a schedule for an engine with no backup pipeline (libSQL) and never persists it", async () => {
    const update = jest.fn();
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue({ ...db, engine: "LIBSQL" }), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await expect(svc.setSchedule("u1", "db1", { enabled: true, intervalHours: 6 })).rejects.toThrow(/not supported/);
    expect(update).not.toHaveBeenCalled();
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it("arms a verify schedule when enabled, gated on 'backups' AND 'databases'", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, verifyEnabled: true, verifyIntervalHours: 24 });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService, {}, scheduler);
    await svc.setVerifySchedule("u1", "db1", { enabled: true, intervalHours: 24 });
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "backups");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "databases");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { restoreTestMode: "on", verifyEnabled: true, verifyIntervalHours: 24 } }));
    expect(scheduler.syncRestoreTests).toHaveBeenCalledWith(["db1"]);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.verify.schedule" }));
  });

  it("a verify cron is stored beside the interval (the plan lets the cron win)", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, verifyEnabled: true, verifyIntervalHours: 24, verifyCron: "0 4 * * 0" });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await svc.setVerifySchedule("u1", "db1", { enabled: true, cron: "0 4 * * 0", intervalHours: 24 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { restoreTestMode: "on", verifyEnabled: true, verifyIntervalHours: 24, verifyCron: "0 4 * * 0" } }));
    expect(scheduler.syncRestoreTests).toHaveBeenCalledWith(["db1"]);
  });

  it("switching it off is the database's own 'off', which its team cannot turn on", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, verifyEnabled: false });
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await svc.setVerifySchedule("u1", "db1", { enabled: false });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { restoreTestMode: "off", verifyEnabled: false, verifyIntervalHours: null } }));
    expect(scheduler.syncRestoreTests).toHaveBeenCalledWith(["db1"]);
  });

  it("back to the default clears the database's choice and schedule and never writes verifyEnabled on, also in a team that has the tests on", async () => {
    const update = jest.fn().mockResolvedValue(db);
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update }, team: { findUnique: jest.fn().mockResolvedValue({ restoreTestEnabled: true }) } } as unknown as PrismaService;
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService, {}, scheduler);
    await svc.setVerifySchedule("u1", "db1", { enabled: true, mode: "default" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { restoreTestMode: null, verifyEnabled: false, verifyIntervalHours: null, verifyCron: null } }));
    expect(scheduler.syncRestoreTests).toHaveBeenCalledWith(["db1"]);
  });

  it("refuses to enable verify for an engine with no backup pipeline and never persists it", async () => {
    const update = jest.fn();
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...db, engine: "LIBSQL" }), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, access, {}, scheduler);
    await expect(svc.setVerifySchedule("u1", "db1", { enabled: true, intervalHours: 24 })).rejects.toThrow(/not supported/);
    expect(update).not.toHaveBeenCalled();
    expect(scheduler.syncRestoreTests).not.toHaveBeenCalled();
  });

  it("denying 'databases' blocks arming the verify schedule (no persist, no schedule)", async () => {
    const update = jest.fn();
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db), update } } as unknown as PrismaService;
    const requirePermission = jest.fn().mockImplementation((_u: string, _t: string, p: string) => (p === "databases" ? Promise.reject(new ForbiddenException("nope")) : Promise.resolve(undefined)));
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService, {}, scheduler);
    await expect(svc.setVerifySchedule("u1", "db1", { enabled: true, intervalHours: 24 })).rejects.toThrow(/nope/);
    expect(update).not.toHaveBeenCalled();
    expect(scheduler.syncRestoreTests).not.toHaveBeenCalled();
  });

  it("arming verify on a CUSTOM-image source requires apps:config, and a denial blocks it", async () => {
    const update = jest.fn();
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...db, image: "ghcr.io/acme/pg:custom" }), update } } as unknown as PrismaService;
    const requirePermission = jest.fn().mockImplementation((_u: string, _t: string, p: string) => (p === "apps:config" ? Promise.reject(new ForbiddenException("nope")) : Promise.resolve(undefined)));
    const scheduler = { syncRestoreTests: jest.fn() } as unknown as BackupSchedulerService;
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService, {}, scheduler);
    await expect(svc.setVerifySchedule("u1", "db1", { enabled: true, intervalHours: 24 })).rejects.toThrow(/nope/);
    expect(update).not.toHaveBeenCalled();
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
  });

  it("imports from a URL by delegating a curl restore command to the runner", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(db) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const runRestore = jest.fn().mockResolvedValue(undefined);
    const runner = {
      toSpec: jest.fn().mockReturnValue({ id: "db1", engine: "POSTGRES", image: "postgres:16", port: 5432, hostPort: null, credentials: { username: "tugra", password: "pw", database: "appdb" } }),
      runRestore,
    } as unknown as BackupRunnerService;
    await make(prisma, access, runner).importFromUrl("u1", "db1", { url: "https://x/d.sql.gz", gzip: true, encrypted: false });
    expect(runRestore).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.stringContaining("curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x/d.sql.gz'"),
      kind: "IMPORT_URL",
      auditAction: "database.import",
    }));
  });

  it("imports for a Dragonfly database (now supported) — delegates a DFLY LOAD restore", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...db, engine: "DRAGONFLY" }) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const runRestore = jest.fn().mockResolvedValue(undefined);
    const runner = {
      toSpec: jest.fn().mockReturnValue({ id: "db1", engine: "DRAGONFLY", image: "x", port: 6379, hostPort: null, credentials: { username: "tugra", password: "pw", database: "appdb" } }),
      runRestore,
    } as unknown as BackupRunnerService;
    await make(prisma, access, runner).importFromUrl("u1", "db1", { url: "https://x/d.rdb.gz", gzip: true, encrypted: false });
    expect(runRestore).toHaveBeenCalledWith(expect.objectContaining({ command: expect.stringContaining("DFLY LOAD"), kind: "IMPORT_URL" }));
  });
});

describe("BackupsService.setScheduleBulk (fleet)", () => {
  it("applies the schedule to writable databases and skips the rest (role-gated, cross-team)", async () => {
    const update = jest.fn().mockResolvedValue({ ...db, backupEnabled: true, backupIntervalHours: 24 });
    const prisma = {
      database: {
        // d3 unknown; d1=t1 (OWNER, write), d2=t2 (VIEWER, skip)
        findMany: jest.fn().mockResolvedValue([
          { id: "d1", teamId: "t1" },
          { id: "d2", teamId: "t2" },
        ]),
        update,
      },
    } as unknown as PrismaService;
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)], ["t2", new Set()]])),
    } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as BackupSchedulerService;

    const res = await make(prisma, access, {}, scheduler).setScheduleBulk(
      "u1",
      ["d1", "d2", "d3"],
      { enabled: true, intervalHours: 24, retention: 7 },
    );

    expect(res.applied).toEqual(["d1"]);
    expect(res.skipped.sort()).toEqual(["d2", "d3"]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "d1" } }));
    expect(scheduler.schedule).toHaveBeenCalledWith("d1", 24 * 3600);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "database.backup.config.bulk" }));
  });

  it("applies nothing when no database is writable", async () => {
    const update = jest.fn();
    const prisma = {
      database: { findMany: jest.fn().mockResolvedValue([{ id: "d2", teamId: "t2" }]), update },
    } as unknown as PrismaService;
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t2", new Set()]])),
    } as unknown as TeamAccessService;
    const res = await make(prisma, access).setScheduleBulk("u1", ["d2"], { enabled: false });
    expect(res.applied).toEqual([]);
    expect(res.skipped).toEqual(["d2"]);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("BackupsService.restore / removeBackup — use the backup's own destination", () => {
  // The DB's CURRENT destination differs from the one this backup was taken to.
  const backup = { id: "bk", databaseId: "db1", status: "SUCCESS", filename: "old.sql", destinationId: "oldDest" };
  const dbNow = { ...db, backupDestinationId: "newDest" };

  function setup(format: number | null = null) {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbNow) },
      backup: { findFirst: jest.fn().mockResolvedValue({ ...backup, format }), delete: jest.fn().mockResolvedValue({}) },
      restore: { create: jest.fn().mockResolvedValue({ id: "r1" }), update: jest.fn().mockResolvedValue({}) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const destinationSpecById = jest.fn().mockResolvedValue({ type: "LOCAL", encryption: { enabled: false, key: "" } });
    const isBeingRead = jest.fn().mockResolvedValue(false);
    const runRestore = jest.fn().mockResolvedValue(undefined);
    const runner = { toSpec: jest.fn().mockReturnValue({ engine: "POSTGRES", credentials: { username: "u", password: "p", database: "d" } }), destinationSpecById, runRestore, isBeingRead } as unknown as BackupRunnerService;
    const agentWs = { sendCommand: jest.fn().mockResolvedValue({ output: "", exitCode: 0 }) } as unknown as AgentWsServer;
    return { svc: make(prisma, access, runner, {}, agentWs), destinationSpecById, runRestore, isBeingRead, prisma, agentWs };
  }

  it("restore() hands the backup row's format to the script: a format-1 record is checked against its manifest, a legacy one (null) is restored as found", async () => {
    const strict = setup(1);
    await strict.svc.restore("u1", "db1", "bk");
    expect(strict.runRestore.mock.calls[0][0].command).toContain("tugra-cluster-backup 1");
    expect(strict.runRestore.mock.calls[0][0].command).not.toContain("legacy-unverified");
    const legacy = setup(null);
    await legacy.svc.restore("u1", "db1", "bk");
    expect(legacy.runRestore.mock.calls[0][0].command).not.toContain("tugra-cluster-backup 1");
    expect(legacy.runRestore.mock.calls[0][0].command).toContain("TUGRA_RESTORE_MODE legacy-unverified");
  });

  it("restore() reads the backup row's destinationId, not the DB's current one", async () => {
    const { svc, destinationSpecById } = setup();
    await svc.restore("u1", "db1", "bk");
    expect(destinationSpecById).toHaveBeenCalledWith("oldDest");
    expect(destinationSpecById).not.toHaveBeenCalledWith("newDest");
  });

  it("removeBackup() deletes from the backup row's own destination", async () => {
    const { svc, destinationSpecById } = setup();
    await svc.removeBackup("u1", "db1", "bk");
    expect(destinationSpecById).toHaveBeenCalledWith("oldDest");
  });

  it("removeBackup() of a backup that is being restored is refused: nothing is sent, nothing is deleted", async () => {
    const { svc, prisma, agentWs, isBeingRead } = setup();
    isBeingRead.mockResolvedValue(true);
    await expect(svc.removeBackup("u1", "db1", "bk")).rejects.toMatchObject({ status: 409 });
    expect(isBeingRead).toHaveBeenCalledWith("bk");
    expect(agentWs.sendCommand).not.toHaveBeenCalled();
    expect(prisma.backup.delete).not.toHaveBeenCalled();
  });

  it("removeBackup() on an agent too old to carry the S3 credentials is REFUSED: the refusal propagates and the catalog row stays until the object is really gone", async () => {
    const { AgentUpdateRequiredException } = jest.requireActual("../agent-gateway/agent-offline.exception") as typeof import("../agent-gateway/agent-offline.exception");
    const { svc, prisma, agentWs } = setup();
    (agentWs.sendCommand as jest.Mock).mockRejectedValue(new AgentUpdateRequiredException());
    await expect(svc.removeBackup("u1", "db1", "bk")).rejects.toBeInstanceOf(AgentUpdateRequiredException);
    expect(prisma.backup.delete).not.toHaveBeenCalled();
  });

  it("removeBackup() still drops the row when the server is simply unreachable (best-effort, as before)", async () => {
    const { svc, prisma, agentWs } = setup();
    (agentWs.sendCommand as jest.Mock).mockRejectedValue(new Error("agent offline"));
    await svc.removeBackup("u1", "db1", "bk");
    expect(prisma.backup.delete).toHaveBeenCalledWith({ where: { id: "bk" } });
  });
});

describe("BackupsService.restore — delegates to the runner + history", () => {
  // runRestore (record RUNNING→SUCCESS/FAILED, fire backup_restore_failed, throw) now lives in
  // BackupRunnerService and is covered by backup-runner.service.spec; here we prove BackupsService resolves
  // the backup's own destination, builds the right command, and delegates with the right shape.
  const backup = { id: "bk", databaseId: "db1", status: "SUCCESS", filename: "t.dump.gz", destinationId: null };
  const dbRow = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES", backupDestinationId: null };

  function setup(runRestore = jest.fn().mockResolvedValue(undefined)) {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbRow) },
      backup: { findFirst: jest.fn().mockResolvedValue(backup) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const runner = {
      toSpec: jest.fn().mockReturnValue({ engine: "POSTGRES", credentials: { username: "u", password: "p", database: "d" } }),
      destinationSpecById: jest.fn().mockResolvedValue({ type: "LOCAL", encryption: { enabled: false, key: "" } }),
      runRestore,
    } as unknown as BackupRunnerService;
    return { svc: make(prisma, access, runner), runRestore };
  }

  it("delegates a RESTORE to the runner with the backup, kind and audit action", async () => {
    const { svc, runRestore } = setup();
    await svc.restore("u1", "db1", "bk");
    expect(runRestore).toHaveBeenCalledWith(expect.objectContaining({ kind: "RESTORE", backupId: "bk", createdBy: "u1", auditAction: "database.restore" }));
  });

  it("propagates a restore failure thrown by the runner", async () => {
    const { svc } = setup(jest.fn().mockRejectedValue(new BadGatewayException("restore failed")));
    await expect(svc.restore("u1", "db1", "bk")).rejects.toBeInstanceOf(BadGatewayException);
  });

  it("listRestores requires write and returns the history view", async () => {
    const rows = [{ id: "r1", kind: "RESTORE", status: "FAILED", exitCode: 1, errorTail: "boom", backupId: "bk", createdAt: new Date(), completedAt: new Date() }];
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(dbRow) },
      restore: { findMany: jest.fn().mockResolvedValue(rows) },
    } as unknown as PrismaService;
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService);
    const out = await svc.listRestores("u1", "db1");
    expect(requirePermission).toHaveBeenCalled();
    expect(out[0]).toMatchObject({ id: "r1", status: "FAILED", exitCode: 1 });
  });
});

describe("BackupsService.restoreTo (cross-resource)", () => {
  const dbA = { id: "A", teamId: "t1", serverId: "s1", engine: "POSTGRES", credentials: "c" };
  const dbB = { id: "B", teamId: "t1", serverId: "s1", engine: "POSTGRES", credentials: "c" };
  const okBackup = { id: "bk", databaseId: "A", status: "SUCCESS", filename: "a.sql", destinationId: "s3dest" };

  const targetSpec = { id: "B", engine: "POSTGRES", image: "postgres:16", port: 5432, hostPort: null, credentials: { username: "u", password: "p", database: "d" } };

  function setup(overrides: { source?: object; target?: object; backup?: object | null; spec?: object }) {
    const source = { ...dbA, ...overrides.source };
    const target = { ...dbB, ...overrides.target };
    const prisma = {
      database: { findUnique: jest.fn(({ where }: { where: { id: string } }) => Promise.resolve(where.id === "A" ? source : target)) },
      backup: { findFirst: jest.fn().mockResolvedValue("backup" in overrides ? overrides.backup : okBackup) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const runRestore = jest.fn().mockResolvedValue(undefined);
    const runner = {
      toSpec: jest.fn().mockReturnValue(overrides.spec ?? targetSpec),
      destinationSpecById: jest.fn().mockResolvedValue({ type: "LOCAL", encryption: { enabled: false, key: "" } }),
      runRestore,
    } as unknown as BackupRunnerService;
    return { svc: make(prisma, access, runner), runRestore };
  }

  it("a project move's restore carries the accounts, the HTTP restore-to never does", async () => {
    const my = { ...targetSpec, engine: "MYSQL", image: "mysql:8" };
    const moved = setup({ source: { engine: "MYSQL" }, target: { engine: "MYSQL" }, spec: my });
    await moved.svc.restoreTo("u1", "A", "bk", "B", { carry: true });
    expect(moved.runRestore.mock.calls[0][0].command).toContain("users.sql.gz");
    const plain = setup({ source: { engine: "MYSQL" }, target: { engine: "MYSQL" }, spec: my });
    await plain.svc.restoreTo("u1", "A", "bk", "B");
    expect(plain.runRestore.mock.calls[0][0].command).not.toContain("users.sql");
  });

  it("a caller's deadline (a project move's outage budget) reaches the restore: the script stops itself at it, and the command's timer ends with it", async () => {
    const { svc, runRestore } = setup({});
    await svc.restoreTo("u1", "A", "bk", "B", { deadlineAt: Date.now() + 600_000 });
    const call = runRestore.mock.calls[0][0];
    expect(call.deadlineSec).toBeGreaterThan(590);
    expect(call.deadlineSec).toBeLessThanOrEqual(600);
    expect(call.command).toMatch(/did not finish within its deadline of (59\d|600)s/);
  });

  it("a restore asked for after the caller's deadline is refused before anything is recorded or sent; without a deadline nothing changes", async () => {
    const late = setup({});
    await expect(late.svc.restoreTo("u1", "A", "bk", "B", { deadlineAt: Date.now() - 1 })).rejects.toBeInstanceOf(DeadlinePassedError);
    expect(late.runRestore).not.toHaveBeenCalled();
    const plain = setup({});
    await plain.svc.restoreTo("u1", "A", "bk", "B");
    expect(plain.runRestore.mock.calls[0][0].deadlineSec).toBeUndefined();
    expect(plain.runRestore.mock.calls[0][0].command).not.toContain("within its deadline");
  });

  it("restores a backup from A into a compatible B (delegates with the target db + source link)", async () => {
    const { svc, runRestore } = setup({});
    await svc.restoreTo("u1", "A", "bk", "B");
    expect(runRestore).toHaveBeenCalledWith(expect.objectContaining({ kind: "RESTORE_TO", backupId: "bk", sourceDatabaseId: "A", db: expect.objectContaining({ id: "B" }) }));
  });

  it("rejects an engine mismatch", async () => {
    const { svc } = setup({ target: { engine: "MYSQL" } });
    await expect(svc.restoreTo("u1", "A", "bk", "B")).rejects.toThrow(/engine mismatch/);
  });

  it("rejects a cross-team restore", async () => {
    const { svc } = setup({ target: { teamId: "t2" } });
    await expect(svc.restoreTo("u1", "A", "bk", "B")).rejects.toThrow(/cross-team/);
  });

  it("rejects a LOCAL backup crossing servers (needs S3)", async () => {
    const { svc } = setup({ target: { serverId: "s2" }, backup: { ...okBackup, destinationId: null } });
    await expect(svc.restoreTo("u1", "A", "bk", "B")).rejects.toThrow(/S3/);
  });
});

describe("BackupsService.verifyBackupNow — authz + delegation to the runner", () => {
  // The throwaway lifecycle (provision/restore/reap/pin) now lives in BackupRunnerService.verifyBackup +
  // DatabasesService.withSystemThrowaway (covered by their own specs). Here BackupsService is the authz layer:
  // it resolves the backup, enforces the user-facing privilege gates, and delegates.
  const version = "16";
  const stdImage = resolveImage("POSTGRES", version);
  const srcRow = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES", version, image: stdImage, environmentId: "env1", credentials: "c" };
  const okBackup = { id: "bk", databaseId: "db1", status: "SUCCESS", filename: "t.dump.gz", destinationId: null };
  const verifyRow = { id: "r1", kind: "VERIFY", status: "SUCCESS", exitCode: 0, errorTail: null, backupId: "bk", createdAt: new Date(), completedAt: new Date() };

  function setup(opts: { backup?: object | null; srcOverride?: Record<string, unknown>; verifyResult?: object } = {}) {
    const src = { ...srcRow, ...opts.srcOverride };
    const findFirst = jest.fn().mockResolvedValue("backup" in opts ? opts.backup : okBackup);
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(src) },
      backup: { findFirst },
    } as unknown as PrismaService;
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const access = { requirePermission } as unknown as TeamAccessService;
    const verifyBackup = jest.fn().mockResolvedValue(opts.verifyResult ?? verifyRow);
    const runner = { verifyBackup } as unknown as BackupRunnerService;
    const svc = make(prisma, access, runner);
    return { svc, verifyBackup, requirePermission, findFirst };
  }

  it("resolves the latest SUCCESS backup, gates on 'backups' + 'databases', delegates, returns the view", async () => {
    const { svc, verifyBackup, requirePermission } = setup();
    const view = await svc.verifyBackupNow("u1", "db1");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "backups");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "databases");
    // A STANDARD source image must NOT demand apps:config.
    expect(requirePermission).not.toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(verifyBackup).toHaveBeenCalledWith(expect.objectContaining({ id: "db1" }), expect.objectContaining({ id: "bk" }), "u1");
    expect(view).toMatchObject({ kind: "VERIFY", status: "SUCCESS" });
  });

  it("requires apps:config when the source runs a NON-standard image", async () => {
    const { svc, requirePermission } = setup({ srcOverride: { image: "ghcr.io/acme/pg:custom" } });
    await svc.verifyBackupNow("u1", "db1");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
  });

  it("does not demand apps:config when verifying a specific backup id on a standard image", async () => {
    const { svc, requirePermission, findFirst } = setup();
    await svc.verifyBackupNow("u1", "db1", "bk");
    // backupId path queries by id + status SUCCESS.
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "bk", status: "SUCCESS" }) }));
    expect(requirePermission).not.toHaveBeenCalledWith("u1", "t1", "apps:config");
  });

  it("rejects with 400 and never delegates when there is no successful backup to verify", async () => {
    const { svc, verifyBackup } = setup({ backup: null });
    await expect(svc.verifyBackupNow("u1", "db1")).rejects.toBeInstanceOf(BadRequestException);
    expect(verifyBackup).not.toHaveBeenCalled();
  });

  it("requires 'backups' write on the source before resolving a backup", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(srcRow) }, backup: { findFirst: jest.fn() } } as unknown as PrismaService;
    const requirePermission = jest.fn().mockRejectedValue(new ForbiddenException("nope"));
    const verifyBackup = jest.fn();
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService, { verifyBackup } as unknown as BackupRunnerService);
    await expect(svc.verifyBackupNow("u1", "db1")).rejects.toThrow(/nope/);
    expect(verifyBackup).not.toHaveBeenCalled();
  });

  it("surfaces a FAILED verify view when the runner attests the backup did not restore", async () => {
    const { svc } = setup({ verifyResult: { id: "r9", kind: "VERIFY", status: "FAILED", exitCode: 1, errorTail: "corrupt archive", backupId: "bk", createdAt: new Date(), completedAt: new Date() } });
    const view = await svc.verifyBackupNow("u1", "db1");
    expect(view).toMatchObject({ kind: "VERIFY", status: "FAILED", exitCode: 1 });
    expect(view.errorTail).toContain("corrupt archive");
  });

  // Gate-RELOCATION guard: 5.2a moved the 'databases'/'apps:config' checks out of createForImport into this
  // wrapper, so a denial of either must BLOCK the drill (not merely "be called") or the privilege bar silently drops.
  const denyOnly = (perm: string) => jest.fn().mockImplementation((_u: string, _t: string, p: string) => (p === perm ? Promise.reject(new ForbiddenException("nope")) : Promise.resolve(undefined)));

  it("denying ONLY 'databases' blocks the drill — runner.verifyBackup is never reached", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(srcRow) }, backup: { findFirst: jest.fn().mockResolvedValue(okBackup) } } as unknown as PrismaService;
    const verifyBackup = jest.fn();
    const svc = make(prisma, { requirePermission: denyOnly("databases") } as unknown as TeamAccessService, { verifyBackup } as unknown as BackupRunnerService);
    await expect(svc.verifyBackupNow("u1", "db1")).rejects.toThrow(/nope/);
    expect(verifyBackup).not.toHaveBeenCalled();
  });

  it("denying ONLY 'apps:config' on a custom-image source blocks the drill", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...srcRow, image: "ghcr.io/acme/pg:custom" }) }, backup: { findFirst: jest.fn().mockResolvedValue(okBackup) } } as unknown as PrismaService;
    const verifyBackup = jest.fn();
    const svc = make(prisma, { requirePermission: denyOnly("apps:config") } as unknown as TeamAccessService, { verifyBackup } as unknown as BackupRunnerService);
    await expect(svc.verifyBackupNow("u1", "db1")).rejects.toThrow(/nope/);
    expect(verifyBackup).not.toHaveBeenCalled();
  });
});

describe("BackupsService.exportUrl", () => {
  const S3_DEST = { type: "S3", s3: { bucket: "b", region: "r", endpoint: "s3.example.com", accessKey: "AK", secretKey: "SK", prefix: "tugra" }, encryption: { enabled: false, key: "" } };
  const LOCAL_DEST = { type: "LOCAL", encryption: { enabled: false, key: "" } };
  const SHARE_JSON = '{"status":"success","url":"tdest/b/k","share":"https://s3.example.com/b/k?X-Amz-Signature=sig","expiry":86400}';

  function setupExport(dest: unknown, sendResult: { exitCode: number; output: string } = { exitCode: 0, output: SHARE_JSON }) {
    (audit.log as jest.Mock).mockClear();
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      backup: { findFirst: jest.fn().mockResolvedValue({ id: "bk1", databaseId: "db1", filename: "2026.dump.gz", destinationId: (dest as { type: string }).type === "S3" ? "d1" : null }) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const runner = { destinationSpecById: jest.fn().mockResolvedValue(dest) } as unknown as BackupRunnerService;
    const agentWs = { sendCommand: jest.fn().mockResolvedValue(sendResult) } as unknown as AgentWsServer;
    return { svc: make(prisma, access, runner, {}, agentWs), agentWs };
  }

  it("returns a presigned url + expiry for an S3 backup under the 'backup' capability, url not logged", async () => {
    const t = setupExport(S3_DEST);
    const res = await t.svc.exportUrl("u1", "db1", "bk1", 24);
    const [serverId, cmd, cap] = (t.agentWs.sendCommand as jest.Mock).mock.calls[0];
    expect(serverId).toBe("s1");
    expect(cap).toBe("backup");
    expect(cmd).toContain("mc share download --expire '24h'");
    expect(res.url).toBe("https://s3.example.com/b/k?X-Amz-Signature=sig");
    expect(res.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("X-Amz");
  });

  it("rejects a LOCAL backup (no presignable object) without dispatching", async () => {
    const t = setupExport(LOCAL_DEST);
    await expect(t.svc.exportUrl("u1", "db1", "bk1", 24)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("BadGateway when mc fails, and never logs the presigned url", async () => {
    const t = setupExport(S3_DEST, { exitCode: 1, output: "mc: <ERROR> share failed" });
    await expect(t.svc.exportUrl("u1", "db1", "bk1", 24)).rejects.toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("http");
  });
});

describe("BackupsService.list — run outcome, errorTail is WRITER-ONLY", () => {
  const failed = {
    id: "b1", status: "FAILED", filename: "f.sql", sizeBytes: null, destinationId: null,
    createdBy: "u1", createdAt: new Date(), completedAt: new Date(),
    exitCode: 3, durationMs: 1234, errorTail: "pg_dump: error: scrubbed reason",
  };
  const mk = (perms: string[] | null) => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      backup: { findMany: jest.fn().mockResolvedValue([failed]) },
      backupDestination: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue("VIEWER"),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
      membershipPermissions: jest.fn().mockResolvedValue(perms ? new Set(perms) : null),
    } as unknown as TeamAccessService;
    return make(prisma, access);
  };

  it("a writer (backups permission) sees errorTail, exitCode and durationMs", async () => {
    const [v] = await mk(["backups"]).list("u1", "db1");
    expect(v.errorTail).toBe("pg_dump: error: scrubbed reason");
    expect(v.exitCode).toBe(3);
    expect(v.durationMs).toBe(1234);
    expect(v.destinationId).toBeNull();
  });

  it("a read-only member gets errorTail=null but still sees exitCode/durationMs", async () => {
    const [v] = await mk([]).list("u1", "db1");
    expect(v.errorTail).toBeNull();
    expect(v.exitCode).toBe(3);
    expect(v.durationMs).toBe(1234);
    expect(JSON.stringify(v)).not.toContain("scrubbed reason");
  });

  it("an unresolvable membership is treated as read-only", async () => {
    const [v] = await mk(null).list("u1", "db1");
    expect(v.errorTail).toBeNull();
  });
});

describe("BackupsService.usage — server-side storage meter over ALL SUCCESS rows", () => {
  const GIB = 1024n ** 3n;
  const mk = (rows: unknown[], dbOver: Record<string, unknown> = {}) => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue({ ...db, backupRetentionDays: null, backupMaxSizeGb: 5, ...dbOver }) },
      backup: { findMany: jest.fn().mockResolvedValue(rows) },
    } as unknown as PrismaService;
    const access = { teamRole: jest.fn().mockResolvedValue("VIEWER"), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    return { svc: make(prisma, access), prisma };
  };
  const row = (id: string, ageH: number, gb: number | null) => ({ id, createdAt: new Date(Date.now() - ageH * 3_600_000), sizeBytes: gb == null ? null : BigInt(gb) * GIB });

  it("sums every SUCCESS row (not a 50-row window), counts unknown sizes and flags over-budget via the planner", async () => {
    const { svc, prisma } = mk([row("a", 1, 4), row("b", 2, 4), row("c", 3, null)]);
    const u = await svc.usage("u1", "db1");
    expect(u).toEqual({ pool: "app", volume: null, usedBytes: (8n * GIB).toString(), backupCount: 3, unknownSizeCount: 1, budgetGb: 5, overBudget: false });
    const q = (prisma.backup.findMany as jest.Mock).mock.calls[0][0];
    expect(q.where).toEqual({ databaseId: "db1", status: "SUCCESS" });
    expect(q.take).toBeUndefined();
  });

  it("overBudget is true only when the newest (protected) backup alone exceeds the budget", async () => {
    expect((await mk([row("a", 1, 9)]).svc.usage("u1", "db1")).overBudget).toBe(true);
    expect((await mk([row("a", 1, 3), row("b", 2, 3)]).svc.usage("u1", "db1")).overBudget).toBe(false); // prune would drop b
  });

  it("no budget -> budgetGb null, never over budget", async () => {
    expect(await mk([row("a", 1, 100)], { backupMaxSizeGb: null }).svc.usage("u1", "db1")).toMatchObject({ budgetGb: null, overBudget: false });
  });
});

describe("BackupsService — physical base backups (sibling family, Postgres-only)", () => {
  const pgDb = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES", version: "16" };
  const baseRow = { id: "bb1", status: "SUCCESS", filename: "t.basebackup.tar.gz", sizeBytes: 999n, destinationId: null, pgVersion: "16", startLsn: "0/2000028", timeline: 1, createdBy: "u1", createdAt: new Date(), completedAt: new Date(), exitCode: 0, errorTail: "secret detail", durationMs: 42 };

  it("baseBackupNow requires write, delegates to the runner, and returns a writer view (BigInt stringified)", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue(pgDb) } } as unknown as PrismaService;
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const runBaseBackup = jest.fn().mockResolvedValue(baseRow);
    const svc = make(prisma, { requirePermission } as unknown as TeamAccessService, {}, {}, {}, undefined, { runBaseBackup } as unknown as BaseBackupRunnerService);
    const view = await svc.baseBackupNow("u1", "db1");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "backups");
    expect(runBaseBackup).toHaveBeenCalledWith("db1", "u1");
    expect(view).toMatchObject({ status: "SUCCESS", sizeBytes: "999", startLsn: "0/2000028", timeline: 1 });
    expect(view.errorTail).toBe("secret detail"); // writer sees it
  });

  it("baseBackupNow rejects a non-Postgres database with 400 and never calls the runner", async () => {
    const prisma = { database: { findUnique: jest.fn().mockResolvedValue({ ...pgDb, engine: "MONGO" }) } } as unknown as PrismaService;
    const runBaseBackup = jest.fn();
    const svc = make(prisma, { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService, {}, {}, {}, undefined, { runBaseBackup } as unknown as BaseBackupRunnerService);
    await expect(svc.baseBackupNow("u1", "db1")).rejects.toBeInstanceOf(BadRequestException);
    expect(runBaseBackup).not.toHaveBeenCalled();
  });

  it("listBaseBackups hides errorTail from a read-only member", async () => {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(pgDb) },
      baseBackup: { findMany: jest.fn().mockResolvedValue([baseRow]) },
    } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue("VIEWER"),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
      membershipPermissions: jest.fn().mockResolvedValue(new Set()),
    } as unknown as TeamAccessService;
    const [v] = await make(prisma, access).listBaseBackups("u1", "db1");
    expect(v.errorTail).toBeNull();
    expect(v.sizeBytes).toBe("999");
    expect(JSON.stringify(v)).not.toContain("secret detail");
  });

  it("removeBaseBackup deletes the object from its OWN destination then the row", async () => {
    const del = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(pgDb) },
      baseBackup: { findFirst: jest.fn().mockResolvedValue({ ...baseRow, filename: "old.basebackup.tar.gz", destinationId: "oldDest" }), delete: del },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const destinationSpecById = jest.fn().mockResolvedValue({ type: "LOCAL", encryption: { enabled: false, key: "" } });
    const runner = { destinationSpecById } as unknown as BackupRunnerService;
    const sendCommand = jest.fn().mockResolvedValue({ output: "", exitCode: 0 });
    const svc = make(prisma, access, runner, {}, { sendCommand } as unknown as AgentWsServer);
    await svc.removeBaseBackup("u1", "db1", "bb1");
    expect(destinationSpecById).toHaveBeenCalledWith("oldDest");
    expect(sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("db1/base/old.basebackup.tar.gz"), "backup");
    expect(del).toHaveBeenCalledWith({ where: { id: "bb1" } });
  });

  it("removeBaseBackup refuses a RUNNING base (409) and deletes nothing — never breaks the in-flight runner", async () => {
    const del = jest.fn();
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(pgDb) },
      baseBackup: { findFirst: jest.fn().mockResolvedValue({ ...baseRow, status: "RUNNING" }), delete: del },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const sendCommand = jest.fn();
    const svc = make(prisma, access, { destinationSpecById: jest.fn() } as unknown as BackupRunnerService, {}, { sendCommand } as unknown as AgentWsServer);
    await expect(svc.removeBaseBackup("u1", "db1", "bb1")).rejects.toBeInstanceOf(ConflictException);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});
