import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { FakeHub } from "../scheduler/testing/fake-hub";
import { FakeTicks } from "../scheduler/testing/fake-ticks";
import { BackupSchedulerService, DRILL_WAIT_MAX_MS } from "./backups.scheduler.service";
import { DrillService, DrillSkippedException, DRILL_SKIPS_KEPT } from "./drill.service";

const src = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES", version: "16", image: "postgres:16", restoreTestMode: null, verifyEnabled: true, verifyIntervalHours: null, verifyCron: null, lastVerifiedAt: null };
const backup = { id: "bk", databaseId: "db1", status: "SUCCESS", filename: "t.dump.gz", destinationId: null, sizeBytes: 1000n };
const ROOM = (diskKb: number, memKb = 8_000_000) => `TUGRA_ROOM_DISK ${diskKb}\nTUGRA_ROOM_DATA 1000000\nTUGRA_ROOM_MEM ${memKb} 16000000\nTUGRA_ROOM_USE 64MiB\nTUGRA_ROOM_SOURCE true\nTUGRA_ROOM_END\n`;

function make(o: { room?: string | Error; online?: boolean; db?: object | null; backup?: object | null; busy?: unknown[]; verify?: jest.Mock; dest?: Error; teamOn?: boolean } = {}) {
  const skips: Array<{ id: string; reason: string; detail?: unknown }> = [];
  const dbUpdate = jest.fn();
  const prisma = {
    database: { findUnique: jest.fn().mockResolvedValue("db" in o ? o.db : src), update: dbUpdate },
    team: { findUnique: async () => ({ restoreTestEnabled: o.teamOn ?? false, restoreTestCron: null }) },
    backup: { findFirst: jest.fn().mockResolvedValue("backup" in o ? o.backup : backup) },
    restoreSkip: {
      create: jest.fn(async ({ data }) => void skips.unshift({ id: `k${skips.length}`, ...data })),
      findMany: jest.fn(async ({ skip }) => skips.slice(skip)),
      deleteMany: jest.fn(async ({ where }) => void skips.splice(0, skips.length, ...skips.filter((s) => !where.id.in.includes(s.id)))),
    },
  };
  const sendCommand = jest.fn(async () => {
    if (o.room instanceof Error) throw o.room;
    return { exitCode: 0, output: o.room ?? ROOM(90_000_000) };
  });
  const verifyBackup = o.verify ?? jest.fn().mockResolvedValue({ id: "r1", status: "SUCCESS" });
  const destinationSpecById = jest.fn(async () => {
    if (o.dest) throw o.dest;
    return { type: "LOCAL" };
  });
  const svc = new DrillService(prisma as never, { sendCommand, isOnline: () => o.online ?? true } as never, { verifyBackup, destinationSpecById } as never, { listForServers: async () => o.busy ?? [] } as never, { log: jest.fn() } as never);
  return { svc, skips, verifyBackup, sendCommand, dbUpdate };
}
const reasonOf = (p: Promise<unknown>) => p.then(() => "ran", (e) => (e instanceof DrillSkippedException ? e.reason : String(e)));

