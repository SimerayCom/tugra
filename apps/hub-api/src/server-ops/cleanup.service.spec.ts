import { ForbiddenException } from "@nestjs/common";
import { CleanupService } from "./cleanup.service";
import { CleanupConfigSchema } from "./dto";
import { CleanupRunnerService } from "./cleanup-runner.service";
import { CleanupSchedulerService } from "./cleanup.scheduler.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";

const audit = { log: jest.fn() } as unknown as AuditService;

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
const allPerms = () => new Set(ALL_PERMS);

function make(
  prisma: Partial<PrismaService>,
  access: Partial<TeamAccessService>,
  runner: Partial<CleanupRunnerService> = {},
  scheduler: Partial<CleanupSchedulerService> = {},
  agentWs: Partial<AgentWsServer> = {},
) {
  return new CleanupService(
    prisma as PrismaService,
    access as TeamAccessService,
    audit,
    runner as CleanupRunnerService,
    scheduler as CleanupSchedulerService,
    // a fake without the operation catalog is an older agent (the signed scripts are sent)
    { supportsOp: () => false, ...agentWs } as unknown as AgentWsServer,
  );
}

const server = { id: "s1", teamId: "t1", cleanupVolumes: false };

describe("CleanupService", () => {
  it("forbids a viewer from cleaning up", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("insufficient role")),
    } as unknown as TeamAccessService;
    const svc = make(prisma, access);
    await expect(svc.cleanupNow("u1", "s1")).rejects.toThrow(/insufficient role/);
  });

  it("runs cleanup via the runner for a writer", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
    } as unknown as TeamAccessService;
    const runner = { runCleanup: jest.fn().mockResolvedValue({ ok: true, reclaimed: "1GB", output: "reclaimed 1GB" }) } as unknown as CleanupRunnerService;
    const out = await make(prisma, access, runner).cleanupNow("u1", "s1");
    expect(runner.runCleanup).toHaveBeenCalledWith("s1", "u1");
    // cleanupNow forwards the runner's outcome so "Clean now" can show success vs failure + the reclaimed size.
    expect(out).toEqual({ ok: true, reclaimed: "1GB", output: "reclaimed 1GB" });
  });

  it("records an explicit operator choice (cleanupExplicit) on every saved config, including turning it off", async () => {
    const update = jest.fn().mockResolvedValue({ ...server, cleanupEnabled: false });
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), scheduleCron: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: false });
    expect(update.mock.calls[0][0].data).toMatchObject({ cleanupEnabled: false, cleanupExplicit: true });
    expect(scheduler.unschedule).toHaveBeenCalledWith("s1");
  });

  it("stores a server's own build cache and journal limits, and clears them back to the defaults with null", async () => {
    const update = jest.fn().mockResolvedValue({ ...server, cleanupEnabled: true, cleanupCron: "0 3 * * *" });
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), scheduleCron: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: true, cacheKeepGb: 30, journalKeepMb: 1000, imagesKeep: 3 });
    expect(update.mock.calls[0][0].data).toMatchObject({ cleanupCacheKeepGb: 30, cleanupJournalKeepMb: 1000, cleanupImagesKeep: 3 });
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: true, cacheKeepGb: null });
    expect(update.mock.calls.at(-1)![0].data).toMatchObject({ cleanupCacheKeepGb: null });
    expect("cleanupJournalKeepMb" in update.mock.calls.at(-1)![0].data).toBe(false); // not sent: kept
    expect("cleanupImagesKeep" in update.mock.calls.at(-1)![0].data).toBe(false);
  });

  it("takes 2 to 20 rollback images per app, or null for the default", () => {
    const ok = (imagesKeep: unknown) => CleanupConfigSchema.safeParse({ enabled: true, imagesKeep }).success;
    expect([2, 20, null, undefined].map(ok)).toEqual([true, true, true, true]);
    expect([0, 1, 21, 2.5, "3"].map(ok)).toEqual([false, false, false, false, false]);
  });

  it("schedules when enabled, unschedules otherwise", async () => {
    const update = jest.fn().mockResolvedValue({ ...server, cleanupEnabled: true, cleanupIntervalHours: 12 });
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue(server), update },
    } as unknown as PrismaService;
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
    } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: true, intervalHours: 12, volumes: true });
    expect(scheduler.schedule).toHaveBeenCalledWith("s1", 12 * 3600);
  });

  it("a cron expression overrides the interval (scheduleCron, not schedule)", async () => {
    const update = jest.fn().mockResolvedValue({ ...server, cleanupEnabled: true, cleanupIntervalHours: 12, cleanupCron: "0 3 * * *" });
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue(server), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), scheduleCron: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: true, intervalHours: 12, cron: "0 3 * * *" });
    expect(scheduler.scheduleCron).toHaveBeenCalledWith("s1", "0 3 * * *", undefined);
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it("omitting intervalHours keeps the stored value (no unconditional wipe)", async () => {
    const update = jest.fn().mockResolvedValue({ ...server, cleanupEnabled: true, cleanupCron: "0 4 * * *", cleanupIntervalHours: 6 });
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), scheduleCron: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: true, cron: "0 4 * * *" });
    const data = update.mock.calls[0][0].data;
    expect("cleanupIntervalHours" in data).toBe(false); // omitted → left untouched, not cleared
    expect(data).toMatchObject({ cleanupEnabled: true, cleanupCron: "0 4 * * *" });
  });

  it("enabling with no cron or interval gets a default daily cron instead of silently never running", async () => {
    const update = jest
      .fn()
      .mockResolvedValueOnce({ ...server, cleanupEnabled: true, cleanupCron: null, cleanupIntervalHours: null })
      .mockResolvedValueOnce({ ...server, cleanupEnabled: true, cleanupCron: "0 3 * * *", cleanupIntervalHours: null });
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), scheduleCron: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;
    await make(prisma, access, {}, scheduler).setConfig("u1", "s1", { enabled: true });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({ where: { id: "s1" }, data: { cleanupCron: "0 3 * * *" } });
    expect(scheduler.scheduleCron).toHaveBeenCalledWith("s1", "0 3 * * *", undefined);
    expect(scheduler.unschedule).not.toHaveBeenCalled();
  });

  it("setConfigBulk applies to writable servers and skips the rest (role-gated, cross-team)", async () => {
    const update = jest.fn().mockResolvedValue({ cleanupEnabled: true, cleanupIntervalHours: 24 });
    const prisma = {
      server: {
        // s3 is unknown (not returned); s1=t1 (OWNER, write), s2=t2 (VIEWER, skip)
        findMany: jest.fn().mockResolvedValue([
          { id: "s1", teamId: "t1" },
          { id: "s2", teamId: "t2" },
        ]),
        update,
      },
    } as unknown as PrismaService;
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", allPerms()], ["t2", new Set()]])),
    } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as CleanupSchedulerService;

    const res = await make(prisma, access, {}, scheduler).setConfigBulk(
      "u1",
      ["s1", "s2", "s3"],
      { enabled: true, intervalHours: 24 },
    );

    expect(res.applied).toEqual(["s1"]);
    expect(res.skipped.sort()).toEqual(["s2", "s3"]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "s1" } }));
    expect(scheduler.schedule).toHaveBeenCalledWith("s1", 24 * 3600);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.cleanup.config.bulk" }));
  });

  it("setConfigBulk applies nothing and skips audit when no server is writable", async () => {
    const update = jest.fn();
    const prisma = {
      server: { findMany: jest.fn().mockResolvedValue([{ id: "s2", teamId: "t2" }]), update },
    } as unknown as PrismaService;
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t2", new Set()]])),
    } as unknown as TeamAccessService;
    const res = await make(prisma, access).setConfigBulk("u1", ["s2"], { enabled: false });
    expect(res.applied).toEqual([]);
    expect(res.skipped).toEqual(["s2"]);
    expect(update).not.toHaveBeenCalled();
  });

  describe("diskUsage", () => {
    const dfOut = '{"Type":"Images","TotalCount":"3","Active":"1","Size":"1GB","Reclaimable":"500MB (50%)"}';

    it("returns the parsed breakdown for a team member", async () => {
      const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
      const access = { teamRole: jest.fn().mockResolvedValue("VIEWER") } as unknown as TeamAccessService;
      const agentWs = { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: dfOut }) };
      const d = await make(prisma, access, {}, {}, agentWs).diskUsage("u1", "s1");
      expect(d.images).toEqual({ totalCount: 3, active: 1, size: "1GB", reclaimable: "500MB" });
      expect(agentWs.sendCommand).toHaveBeenCalledWith("s1", "docker system df --format '{{json .}}'", "cleanup", 60_000);
    });

    it("adds what the logs take, or null when the server could not say", async () => {
      const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
      const access = { teamRole: jest.fn().mockResolvedValue("VIEWER") } as unknown as TeamAccessService;
      const logs = async (r: object) => {
        const sendCommand = jest.fn().mockResolvedValueOnce({ exitCode: 0, output: dfOut }).mockResolvedValueOnce(r);
        return (await make(prisma, access, {}, {}, { sendCommand }).diskUsage("u1", "s1")).logsBytes;
      };
      expect(await logs({ exitCode: 0, output: "TUGRA_LOGS kb=2048\n" })).toBe(2 * 1024 * 1024);
      expect(await logs({ exitCode: 0, output: "" })).toBeNull();
      expect(await logs({ exitCode: 1, output: "TUGRA_HOST_UNAVAILABLE reason=userns" })).toBeNull();
    });

    it("measures a server once for callers that ask together or shortly after, and asks each one for membership", async () => {
      const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
      const teamRole = jest.fn().mockResolvedValue("VIEWER");
      const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: dfOut });
      const svc = make(prisma, { teamRole } as unknown as TeamAccessService, {}, {}, { sendCommand });
      const measured = () => sendCommand.mock.calls.filter((c) => String(c[1]).includes("docker system df")).length;
      await Promise.all(Array.from({ length: 10 }, () => svc.diskUsage("u1", "s1")));
      await svc.diskUsage("u2", "s1");
      expect(measured()).toBe(1);
      expect(teamRole).toHaveBeenCalledTimes(11);
      teamRole.mockResolvedValue(null);
      await expect(svc.diskUsage("u3", "s1")).rejects.toThrow(/not a member/);
    });

    it("measures again after a cleanup, after the schedule's cleanup and after a failed read", async () => {
      const row: { lastCleanupAt: Date | null } & typeof server = { ...server, lastCleanupAt: null };
      const prisma = { server: { findUnique: jest.fn(async () => row) } } as unknown as PrismaService;
      const access = { teamRole: jest.fn().mockResolvedValue("OWNER"), requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
      const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: dfOut }).mockResolvedValueOnce({ exitCode: 1, output: "boom" });
      const runner = { runCleanup: jest.fn().mockRejectedValue(new Error("stopped")) } as unknown as CleanupRunnerService;
      const svc = make(prisma, access, runner, {}, { sendCommand });
      const measured = () => sendCommand.mock.calls.filter((c) => String(c[1]).includes("docker system df")).length;
      await expect(svc.diskUsage("u1", "s1")).rejects.toThrow();
      await svc.diskUsage("u1", "s1");
      expect(measured()).toBe(2);
      await expect(svc.cleanupNow("u1", "s1")).rejects.toThrow("stopped");
      await svc.diskUsage("u1", "s1");
      expect(measured()).toBe(3);
      row.lastCleanupAt = new Date();
      await svc.diskUsage("u1", "s1");
      await svc.diskUsage("u1", "s1");
      expect(measured()).toBe(4);
    });

    it("forbids a non-member", async () => {
      const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
      const access = { teamRole: jest.fn().mockResolvedValue(null) } as unknown as TeamAccessService;
      await expect(make(prisma, access, {}, {}, { sendCommand: jest.fn() }).diskUsage("u1", "s1")).rejects.toThrow(/not a member/);
    });

    it("maps an offline agent / non-zero exit to 503", async () => {
      const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
      const access = { teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
      await expect(make(prisma, access, {}, {}, { sendCommand: jest.fn().mockRejectedValue(new Error("agent offline")) }).diskUsage("u1", "s1")).rejects.toThrow(/offline|unavailable|Service Unavailable/i);
      await expect(make(prisma, access, {}, {}, { sendCommand: jest.fn().mockResolvedValue({ exitCode: 1, output: "boom" }) }).diskUsage("u1", "s1")).rejects.toThrow();
    });
  });
});

describe("CleanupService.diskUsage through the agent's operation catalog (protocol v3)", () => {
  it("asks an agent that has docker.disk-usage by name; the same breakdown comes back", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", cleanupVolumes: false }) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("VIEWER") } as unknown as TeamAccessService;
    const sendOp = jest.fn().mockResolvedValue({ exitCode: 0, output: '{"Type":"Images","TotalCount":"3","Active":"1","Size":"1GB","Reclaimable":"500MB (50%)"}' });
    const sendCommand = jest.fn().mockRejectedValue(new Error("agent went away"));
    const r = await make(prisma, access, {}, {}, { sendOp, sendCommand, supportsOp: (_s: string, op: string) => op === "docker.disk-usage" } as never).diskUsage("u1", "s1");
    expect(sendOp).toHaveBeenCalledWith("s1", "docker.disk-usage", {}, "cleanup", 60_000);
    expect(sendCommand.mock.calls.map((c) => c[1]).join()).not.toContain("docker system df"); // the size of the logs goes signed: this agent has no operation for it
    expect(r.logsBytes).toBeNull(); // could not be measured: never "0"
    expect(r.images).toMatchObject({ totalCount: 3, reclaimable: "500MB" });
  });
});
