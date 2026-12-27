import { NotFoundException } from "@nestjs/common";
import { FleetJobsService, JOB_STALE_MS, STOPPED_REASON, type FleetJob } from "./fleet-jobs.service";

function memRedis() {
  const m = new Map<string, string>();
  return {
    set: async (k: string, v: string) => void m.set(k, v),
    get: async (k: string) => m.get(k) ?? null,
    compareAndSet: async (k: string, expected: string | null, next: string) => (m.get(k) ?? null) === expected && !!m.set(k, next),
  };
}
/** Every server is in team t1; `perms` is what the caller holds there now. */
function jobsService(redis: unknown, audit?: unknown, perms: string[] = ["servers:ops"], gone: string[] = []) {
  const prisma = { server: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => !gone.includes(id)).map((id) => ({ id, teamId: "t1" })) } };
  const access = { permissionsByTeam: async () => new Map([["t1", new Set(perms)]]) };
  return new FleetJobsService(redis as never, prisma as never, access as never, audit as never);
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("FleetJobsService", () => {
  it("answers at once with every server pending, then records each line as it ends", async () => {
    const svc = jobsService(memRedis() as never);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b", "c"], skipped: ["x"], limit: 2, run: async (id) => { if (id === "c") await gate; return { id, ok: id !== "b" }; }, failed: (r) => !r.ok });
    expect(job.items.map((i) => i.state)).toEqual(["pending", "pending", "pending"]);
    expect(job.skipped).toEqual(["x"]);
    await tick();
    const mid = await svc.get("u1", job.id);
    expect(mid.items.find((i) => i.serverId === "c")!.state).toBe("running");
    expect(mid.finishedAt).toBeUndefined();
    release();
    await tick();
    const end = await svc.get("u1", job.id);
    expect(end.done).toBe(3);
    expect(end.failed).toBe(1);
    expect(end.items.map((i) => i.state)).toEqual(["done", "failed", "done"]);
    expect(end.finishedAt).toBeDefined();
  });

  it("records a thrown error as that server's failed line and goes on", async () => {
    const svc = jobsService(memRedis() as never);
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b"], skipped: [], limit: 1, run: async (id) => { if (id === "a") throw new Error("boom"); return id; } });
    await tick();
    const end = await svc.get("u1", job.id);
    expect(end.items[0]).toMatchObject({ state: "failed", result: { error: "boom" } });
    expect(end.items[1].state).toBe("done");
  });

  it("shows a job only to the user who started it", async () => {
    const svc = jobsService(memRedis() as never);
    const job = await svc.start({ kind: "t", userId: "u1", targets: [], skipped: [], limit: 1, run: async () => 1 });
    await expect(svc.get("u2", job.id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.get("u1", job.id)).finishedAt).toBeDefined();
  });
});

