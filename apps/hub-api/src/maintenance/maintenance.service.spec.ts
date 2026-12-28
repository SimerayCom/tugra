import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { CreateWindowSchema } from "./dto";
import { MaintenanceService } from "./maintenance.service";

const now = new Date("2026-12-28T10:00:00Z");
const h = (n: number) => new Date(now.getTime() + n * 3_600_000);
const win = (over: Record<string, unknown> = {}) => ({ id: "w1", teamId: "t1", title: "Upgrade", everything: false, monitorIds: [], serverIds: [], startsAt: h(-1), endsAt: h(1), weekdays: [], startTime: null, durationMin: null, timezone: null, createdBy: "u1", createdAt: now, ...over });
const member = (over: Record<string, unknown> = {}) => ({ role: "OWNER", teamRoleId: null, restrictedAccess: false, accessedProjects: [], accessedResources: [], teamRole: null, ...over });

function make(o: { windows?: unknown[]; notices?: unknown[]; member?: unknown; prisma?: object } = {}) {
  const prisma = {
    maintenanceWindow: {
      findMany: jest.fn().mockResolvedValue(o.windows ?? []),
      findUnique: jest.fn().mockResolvedValue(win()),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(async ({ data }: { data: object }) => ({ ...win(), endsAt: null, ...data })),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    statusPageMonitor: { findMany: jest.fn().mockResolvedValue(o.notices ?? []) },
    application: { findMany: jest.fn().mockResolvedValue([{ id: "app1", serverId: "s1" }]) },
    monitor: { count: jest.fn().mockResolvedValue(0) },
    server: { count: jest.fn().mockResolvedValue(0) },
    ...o.prisma,
  };
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined), membershipAccess: jest.fn().mockResolvedValue(o.member === undefined ? member() : o.member) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  return { prisma, access, audit, svc: new MaintenanceService(prisma as never, access as never, audit as never) };
}

describe("whose alerts wait", () => {
  const monitors = [
    { id: "m1", teamId: "t1", serverId: null, appId: null },
    { id: "disk", teamId: "t1", serverId: "s1", appId: null },
    { id: "web", teamId: "t1", serverId: null, appId: "app1" },
    { id: "other", teamId: "t2", serverId: "s1", appId: null },
  ];
  const quiet = async (windows: unknown[], notices: unknown[] = []) => [...(await make({ windows, notices }).svc.ofMonitors(monitors, now)).keys()].sort();

  it("the chosen monitors; those of a chosen server and of the apps on it; or all of the team, never another team's", async () => {
    expect(await quiet([win({ monitorIds: ["m1"] })])).toEqual(["m1"]);
    expect(await quiet([win({ serverIds: ["s1"] })])).toEqual(["disk", "web"]);
    expect(await quiet([win({ everything: true })])).toEqual(["disk", "m1", "web"]);
    expect(await quiet([])).toEqual([]);
  });

  it("the longest one counts, a notice on a status page among them, but only of the monitor's own team", async () => {
    const notice = (teamId: string) => ({ monitorId: "m1", page: { teamId, maintenance: [{ title: "Notice", endsAt: h(5) }] } });
    const { svc } = make({ windows: [win({ monitorIds: ["m1"] })], notices: [notice("t1")] });
    expect(await svc.ofMonitor(monitors[0], now)).toEqual({ until: h(5), title: "Notice" });
    expect(await quiet([], [notice("t9")])).toEqual([]);
  });

  it("a weekly window outside its hours holds nothing back", async () => {
    const weekly = (startTime: string) => win({ everything: true, startsAt: h(-1000), endsAt: null, weekdays: [1], startTime, durationMin: 60, timezone: "UTC" }); // now is Monday 10:00
    expect(await quiet([weekly("09:30")])).toHaveLength(3);
    expect(await quiet([weekly("11:00")])).toEqual([]);
  });

  it("when it cannot be read, alerts go out", async () => {
    const { svc } = make({ prisma: { maintenanceWindow: { findMany: jest.fn().mockRejectedValue(new Error("down")) } } });
    expect(await svc.ofMonitor(monitors[0], now)).toBeNull();
    expect(await svc.ofServer({ id: "s1", teamId: "t1" }, now)).toBeNull();
  });

  it("a server's own offline alert waits when the server or everything is chosen", async () => {
    expect(await make({ windows: [win({ serverIds: ["s1"] })] }).svc.ofServer({ id: "s1", teamId: "t1" }, now)).toEqual({ until: h(1), title: "Upgrade" });
    expect(await make({ windows: [win({ monitorIds: ["m1"] })] }).svc.ofServer({ id: "s1", teamId: "t1" }, now)).toBeNull();
  });
});