describe("a restore test starts only on a server with room", () => {
  it("not enough disk: nothing is started, the test is recorded as skipped, and the last verified time stays", async () => {
    const m = make({ room: ROOM(2_000_000) });
    expect(await reasonOf(m.svc.run(src as never, backup as never, "u1"))).toBe("no_disk");
    expect(m.verifyBackup).not.toHaveBeenCalled();
    expect(m.skips).toMatchObject([{ databaseId: "db1", backupId: "bk", reason: "no_disk", detail: { freeBytes: 2_000_000 * 1024 }, createdBy: "u1" }]);
    expect(m.dbUpdate).not.toHaveBeenCalled();
  });
  it("not enough memory, a reading that failed, and a server that went away each say so", async () => {
    expect(await reasonOf(make({ room: ROOM(90_000_000, 300_000) }).svc.run(src as never, backup as never, "u1"))).toBe("no_memory");
    expect(await reasonOf(make({ room: "" }).svc.run(src as never, backup as never, "u1"))).toBe("room_unknown");
    expect(await reasonOf(make({ room: new Error("gone"), online: false }).svc.run(src as never, backup as never, "u1"))).toBe("server_offline");
    expect(await reasonOf(make({ dest: new Error("no key") }).svc.run(src as never, backup as never, "u1"))).toBe("destination_unusable");
  });
  it("with room it runs", async () => {
    const m = make();
    await expect(m.svc.run(src as never, backup as never, "u1")).resolves.toMatchObject({ id: "r1" });
    expect(m.skips).toEqual([]);
  });
  it("a temporary database that did not start is a skip; once the restore was recorded the row speaks for itself", async () => {
    const m = make({ verify: jest.fn().mockRejectedValue(new ServiceUnavailableException("could not provision")) });
    expect(await reasonOf(m.svc.run(src as never, backup as never, "u1"))).toBe("start_failed");
    const n = make({ verify: jest.fn(async (_s, _b, _a, onRecord: () => void) => { onRecord(); throw new ServiceUnavailableException("agent offline"); }) });
    await expect(n.svc.run(src as never, backup as never, "u1")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(n.skips).toEqual([]);
  });
  it("keeps the newest skips only", async () => {
    const m = make({ room: ROOM(1) });
    for (let i = 0; i < DRILL_SKIPS_KEPT + 3; i++) await reasonOf(m.svc.run(src as never, backup as never, "u1"));
    expect(m.skips).toHaveLength(DRILL_SKIPS_KEPT);
  });
});

describe("one restore test per server at a time", () => {
  it("a second one on the same server is refused while the first runs; another server is free; then the server is free again", async () => {
    let done!: (v: unknown) => void;
    const verify = jest.fn().mockImplementationOnce(() => new Promise((r) => (done = r))).mockResolvedValue({ id: "r2", status: "SUCCESS" });
    const m = make({ verify });
    const first = m.svc.run(src as never, backup as never, "u1");
    await new Promise((r) => setImmediate(r));
    await expect(m.svc.run({ ...src, id: "db2" } as never, backup as never, "u1")).rejects.toBeInstanceOf(ConflictException);
    expect(await m.svc.verifyScheduled("db1", false)).toBe("wait");
    await expect(m.svc.run({ ...src, id: "db3", serverId: "s2" } as never, backup as never, "u1")).resolves.toMatchObject({ id: "r2" });
    expect(verify).toHaveBeenCalledTimes(2);
    expect(m.skips).toEqual([]);
    done({ id: "r1", status: "SUCCESS" });
    await first;
    await expect(m.svc.run({ ...src, id: "db2" } as never, backup as never, "u1")).resolves.toMatchObject({ id: "r2" });
  });
});

describe("a scheduled restore test", () => {
  it("tests the newest successful backup as the scheduler", async () => {
    const m = make();
    expect(await m.svc.verifyScheduled("db1")).toBe("done");
    expect(m.verifyBackup).toHaveBeenCalledWith(expect.objectContaining({ id: "db1" }), expect.objectContaining({ id: "bk" }), "scheduler", expect.any(Function), true);
  });
  it("a database nobody set up is tested because its team has the tests on, and not when the database says off", async () => {
    const on = make({ teamOn: true, db: { ...src, verifyEnabled: false } });
    await on.svc.verifyScheduled("db1");
    expect(on.verifyBackup).toHaveBeenCalledTimes(1);
    const off = make({ teamOn: true, db: { ...src, verifyEnabled: false, restoreTestMode: "off" } });
    await off.svc.verifyScheduled("db1");
    expect(off.verifyBackup).not.toHaveBeenCalled();
  });
  it("does nothing, and records nothing, when it was switched off or there is no backup yet", async () => {
    for (const m of [make({ db: { ...src, verifyEnabled: false } }), make({ db: null }), make({ backup: null }), make({ db: { ...src, engine: "LIBSQL" } })]) {
      expect(await m.svc.verifyScheduled("db1")).toBe("done");
      expect(m.verifyBackup).not.toHaveBeenCalled();
      expect(m.skips).toEqual([]);
    }
  });
  it("waits while a deployment or a backup runs there, or the server is away, and is recorded as skipped when the wait is over", async () => {
    for (const [o, reason] of [[{ busy: [{ kind: "deployment" }] }, "server_busy"], [{ online: false }, "server_offline"]] as const) {
      const m = make(o as never);
      expect(await m.svc.verifyScheduled("db1", false)).toBe("wait");
      expect(m.skips).toEqual([]);
      expect(await m.svc.verifyScheduled("db1", true)).toBe("done");
      expect(m.skips).toMatchObject([{ reason }]);
      expect(m.verifyBackup).not.toHaveBeenCalled();
    }
  });
  it("two that come due at the same moment on one server: one runs, the other waits its turn", async () => {
    const m = make();
    expect((await Promise.all([m.svc.verifyScheduled("db1", false), m.svc.verifyScheduled("db1", false)])).sort()).toEqual(["done", "wait"]);
    expect(m.verifyBackup).toHaveBeenCalledTimes(1);
    expect(m.skips).toEqual([]);
  });
  it("an error does not fail the job", async () => {
    const m = make({ verify: jest.fn().mockRejectedValue(new Error("boom")) });
    await expect(m.svc.verifyScheduled("db1")).resolves.toBe("done");
  });
});

describe("a restore test the hub was running when it stopped", () => {
  it("is closed as failed without an exit code or an end: neither a verdict on the backup nor work on the server", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new DrillService({ restore: { updateMany } } as never, {} as never, {} as never, {} as never, {} as never).closeInterrupted();
    expect(updateMany).toHaveBeenCalledWith({ where: { kind: "VERIFY", status: "RUNNING" }, data: { status: "FAILED" } });
  });
});

