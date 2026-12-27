import { ConflictException, NotFoundException } from "@nestjs/common";
import { FleetRunsService } from "./fleet-runs.service";

interface StartOpts {
  kind: string;
  targets: string[];
  skipped: string[];
  run: (id: string, line: { log: (t: string) => void }) => Promise<Record<string, unknown>>;
  failed?: (r: Record<string, unknown>) => boolean;
}

function make(over: { prepareRun?: jest.Mock; scan?: jest.Mock } = {}) {
  const started: StartOpts[] = [];
  const jobs = { start: jest.fn(async (o: StartOpts) => { started.push(o); return { id: "j1" }; }) };
  const prisma = { server: { findMany: jest.fn().mockResolvedValue([{ id: "mine", teamId: "t1" }, { id: "theirs", teamId: "t2" }]) } };
  const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) };
  const scans = { run: over.scan ?? jest.fn().mockResolvedValue({ report: { containers: [1, 2] } }) };
  const cleanup = { prepareRun: over.prepareRun ?? jest.fn() };
  return { svc: new FleetRunsService(prisma as never, access as never, scans as never, cleanup as never, jobs as never), started, scans, cleanup, jobs };
}
const line = { log: jest.fn() };

describe("FleetRunsService", () => {
  it("scans only the servers the caller may operate, each once, and keeps the report out of the job", async () => {
    const { svc, started, scans } = make();
    await svc.startScan("u1", ["mine", "mine", "theirs", "unknown"]);
    expect(started[0]).toMatchObject({ kind: "server-scan", targets: ["mine"], skipped: ["theirs", "unknown"] });
    await expect(started[0].run("mine", line)).resolves.toEqual({ containers: 2 });
    expect(scans.run).toHaveBeenCalledWith("u1", "mine");
  });

  it("a cleanup passes docker's output on and answers what it freed", async () => {
    const run = jest.fn(async (out: (c: string) => void) => { out("deleted: x\n"); return { ok: true, reclaimed: "2GB", output: "all" }; });
    const { svc, started, cleanup } = make({ prepareRun: jest.fn().mockResolvedValue(run) });
    await svc.startCleanup("u1", "mine", "2026-12-24T10:00:00.000Z");
    expect(cleanup.prepareRun).toHaveBeenCalledWith("u1", "mine", "2026-12-24T10:00:00.000Z");
    const log = jest.fn();
    const result = await started[0].run("mine", { log });
    expect(result).toEqual({ reclaimed: "2GB" });
    expect(started[0].failed!(result)).toBe(false);
    expect(log).toHaveBeenCalledWith("deleted: x\n");
  });

  it("a cleanup that failed counts as failed also when it printed nothing", async () => {
    const { svc, started } = make({ prepareRun: jest.fn().mockResolvedValue(async () => ({ ok: false, reclaimed: "", output: "" })) });
    await svc.startCleanup("u1", "mine");
    const result = await started[0].run("mine", line);
    expect(started[0].failed!(result)).toBe(true);
  });

  it("what refuses a cleanup answers the request; no job starts", async () => {
    const { svc, jobs } = make({ prepareRun: jest.fn().mockRejectedValue(new ConflictException("changed")) });
    await expect(svc.startCleanup("u1", "mine", "2026-12-24T10:00:00.000Z")).rejects.toBeInstanceOf(ConflictException);
    expect(jobs.start).not.toHaveBeenCalled();
  });
});

describe("FleetRunsService: a job is shown and stopped with the permission it was started with", () => {
  const job = {
    id: "j1", kind: "patch-apply", userId: "u1", createdAt: "2026-01-01T00:00:00.000Z", total: 2, done: 2, failed: 0, skipped: [], stages: [["s1"], ["s2"]],
    items: [{ serverId: "s1", state: "done", result: { exitCode: 0 }, log: "one" }, { serverId: "s2", state: "done", result: { exitCode: 0 }, log: "two" }],
  };
  const both = [{ id: "s1", teamId: "t1" }, { id: "s2", teamId: "t2" }];
  function reader(teams: string[], servers = both) {
    const jobs = { get: jest.fn().mockResolvedValue(job), stop: jest.fn().mockResolvedValue(job) };
    const prisma = { server: { findMany: jest.fn().mockResolvedValue(servers) } };
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map(teams.map((t) => [t, new Set(["servers:ops"])]))) };
    return { svc: new FleetRunsService(prisma as never, access as never, {} as never, {} as never, jobs as never), jobs };
  }

  it("shows everything while the starter may operate every server", async () => {
    expect(await reader(["t1", "t2"]).svc.getJob("u1", "j1")).toEqual(job);
  });

  it("keeps back what a server answered once the starter may no longer operate it", async () => {
    const [one, two] = (await reader(["t1"]).svc.getJob("u1", "j1")).items;
    expect(one).toEqual(job.items[0]);
    expect(two.state).toBe("done");
    expect(two.result).toBeUndefined();
    expect(two.log).toBeUndefined();
  });

  it("says which results were kept back, for a server that was removed too", async () => {
    for (const { svc } of [reader(["t1"]), reader(["t1"], [both[0]])]) {
      expect((await svc.getJob("u1", "j1")).items.map((i) => i.withheld)).toEqual([undefined, true]);
      expect((await svc.stopJob("u1", "j1")).items.map((i) => i.withheld)).toEqual([undefined, true]);
    }
    expect((await reader(["t1"], []).svc.getJob("u1", "j1")).items.map((i) => i.withheld)).toEqual([true, true]);
  });

  it("reads as no such job, plan included, and cannot be stopped, when none of its servers is left to the starter", async () => {
    const { svc, jobs } = reader([]);
    await expect(svc.getJob("u1", "j1")).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.stopJob("u1", "j1")).rejects.toBeInstanceOf(NotFoundException);
    expect(jobs.stop).not.toHaveBeenCalled();
  });

  it("stops a job of the starter", async () => {
    const { svc, jobs } = reader(["t1", "t2"]);
    expect(await svc.stopJob("u1", "j1")).toEqual(job);
    expect(jobs.stop).toHaveBeenCalledWith("u1", "j1");
  });
});
