import { fakeChannels, fakeRedis } from "./testing/alerts-fixture";
import { BackupAlertsService } from "./backup-alerts.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { RedisService } from "../redis/redis.service";
import type { NotificationsService } from "../notifications/notifications.service";

const H = 3_600_000;
const now = new Date("2026-12-03T12:00:00Z");

function make(o: { policies?: unknown[]; lastOk?: unknown; first?: unknown } = {}) {
  const redis = fakeRedis();
  const { world, fireForEvent, notifications } = fakeChannels();
  const prisma = {
    objectBackupPolicy: { findMany: jest.fn().mockResolvedValue(o.policies ?? [{ id: "p1", name: "xcinex", teamId: "t1", cron: "0 1 * * *" }]) },
    objectBackupRun: { findFirst: jest.fn(async (a: { where: { status?: string } }) => (a.where.status === "SUCCESS" ? (o.lastOk ?? null) : (o.first ?? null))) },
  };
  const svc = new BackupAlertsService(prisma as unknown as PrismaService, redis as unknown as RedisService, notifications as unknown as NotificationsService);
  return { svc, world, fireForEvent, prisma };
}

describe("BackupAlertsService.checkObjectBackups (missing-run watchdog)", () => {
  it("fires backup_missing ONCE when the last SUCCESS is older than 2x the cron gap, naming the policy and no secret", async () => {
    const t = make({ lastOk: { startedAt: new Date(now.getTime() - 60 * H), finishedAt: new Date(now.getTime() - 59 * H) } });
    expect(await t.svc.checkObjectBackups(now)).toBe(1);
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "backup_missing", expect.objectContaining({ kind: "object", dbName: "Object storage: xcinex", windowHours: "48" }));
    expect(await t.svc.checkObjectBackups(now)).toBe(0); // de-duplicated until a success clears it
  });

  it("waits for a channel that takes it", async () => {
    const t = make({ lastOk: { startedAt: new Date(now.getTime() - 60 * H), finishedAt: new Date(now.getTime() - 59 * H) } });
    t.world.channels = [];
    expect(await t.svc.checkObjectBackups(now)).toBe(0);
    t.world.channels = ["c1"];
    expect(await t.svc.checkObjectBackups(now)).toBe(1);
  });

  it("is silent while the last SUCCESS is inside the window, and for a policy that has never run (first-seen marker only)", async () => {
    expect(await make({ lastOk: { startedAt: new Date(now.getTime() - 20 * H), finishedAt: new Date(now.getTime() - 19 * H) } }).svc.checkObjectBackups(now)).toBe(0);
    const t = make();
    expect(await t.svc.checkObjectBackups(now)).toBe(0);
    expect(t.fireForEvent).not.toHaveBeenCalled();
  });

  it("only enabled policies are watched", async () => {
    const t = make();
    await t.svc.checkObjectBackups(now);
    expect(t.prisma.objectBackupPolicy.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { enabled: true } }));
  });
});
