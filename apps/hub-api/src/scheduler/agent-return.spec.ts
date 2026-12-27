import { WebSocket } from "ws";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupSchedulerService } from "../backups/backups.scheduler.service";
import { HubBackupSchedulerService } from "../hub-backup/hub-backup-scheduler.service";
import { HubWatchSchedulerService } from "../hub-backup/hub-watch-scheduler.service";
import { ObjectBackupSchedulerService } from "../object-backups/object-backups.scheduler.service";
import { ScheduledTasksSchedulerService } from "../scheduled-tasks/scheduled-tasks.scheduler.service";
import { CleanupSchedulerService } from "../server-ops/cleanup.scheduler.service";
import { VolumeBackupSchedulerService } from "../volume-backups/volume-backups.scheduler.service";
import { AGENT_RETURN_WINDOW_MS } from "./agent-return";
import { FakeHub } from "./testing/fake-hub";
import { FakeTicks } from "./testing/fake-ticks";

type Added = { name: string; data: Record<string, unknown>; opts: { delay?: number; jobId?: string } };
type Job = { name: string; data: Record<string, unknown> };

const T0 = Date.UTC(2026, 11, 25, 3, 0, 1);
beforeEach(() => jest.useFakeTimers({ now: T0, doNotFake: ["nextTick", "setImmediate"] }));
afterEach(() => jest.useRealTimers());

