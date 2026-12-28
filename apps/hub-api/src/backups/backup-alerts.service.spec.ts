import { Logger } from "@nestjs/common";
import { fakeChannels, fakeRedis } from "./testing/alerts-fixture";
import { BackupAlertsService, cronMaxGapMs, missingWindowMs } from "./backup-alerts.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { NotificationsService } from "../notifications/notifications.service";

beforeAll(() => void jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined));

const H = 3_600_000;
const DAY = 24 * H;

function make(opts: { dbs?: unknown[]; apps?: unknown[]; policies?: unknown[]; lastOk?: unknown; firstRow?: unknown } = {}) {
  const redis = fakeRedis();
  const { world, fireForEvent, notifications } = fakeChannels();
  const findFirst = jest.fn(async (args: { where: { status?: string }; orderBy: { createdAt: string } }) =>
    args.where.status === "SUCCESS" ? (opts.lastOk ?? null) : (opts.firstRow ?? null),
  );
  const prisma = {
    database: { findMany: jest.fn().mockResolvedValue(opts.dbs ?? []) },
    application: { findMany: jest.fn().mockResolvedValue(opts.apps ?? []) },
    backup: { findFirst },
    volumeBackup: { findFirst },
    volumeBackupPolicy: { findMany: jest.fn().mockResolvedValue(opts.policies ?? []) },
  } as unknown as PrismaService;
  const svc = new BackupAlertsService(prisma, redis as unknown as RedisService, notifications as unknown as NotificationsService);
  return { svc, redis, fireForEvent, world, notifications, prisma, findFirst };
}

const dbRow = { id: "db1", name: "shop", teamId: "t1", engine: "POSTGRES", version: "16", backupIntervalHours: 24, backupCron: null };
const now = new Date("2026-11-07T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("missing-window math", () => {
  it("is 2x the interval, floored at 2h", () => {
    expect(missingWindowMs({ intervalHours: 24 })).toBe(48 * H);
    expect(missingWindowMs({ intervalHours: 1 })).toBe(2 * H);
    expect(missingWindowMs({})).toBeNull();
  });
  it("a cron uses its LONGEST gap (weekday-only cron spans the weekend)", () => {
    const gap = cronMaxGapMs("0 3 * * 1-5", new Date("2026-11-02T00:00:00Z"))!;
    expect(gap).toBe(3 * DAY);
    expect(missingWindowMs({ cron: "0 3 * * 1-5" }, new Date("2026-11-02T00:00:00Z"))).toBe(6 * DAY);
    // a bad cron falls back to the interval
    expect(missingWindowMs({ cron: "nope", intervalHours: 6 })).toBe(12 * H);
  });
});