describe("FleetJobsService reading", () => {
  it("asks for the permission the caller holds now, on every server of the job", async () => {
    const redis = memRedis();
    const perms = ["servers:ops"];
    const sets = new Set<string>();
    const store = { ...redis, sadd: async (_k: string, v: string) => void sets.add(v), expire: async () => undefined, srem: async () => undefined, smembers: async () => [...sets] };
    const svc = jobsService(store, undefined, perms);
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a"], skipped: [], limit: 1, run: async () => 1 });
    await tick();
    expect((await svc.get("u1", job.id)).items).toHaveLength(1);
    expect(await svc.list("u1")).toHaveLength(1);
    perms.length = 0;
    await expect(svc.get("u1", job.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(await svc.list("u1")).toEqual([]);
  });

  it("leaves out the line of a server that is gone, and answers 404 when none is left", async () => {
    const redis = memRedis();
    const gone: string[] = [];
    const svc = jobsService(redis, undefined, ["servers:ops"], gone);
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b"], skipped: [], limit: 2, run: async () => 1 });
    await tick();
    gone.push("a");
    expect((await svc.get("u1", job.id)).items.map((i) => i.serverId)).toEqual(["b"]);
    gone.push("b");
    await expect(svc.get("u1", job.id)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("FleetJobsService staged runs", () => {
  it("runs stage by stage and, when a gate answers a reason, marks every later server halted and does nothing to it", async () => {
    const svc = jobsService(memRedis() as never);
    const ran: string[] = [];
    const job = await svc.startStaged({
      kind: "t", userId: "u1", stages: [["c"], ["a", "b"], ["d"]], skipped: [],
      run: async (id) => { ran.push(id); return id; },
      gate: async (ids) => (ids.includes("a") ? "a did not come back" : null),
    });
    expect(job.items.map((i) => [i.serverId, i.stage])).toEqual([["c", 0], ["a", 1], ["b", 1], ["d", 2]]);
    await tick(); await tick();
    const end = await svc.get("u1", job.id);
    expect(ran.sort()).toEqual(["a", "b", "c"]);
    expect(end.items.find((i) => i.serverId === "d")!.state).toBe("halted");
    expect(end.haltedReason).toBe("a did not come back");
    expect(end.finishedAt).toBeDefined();
  });

  it("stops after a stage with a failed server without asking the gate", async () => {
    const svc = jobsService(memRedis() as never);
    const gate = jest.fn().mockResolvedValue(null);
    const job = await svc.startStaged({ kind: "t", userId: "u1", stages: [["c"], ["d"]], skipped: [], run: async () => ({ ok: false }), failed: (r) => !r.ok, gate });
    await tick(); await tick();
    const end = await svc.get("u1", job.id);
    expect(gate).not.toHaveBeenCalled();
    expect(end.items.map((i) => i.state)).toEqual(["failed", "halted"]);
    expect(end.haltedReason).toMatch(/failed/);
  });
});

describe("FleetJobsService list", () => {
  function setRedis() {
    const base = memRedis();
    const sets = new Map<string, Set<string>>();
    return {
      ...base,
      sadd: async (k: string, v: string) => void (sets.get(k) ?? sets.set(k, new Set()).get(k)!).add(v),
      srem: async (k: string, v: string) => void sets.get(k)?.delete(v),
      smembers: async (k: string) => [...(sets.get(k) ?? [])],
      expire: async () => undefined,
    };
  }

  it("lists only the caller's own jobs, without server lines or results", async () => {
    const svc = jobsService(setRedis() as never);
    const mine = await svc.start({ kind: "patch-check", userId: "u1", targets: ["a"], skipped: [], limit: 1, run: async () => ({ secret: "x" }) });
    await svc.startStaged({ kind: "patch-apply", userId: "u2", stages: [["b"]], skipped: [], run: async () => 1, gate: async () => null });
    await tick();
    const list = await svc.list("u1");
    expect(list.map((j) => j.id)).toEqual([mine.id]);
    expect(list[0]).toMatchObject({ kind: "patch-check", total: 1, done: 1, failed: 0 });
    expect(list[0]).not.toHaveProperty("items");
    expect(list[0]).not.toHaveProperty("userId");
  });

  it("drops a job that has expired from the list", async () => {
    const redis = setRedis();
    const svc = jobsService(redis as never);
    await redis.sadd("fleet:jobs:user:u1", "gone");
    expect(await svc.list("u1")).toEqual([]);
    expect(await redis.smembers("fleet:jobs:user:u1")).toEqual([]);
  });
});

describe("FleetJobsService live log", () => {
  it("keeps what the operation printed on its server's line, with secret-looking values masked also when they arrive in two pieces", async () => {
    const svc = jobsService(memRedis() as never);
    const job = await svc.start({
      kind: "t", userId: "u1", targets: ["a", "b"], skipped: [], limit: 1,
      run: async (id, line) => {
        if (id === "b") return 1;
        line.log("removing image one\nDB_PASSWORD=hun");
        line.log("ter2pass\ndone\n");
        return 1;
      },
    });
    await tick();
    const [a, b] = (await svc.get("u1", job.id)).items;
    expect(a.log).toContain("removing image one\n");
    expect(a.log).toContain("done\n");
    expect(a.log).not.toContain("hunter2pass");
    expect(a.log).not.toContain("hun");
    expect(b.log).toBeUndefined();
  });

  it("shows only the end of a long output and never starts in the middle of a line", async () => {
    const svc = jobsService(memRedis() as never);
    const job = await svc.start({
      kind: "t", userId: "u1", targets: ["a"], skipped: [], limit: 1,
      run: async (_id, line) => { for (let i = 0; i < 3000; i++) line.log(`line ${i} end\n`); },
    });
    await tick();
    const log = (await svc.get("u1", job.id)).items[0].log!;
    expect(log.length).toBeLessThanOrEqual(8192);
    expect(log).toMatch(/^line \d+ end\n/);
    expect(log.endsWith("line 2999 end\n")).toBe(true);
  });

  it("writes the log while the operation still runs", async () => {
    jest.useFakeTimers();
    try {
      const svc = jobsService(memRedis() as never);
      const job = await svc.start({ kind: "t", userId: "u1", targets: ["a"], skipped: [], limit: 1, run: async (_id, line) => { line.log("step one\n"); await new Promise(() => undefined); } });
      await jest.advanceTimersByTimeAsync(1_100);
      expect((await svc.get("u1", job.id)).items[0]).toMatchObject({ state: "running", log: "step one\n" });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("FleetJobsService after a hub restart", () => {
  const stored = (over: Partial<FleetJob>): FleetJob => ({
    id: "j1", kind: "t", userId: "u1", createdAt: "2026-01-01T00:00:00.000Z", total: 3, done: 1, failed: 0, skipped: [],
    items: [{ serverId: "a", state: "done" }, { serverId: "b", state: "running" }, { serverId: "c", state: "pending" }],
    ...over,
  });
  const read = async (job: FleetJob) => {
    const redis = memRedis();
    await redis.set("fleet:job:j1", JSON.stringify(job));
    return { job: await jobsService(redis as never).get("u1", "j1"), kept: JSON.parse((await redis.get("fleet:job:j1"))!) as FleetJob };
  };

  it("ends a job whose beat stands still: the running server is unknown and failed, the waiting one was not touched", async () => {
    const beatAt = new Date(Date.now() - JOB_STALE_MS - 1_000).toISOString();
    const { job, kept } = await read(stored({ beatAt }));
    expect(job.items.map((i) => i.state)).toEqual(["done", "failed", "halted"]);
    expect(job).toMatchObject({ done: 2, failed: 1, finishedAt: beatAt, haltedReason: expect.stringContaining("restarted") });
    expect(kept.finishedAt).toBe(beatAt);
  });

  it("is ended and recorded once, also when two readers find it together; what was never touched is not recorded", async () => {
    const redis = memRedis();
    await redis.set("fleet:job:j1", JSON.stringify(stored({})));
    const log = jest.fn().mockResolvedValue(undefined);
    const svc = jobsService(redis as never, { log } as never);
    const [one, two] = await Promise.all([svc.get("u1", "j1"), svc.get("u1", "j1")]);
    expect(one).toEqual(two);
    expect(log.mock.calls.map(([e]) => e.target)).toEqual(["a", "b"]);
  });

  it("a job from a hub that wrote no beat is judged by its start", async () => {
    expect((await read(stored({}))).job.finishedAt).toBeDefined();
  });

  it("leaves a job that is still driven, and a finished one, alone", async () => {
    expect((await read(stored({ beatAt: new Date().toISOString() }))).job.finishedAt).toBeUndefined();
    const done = stored({ finishedAt: "2026-01-01T00:01:00.000Z" });
    expect((await read(done)).job).toEqual(done);
  });

  it("a long run keeps beating", async () => {
    jest.useFakeTimers();
    try {
      const svc = jobsService(memRedis() as never);
      const job = await svc.start({ kind: "t", userId: "u1", targets: ["a"], skipped: [], limit: 1, run: () => new Promise(() => undefined) });
      await jest.advanceTimersByTimeAsync(JOB_STALE_MS * 3);
      expect((await svc.get("u1", job.id)).items[0].state).toBe("running");
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("FleetJobsService outcome", () => {
  it("leaves one line per server in the audit log, without results or output", async () => {
    const log = jest.fn().mockResolvedValue(undefined);
    const svc = jobsService(memRedis() as never, { log } as never);
    await svc.start({ kind: "cleanup", userId: "u1", targets: ["a", "b"], skipped: [], limit: 2, run: async (id, line) => { line.log("x\n"); return { ok: id === "a" }; }, failed: (r) => !r.ok });
    await tick();
    expect(log.mock.calls.map(([e]) => e)).toEqual([
      { actor: "u1", action: "fleet.job.finished", target: "a", meta: { job: expect.any(String), kind: "cleanup", ok: true } },
      { actor: "u1", action: "fleet.job.finished", target: "b", meta: { job: expect.any(String), kind: "cleanup", ok: false } },
    ]);
  });

  it("a run is finished also when the audit log cannot be written", async () => {
    const svc = jobsService(memRedis() as never, { log: jest.fn().mockRejectedValue(new Error("db")) } as never);
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a"], skipped: [], limit: 1, run: async () => 1 });
    await tick();
    expect((await svc.get("u1", job.id)).finishedAt).toBeDefined();
  });
});

describe("FleetJobsService stop", () => {
  const held = () => {
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    return { until, release };
  };

  it("leaves out the servers that have not started and lets the running one finish", async () => {
    const log = jest.fn().mockResolvedValue(undefined);
    const svc = new FleetJobsService(memRedis() as never, { log } as never);
    const { until, release } = held();
    const ran: string[] = [];
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b", "c"], skipped: [], limit: 1, run: async (id) => { ran.push(id); await until; return id; } });
    await tick();
    const stopped = await svc.stop("u1", job.id);
    expect(stopped.items.map((i) => i.state)).toEqual(["running", "halted", "halted"]);
    expect(stopped).toMatchObject({ haltedReason: STOPPED_REASON, stoppedAt: expect.any(String) });
    expect(stopped.finishedAt).toBeUndefined();
    release();
    await tick();
    const end = await svc.get("u1", job.id);
    expect(ran).toEqual(["a"]);
    expect(end.items.map((i) => i.state)).toEqual(["done", "halted", "halted"]);
    expect(end).toMatchObject({ done: 1, failed: 0, finishedAt: expect.any(String) });
    expect(log.mock.calls.map(([e]) => [e.action, e.target])).toEqual([["fleet.job.stopped", "b"], ["fleet.job.stopped", "c"], ["fleet.job.finished", "a"]]);
  });

  it("asked for twice, or for a job that is over, answers the job and records nothing more", async () => {
    const log = jest.fn().mockResolvedValue(undefined);
    const svc = new FleetJobsService(memRedis() as never, { log } as never);
    const { until, release } = held();
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b"], skipped: [], limit: 1, run: () => until });
    await tick();
    const first = await svc.stop("u1", job.id);
    const second = await svc.stop("u1", job.id);
    expect(second.stoppedAt).toBe(first.stoppedAt);
    release();
    await tick();
    const end = await svc.get("u1", job.id);
    expect(await svc.stop("u1", job.id)).toEqual(end);
    expect(log.mock.calls.filter(([e]) => e.action === "fleet.job.stopped")).toHaveLength(1);
  });

  it("a staged run starts no later stage, and still checks the one that ran", async () => {
    const svc = new FleetJobsService(memRedis() as never);
    const { until, release } = held();
    const gate = jest.fn().mockResolvedValue(null);
    const job = await svc.startStaged({ kind: "t", userId: "u1", stages: [["c"], ["a", "b"]], skipped: [], run: () => until, gate });
    await tick();
    await svc.stop("u1", job.id);
    release();
    await tick();
    const end = await svc.get("u1", job.id);
    expect(end.items.map((i) => i.state)).toEqual(["done", "halted", "halted"]);
    expect(gate.mock.calls).toEqual([[["c"]]]);
    expect(end).toMatchObject({ haltedReason: STOPPED_REASON, finishedAt: expect.any(String) });
  });

  it("is only for the one who started the job", async () => {
    const svc = new FleetJobsService(memRedis() as never);
    const { until, release } = held();
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b"], skipped: [], limit: 1, run: () => until });
    await tick();
    await expect(svc.stop("u2", job.id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.get("u1", job.id)).items[1].state).toBe("pending");
    release();
    await tick();
  });

  it("a job this hub does not drive any more is stopped in the store", async () => {
    const redis = memRedis();
    const beatAt = new Date().toISOString();
    await redis.set("fleet:job:j1", JSON.stringify({ id: "j1", kind: "t", userId: "u1", createdAt: beatAt, beatAt, total: 2, done: 0, failed: 0, skipped: [], items: [{ serverId: "a", state: "running" }, { serverId: "b", state: "pending" }] }));
    await new FleetJobsService(redis as never).stop("u1", "j1");
    const kept = JSON.parse((await redis.get("fleet:job:j1"))!) as FleetJob;
    expect(kept.items.map((i) => i.state)).toEqual(["running", "halted"]);
    expect(kept.stoppedAt).toBeDefined();
  });
});