describe("planning maintenance", () => {
  const once = (over: object = {}) => ({ repeat: "once" as const, teamId: "t1", title: "Upgrade", everything: false, monitorIds: ["m1"], serverIds: [], startsAt: new Date(Date.now() + 1000).toISOString(), endsAt: new Date(Date.now() + 60_000).toISOString(), ...over });

  it("asks what is held back, and refuses a length that would hide real outages", () => {
    const ok = (v: object) => CreateWindowSchema.safeParse(v).success;
    expect(ok(once())).toBe(true);
    expect(ok(once({ monitorIds: [] }))).toBe(false);
    expect(ok(once({ monitorIds: [], everything: true }))).toBe(true);
    expect(ok(once({ endsAt: new Date(Date.now()).toISOString() }))).toBe(false);
    expect(ok(once({ endsAt: new Date(Date.now() + 40 * 86_400_000).toISOString() }))).toBe(false);
    const weekly = { repeat: "weekly", teamId: "t1", title: "x", everything: true, weekdays: [1], startTime: "02:00", durationMin: 60, timezone: "Europe/Istanbul" };
    expect(ok(weekly)).toBe(true);
    for (const bad of [{ weekdays: [] }, { weekdays: [8] }, { startTime: "24:00" }, { durationMin: 0 }, { timezone: "Mars/Base" }]) expect(ok({ ...weekly, ...bad })).toBe(false);
  });

  it("refuses monitors and servers of another team", async () => {
    const w = make();
    await expect(w.svc.create("u1", once())).rejects.toThrow(/does not belong to this team/);
    await expect(w.svc.create("u1", once({ monitorIds: [], serverIds: ["s9"] }))).rejects.toThrow(/does not belong to this team/);
    expect(w.prisma.monitor.count).toHaveBeenCalledWith({ where: { id: { in: ["m1"] }, teamId: "t1" } });
    expect(w.prisma.maintenanceWindow.create).not.toHaveBeenCalled();
  });

  it("is written down with who did it", async () => {
    const w = make({ prisma: { monitor: { count: jest.fn().mockResolvedValue(1) } } });
    expect(await w.svc.create("u1", once())).toMatchObject({ repeat: "once", state: "scheduled" });
    expect(w.audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "u1", action: "maintenance.create", target: "t1" }));
    await w.svc.remove("u1", "w1");
    expect(w.prisma.maintenanceWindow.deleteMany).toHaveBeenCalledWith({ where: { id: "w1", teamId: "t1" } });
  });

  it("a weekly window planned during its own hours is on at once", async () => {
    jest.useFakeTimers({ now, doNotFake: ["nextTick", "setImmediate"] });
    try {
      const { svc } = make();
      const weekly = { repeat: "weekly" as const, teamId: "t1", title: "x", everything: true, monitorIds: [], serverIds: [], weekdays: [1], durationMin: 60, timezone: "UTC" }; // now is Monday 10:00
      expect((await svc.create("u1", { ...weekly, startTime: "09:30" })).state).toBe("active");
      expect((await svc.create("u1", { ...weekly, startTime: "08:30" })).state).toBe("scheduled");
    } finally {
      jest.useRealTimers();
    }
  });

  it("a member of some projects neither sees nor plans it; a stranger learns nothing", async () => {
    const some = make({ member: member({ role: "VIEWER", restrictedAccess: true, accessedProjects: ["p1"] }) });
    await expect(some.svc.list("u1", "t1")).rejects.toThrow(ForbiddenException);
    await expect(some.svc.create("u1", once())).rejects.toThrow(ForbiddenException);
    await expect(some.svc.remove("u1", "w1")).rejects.toThrow(ForbiddenException);
    const stranger = make({ member: null });
    await expect(stranger.svc.list("u1", "t1")).rejects.toThrow(NotFoundException);
    await expect(stranger.svc.remove("u1", "w1")).rejects.toThrow(NotFoundException);
  });
});
