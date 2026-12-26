import { FakeHub } from "../scheduler/testing/fake-hub";
import { FakeTicks } from "../scheduler/testing/fake-ticks";
import type { PrismaService } from "../prisma/prisma.service";
import type { BackupAlertsService } from "./backup-alerts.service";
import type { BackupRunnerService } from "./backup-runner.service";
import type { BaseBackupRunnerService } from "./base-backup-runner.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupSchedulerService } from "./backups.scheduler.service";
import { MAINTENANCE_MAX_WAITS, maintenanceHold, retryDelayMin, retryState, SETTLE_AFTER_BOOT_MS } from "./backup-retry";

describe("backup retry rules", () => {
  it("tries a failed scheduled backup twice more, then stops", () => {
    expect([0, 1, 2].map(retryDelayMin)).toEqual([10, 30, null]);
  });

  it("holds a backup during a reboot, while the agent is away, and just after the host came back", () => {
    const now = new Date("2026-12-05T00:00:00Z");
    expect(maintenanceHold({ online: true, rebootActive: true, lastAgentBackAt: null }, now)).toBe("reboot");
    expect(maintenanceHold({ online: false, rebootActive: false, lastAgentBackAt: null }, now)).toBe("agent_offline");
    expect(maintenanceHold({ online: true, rebootActive: false, lastAgentBackAt: new Date(now.getTime() - 60_000) }, now)).toBe("settling");
    expect(maintenanceHold({ online: true, rebootActive: false, lastAgentBackAt: new Date(now.getTime() - SETTLE_AFTER_BOOT_MS - 1) }, now)).toBeNull();
  });

  it("reads a job's place in its chain, ignoring junk", () => {
    expect(retryState({ attempt: 1, waits: 3 })).toEqual({ attempt: 1, waits: 3 });
    expect(retryState({ attempt: "1", waits: -2 })).toEqual({ attempt: 0, waits: 0 });
    expect(retryState(undefined)).toEqual({ attempt: 0, waits: 0 });
  });
});

describe("BackupSchedulerService — a scheduled backup waits out maintenance and is tried again after a failure", () => {
  const setup = async (o: { online?: boolean; rebootActive?: boolean; status?: string; backupEnabled?: boolean; stillOut?: string | null; earlier?: string } = {}) => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const prisma = {
      database: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ id: "db1", serverId: "s1", backupEnabled: o.backupEnabled ?? true }),
      },
      backup: { findUnique: jest.fn(async () => ({ status: o.earlier ?? "RUNNING" })) },
      serverReboot: { findFirst: jest.fn().mockImplementation(({ where }) => Promise.resolve(where.state && o.rebootActive ? { id: "r1" } : null)) },
    } as unknown as PrismaService;
    const runner = { runBackup: jest.fn().mockResolvedValue({ id: "b1", status: o.status ?? "SUCCESS" }) } as unknown as BackupRunnerService;
    const baseRunner = { runBaseBackupScheduled: jest.fn().mockResolvedValue({ id: "bb1", status: o.status ?? "SUCCESS" }) } as unknown as BaseBackupRunnerService;
    const agentWs = { isOnline: () => o.online ?? true } as unknown as AgentWsServer;
    const hub = new FakeHub();
    const svc = new BackupSchedulerService(hub.asService(), new FakeTicks().asService(), prisma, runner, {} as BackupAlertsService, baseRunner, agentWs, { closeInterrupted: jest.fn().mockResolvedValue(undefined) } as never, {} as never, { stillOut: async () => o.stillOut ?? null } as never);
    try {
      await svc.onApplicationBootstrap();
    } finally {
      process.env.NODE_ENV = prev;
    }
    const added = (q: string) => hub.queues.get(q)!.added as Array<{ name: string; data: Record<string, unknown>; opts: { delay?: number; jobId?: string } }>;
    return { svc, runner, baseRunner, added };
  };

  it("during a reboot the backup is not run (and not failed): it looks again in 10 minutes", async () => {
    const t = await setup({ rebootActive: true });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1" } });
    expect(t.runner.runBackup).not.toHaveBeenCalled();
    expect(t.added("backups")).toEqual([
      { name: "backup:db1", data: { databaseId: "db1", attempt: 0, waits: 1 }, opts: expect.objectContaining({ delay: 600_000, jobId: "backup-db1-a0-w1" }) },
    ]);
  });

  it("the backup an earlier hub started may still run: no second dump, it looks again within 5 minutes, once per step", async () => {
    const t = await setup({ stillOut: "b9" });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", attempt: 1 } });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", attempt: 1, after: "b9" } });
    expect(t.runner.runBackup).not.toHaveBeenCalled();
    const [a, b] = t.added("backups");
    expect(a).toMatchObject({ name: "backup:db1", data: { databaseId: "db1", attempt: 1, waits: 0, after: "b9" }, opts: { jobId: expect.stringMatching(/^backup-db1-after-\d+$/) } });
    expect(a.opts.delay).toBeGreaterThan(0);
    expect(a.opts.delay).toBeLessThanOrEqual(300_000);
    expect(b.data).toEqual(a.data);
  });

  it("it succeeded in the meantime: that was this run's backup; it failed: the run is made now", async () => {
    const ok = await setup({ earlier: "SUCCESS" });
    await ok.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", after: "b9" } });
    expect(ok.runner.runBackup).not.toHaveBeenCalled();
    expect(ok.added("backups")).toEqual([]);
    const lost = await setup({ earlier: "FAILED" });
    await lost.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", after: "b9" } });
    expect(lost.runner.runBackup).toHaveBeenCalledTimes(1);
  });

  it("after the last wait it runs anyway", async () => {
    const t = await setup({ online: false });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", waits: MAINTENANCE_MAX_WAITS } });
    expect(t.runner.runBackup).toHaveBeenCalledTimes(1);
  });

  it("a failed run is tried again in 10, then 30 minutes, then no more; the notices learn when", async () => {
    const t = await setup({ status: "FAILED" });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1" } });
    expect(t.runner.runBackup).toHaveBeenLastCalledWith("db1", "scheduler", { retryInMin: 10, retried: 0 });
    expect(t.added("backups").at(-1)).toMatchObject({ data: { attempt: 1, waits: 0 }, opts: { delay: 600_000 } });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", attempt: 1 } });
    expect(t.runner.runBackup).toHaveBeenLastCalledWith("db1", "scheduler", { retryInMin: 30, retried: 1 });
    expect(t.added("backups").at(-1)).toMatchObject({ data: { attempt: 2, waits: 0 }, opts: { delay: 1_800_000 } });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", attempt: 2 } });
    expect(t.runner.runBackup).toHaveBeenLastCalledWith("db1", "scheduler", { retryInMin: null, retried: 2 });
    expect(t.added("backups")).toHaveLength(2);
  });

  it("a later try of a schedule switched off meanwhile does not run", async () => {
    const t = await setup({ backupEnabled: false });
    await t.svc.handleJob({ name: "backup:db1", data: { databaseId: "db1", attempt: 1 } });
    expect(t.runner.runBackup).not.toHaveBeenCalled();
  });

  it("base backups follow the same rules on their own queue", async () => {
    const t = await setup({ status: "FAILED" });
    await t.svc.handleBaseJob({ name: "base:db1", data: { databaseId: "db1" } });
    expect(t.baseRunner.runBaseBackupScheduled).toHaveBeenCalledWith("db1", { retryInMin: 10, retried: 0 });
    expect(t.added("base-backups").at(-1)).toMatchObject({ name: "base:db1", data: { attempt: 1 }, opts: { delay: 600_000, jobId: "base-db1-a1-w0" } });
  });
});
