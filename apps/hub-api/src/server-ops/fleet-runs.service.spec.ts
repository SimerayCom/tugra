import { ConflictException } from "@nestjs/common";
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