describe("the restore test queue", () => {
  const boot = async (verifyScheduled: jest.Mock) => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const hub = new FakeHub();
    const prisma = { database: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue({ serverId: "s1" }) } };
    const svc = new BackupSchedulerService(hub.asService(), new FakeTicks().asService(), prisma as never, {} as never, {} as never, {} as never, { isReturning: () => false } as never, { verifyScheduled, closeInterrupted: jest.fn().mockResolvedValue(undefined) } as never, { reapThrowaways: async () => 0 } as never);
    const old = hub.queue("backups");
    old.repeatables = [{ name: "verify:db1", key: "old-verify" }, { name: "backup:db1", key: "old-backup" }];
    hub.queue = ((name: string) => (name === "backups" ? old : FakeHub.prototype.queue.call(hub, name))) as never;
    try {
      await svc.onApplicationBootstrap();
    } finally {
      process.env.NODE_ENV = prev;
    }
    return { svc, hub, old };
  };
  it("is its own, runs a few at once, and takes over the schedules an older hub kept on the backups queue", async () => {
    const { hub, old, svc } = await boot(jest.fn());
    expect(hub.workerOpts.get("restore-tests")).toEqual({ concurrency: 3 });
    expect(old.removedKeys).toEqual(["old-verify"]);
    await svc.handleJob({ name: "verify:db1", data: { databaseId: "db1" } });
    expect(hub.queues.get("restore-tests")!.added).toMatchObject([{ name: "verify:db1", data: { databaseId: "db1" } }]);
  });
  it("a test that has to wait is looked at again with the time it came due, until the wait is over", async () => {
    const tick = jest.fn().mockResolvedValue("wait");
    const { svc, hub } = await boot(tick);
    await svc.handleDrillJob({ name: "verify:db1", data: { databaseId: "db1" } });
    expect(tick).toHaveBeenLastCalledWith("db1", false);
    const [next] = hub.queues.get("restore-tests")!.added as Array<{ data: { dueAt: number }; opts: { delay: number; jobId: string } }>;
    expect(next.data.dueAt).toBeGreaterThan(Date.now() - 5_000);
    expect(next.opts.delay).toBeLessThanOrEqual(5 * 60_000);
    expect(next.opts.jobId).not.toContain(":");
    await svc.handleDrillJob({ name: "verify:db1", data: { databaseId: "db1", dueAt: Date.now() - DRILL_WAIT_MAX_MS - 1 } });
    expect(tick).toHaveBeenLastCalledWith("db1", true);
  });

  it("holds exactly the tests that should run: adds the missing, leaves the right ones alone, drops the rest", async () => {
    const { svc, hub } = await boot(jest.fn());
    const q = hub.queues.get("restore-tests")! as unknown as { repeatables: unknown[]; removedKeys: string[]; added: Array<{ name: string; opts: { repeat: unknown } }> };
    const row = (id: string, o: object = {}) => ({ id, engine: "POSTGRES", restoreTestMode: null, verifyEnabled: false, verifyIntervalHours: null, verifyCron: null, team: { restoreTestEnabled: true, restoreTestCron: "0 3 * * 1" }, ...o });
    (svc as unknown as { prisma: { database: { findMany: jest.Mock } } }).prisma.database.findMany.mockResolvedValue([
      row("new"), row("right"), row("moved", { restoreTestMode: "on", verifyCron: "0 5 * * 2" }), row("off", { restoreTestMode: "off" }), row("hours", { restoreTestMode: "on", verifyIntervalHours: 24 }),
    ]);
    q.repeatables = [
      { name: "verify:right", key: "k-right", pattern: "0 3 * * 1", every: null },
      { name: "verify:moved", key: "k-moved", pattern: "0 3 * * 1", every: null },
      { name: "verify:off", key: "k-off", pattern: "0 3 * * 1", every: null },
      { name: "verify:hours", key: "k-hours", pattern: null, every: String(24 * 3_600_000) },
      { name: "verify:gone", key: "k-gone", pattern: "0 3 * * 1", every: null },
    ];
    q.added.length = 0;
    expect(await svc.syncRestoreTests()).toEqual({ armed: 2, removed: 3 });
    expect(q.removedKeys).toEqual(["k-moved", "k-off", "k-gone"]);
    expect(q.added.map((a) => [a.name, a.opts.repeat])).toEqual([["verify:new", { pattern: "0 3 * * 1" }], ["verify:moved", { pattern: "0 5 * * 2" }]]);
  });
});