describe("BackupAlertsService.shouldNotifyFailure — first / daily / recovery throttle", () => {
  it("notifies the first failure, suppresses repeats within 24h, notifies again after 24h", async () => {
    const { svc } = make();
    const t0 = 1_000_000_000_000;
    expect(await svc.shouldNotifyFailure("database", "db1", t0)).toBe(true); // first
    expect(await svc.shouldNotifyFailure("database", "db1", t0 + 1 * H)).toBe(false);
    expect(await svc.shouldNotifyFailure("database", "db1", t0 + 23 * H)).toBe(false); // no spam
    expect(await svc.shouldNotifyFailure("database", "db1", t0 + 25 * H)).toBe(true); // daily reminder
    expect(await svc.shouldNotifyFailure("database", "db1", t0 + 26 * H)).toBe(false); // window restarted
  });

  it("is per resource and per kind", async () => {
    const { svc } = make();
    expect(await svc.shouldNotifyFailure("database", "x")).toBe(true);
    expect(await svc.shouldNotifyFailure("database", "y")).toBe(true);
    expect(await svc.shouldNotifyFailure("volume", "x")).toBe(true);
    expect(await svc.shouldNotifyFailure("database", "x")).toBe(false);
  });

  it("a success resets it: recovery fires ONCE, and the next failure is a fresh 'first failure'", async () => {
    const { svc, fireForEvent } = make();
    expect(await svc.shouldNotifyFailure("database", "db1")).toBe(true);
    expect(await svc.shouldNotifyFailure("database", "db1")).toBe(false);
    expect(await svc.recover("database", "db1", "t1", { dbId: "db1", dbName: "shop" })).toBe(true);
    expect(fireForEvent).toHaveBeenCalledTimes(1);
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_recovered", expect.objectContaining({ dbId: "db1", kind: "database", reason: "failed" }));
    // healthy run afterwards: silent (no second recovery)
    expect(await svc.recover("database", "db1", "t1", { dbId: "db1" })).toBe(false);
    expect(fireForEvent).toHaveBeenCalledTimes(1);
    expect(await svc.shouldNotifyFailure("database", "db1")).toBe(true); // first failure again
  });

  it("fails OPEN: a Redis error still sends the failure alert", async () => {
    const { svc, redis } = make();
    redis.get.mockRejectedValueOnce(new Error("redis down"));
    expect(await svc.shouldNotifyFailure("database", "db1")).toBe(true);
  });

  it("a healthy run with no prior state never fires a recovery", async () => {
    const { svc, fireForEvent } = make();
    expect(await svc.recover("volume", "app1", "t1", { appId: "app1" })).toBe(false);
    expect(fireForEvent).not.toHaveBeenCalled();
  });
});

