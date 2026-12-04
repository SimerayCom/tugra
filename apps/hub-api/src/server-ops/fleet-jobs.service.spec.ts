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