/** The real connection registry of a hub that started now, with the agent of `s1` still away. */
function agents() {
  const ws = new AgentWsServer({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { ws, connect: () => void (ws as unknown as { sockets: Map<string, unknown> }).sockets.set("s1", { readyState: WebSocket.OPEN }) };
}

/** Delivers what a queue holds as BullMQ would: one job per id, in the order it comes due. */
function deliver(added: Added[], run: (j: Job) => Promise<void>) {
  const seen = new Set<string>();
  const due: Array<Added & { at: number }> = [];
  let next = 0;
  return async (untilMs: number) => {
    for (;;) {
      for (; next < added.length; next++) {
        const j = added[next];
        if (seen.has(j.opts.jobId!)) continue;
        seen.add(j.opts.jobId!);
        due.push({ ...j, at: Date.now() + (j.opts.delay ?? 0) });
      }
      due.sort((a, b) => a.at - b.at);
      if (!due.length || due[0].at > untilMs) return due.length;
      const j = due.shift()!;
      jest.setSystemTime(Math.max(j.at, Date.now()));
      await run(j);
    }
  };
}

const hub = () => new FakeHub().asService();
const queued = (svc: object) => {
  const added: Added[] = [];
  const q = { add: async (name: string, data: Record<string, unknown>, opts: Added["opts"]) => void added.push({ name, data, opts }), getRepeatableJobs: async () => [], removeRepeatableByKey: async () => true };
  Object.assign(svc, { queue: q, drillQueue: q });
  return added;
};

/** Each queue-backed schedule: its job, what a run calls, and how it is switched off while a job waits. */
const kinds = {
  "scheduled task": (ws: AgentWsServer) => {
    const row = { enabled: true, application: { serverId: "s1" } };
    const ran = jest.fn().mockResolvedValue(undefined);
    const svc = new ScheduledTasksSchedulerService(hub(), { scheduledTask: { findUnique: async () => row } } as never, { runTask: async (id: string) => (row.enabled ? ran(id) : undefined) } as never, ws);
    return { svc, ran, off: () => void (row.enabled = false), job: { name: "task:t1", data: { taskId: "t1" } }, run: (j: Job) => svc.handleJob(j as never) };
  },
  "volume backup": (ws: AgentWsServer) => {
    const app = { serverId: "s1", volumeBackupEnabled: true };
    const ran = jest.fn().mockResolvedValue([]);
    const svc = new VolumeBackupSchedulerService(hub(), new FakeTicks().asService(), { application: { findUnique: async () => app } } as never, { runBackup: ran } as never, {} as never, ws);
    return { svc, ran, off: () => void (app.volumeBackupEnabled = false), job: { name: "volbackup:a1", data: { appId: "a1" } }, run: (j: Job) => svc.handleJob(j as never) };
  },
  "backup of one volume": (ws: AgentWsServer) => {
    const app = { serverId: "s1", volumeBackupEnabled: true };
    const policy = { enabled: true, cron: "0 3 * * *", intervalHours: null };
    const ran = jest.fn().mockResolvedValue([]);
    const prisma = { application: { findUnique: async () => app }, volumeBackupPolicy: { findUnique: async () => policy } };
    const svc = new VolumeBackupSchedulerService(hub(), new FakeTicks().asService(), prisma as never, { runBackup: ran } as never, {} as never, ws);
    return { svc, ran, off: () => void (policy.enabled = false), job: { name: "volpol:p1", data: { appId: "a1", volumeName: "m", policyId: "p1" } }, run: (j: Job) => svc.handleJob(j as never) };
  },
  "object backup": (ws: AgentWsServer) => {
    const policy = { enabled: true, serverId: "s1" };
    const ran = jest.fn().mockResolvedValue({});
    const svc = new ObjectBackupSchedulerService(hub(), new FakeTicks().asService(), { objectBackupPolicy: { findUnique: async () => policy } } as never, { start: ran } as never, {} as never, ws);
    return { svc, ran, off: () => void (policy.enabled = false), job: { name: "objbk:p1", data: { policyId: "p1" } }, run: (j: Job) => svc.handleJob(j as never) };
  },
  "server cleanup": (ws: AgentWsServer) => {
    const server = { id: "s1", cleanupEnabled: true };
    const ran = jest.fn().mockResolvedValue({ ok: true });
    const svc = new CleanupSchedulerService(hub(), new FakeTicks().asService(), { server: { findUnique: async () => server } } as never, { runCleanup: ran } as never, {} as never, ws);
    return { svc, ran, off: () => void (server.cleanupEnabled = false), job: { name: "cleanup:s1", data: { serverId: "s1" } }, run: (j: Job) => svc.processJob(j as never) };
  },
  "restore check of a database": (ws: AgentWsServer) => {
    const db = { serverId: "s1", verifyEnabled: true };
    const ran = jest.fn().mockResolvedValue(undefined);
    const svc = new BackupSchedulerService(hub(), new FakeTicks().asService(), { database: { findUnique: async () => db } } as never, {} as never, {} as never, {} as never, ws, { verifyScheduled: async (id: string) => (db.verifyEnabled ? ran(id) : undefined) } as never, {} as never);
    return { svc, ran, off: () => void (db.verifyEnabled = false), job: { name: "verify:d1", data: { databaseId: "d1" } }, run: (j: Job) => svc.handleDrillJob(j as never) };
  },
};

describe.each(Object.entries(kinds))("%s that comes due before the agent is back after a hub start", (_n, kind) => {
  it("waits, and runs once when the agent is back", async () => {
    const a = agents();
    const k = kind(a.ws);
    const added = queued(k.svc);
    const go = deliver(added, k.run);
    await k.run(k.job);
    await k.run(k.job); // the same slot handed over again (the hub stopped in the middle), or the next slot
    await go(T0 + 40_000);
    expect(k.ran).not.toHaveBeenCalled();
    a.connect();
    expect(await go(T0 + 60_000)).toBe(0); // within seconds, and nothing is left behind
    expect(k.ran).toHaveBeenCalledTimes(1);
    expect(added.every((j) => j.opts.jobId && !j.opts.jobId.includes(":"))).toBe(true);
  });
  it("runs as usual, and is reported, when the agent stays away; at once when it is there or the hub is up for long", async () => {
    const a = agents();
    const k = kind(a.ws);
    const go = deliver(queued(k.svc), k.run);
    await k.run(k.job);
    expect(await go(T0 + AGENT_RETURN_WINDOW_MS + 10_000)).toBe(0);
    expect(k.ran).toHaveBeenCalledTimes(1);
    await k.run(k.job);
    expect(k.ran).toHaveBeenCalledTimes(2);

    const b = agents();
    b.connect();
    const there = kind(b.ws);
    const added = queued(there.svc);
    await there.run(there.job);
    expect(there.ran).toHaveBeenCalledTimes(1);
    expect(added).toEqual([]);
  });
  it("does not run when it was switched off while it waited", async () => {
    const a = agents();
    const k = kind(a.ws);
    const go = deliver(queued(k.svc), k.run);
    await k.run(k.job);
    k.off();
    a.connect();
    expect(await go(T0 + 60_000)).toBe(0);
    expect(k.ran).not.toHaveBeenCalled();
  });
});

describe("the hub's own backup and restore drill wait for the agent of this machine", () => {
  const setup = async () => {
    const a = agents();
    const ticks = new FakeTicks();
    const cfg = { enabled: true, drillEnabled: true };
    const prisma = { hubBackupConfig: { findUnique: async () => cfg }, hubBackup: { count: async () => 1 }, server: { findFirst: async () => ({ id: "s1" }) } };
    const backup = jest.fn().mockResolvedValue(undefined);
    const drill = jest.fn().mockResolvedValue({});
    await new HubBackupSchedulerService(ticks.asService(), prisma as never, { runBackup: backup, localServer: async () => ({ id: "s1" }) } as never, a.ws).apply({ enabled: true, intervalHours: 24 });
    await new HubWatchSchedulerService(ticks.asService(), prisma as never, { run: drill } as never, {} as never, a.ws).applyDrill();
    const later = async (name: string) => {
      const e = ticks.enqueued.filter((x) => x.name.startsWith(name)).at(-1)!;
      jest.setSystemTime(e.at);
      await ticks.handlers.get(e.name)!({ name: e.name, data: e.data });
    };
    return { a, ticks, cfg, backup, drill, later };
  };
  it.each(["hub-backup", "hub-backup-drill"] as const)("%s", async (name) => {
    const t = await setup();
    const ran = name === "hub-backup" ? t.backup : t.drill;
    await t.ticks.run(name);
    await t.later(name);
    expect(ran).not.toHaveBeenCalled();
    t.a.connect();
    const waiting = t.ticks.enqueued.length;
    await t.later(name);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(t.ticks.enqueued).toHaveLength(waiting);

    const off = await setup();
    await off.ticks.run(name);
    off.cfg.enabled = off.cfg.drillEnabled = false;
    off.a.connect();
    await off.later(name);
    expect(name === "hub-backup" ? off.backup : off.drill).not.toHaveBeenCalled();
  });
});

it("the disk check leaves a returning server to the next sweep, with its hourly slot still free", async () => {
  const a = agents();
  const claim = jest.fn().mockResolvedValue("OK");
  const run = jest.fn().mockResolvedValue({ ok: true, reclaimed: "1GB", output: "" });
  const now = new Date(T0);
  const server = { id: "s1", status: "ONLINE", cleanupEnabled: true, cleanupThresholdPct: 80 };
  const prisma = { server: { findMany: async () => [server] }, metric: { findFirst: async () => ({ ts: now, diskUsed: 90n, diskTotal: 100n }) } };
  const svc = new CleanupSchedulerService(hub(), new FakeTicks().asService(), prisma as never, { runCleanup: run } as never, { client: { set: claim } } as never, a.ws);
  expect((await svc.sweep(now)).triggered).toEqual([]);
  expect(claim).not.toHaveBeenCalled();
  a.connect();
  expect((await svc.sweep(now)).triggered).toEqual(["s1"]);
  expect(run).toHaveBeenCalledTimes(1);
});