describe("BackupAlertsService.checkDatabases — missing-backup watchdog", () => {
  it("only inspects backup-ENABLED databases that have an interval or cron", async () => {
    const { svc, prisma } = make({ dbs: [] });
    await svc.checkDatabases(now);
    expect((prisma.database.findMany as jest.Mock).mock.calls[0][0].where).toEqual({
      backupEnabled: true,
      OR: [{ backupIntervalHours: { not: null } }, { backupCron: { not: null } }],
    });
  });

  it("fires backup_missing ONCE when the newest SUCCESS is older than 2x the interval, not on later ticks", async () => {
    const { svc, fireForEvent } = make({ dbs: [dbRow], lastOk: { createdAt: ago(60 * H), completedAt: ago(60 * H) } });
    expect(await svc.checkDatabases(now)).toBe(1);
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "backup_missing",
      expect.objectContaining({ kind: "database", dbId: "db1", dbName: "shop", windowHours: "48", lastSuccessAt: ago(60 * H).toISOString() }),
    );
    expect(await svc.checkDatabases(new Date(now.getTime() + H))).toBe(0); // deduped — no re-fire per tick
    expect(await svc.checkDatabases(new Date(now.getTime() + 5 * H))).toBe(0);
    expect(fireForEvent).toHaveBeenCalledTimes(1);
  });

  it("onScheduleChanged re-arms from NOW: a stale old SUCCESS does NOT fire backup_missing after a re-enable / interval change", async () => {
    const { svc, fireForEvent } = make({ dbs: [dbRow], lastOk: { createdAt: ago(60 * H), completedAt: ago(60 * H) } });
    await svc.onScheduleChanged("database", "db1", now); // stamps watch-from = now, clears stale state
    expect(await svc.checkDatabases(now)).toBe(0); // window measured from the re-enable, not the 60h-old success
    expect(fireForEvent).not.toHaveBeenCalled();
    // once the NEW window elapses with still no success, it fires again
    expect(await svc.checkDatabases(new Date(now.getTime() + 49 * H))).toBe(1);
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_missing", expect.objectContaining({ dbId: "db1" }));
  });

  it("does NOT fire when a SUCCESS is inside the window", async () => {
    const { svc, fireForEvent } = make({ dbs: [dbRow], lastOk: { createdAt: ago(47 * H), completedAt: ago(47 * H) } });
    expect(await svc.checkDatabases(now)).toBe(0);
    expect(fireForEvent).not.toHaveBeenCalled();
  });

  it("recovery: the next success after a missing alert fires ONE backup_recovered(reason=missing) and re-arms the watchdog", async () => {
    const { svc, fireForEvent, findFirst } = make({ dbs: [dbRow], lastOk: { createdAt: ago(60 * H), completedAt: ago(60 * H) } });
    await svc.checkDatabases(now); // backup_missing
    expect(await svc.recover("database", "db1", "t1", { dbId: "db1", dbName: "shop" })).toBe(true);
    expect(fireForEvent).toHaveBeenLastCalledWith("t1", "backup_recovered", expect.objectContaining({ reason: "missing" }));
    expect(await svc.recover("database", "db1", "t1", { dbId: "db1" })).toBe(false); // once
    // stale again later → a NEW missing alert (the watchdog was re-armed by the success)
    findFirst.mockImplementation(async (a: { where: { status?: string } }) =>
      a.where.status === "SUCCESS" ? { createdAt: ago(100 * H), completedAt: ago(100 * H) } : null,
    );
    expect(await svc.checkDatabases(now)).toBe(1);
    expect(fireForEvent.mock.calls.filter((c) => c[1] === "backup_missing")).toHaveLength(2);
  });

  it("a schedule that only ever FAILED is measured from its first attempt", async () => {
    const { svc, fireForEvent } = make({ dbs: [dbRow], lastOk: null, firstRow: { createdAt: ago(5 * DAY) } });
    expect(await svc.checkDatabases(now)).toBe(1);
    expect(fireForEvent.mock.calls[0][2]).toEqual(expect.objectContaining({ lastSuccessAt: "" }));
  });

  it("no run has ever happened: stamps a first-seen marker (no instant alert), then fires once the window passes", async () => {
    const { svc, fireForEvent } = make({ dbs: [dbRow] });
    expect(await svc.checkDatabases(now)).toBe(0); // marker stamped now
    expect(await svc.checkDatabases(new Date(now.getTime() + 47 * H))).toBe(0);
    expect(await svc.checkDatabases(new Date(now.getTime() + 49 * H))).toBe(1);
    expect(fireForEvent).toHaveBeenCalledTimes(1);
  });

  it("fails CLOSED: a Redis error on the claim skips the alert instead of risking one per tick", async () => {
    const { svc, redis, fireForEvent } = make({ dbs: [dbRow], lastOk: { createdAt: ago(60 * H), completedAt: ago(60 * H) } });
    redis.acquireLease.mockRejectedValue(new Error("redis down"));
    expect(await svc.checkDatabases(now)).toBe(0);
    expect(fireForEvent).not.toHaveBeenCalled();
  });

  it("skips a schedule whose interval/cron cannot be resolved", async () => {
    const { svc, fireForEvent } = make({ dbs: [{ ...dbRow, backupIntervalHours: null, backupCron: "bad cron" }], lastOk: null, firstRow: { createdAt: ago(9 * DAY) } });
    expect(await svc.checkDatabases(now)).toBe(0);
    expect(fireForEvent).not.toHaveBeenCalled();
  });
});

