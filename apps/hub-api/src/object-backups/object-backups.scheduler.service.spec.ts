import { ConflictException } from "@nestjs/common";
import { ObjectBackupSchedulerService } from "./object-backups.scheduler.service";
import { FakeHub } from "../scheduler/testing/fake-hub";
import { FakeTicks } from "../scheduler/testing/fake-ticks";

type Repeat = { name: string; key: string };

function make(o: { policies?: unknown[]; policyRow?: unknown; startError?: Error } = {}) {
  const repeatables: Repeat[] = [];
  const add = jest.fn().mockImplementation(async (name: string) => void repeatables.push({ name, key: `${name}#k` }));
  const removeRepeatableByKey = jest.fn().mockImplementation(async (key: string) => {
    const i = repeatables.findIndex((r) => r.key === key);
    if (i >= 0) repeatables.splice(i, 1);
  });
  const queue = { add, getRepeatableJobs: jest.fn(async () => [...repeatables]), removeRepeatableByKey };
  const prisma = { objectBackupPolicy: { findMany: jest.fn().mockResolvedValue(o.policies ?? []), findUnique: jest.fn().mockResolvedValue("policyRow" in o ? o.policyRow : { enabled: true }) } };
  const runner = { start: jest.fn().mockImplementation(async () => { if (o.startError) throw o.startError; return {}; }) };
  const alerts = { checkObjectBackups: jest.fn().mockResolvedValue(0) };
  const ticks = new FakeTicks();
  const svc = new ObjectBackupSchedulerService(new FakeHub().asService(), ticks.asService(), prisma as never, runner as never, alerts as never, { isReturning: () => false } as never);
  (svc as unknown as { queue: unknown }).queue = queue;
  return { svc, add, removeRepeatableByKey, repeatables, runner, alerts, ticks, prisma };
}

describe("ObjectBackupSchedulerService", () => {
  it("schedules a policy as a repeatable job on its cron in UTC, replacing (never duplicating) an earlier one", async () => {
    const t = make();
    await t.svc.schedule("p1", "0 1 * * *");
    expect(t.add).toHaveBeenLastCalledWith("objbk:p1", { policyId: "p1" }, { repeat: { pattern: "0 1 * * *", tz: "UTC" } });
    await t.svc.schedule("p1", "30 2 * * *");
    expect(t.repeatables.filter((r) => r.name === "objbk:p1")).toHaveLength(1);
    expect(t.add).toHaveBeenLastCalledWith("objbk:p1", expect.anything(), { repeat: { pattern: "30 2 * * *", tz: "UTC" } });
  });

  it("sync: a job exists iff the policy is enabled", async () => {
    const t = make();
    await t.svc.sync({ id: "p1", enabled: true, cron: "0 1 * * *" });
    expect(t.repeatables).toHaveLength(1);
    await t.svc.sync({ id: "p1", enabled: false, cron: "0 1 * * *" });
    expect(t.repeatables).toHaveLength(0);
  });

  it("boot enrolment schedules every enabled policy; a bad stored cron is skipped, not fatal", async () => {
    const t = make({ policies: [{ id: "p1", cron: "0 1 * * *" }, { id: "p2", cron: "bad" }, { id: "p3", cron: "0 4 * * *" }] });
    t.add.mockImplementation(async (name: string, _d: unknown, o: { repeat: { pattern: string } }) => {
      if (o.repeat.pattern === "bad") throw new Error("bad cron");
      t.repeatables.push({ name, key: `${name}#k` });
    });
    await t.svc.enrol();
    expect(t.repeatables.map((r) => r.name)).toEqual(["objbk:p1", "objbk:p3"]);
  });

  it("the job runs the policy as a SCHEDULED run; a busy server skips the night instead of failing the job", async () => {
    const t = make();
    await t.svc.handleJob({ name: "objbk:p1", data: { policyId: "p1" } });
    expect(t.runner.start).toHaveBeenCalledWith("p1", "schedule", null);
    const busy = make({ startError: new ConflictException("another object backup is running on this server") });
    await expect(busy.svc.handleJob({ name: "objbk:p1", data: { policyId: "p1" } })).resolves.toBeUndefined();
    const boom = make({ startError: new Error("db down") });
    await expect(boom.svc.handleJob({ name: "objbk:p1", data: { policyId: "p1" } })).rejects.toThrow("db down");
  });

  it("orphan self-heal: a deleted or disabled policy unschedules its repeatable and runs nothing", async () => {
    for (const row of [null, { enabled: false }]) {
      const t = make({ policyRow: row });
      await t.svc.schedule("p1", "0 1 * * *");
      await t.svc.handleJob({ name: "objbk:p1", data: { policyId: "p1" } });
      expect(t.runner.start).not.toHaveBeenCalled();
      expect(t.repeatables).toHaveLength(0);
    }
  });
});
