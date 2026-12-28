import { ConflictException } from "@nestjs/common";
import { AlertingSchedulerService } from "./alerting.scheduler";
import { AlertingService } from "./alerting.service";

const MIN = 60_000;
const T0 = new Date("2026-12-28T10:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * MIN);

/** One monitor that is down since T0, with its outage row in memory. */
function world(over: Record<string, unknown> = {}, monitor: Record<string, unknown> = {}) {
  const m = { id: "m1", teamId: "t1", name: "site", type: "HTTP", target: "https://x.example", status: "DOWN", enabled: true, jobPing: null, escalations: [{ channelId: "lead", afterMin: 10 }, { channelId: "boss", afterMin: 30 }], ...monitor };
  const o: Record<string, unknown> = { monitorId: "m1", startedAt: T0, announcedAt: T0, ackedAt: null, ackedBy: null, told: [], nextAt: at(10), ...over };
  const same = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : b && typeof b === "object" && "equals" in b ? JSON.stringify(a) === JSON.stringify(b.equals) : a === b);
  const holds = (where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => (v && typeof v === "object" && "not" in v ? o[k] !== null : same(o[k], v)));
  const prisma = {
    monitorOutage: {
      findMany: jest.fn(async ({ where }: { where: { nextAt: { lte: Date } } }) => (o.ackedAt === null && o.nextAt && (o.nextAt as Date) <= where.nextAt.lte ? [{ ...o, monitor: m }] : [])),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: object }) => (holds(where) ? (Object.assign(o, data), { count: 1 }) : { count: 0 })),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    monitorEscalation: { findMany: jest.fn(async () => m.escalations) },
  };
  const fire = jest.fn().mockResolvedValue([]);
  const ofMonitor = jest.fn().mockResolvedValue(null);
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new AlertingService(prisma as never, { fireForMonitorAccepted: fire } as never, { ofMonitor } as never, audit as never);
  return { m, o, prisma, fire, ofMonitor, audit, svc, to: () => fire.mock.calls.map((c) => c[2].only) };
}