describe("BackupAlertsService: a missing-backup alert is sent when a channel took it", () => {
  const stale = { dbs: [dbRow], lastOk: { createdAt: ago(60 * H), completedAt: ago(60 * H) } };
  const later = (h: number) => new Date(now.getTime() + h * H);

  it("no channel at the first look: it stays owed, says why, and goes out once a channel is there", async () => {
    const t = make(stale);
    t.world.channels = [];
    expect(await t.svc.checkDatabases(now)).toBe(0);
    expect(t.fireForEvent).not.toHaveBeenCalled();
    expect(await t.svc.missingAlertWait("database", "db1")).toBe("no_channel");
    t.world.channels = ["c1"];
    expect(await t.svc.checkDatabases(later(1))).toBe(1);
    expect(await t.svc.missingAlertWait("database", "db1")).toBeNull();
    expect(await t.svc.checkDatabases(later(2))).toBe(0);
    expect(t.world.got).toEqual(["c1:backup_missing"]);
  });

  it("of two channels only the one that refused is tried again; a third added later hears of the next one", async () => {
    const t = make(stale);
    t.world.channels = ["a", "b"];
    t.world.refusing = ["b"];
    expect(await t.svc.checkDatabases(now)).toBe(1);
    expect(await t.svc.missingAlertWait("database", "db1")).toBe("refused");
    t.world.channels = ["a", "b", "c"];
    expect(await t.svc.checkDatabases(later(1))).toBe(0); // b still refuses
    t.world.refusing = [];
    expect(await t.svc.checkDatabases(later(2))).toBe(1);
    expect(await t.svc.checkDatabases(later(3))).toBe(0);
    expect(t.world.got).toEqual(["a:backup_missing", "b:backup_missing"]);
  });

  it("a channel that refused and is gone is no longer waited for", async () => {
    const t = make(stale);
    t.world.channels = ["a", "b"];
    t.world.refusing = ["b"];
    await t.svc.checkDatabases(now);
    t.world.channels = ["a"];
    await t.svc.checkDatabases(later(1));
    expect(await t.svc.missingAlertWait("database", "db1")).toBeNull();
  });

  it("the recovery goes to the channels that got the alert, and to nobody when nobody did", async () => {
    const t = make(stale);
    t.world.channels = ["a", "b"];
    t.world.refusing = ["b"];
    await t.svc.checkDatabases(now);
    t.world.refusing = [];
    expect(await t.svc.recover("database", "db1", "t1", { dbId: "db1" })).toBe(true);
    expect(t.world.got).toEqual(["a:backup_missing", "a:backup_recovered"]);
    const silent = make(stale);
    silent.world.channels = [];
    await silent.svc.checkDatabases(now);
    silent.world.channels = ["a"];
    expect(await silent.svc.recover("database", "db1", "t1", { dbId: "db1" })).toBe(false);
    expect(silent.world.got).toEqual([]);
    expect(silent.redis.m.has("backupalert:missing:database:db1")).toBe(false);
  });

  it("two workers at once send it once", async () => {
    const t = make(stale);
    const other = new BackupAlertsService(t.prisma, t.redis as unknown as RedisService, t.notifications as unknown as NotificationsService);
    const fired = await Promise.all([t.svc.checkDatabases(now), other.checkDatabases(now)]);
    expect(fired.reduce((a, b) => a + b)).toBe(1);
    expect(t.world.got).toEqual(["c1:backup_missing"]);
  });

  it("a backup that succeeds between the look and the sending stops the alert", async () => {
    const t = make(stale);
    t.notifications.subscribed.mockImplementationOnce(async () => {
      t.findFirst.mockResolvedValue({ createdAt: now, completedAt: now }); // the success is stored now
      return ["c1"];
    });
    expect(await t.svc.checkDatabases(now)).toBe(0);
    expect(t.world.got).toEqual([]);
    expect(await t.svc.recover("database", "db1", "t1", {})).toBe(false);
  });

  it("a backup that succeeds while the alert is handed over is followed by its recovery", async () => {
    const t = make(stale);
    let recovered: Promise<boolean> | undefined;
    t.fireForEvent.mockImplementationOnce(async () => void (recovered = t.svc.recover("database", "db1", "t1", { dbId: "db1" })));
    expect(await t.svc.checkDatabases(now)).toBe(1);
    expect(await recovered).toBe(true);
    expect(t.world.got).toEqual(["c1:backup_missing", "c1:backup_recovered"]);
    expect([...t.redis.m.keys()].filter((k) => k.includes("missing"))).toEqual([]);
  });

  it("the marker of an older hub is not sent again, and its recovery goes to everyone", async () => {
    const t = make(stale);
    t.redis.m.set("backupalert:missing:database:db1", "1");
    expect(await t.svc.checkDatabases(now)).toBe(0);
    expect(await t.svc.missingAlertWait("database", "db1")).toBeNull();
    expect(await t.svc.recover("database", "db1", "t1", {})).toBe(true);
    expect(t.fireForEvent.mock.calls.map((c) => c[1])).toEqual(["backup_recovered"]);
  });

  it("an alert a stopped hub left half handed over is taken up again", async () => {
    const t = make(stale);
    t.redis.m.set("backupalert:missing:database:db1", JSON.stringify({ sent: [], owed: ["c1"], trying: true }));
    expect(await t.svc.checkDatabases(now)).toBe(1);
    expect(t.world.got).toEqual(["c1:backup_missing"]);
  });

  it("app volumes wait for a channel too", async () => {
    const t = make({ apps: [{ id: "app1", name: "blog", teamId: "t1", volumes: [{ name: "data" }], volumeBackupIntervalHours: 12 }], lastOk: { createdAt: ago(30 * H), completedAt: null } });
    t.world.channels = [];
    expect(await t.svc.checkApps(now)).toBe(0);
    expect(await t.svc.missingAlertWait("volume", "app1")).toBe("no_channel");
    t.world.channels = ["c1"];
    expect(await t.svc.checkApps(now)).toBe(1);
  });
});

