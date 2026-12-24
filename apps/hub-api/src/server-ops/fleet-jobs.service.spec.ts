import { NotFoundException } from "@nestjs/common";
import { FleetJobsService } from "./fleet-jobs.service";

function memRedis() {
  const m = new Map<string, string>();
  return { set: async (k: string, v: string) => void m.set(k, v), get: async (k: string) => m.get(k) ?? null };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("FleetJobsService", () => {
  it("answers at once with every server pending, then records each line as it ends", async () => {
    const svc = new FleetJobsService(memRedis() as never);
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
    const svc = new FleetJobsService(memRedis() as never);
    const job = await svc.start({ kind: "t", userId: "u1", targets: ["a", "b"], skipped: [], limit: 1, run: async (id) => { if (id === "a") throw new Error("boom"); return id; } });
    await tick();
    const end = await svc.get("u1", job.id);
    expect(end.items[0]).toMatchObject({ state: "failed", result: { error: "boom" } });
    expect(end.items[1].state).toBe("done");
  });

  it("shows a job only to the user who started it", async () => {
    const svc = new FleetJobsService(memRedis() as never);
    const job = await svc.start({ kind: "t", userId: "u1", targets: [], skipped: [], limit: 1, run: async () => 1 });
    await expect(svc.get("u2", job.id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.get("u1", job.id)).finishedAt).toBeDefined();
  });
});

describe("FleetJobsService staged runs", () => {
  it("runs stage by stage and, when a gate answers a reason, marks every later server halted and does nothing to it", async () => {
    const svc = new FleetJobsService(memRedis() as never);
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
    const svc = new FleetJobsService(memRedis() as never);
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
    const svc = new FleetJobsService(setRedis() as never);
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
    const svc = new FleetJobsService(redis as never);
    await redis.sadd("fleet:jobs:user:u1", "gone");
    expect(await svc.list("u1")).toEqual([]);
    expect(await redis.smembers("fleet:jobs:user:u1")).toEqual([]);
  });
});