describe("an outage nobody acknowledges", () => {
  it("goes to each further channel once, at its time, and says for how long nobody took it", async () => {
    const w = world();
    for (const min of [5, 10, 11, 29, 30, 31, 500]) await w.svc.escalate(at(min));
    expect(w.to()).toEqual([["lead"], ["boss"]]);
    expect(w.fire.mock.calls[1][1]).toMatchObject({ status: "DOWN", teamId: "t1", unacknowledgedMin: 30 });
    expect(w.fire.mock.calls[1][2]).toEqual({ only: ["boss"], further: ["boss"] });
    expect(w.o).toMatchObject({ told: ["lead", "boss"], nextAt: null });
  });

  it("stops when somebody takes it, and goes on where it was when they give it back", async () => {
    const w = world();
    await w.svc.escalate(at(10));
    await w.svc.acknowledge("u1", w.m as never, at(12));
    await w.svc.escalate(at(60));
    expect(w.to()).toEqual([["lead"]]);
    await w.svc.release("u1", "m1", at(61));
    await w.svc.escalate(at(61));
    expect(w.to()).toEqual([["lead"], ["boss"]]);
    expect(w.audit.log.mock.calls.map((c) => c[0].action)).toEqual(["monitor.acknowledge", "monitor.acknowledge.undo"]);
  });

  it("an acknowledgement between the look and the send wins", async () => {
    const w = world();
    w.ofMonitor.mockImplementation(async () => {
      Object.assign(w.o, { ackedAt: at(10), nextAt: null });
      return null;
    });
    await w.svc.escalate(at(10));
    expect(w.fire).not.toHaveBeenCalled();
  });

  it("two hubs looking at the same moment send it once", async () => {
    const w = world();
    const row = { ...w.o, monitor: w.m };
    w.prisma.monitorOutage.findMany.mockResolvedValue([row] as never);
    await Promise.all([w.svc.escalate(at(10)), w.svc.escalate(at(10))]);
    expect(w.fire).toHaveBeenCalledTimes(1);
  });

  it("a channel that could not take it is tried again a minute later, the others are not told twice", async () => {
    const w = world();
    w.fire.mockResolvedValueOnce(["boss"]);
    await w.svc.escalate(at(40)); // both are due
    expect(w.o).toMatchObject({ told: ["lead"], nextAt: at(41) });
    await w.svc.escalate(at(41));
    expect(w.to()).toEqual([["lead", "boss"], ["boss"]]);
  });

  it("waits for the end of maintenance, and says nothing for a paused or recovered monitor", async () => {
    const w = world();
    w.ofMonitor.mockResolvedValueOnce({ until: at(90), title: "Upgrade" });
    await w.svc.escalate(at(10));
    expect([w.to(), w.o.nextAt]).toEqual([[], at(11)]); // maintenance can be ended early: it is not waited out blindly
    await w.svc.escalate(at(90));
    expect(w.to()).toEqual([["lead", "boss"]]);
    for (const state of [{ enabled: false }, { status: "UP" }]) {
      const x = world({}, state);
      await x.svc.escalate(at(10));
      expect(x.fire).not.toHaveBeenCalled();
    }
  });

  it("a hub that stops while it tells somebody does not lose the step: the next look tells them", async () => {
    const w = world();
    w.fire.mockImplementationOnce(() => new Promise(() => undefined)); // never comes back
    void w.svc.escalate(at(10));
    await new Promise((r) => setImmediate(r));
    expect(w.o).toMatchObject({ told: ["~lead"], nextAt: at(15) });
    await w.svc.escalate(at(15));
    expect(w.to()).toEqual([["lead"], ["lead"]]);
    expect(w.o.told).toEqual(["lead"]);
  });

  it("who was told is kept when the outage is taken or its steps are changed while the alert is on the way", async () => {
    const w = world();
    w.fire.mockImplementationOnce(async () => {
      Object.assign(w.o, { nextAt: at(10) }); // the steps were saved
      return ["boss"];
    });
    await w.svc.escalate(at(40));
    expect(w.o).toMatchObject({ told: ["lead"], nextAt: at(10) });
    await w.svc.escalate(at(41));
    expect(w.to()).toEqual([["lead", "boss"], ["boss"]]);
  });

  it("only what is down can be taken", async () => {
    const w = world({}, { status: "UP" });
    await expect(w.svc.acknowledge("u1", w.m as never)).rejects.toThrow(ConflictException);
  });

  it("the time to take an outage that waited for maintenance begins when it is told", async () => {
    const w = world({ announcedAt: null, nextAt: null });
    await w.svc.announced("m1", at(100));
    expect(w.o).toMatchObject({ announcedAt: at(100), nextAt: at(110) });
  });
});

describe("the look after maintenance", () => {
  it("checks the monitors whose alert waited and that nothing holds back any more; job monitors look after themselves", async () => {
    const held = [{ id: "a", type: "HTTP" }, { id: "b", type: "HTTP" }, { id: "job", type: "METRIC", metric: "HEARTBEAT" }];
    const prisma = { monitor: { findMany: jest.fn().mockResolvedValue(held) } };
    const runCheck = jest.fn().mockRejectedValueOnce(new Error("probe broke")).mockResolvedValue(null);
    const silences = jest.fn().mockResolvedValue(new Map([["b", { until: at(1), title: "x" }]]));
    const s = new AlertingSchedulerService(prisma as never, {} as never, { silences } as never, { runCheck } as never);
    expect(await s.afterMaintenance()).toBe(1);
    expect(runCheck.mock.calls).toEqual([["a"]]);
    expect(prisma.monitor.findMany.mock.calls[0][0].where).toMatchObject({ status: { not: "PENDING" }, recoverCount: 0 }); // their retries keep their pace
  });
});