describe("BackupAlertsService.checkApps — volume watchdog", () => {
  const appRow = { id: "app1", name: "blog", teamId: "t1", volumes: [{ name: "data" }], volumeBackupIntervalHours: 12 };

  it("fires backup_missing (kind=volume) once for a stale app, with appId/appName", async () => {
    const { svc, fireForEvent } = make({ apps: [appRow], lastOk: { createdAt: ago(30 * H), completedAt: null } });
    expect(await svc.checkApps(now)).toBe(1);
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_missing", expect.objectContaining({ kind: "volume", appId: "app1", appName: "blog", windowHours: "24" }));
    expect(await svc.checkApps(now)).toBe(0);
  });

  it("ignores an app with no declared volumes", async () => {
    const { svc, fireForEvent } = make({ apps: [{ ...appRow, volumes: [] }], lastOk: null, firstRow: { createdAt: ago(9 * DAY) } });
    expect(await svc.checkApps(now)).toBe(0);
    expect(fireForEvent).not.toHaveBeenCalled();
  });

  it("a volume success after the missing alert recovers with reason=missing", async () => {
    const { svc, fireForEvent } = make({ apps: [appRow], lastOk: { createdAt: ago(30 * H), completedAt: null } });
    await svc.checkApps(now);
    await svc.recover("volume", "app1", "t1", { appId: "app1", appName: "blog" });
    expect(fireForEvent).toHaveBeenLastCalledWith("t1", "backup_recovered", expect.objectContaining({ kind: "volume", reason: "missing", appId: "app1" }));
  });
});

describe("BackupAlertsService.checkApps — a compose app's chosen volumes and dumps", () => {
  const compose = {
    id: "app2", name: "shop", teamId: "t1", source: "COMPOSE", volumes: [], composeAdopt: null, volumeBackupIntervalHours: 12, volumeBackupCron: null,
    composeFile: "services:\n  db:\n    image: postgres:16\n    volumes: [pg:/var/lib/postgresql/data]\nvolumes:\n  pg: {}\n",
    composeDumps: null,
  };

  it("watches the compose volumes the owner chose (the backups cover them), as for a plain app's volumes", async () => {
    const { svc, fireForEvent } = make({ apps: [compose], policies: [{ appId: "app2", volumeName: "pg", enabled: true, intervalHours: null, cron: null }], lastOk: { createdAt: ago(30 * H), completedAt: null } });
    expect(await svc.checkApps(now)).toBe(1);
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_missing", expect.objectContaining({ kind: "volume", appId: "app2" }));
  });

  it("a compose app with nothing chosen has nothing its backups cover: no alert", async () => {
    const { svc, fireForEvent } = make({ apps: [compose], policies: [], lastOk: null, firstRow: { createdAt: ago(9 * DAY) } });
    expect(await svc.checkApps(now)).toBe(0);
    expect(fireForEvent).not.toHaveBeenCalled();
  });
});

describe("BackupAlertsService.checkApps — cron schedules and per-volume policies", () => {
  const baseApp = { id: "app1", name: "blog", teamId: "t1", volumes: [{ name: "data" }, { name: "media" }], volumeBackupIntervalHours: null, volumeBackupCron: "0 3 * * *" };
  const pol = (over: Record<string, unknown>) => ({ appId: "app1", volumeName: "media", enabled: true, intervalHours: null, cron: null, ...over });

  it("watches a cron-only app (no interval)", async () => {
    const { svc, fireForEvent, prisma } = make({ apps: [baseApp], lastOk: { createdAt: ago(5 * DAY), completedAt: null } });
    expect(await svc.checkApps(now)).toBe(1);
    expect((prisma.application.findMany as jest.Mock).mock.calls[0][0].where.OR).toEqual(
      expect.arrayContaining([{ volumeBackupCron: { not: null } }]),
    );
    expect(fireForEvent.mock.calls[0][2]).not.toHaveProperty("volumeName");
  });

  it("checks a policy volume with its own schedule on the composite key and names the volume", async () => {
    const { svc, fireForEvent, redis, findFirst } = make({
      apps: [{ ...baseApp, volumeBackupCron: null, volumeBackupIntervalHours: 24 }],
      policies: [pol({ cron: "0 */6 * * *" })],
      lastOk: { createdAt: ago(3 * DAY), completedAt: null },
    });
    // app-wide check (data only) + the policy volume check → two alerts
    expect(await svc.checkApps(now)).toBe(2);
    const vol = fireForEvent.mock.calls.find((c) => (c[2] as { volumeName?: string }).volumeName === "media");
    expect(vol).toBeTruthy();
    expect([...redis.m.keys()].filter((k) => k.startsWith("backupalert:missing:")).sort()).toEqual(["backupalert:missing:volume:app1", "backupalert:missing:volume:app1:media"]);
    // the app-wide check excludes the carved-out volume
    expect(findFirst.mock.calls[0][0].where).toMatchObject({ appId: "app1", volumeName: { in: ["data"] } });
  });

  it("skips the app-level check when every volume is carved out; a disabled policy is not watched", async () => {
    const all = [pol({ volumeName: "data", cron: "0 * * * *" }), pol({ enabled: false })];
    const { svc, fireForEvent } = make({ apps: [baseApp], policies: all, lastOk: { createdAt: ago(5 * DAY), completedAt: null } });
    expect(await svc.checkApps(now)).toBe(1); // only "data" (own schedule)
    expect((fireForEvent.mock.calls[0][2] as { volumeName: string }).volumeName).toBe("data");
  });
});

describe("BackupAlertsService — restore-verify watchdog + recovery", () => {
  function makeVerify(opts: { dbs?: unknown[]; lastAttempt?: unknown; firstSkip?: unknown } = {}) {
    const redis = fakeRedis();
    const { fireForEvent, notifications } = fakeChannels();
    const prisma = {
      database: { findMany: jest.fn().mockResolvedValue(opts.dbs ?? []) },
      restore: { findFirst: jest.fn().mockResolvedValue(opts.lastAttempt ?? null) },
      restoreSkip: { findFirst: jest.fn().mockResolvedValue(opts.firstSkip ?? null) },
    } as unknown as PrismaService;
    const svc = new BackupAlertsService(prisma, redis as unknown as RedisService, notifications as unknown as NotificationsService);
    return { svc, redis, fireForEvent };
  }
  const vdb = { id: "db1", name: "shop", teamId: "t1", engine: "POSTGRES", version: "16", restoreTestMode: null as string | null, verifyEnabled: true, verifyIntervalHours: 24, verifyCron: null, lastVerifiedAt: null, team: { restoreTestEnabled: false, restoreTestCron: null as string | null } };

  it("fires verify_missing ONCE when the last drill is older than the window (then dedupes)", async () => {
    const t = makeVerify({ dbs: [vdb], lastAttempt: { createdAt: ago(100 * H), completedAt: ago(100 * H) } });
    expect(await t.svc.checkVerifyLiveness(now)).toBe(1);
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "verify_missing", expect.objectContaining({ dbId: "db1", kind: "verify", windowHours: "48" }));
    // Re-arm is a success's job; a second tick with the same state must not re-fire.
    expect(await t.svc.checkVerifyLiveness(now)).toBe(0);
    expect(t.fireForEvent).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when a drill RAN within the window", async () => {
    const t = makeVerify({ dbs: [vdb], lastAttempt: { createdAt: ago(1 * H), completedAt: ago(1 * H) } });
    expect(await t.svc.checkVerifyLiveness(now)).toBe(0);
    expect(t.fireForEvent).not.toHaveBeenCalled();
  });

  it("a never-verified db skips the first tick (stamps the first-seen marker, no instant alert)", async () => {
    const t = makeVerify({ dbs: [vdb], lastAttempt: null });
    expect(await t.svc.checkVerifyLiveness(now)).toBe(0);
    expect(t.fireForEvent).not.toHaveBeenCalled();
    expect(t.redis.m.has("backupalert:watch:verify:db1")).toBe(true);
  });

  it("a database that was never tested is not called overdue, however long ago the test was switched on", async () => {
    const t = makeVerify({ dbs: [vdb], lastAttempt: null });
    t.redis.m.set("backupalert:watch:verify:db1", String(ago(100 * H).getTime()));
    expect(await t.svc.checkVerifyLiveness(now)).toBe(0);
    expect(t.fireForEvent).not.toHaveBeenCalled();
  });

  it("a test that came due and was skipped every time is overdue once the window has passed since the first skip", async () => {
    const t = makeVerify({ dbs: [vdb], firstSkip: { createdAt: ago(100 * H) } });
    expect(await t.svc.checkVerifyLiveness(now)).toBe(1);
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "verify_missing", expect.objectContaining({ dbId: "db1", lastVerifiedAt: "" }));
    const soon = makeVerify({ dbs: [vdb], firstSkip: { createdAt: ago(1 * H) } });
    expect(await soon.svc.checkVerifyLiveness(now)).toBe(0);
  });

  it("counts the tests a database gets from its team, by the team's schedule; not one that says off", async () => {
    const byTeam = { ...vdb, verifyEnabled: false, verifyIntervalHours: null, team: { restoreTestEnabled: true, restoreTestCron: "0 3 * * 1" } };
    const old = { createdAt: ago(20 * 24 * H), completedAt: ago(20 * 24 * H) };
    const t = makeVerify({ dbs: [byTeam], lastAttempt: old });
    expect(await t.svc.checkVerifyLiveness(now)).toBe(1);
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "verify_missing", expect.objectContaining({ windowHours: "336" }));
    const off = makeVerify({ dbs: [{ ...byTeam, restoreTestMode: "off" }], lastAttempt: old });
    expect(await off.svc.checkVerifyLiveness(now)).toBe(0);
  });

  it("recover('verify') fires verify_recovered (not backup_recovered) after a missing alert", async () => {
    const t = makeVerify();
    t.redis.m.set("backupalert:missing:verify:db1", "1");
    const out = await t.svc.recover("verify", "db1", "t1", { dbId: "db1", dbName: "shop", engine: "POSTGRES", version: "16" });
    expect(out).toBe(true);
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "verify_recovered", expect.objectContaining({ kind: "verify", reason: "missing" }));
    expect(t.fireForEvent).not.toHaveBeenCalledWith("t1", "backup_recovered", expect.anything());
  });

  it("recover('verify') fires verify_recovered after a FAILED drill (the fail-state the runner arms)", async () => {
    const t = makeVerify();
    t.redis.m.set("backupalert:fail:verify:db1", String(Date.now())); // runner.verifyBackup arms this on a FAILED attestation
    const out = await t.svc.recover("verify", "db1", "t1", { dbId: "db1", dbName: "shop" });
    expect(out).toBe(true);
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "verify_recovered", expect.objectContaining({ kind: "verify", reason: "failed" }));
  });
});
