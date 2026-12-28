import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { MonitorType, Role } from "@prisma/client";
import type { AlertingService } from "./alerting/alerting.service";
import type { MonitorPointsService } from "./points/points.service";
import { MonitorsService, appMonitorTarget } from "./monitors.service";
import { appAnswered, parseStatusRanges } from "./checkers";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import type { ConfigService } from "@nestjs/config";
import type { JobPingService } from "./job-ping.service";
import { MonitorRunnerService } from "./runner.service";
import { MonitorSchedulerService } from "./scheduler.service";

const audit = { log: jest.fn() } as unknown as AuditService;

// OWNER/ADMIN hold every granular permission; VIEWER holds none.
const ALL_PERMS = new Set<string>([
  "apps:deploy", "apps:config", "databases", "backups", "servers:manage",
  "servers:ops", "terminal", "bulk", "monitors", "projects", "integrations", "variables",
]);

const alerting = { views: jest.fn(async () => new Map()), silences: jest.fn(async () => new Map()), setSteps: jest.fn(), acknowledge: jest.fn(), release: jest.fn() };
const points = { assertPossible: jest.fn(async (..._args: unknown[]) => undefined), chosen: jest.fn(async (): Promise<string[]> => []), set: jest.fn(), views: jest.fn(async () => new Map()) };

/** A member who reaches everything in the team. */
const FULL = { role: Role.OWNER, teamRoleId: null as string | null, teamRole: null as { portal: boolean } | null, restrictedAccess: false, accessedProjects: [] as string[], accessedResources: [] as string[] };

function make(prisma: Partial<PrismaService>, access: Partial<TeamAccessService>, scheduler: Partial<MonitorSchedulerService>) {
  return new MonitorsService(
    { monitorEscalation: { findMany: jest.fn().mockResolvedValue([]) }, monitorChannel: { findMany: jest.fn().mockResolvedValue([]) }, ...prisma } as unknown as PrismaService,
    { teamRole: jest.fn().mockResolvedValue(Role.OWNER), requireResourceAccess: jest.fn().mockResolvedValue(undefined), membershipAccess: jest.fn().mockResolvedValue(FULL), ...access } as TeamAccessService,
    audit,
    {} as MonitorRunnerService,
    scheduler as MonitorSchedulerService,
    { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace(/^enc:/, "") } as unknown as CryptoService,
    { mint: () => ({ token: "tok", tokenHash: "hash", tokenEnc: "enc:tok" }) } as unknown as JobPingService,
    { get: () => "https://hub.example.com/" } as unknown as ConfigService,
    alerting as unknown as AlertingService,
    points as unknown as MonitorPointsService,
  );
}

const monitor = {
  id: "m1",
  teamId: "t1",
  name: "site",
  type: "HTTP",
  target: "https://x.com",
  serverId: null,
  metric: null,
  thresholdPct: null,
  intervalSec: 30,
  retries: 1,
  recoveryChecks: 2,
  timeoutMs: 10000,
  resendEvery: 0,
  status: "PENDING",
  enabled: true,
  auto: false,
  appId: null,
  createdAt: new Date(),
};

describe("MonitorsService.list scoping", () => {
  it("hides monitors for apps outside a restricted member's granted projects (standalone hidden too)", async () => {
    const rows = [
      { ...monitor, id: "m-ok", appId: "a-ok", channels: [] },
      { ...monitor, id: "m-hidden", appId: "a-hidden" },
      { ...monitor, id: "m-standalone", appId: null }, // no app → not in any granted project
    ];
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue(rows) },
      application: { findMany: jest.fn().mockResolvedValue([
        { id: "a-ok", environmentId: "e-ok" },
        { id: "a-hidden", environmentId: "e-secret" },
      ]) },
      environment: { findMany: jest.fn().mockResolvedValue([
        { id: "e-ok", name: "production", project: { id: "p-ok", name: "Ok" } },
        { id: "e-secret", name: "production", project: { id: "p-secret", name: "Secret" } },
      ]) },
    } as unknown as PrismaService;
    const access = {
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: Role.VIEWER, restrictedAccess: true, accessedProjects: ["p-ok"], accessedResources: [] }]])),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set<string>()]])),
    } as unknown as TeamAccessService;
    const out = await make(prisma, access, {}).list("u1");
    expect(out.map((m) => m.id)).toEqual(["m-ok"]);
  });

  it("shows every monitor to an unrestricted member (owner bypass, no project lookup needed)", async () => {
    const rows = [{ ...monitor, id: "m1", appId: null, channels: [{ channelId: "c1" }] }, { ...monitor, id: "m2", appId: "a1", channels: [] }];
    const appFindMany = jest.fn().mockResolvedValue([{ id: "a1", environmentId: "e1" }]);
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue(rows) },
      application: { findMany: appFindMany },
      environment: { findMany: jest.fn().mockResolvedValue([{ id: "e1", name: "production", project: { id: "p1", name: "P" } }]) },
    } as unknown as PrismaService;
    const access = {
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: Role.OWNER, restrictedAccess: false, accessedProjects: [], accessedResources: [] }]])),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
    } as unknown as TeamAccessService;
    const out = await make(prisma, access, {}).list("u1");
    expect(out.map((m) => [m.id, m.channelIds])).toEqual([["m1", ["c1"]], ["m2", []]]); // who is told is part of the list: a form that saves it back must not empty it
  });
});

describe("MonitorsService.update: the warning level", () => {
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) };
  const disk = (over: object = {}) => ({ ...monitor, type: "METRIC", metric: "DISK", serverId: "s1", thresholdPct: 90, warnPct: 80, warnedAt: new Date(), jobPing: null, ...over });
  const change = async (row: object, dto: object) => {
    const update = jest.fn().mockImplementation(async ({ data }) => ({ ...row, ...data }));
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(row), update },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([{ id: "c1", teamId: "t1" }]), count: jest.fn().mockResolvedValue(1) },
      monitorChannel: { deleteMany: jest.fn(), createMany: jest.fn() },
    } as unknown as PrismaService;
    await make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", dto);
    return update.mock.calls[0][0].data;
  };
  it("must be below the limit, and only a percent metric has one", async () => {
    await expect(change(disk(), { warnPct: 90 })).rejects.toThrow(/below the critical level/);
    await expect(change(disk(), { warnPct: 85, thresholdPct: 85 })).rejects.toThrow(/below the critical level/);
    await expect(change(disk({ metric: "LOAD5", thresholdPct: null, warnPct: null }), { warnPct: 50 })).rejects.toThrow(/warning level/);
  });
  it("starts over when it changes, and stays as it was when it does not", async () => {
    expect(await change(disk(), { warnPct: 70 })).toMatchObject({ warnPct: 70, warnedAt: null });
    expect(await change(disk(), { warnPct: null })).toMatchObject({ warnPct: null, warnedAt: null });
    expect(await change(disk(), { name: "x" })).not.toHaveProperty("warnedAt");
  });
  it("goes when someone who does not know of it moves the limit below it", async () => {
    expect(await change(disk(), { thresholdPct: 75 })).toMatchObject({ thresholdPct: 75, warnPct: null });
  });
});

describe("MonitorsService.update", () => {
  it("forbids a non-writer", async () => {
    const prisma = { monitor: { findUnique: jest.fn().mockResolvedValue(monitor) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    await expect(make(prisma, access, {}).update("u1", "m1", { intervalSec: 60 })).rejects.toThrow(/nope/);
  });

  it("changes the limit that fits the metric and refuses the other one", async () => {
    const metricMon = { ...monitor, type: MonitorType.METRIC, metric: "LOAD5", thresholdPct: null, thresholdValue: 4 };
    const update = jest.fn().mockResolvedValue({ ...metricMon, thresholdValue: 6 });
    const prisma = { monitor: { findUnique: jest.fn().mockResolvedValue(metricMon), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    const svc = make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() });
    await svc.update("u1", "m1", { thresholdValue: 6 });
    expect(update.mock.calls[0][0].data).toMatchObject({ thresholdValue: 6 });
    await expect(svc.update("u1", "m1", { thresholdPct: 50 })).rejects.toBeInstanceOf(BadRequestException);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("stores recoveryChecks on update and returns it in the view", async () => {
    const update = jest.fn().mockResolvedValue({ ...monitor, recoveryChecks: 5 });
    const prisma = { monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    const view = await make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", { recoveryChecks: 5 });
    expect(update.mock.calls[0][0].data).toMatchObject({ recoveryChecks: 5 });
    expect(view.recoveryChecks).toBe(5);
  });

  it("re-schedules when the interval changes", async () => {
    const schedule = jest.fn();
    const unschedule = jest.fn();
    const prisma = {
      monitor: {
        findUnique: jest.fn().mockResolvedValue(monitor),
        update: jest.fn().mockResolvedValue({ ...monitor, intervalSec: 60 }),
      },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    await make(prisma, access, { schedule, unschedule }).update("u1", "m1", { intervalSec: 60 });
    expect(unschedule).toHaveBeenCalledWith("m1");
    expect(schedule).toHaveBeenCalledWith("m1", 60);
  });

  it("re-links channels when channelIds is provided", async () => {
    const deleteMany = jest.fn().mockResolvedValue({});
    const createMany = jest.fn().mockResolvedValue({});
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update: jest.fn().mockResolvedValue(monitor) },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([{ id: "c1" }, { id: "c2" }]) },
      monitorChannel: { deleteMany, createMany },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    await make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", { channelIds: ["c1", "c2"] });
    expect(deleteMany).toHaveBeenCalledWith({ where: { monitorId: "m1" } });
    expect(createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [{ monitorId: "m1", channelId: "c1" }, { monitorId: "m1", channelId: "c2" }] }));
  });

  it("rejects channelIds that belong to another team (no cross-team spam)", async () => {
    const createMany = jest.fn();
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update: jest.fn() },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([]) }, // c9 is not owned by team t1
      monitorChannel: { deleteMany: jest.fn(), createMany },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await expect(
      make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", { channelIds: ["c9"] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("MonitorsService.create authz (cross-team targets)", () => {
  it("rejects a serverId that belongs to another team and creates nothing", async () => {
    const create = jest.fn();
    const prisma = {
      server: { findFirst: jest.fn().mockResolvedValue(null) }, // s9 is not in team t1
      monitor: { create },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await expect(
      make(prisma, access, { schedule: jest.fn() }).create("u1", {
        teamId: "t1", name: "x", type: "METRIC", metric: "CPU", thresholdPct: 90, serverId: "s9",
      } as unknown as Parameters<MonitorsService["create"]>[1]),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a channelId that belongs to another team and creates nothing", async () => {
    const create = jest.fn();
    const prisma = {
      notificationChannel: { findMany: jest.fn().mockResolvedValue([]) }, // c9 not owned by t1
      monitor: { create },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await expect(
      make(prisma, access, { schedule: jest.fn() }).create("u1", {
        teamId: "t1", name: "x", type: "HTTP", target: "https://x.com", channelIds: ["c9"],
      } as unknown as Parameters<MonitorsService["create"]>[1]),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("MonitorsService.create — an enabled monitor exists only with its job (K07)", () => {
  it("a job that cannot be scheduled removes the new row again and surfaces the error; nothing is audited as created", async () => {
    const row = { id: "mNew", teamId: "t1", name: "x", type: "HTTP", target: "https://x.com", enabled: true, intervalSec: 60 };
    const del = jest.fn().mockResolvedValue(row);
    const prisma = { monitor: { create: jest.fn().mockResolvedValue(row), delete: del } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    (audit.log as jest.Mock).mockClear();
    await expect(
      make(prisma, access, { schedule: jest.fn().mockRejectedValue(new Error("redis down")) }).create("u1", {
        teamId: "t1", name: "x", type: "HTTP", target: "https://x.com",
      } as unknown as Parameters<MonitorsService["create"]>[1]),
    ).rejects.toThrow("redis down");
    expect(del).toHaveBeenCalledWith({ where: { id: "mNew" } });
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "monitor.create" }));
  });
});

describe("MonitorsService.setChannelsBulk (fleet alert)", () => {
  it("applies same-team channels to writable monitors, skipping the rest", async () => {
    const $transaction = jest.fn().mockResolvedValue([]);
    const prisma = {
      monitor: {
        // m1=t1 (OWNER, has a t1 channel) · m2=t2 (VIEWER, skip) · m3=t3 (OWNER, but no t3 channel)
        findMany: jest.fn().mockResolvedValue([
          { id: "m1", teamId: "t1" },
          { id: "m2", teamId: "t2" },
          { id: "m3", teamId: "t3" },
        ]),
      },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([{ id: "c1", teamId: "t1" }]) },
      monitorChannel: { deleteMany: jest.fn().mockReturnValue({}), createMany: jest.fn().mockReturnValue({}) },
      $transaction,
    } as unknown as PrismaService;
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([
        ["t1", new Set(ALL_PERMS)],
        ["t2", new Set<string>()],
        ["t3", new Set(ALL_PERMS)],
      ])),
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", FULL], ["t2", FULL], ["t3", FULL]])),
    } as unknown as TeamAccessService;

    const res = await make(prisma, access, {}).setChannelsBulk("u1", ["m1", "m2", "m3"], ["c1"]);

    expect(res.applied).toEqual(["m1"]);
    expect(res.skipped.sort()).toEqual(["m2", "m3"]);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "monitor.channels.bulk" }));
  });

  it("applies nothing when no monitor is writable", async () => {
    const $transaction = jest.fn().mockResolvedValue([]);
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue([{ id: "m2", teamId: "t2" }]) },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([{ id: "c2", teamId: "t2" }]) },
      monitorChannel: { deleteMany: jest.fn(), createMany: jest.fn() },
      $transaction,
    } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t2", new Set<string>()]])), accessByTeam: jest.fn().mockResolvedValue(new Map([["t2", FULL]])) } as unknown as TeamAccessService;
    const res = await make(prisma, access, {}).setChannelsBulk("u1", ["m2"], ["c2"]);
    expect(res.applied).toEqual([]);
    expect(res.skipped).toEqual(["m2"]);
    expect($transaction).not.toHaveBeenCalled();
  });
});

describe("MonitorsService writes stay inside a member's own scope", () => {
  const appMonitor = { ...monitor, appId: "a1" };
  const scoped = { ...FULL, role: Role.VIEWER, teamRoleId: "r1", teamRole: { portal: true }, restrictedAccess: true, accessedProjects: ["p-mine"] };
  const setup = (over: Partial<TeamAccessService> = {}) => {
    const monitorDb = {
      findUnique: jest.fn().mockResolvedValue(appMonitor),
      findMany: jest.fn().mockResolvedValue([{ id: "m1", teamId: "t1", appId: "a1" }, { id: "m2", teamId: "t1", appId: "a2" }, { id: "m3", teamId: "t1", appId: null }]),
      update: jest.fn().mockResolvedValue(appMonitor),
      delete: jest.fn().mockResolvedValue(appMonitor),
    };
    const prisma = {
      monitor: monitorDb,
      application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", environmentId: "e1" }, { id: "a2", environmentId: "e2" }]) },
      environment: { findMany: jest.fn().mockResolvedValue([
        { id: "e1", name: "prod", project: { id: "p-other", name: "Other" } },
        { id: "e2", name: "prod", project: { id: "p-mine", name: "Mine" } },
      ]) },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([{ id: "c1", teamId: "t1" }]) },
      monitorChannel: { deleteMany: jest.fn().mockReturnValue({}), createMany: jest.fn().mockReturnValue({}) },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const access = {
      requirePermission: jest.fn().mockResolvedValue(undefined),
      requireResourceAccess: jest.fn().mockRejectedValue(new ForbiddenException("no access to this resource")),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])),
      accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", scoped]])),
      ...over,
    } as unknown as TeamAccessService;
    const unschedule = jest.fn();
    return { svc: make(prisma as unknown as PrismaService, access, { schedule: jest.fn(), unschedule }), db: monitorDb, unschedule };
  };

  it("a monitor out of reach is neither changed nor deleted", async () => {
    const { svc, db, unschedule } = setup();
    await expect(svc.update("u1", "m1", { enabled: false })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.remove("u1", "m1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(unschedule).not.toHaveBeenCalled();
  });

  it("the channels of many monitors change only for those in reach", async () => {
    const { svc } = setup();
    expect(await svc.setChannelsBulk("u1", ["m1", "m2", "m3"], ["c1"])).toEqual({ applied: ["m2"], skipped: ["m1", "m3"] });
  });

  it("a deleted monitor is in the audit log", async () => {
    const { svc, db } = setup({ requireResourceAccess: jest.fn().mockResolvedValue(undefined) });
    await svc.remove("u1", "m1");
    expect(db.delete).toHaveBeenCalledWith({ where: { id: "m1" } });
    expect(audit.log).toHaveBeenCalledWith({ actor: "u1", action: "monitor.delete", target: "m1" });
  });
});

describe("MonitorsService.createForApp / removeForApp", () => {
  const app = { id: "app1", name: "web", teamId: "t1", domain: "x.com", https: true, isPreview: false };

  it("creates an HTTP auto monitor for a domained app and schedules it", async () => {
    const create = jest.fn().mockResolvedValue({ ...monitor, id: "auto1", auto: true, appId: "app1", intervalSec: 30 });
    const schedule = jest.fn();
    const prisma = { monitor: { create } } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { schedule }).createForApp(app);
    const data = create.mock.calls[0][0].data;
    expect(data).toMatchObject({ type: "HTTP", target: "https://x.com", teamId: "t1", appId: "app1", auto: true });
    expect(schedule).toHaveBeenCalledWith("auto1", 30);
  });

  it("is a no-op when the app has no domain or is a preview", async () => {
    const create = jest.fn();
    const prisma = { monitor: { create } } as unknown as PrismaService;
    const svc = make(prisma, {} as TeamAccessService, { schedule: jest.fn() });
    await svc.createForApp({ ...app, domain: null });
    await svc.createForApp({ ...app, isPreview: true });
    expect(create).not.toHaveBeenCalled();
  });

  it("removeForApp unschedules and deletes the app's auto monitors", async () => {
    const unschedule = jest.fn();
    const deleteMany = jest.fn().mockResolvedValue({});
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto1" }]), deleteMany },
    } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { unschedule }).removeForApp("app1");
    expect(unschedule).toHaveBeenCalledWith("auto1");
    expect(deleteMany).toHaveBeenCalledWith({ where: { appId: "app1", auto: true } });
  });
});

describe("MonitorsService.repointForApp (a moved app's own monitors follow it to the new server's address)", () => {
  const mons = [
    { id: "m1", type: "HTTP", target: "http://1.2.3.4:8080/health" },
    { id: "m2", type: "TCP", target: "1.2.3.4:5432" },
    { id: "m3", type: "HTTP", target: "https://web.example.com/" },
  ];
  it("rewrites only the targets that name the old address, only for the app's own non-auto monitors, and reports how many", async () => {
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn().mockResolvedValue(mons);
    const prisma = { monitor: { findMany, update } } as unknown as PrismaService;
    const n = await make(prisma, {} as TeamAccessService, {}).repointForApp("app1", ["1.2.3.4"], "5.6.7.8");
    expect(n).toBe(2);
    expect(findMany).toHaveBeenCalledWith({ where: { appId: "app1", auto: false }, select: { id: true, type: true, target: true } });
    expect(update).toHaveBeenCalledWith({ where: { id: "m1" }, data: { target: "http://5.6.7.8:8080/health" } });
    expect(update).toHaveBeenCalledWith({ where: { id: "m2" }, data: { target: "5.6.7.8:5432" } });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("no new address or no old address: nothing is read or written", async () => {
    const findMany = jest.fn();
    const prisma = { monitor: { findMany, update: jest.fn() } } as unknown as PrismaService;
    const svc = make(prisma, {} as TeamAccessService, {});
    expect(await svc.repointForApp("app1", [], "5.6.7.8")).toBe(0);
    expect(await svc.repointForApp("app1", ["1.2.3.4"], "")).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("MonitorsService.createForServer / removeForServer", () => {
  const server = { id: "s1", name: "web-1", teamId: "t1" };

  it("creates an auto DISK metric monitor (90%) for a server and schedules it", async () => {
    const create = jest.fn().mockResolvedValue({ ...monitor, id: "auto-s1", auto: true, serverId: "s1", intervalSec: 30 });
    const findFirst = jest.fn().mockResolvedValue(null);
    const schedule = jest.fn();
    const prisma = { monitor: { findFirst, create } } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { schedule }).createForServer(server);
    const data = create.mock.calls[0][0].data;
    expect(data).toMatchObject({ type: "METRIC", metric: "DISK", thresholdPct: 90, warnPct: 80, serverId: "s1", teamId: "t1", auto: true });
    expect(schedule).toHaveBeenCalledWith("auto-s1", 30);
  });

  it("is idempotent — skips when an auto disk monitor already exists", async () => {
    const create = jest.fn();
    const findFirst = jest.fn().mockResolvedValue({ id: "auto-s1" });
    const prisma = { monitor: { findFirst, create } } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { schedule: jest.fn() }).createForServer(server);
    expect(create).not.toHaveBeenCalled();
  });

  it("reconcileServerDiskMonitors backfills only servers that lack an auto disk monitor", async () => {
    const serverFindMany = jest.fn().mockResolvedValue([
      { id: "s1", name: "web-1", teamId: "t1" },
      { id: "s2", name: "This machine", teamId: "t1" }, // the turnkey local server, missing a monitor
    ]);
    const monitorFindMany = jest.fn().mockResolvedValue([{ serverId: "s1" }]); // s1 already covered
    const findFirst = jest.fn().mockResolvedValue(null);
    const create = jest.fn().mockResolvedValue({ ...monitor, id: "auto-s2", auto: true, serverId: "s2", metric: "DISK", intervalSec: 30 });
    const schedule = jest.fn();
    const prisma = { server: { findMany: serverFindMany }, monitor: { findMany: monitorFindMany, findFirst, create } } as unknown as PrismaService;
    const created = await make(prisma, {} as TeamAccessService, { schedule }).reconcileServerDiskMonitors();
    expect(created).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toMatchObject({ serverId: "s2", metric: "DISK", auto: true });
    expect(schedule).toHaveBeenCalledWith("auto-s2", 30);
  });

  it("removeForServer unschedules and deletes EVERY monitor scoped to the server (auto + user)", async () => {
    const unschedule = jest.fn();
    const deleteMany = jest.fn().mockResolvedValue({});
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto-s1" }, { id: "user-m2" }]), deleteMany },
    } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { unschedule }).removeForServer("s1");
    expect(unschedule).toHaveBeenCalledWith("auto-s1");
    expect(unschedule).toHaveBeenCalledWith("user-m2");
    expect(deleteMany).toHaveBeenCalledWith({ where: { serverId: "s1" } });
  });
});

describe("MonitorsService.create — recovery", () => {
  it("defaults recoveryChecks to 2 and honours an explicit value", async () => {
    const create = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...data, id: "new", teamId: "t1" }));
    const prisma = {
      monitor: { create }, monitorChannel: { createMany: jest.fn() }, server: { findFirst: jest.fn() }, notificationChannel: { findMany: jest.fn() },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn() } as unknown as TeamAccessService;
    const svc = make(prisma, access, { schedule: jest.fn() } as Partial<MonitorSchedulerService>);
    await svc.create("u1", { name: "a", type: "HTTP", target: "https://example.com", teamId: "t1" });
    expect(create.mock.calls[0][0].data.recoveryChecks).toBe(2);
    await svc.create("u1", { name: "b", type: "HTTP", target: "https://example.com", teamId: "t1", recoveryChecks: 4 });
    expect(create.mock.calls[1][0].data.recoveryChecks).toBe(4);
  });
});

describe("MonitorsService.create — request options", () => {
  it("stores headers, basic auth and body only as one encrypted blob, and never returns them", async () => {
    const create = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...data, id: "new", teamId: "t1" }));
    const prisma = {
      monitor: { create },
      monitorChannel: { createMany: jest.fn() },
      server: { findFirst: jest.fn() },
      notificationChannel: { findMany: jest.fn() },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn() } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn() } as Partial<MonitorSchedulerService>;
    const view = await make(prisma, access, scheduler).create("u1", {
      name: "api", type: "HTTP", target: "https://example.com", teamId: "t1",
      headers: { Authorization: "Bearer s3cr3t" }, basicAuth: { user: "u", pass: "p" }, body: "{}", acceptedStatus: ["200-299", "401"], upsideDown: true,
    });
    const data = create.mock.calls[0][0].data;
    expect(String(data.httpOptionsEnc)).toMatch(/^enc:/);
    expect(JSON.stringify(data)).not.toContain('"headers"'); // not stored as a plain column
    expect(data.acceptedStatus).toEqual(["200-299", "401"]);
    expect(data.upsideDown).toBe(true);
    expect(JSON.stringify(view)).not.toContain("s3cr3t");
    expect(view.hasRequestOptions).toBe(true);
  });

  it("leaves httpOptionsEnc untouched on an update that sends no request options", async () => {
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...data }));
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update },
      notificationChannel: { findMany: jest.fn() },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn(), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    await make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", { upsideDown: true });
    expect(update.mock.calls[0][0].data.httpOptionsEnc).toBeUndefined();
  });

  it("merges a partial request-option update over the stored blob instead of wiping the rest", async () => {
    const stored = `enc:${JSON.stringify({ headers: { "X-Api-Key": "k" }, basicAuth: { user: "u", pass: "p" }, body: "old" })}`;
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...data }));
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue({ ...monitor, httpOptionsEnc: stored }), update },
      notificationChannel: { findMany: jest.fn() },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn(), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    await make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", { body: "new" });
    const blob = JSON.parse(String(update.mock.calls[0][0].data.httpOptionsEnc).replace(/^enc:/, ""));
    expect(blob).toEqual({ headers: { "X-Api-Key": "k" }, basicAuth: { user: "u", pass: "p" }, body: "new" });
  });

  it("request options that were cleared again are none", async () => {
    const stored = `enc:${JSON.stringify({ headers: { "X-Api-Key": "k" } })}`;
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...data }));
    const prisma = { monitor: { findUnique: jest.fn().mockResolvedValue({ ...monitor, httpOptionsEnc: stored }), update } } as unknown as PrismaService;
    await make(prisma, { requirePermission: jest.fn() } as unknown as TeamAccessService, {}).update("u1", "m1", { headers: {} });
    expect(update.mock.calls[0][0].data.httpOptionsEnc).toBeNull();
  });

  describe("servers it is also checked from", () => {
    const world = () => {
      const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) }));
      const prisma = { monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update } } as unknown as PrismaService;
      return { update, svc: make(prisma, { requirePermission: jest.fn() } as unknown as TeamAccessService, {}) };
    };
    beforeEach(() => {
      points.assertPossible.mockClear();
      points.set.mockClear();
    });

    it("are asked about before anything is written", async () => {
      const w = world();
      points.assertPossible.mockRejectedValueOnce(new ForbiddenException("server does not belong to this team"));
      await expect(w.svc.update("u1", "m1", { probeServerIds: ["foreign"] })).rejects.toBeInstanceOf(ForbiddenException);
      expect(points.assertPossible).toHaveBeenCalledWith("t1", expect.objectContaining({ type: "HTTP", target: "https://x.com" }), ["foreign"]);
      expect([w.update.mock.calls, points.set.mock.calls]).toEqual([[], []]);
    });

    it("are not chosen, taken off or named by somebody who is limited to some projects", async () => {
      const update = jest.fn();
      const create = jest.fn();
      const access = { requirePermission: jest.fn(), membershipAccess: jest.fn().mockResolvedValue({ ...FULL, role: Role.VIEWER, restrictedAccess: true }) } as unknown as TeamAccessService;
      const svc = make({ monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update, create } } as unknown as PrismaService, access, {});
      for (const probeServerIds of [["s1"], []]) await expect(svc.update("u1", "m1", { probeServerIds })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.create("u1", { teamId: "t1", name: "x", type: "HTTP", target: "https://x.com", probeServerIds: ["s1"] } as never)).rejects.toBeInstanceOf(ForbiddenException);
      expect([update.mock.calls, create.mock.calls, points.assertPossible.mock.calls, points.set.mock.calls]).toEqual([[], [], [], []]);
    });

    it("are asked about again when the address changes, and stay when the update does not name them", async () => {
      const w = world();
      points.chosen.mockResolvedValueOnce(["s1"]);
      await w.svc.update("u1", "m1", { target: "http://10.0.0.5/" });
      expect(points.assertPossible).toHaveBeenCalledWith("t1", expect.objectContaining({ target: "http://10.0.0.5/" }), ["s1"]);
      expect(points.set).not.toHaveBeenCalled();
      await w.svc.update("u1", "m1", { probeServerIds: [] });
      expect(points.set).toHaveBeenCalledWith("m1", []);
    });
  });

  it("does not schedule a monitor that is created paused", async () => {
    const create = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...monitor, ...data, id: "new", teamId: "t1" }));
    const prisma = {
      monitor: { create },
      monitorChannel: { createMany: jest.fn() },
      server: { findFirst: jest.fn() },
      notificationChannel: { findMany: jest.fn() },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn() } as unknown as TeamAccessService;
    const schedule = jest.fn();
    await make(prisma, access, { schedule }).create("u1", {
      name: "api", type: "HTTP", target: "https://example.com", teamId: "t1", enabled: false,
    });
    expect(create.mock.calls[0][0].data.enabled).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });
});

describe("MonitorsService portal redaction", () => {
  const row = { ...monitor, id: "m1", appId: null, target: "http://10.0.0.5:8080/health", dnsServer: "10.0.0.2" };
  it("hides the raw target and checker messages from a Client account", async () => {
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(row) },
      monitorChannel: { findMany: jest.fn().mockResolvedValue([]) },
      heartbeat: { findMany: jest.fn().mockResolvedValue([{ ts: new Date(), status: "DOWN", ms: 0, msg: "connect ECONNREFUSED 10.0.0.5:8080", cause: null, important: true }]) },
    } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue(Role.VIEWER),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map()),
      isPortalMember: jest.fn().mockResolvedValue(true),
    } as unknown as TeamAccessService;
    const svc = make(prisma, access, {});
    const view = await svc.get("u1", "m1");
    expect(view.target).toBe("");
    expect(view.dnsServer).toBeNull();
    const beats = await svc.heartbeats("u1", "m1", 10, ["*"]);
    expect(beats[0].msg).toBeNull();
  });
  it("keeps them for a regular member", async () => {
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(row) },
      monitorChannel: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue(Role.OWNER),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
      permissionsByTeam: jest.fn().mockResolvedValue(new Map()),
      isPortalMember: jest.fn().mockResolvedValue(false),
    } as unknown as TeamAccessService;
    expect((await make(prisma, access, {}).get("u1", "m1")).target).toBe(row.target);
  });
});

describe("MonitorsService.heartbeats: the text of a check", () => {
  const beat = { ts: new Date(), status: "DOWN", ms: 1200, msg: "last lines of the job", cause: "job_failed", important: true };
  function reader(perms: string[], over: Record<string, unknown> = {}) {
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue({ ...monitor, id: "m1", appId: "a1", type: "METRIC", metric: "HEARTBEAT", ...over }) },
      heartbeat: { findMany: jest.fn().mockResolvedValue([beat]) },
      application: { findUnique: jest.fn().mockResolvedValue({ environmentId: "e1" }) },
      environment: { findUnique: jest.fn().mockResolvedValue({ name: "production", project: { id: "p1", name: "Shop" } }) },
    } as unknown as PrismaService;
    const membershipPermissions = jest.fn().mockResolvedValue(new Set(perms));
    const access = {
      teamRole: jest.fn().mockResolvedValue(Role.VIEWER),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
      isPortalMember: jest.fn().mockResolvedValue(false),
      membershipPermissions,
    } as unknown as TeamAccessService;
    return { svc: make(prisma, access, {}), membershipPermissions };
  }

  it("a job's output goes to whoever sets up monitors or apps, everything else about the run to every reader", async () => {
    for (const perm of ["monitors", "apps:config"]) {
      expect((await reader([perm]).svc.heartbeats("u1", "m1", 10, ["*"]))[0].msg).toBe(beat.msg);
    }
    const [row] = await reader(["apps:deploy"]).svc.heartbeats("u1", "m1", 10, ["*"]);
    expect(row).toEqual({ ts: beat.ts.getTime(), status: "DOWN", ms: 1200, msg: null, cause: "job_failed", important: true });
  });

  it("asks for the permission at the monitor's own app, so a role limited to projects counts there", async () => {
    const { svc, membershipPermissions } = reader(["monitors"]);
    await svc.heartbeats("u1", "m1", 10, ["*"]);
    const [user, team, scope] = membershipPermissions.mock.calls[0];
    expect([user, team, scope.resourceId]).toEqual(["u1", monitor.teamId, "a1"]);
    await expect(scope.resolveProjectId()).resolves.toBe("p1");
  });

  it("a token needs the log scope for it", async () => {
    const { svc } = reader(["monitors", "apps:config"]);
    for (const scopes of [["read"], ["write", "deploy"], []]) expect((await svc.heartbeats("u1", "m1", 10, scopes))[0].msg).toBeNull();
    for (const scopes of [["read:logs"], ["read:secrets"], ["admin"]]) expect((await svc.heartbeats("u1", "m1", 10, scopes))[0].msg).toBe(beat.msg);
  });

  it("what the hub's own check says stays readable", async () => {
    const { svc, membershipPermissions } = reader([], { type: "HTTP", metric: null });
    expect((await svc.heartbeats("u1", "m1", 10, ["read"]))[0].msg).toBe(beat.msg);
    expect(membershipPermissions).not.toHaveBeenCalled();
  });
});

describe("the auto monitor of an app follows its domain and its health path", () => {
  const app = { id: "app1", name: "api", teamId: "t1", domain: "x.com", https: true, isPreview: false };

  it("appMonitorTarget: the HTTP health path when there is one, the site root otherwise", () => {
    expect(appMonitorTarget(app)).toEqual({ target: "https://x.com", acceptedStatus: [] });
    expect(appMonitorTarget({ ...app, healthCheckPath: "/health" })).toEqual({ target: "https://x.com/health", acceptedStatus: ["200-399"] });
    expect(appMonitorTarget({ ...app, healthCheckType: "HTTP", healthCheckPath: "/up?full=1" })).toEqual({ target: "https://x.com/up?full=1", acceptedStatus: ["200-399"] });
    expect(appMonitorTarget({ ...app, healthCheckPath: "/health", healthExpectedStatus: 204 })).toEqual({ target: "https://x.com/health", acceptedStatus: ["204"] });
    expect(appMonitorTarget({ ...app, https: false, healthCheckPath: "/" })).toEqual({ target: "http://x.com", acceptedStatus: [] });
    // a CMD or NONE health check has no HTTP path; a value that is not a plain path never reaches the URL
    expect(appMonitorTarget({ ...app, healthCheckType: "CMD", healthCheckPath: "/health" }).target).toBe("https://x.com");
    expect(appMonitorTarget({ ...app, healthCheckType: "NONE", healthCheckPath: "/health" }).target).toBe("https://x.com");
    for (const bad of ["health", "//evil.com/x", "/a b", "/a\nb", "@evil.com", " "]) {
      expect(appMonitorTarget({ ...app, healthCheckPath: bad }).target).toBe("https://x.com");
    }
  });

  it("createForApp aims a new monitor at the health path and asks for a 2xx or 3xx there", async () => {
    const create = jest.fn().mockResolvedValue({ ...monitor, id: "auto1", auto: true, appId: "app1", intervalSec: 30 });
    const prisma = { monitor: { create } } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { schedule: jest.fn() }).createForApp({ ...app, healthCheckPath: "/health" });
    expect(create.mock.calls[0][0].data).toMatchObject({ target: "https://x.com/health", acceptedStatus: ["200-399"], auto: true });
  });

  it("syncForApp changes the target in place, so the owner's channels and settings stay", async () => {
    const update = jest.fn().mockResolvedValue({});
    const deleteMany = jest.fn();
    const create = jest.fn();
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto1", type: "HTTP", target: "https://x.com", acceptedStatus: [] }]), update, deleteMany, create },
    } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { schedule: jest.fn(), unschedule: jest.fn() }).syncForApp({ ...app, healthCheckPath: "/health" });
    expect(update).toHaveBeenCalledWith({ where: { id: "auto1" }, data: { target: "https://x.com/health", acceptedStatus: ["200-399"] } });
    expect(deleteMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("syncForApp keeps a status rule the owner set, and drops the 2xx/3xx rule only when the health path goes away", async () => {
    const run = async (row: { target: string; acceptedStatus: string[] }, a: Parameters<MonitorsService["syncForApp"]>[0]) => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto1", type: "HTTP", ...row }]), update } } as unknown as PrismaService;
      await make(prisma, {} as TeamAccessService, {}).syncForApp(a);
      return update.mock.calls[0]?.[0]?.data ?? null;
    };
    expect(await run({ target: "https://x.com", acceptedStatus: ["200-299", "401"] }, { ...app, healthCheckPath: "/health" })).toEqual({ target: "https://x.com/health" });
    expect(await run({ target: "https://x.com/health", acceptedStatus: ["200-399"] }, app)).toEqual({ target: "https://x.com", acceptedStatus: [] });
    expect(await run({ target: "https://x.com/health", acceptedStatus: ["200-299", "401"] }, app)).toEqual({ target: "https://x.com" });
    expect(await run({ target: "https://x.com", acceptedStatus: ["200-399"] }, app)).toBeNull(); // the owner's own rule at the root
    expect(await run({ target: "https://x.com/health", acceptedStatus: ["200-399"] }, { ...app, healthCheckPath: "/health" })).toBeNull();
  });

  it("syncForApp creates the monitor when there is none, and removes it when the domain is gone", async () => {
    const create = jest.fn().mockResolvedValue({ ...monitor, id: "auto1", auto: true, appId: "app1", intervalSec: 30 });
    const findMany = jest.fn().mockResolvedValue([]);
    await make({ monitor: { findMany, create } } as unknown as PrismaService, {} as TeamAccessService, { schedule: jest.fn() }).syncForApp(app);
    expect(create).toHaveBeenCalled();

    const deleteMany = jest.fn().mockResolvedValue({});
    const prisma = { monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto1", type: "HTTP", target: "https://x.com", acceptedStatus: [] }]), deleteMany } } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService, { unschedule: jest.fn() }).syncForApp({ ...app, domain: null });
    expect(deleteMany).toHaveBeenCalledWith({ where: { appId: "app1", auto: true } });
  });

  it("reconcileAppMonitorTargets moves the monitors made before the health path was followed", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      monitor: {
        findMany: jest.fn().mockResolvedValue([
          { id: "a", appId: "app1", type: "HTTP", target: "https://x.com", acceptedStatus: [] },
          { id: "b", appId: "app2", type: "HTTP", target: "https://y.com", acceptedStatus: [] },
          { id: "c", appId: "gone", type: "HTTP", target: "https://z.com", acceptedStatus: [] },
        ]),
        update,
      },
      application: {
        findMany: jest.fn().mockResolvedValue([
          { ...app, healthCheckType: null, healthCheckPath: "/health", healthExpectedStatus: null },
          { ...app, id: "app2", domain: "y.com", healthCheckType: null, healthCheckPath: null, healthExpectedStatus: null },
        ]),
      },
    } as unknown as PrismaService;
    expect(await make(prisma, {} as TeamAccessService, {}).reconcileAppMonitorTargets()).toBe(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ where: { id: "a" }, data: { target: "https://x.com/health", acceptedStatus: ["200-399"] } });
  });
});

describe("an app behind the proxy's own login or address check keeps the lenient rule on its health path", () => {
  const app = { id: "app1", name: "api", teamId: "t1", domain: "x.com", https: true, isPreview: false, healthCheckType: null, healthCheckPath: "/health", healthExpectedStatus: null };
  const gates: Array<[string, Record<string, unknown>]> = [
    ["basic auth", { basicAuthUsers: [{ user: "a", hash: "h" }] }],
    ["forward auth", { forwardAuth: "https://auth.example.com/verify" }],
    ["an IP allowlist (the Cloudflare lock is one)", { ipAllowlist: ["173.245.48.0/20"] }],
  ];

  it.each(gates)("reconcile moves the monitor of an app with %s to the health path with no strict rule (401/403 stay up)", async (_n, gate) => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue([{ id: "a", appId: "app1", type: "HTTP", target: "https://x.com", acceptedStatus: [] }]), update },
      application: { findMany: jest.fn().mockResolvedValue([{ ...app, ...gate }]) },
    } as unknown as PrismaService;
    expect(await make(prisma, {} as TeamAccessService, {}).reconcileAppMonitorTargets()).toBe(1);
    expect(update).toHaveBeenCalledWith({ where: { id: "a" }, data: { target: "https://x.com/health" } });
    // no acceptedStatus written: the checker's auto-monitor rule (any answer below 500) stays, so a 401/403 is up
    const row = { id: "a", type: "HTTP", auto: true, appId: "app1", acceptedStatus: [] as string[] };
    expect(appAnswered(401, "")).toBe(true);
    expect(appAnswered(403, "")).toBe(true);
    expect(parseStatusRanges(row.acceptedStatus)).toHaveLength(0);
  });

  it("a plain app (an empty allowlist, no users) still gets the health path with the strict 2xx/3xx rule", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      monitor: { findMany: jest.fn().mockResolvedValue([{ id: "a", appId: "app1", type: "HTTP", target: "https://x.com", acceptedStatus: [] }]), update },
      application: { findMany: jest.fn().mockResolvedValue([{ ...app, basicAuthUsers: [], forwardAuth: " ", ipAllowlist: [] }]) },
    } as unknown as PrismaService;
    expect(await make(prisma, {} as TeamAccessService, {}).reconcileAppMonitorTargets()).toBe(1);
    expect(update).toHaveBeenCalledWith({ where: { id: "a" }, data: { target: "https://x.com/health", acceptedStatus: ["200-399"] } });
  });

  it("createForApp of a gated app asks the health path with no strict rule", async () => {
    const create = jest.fn().mockResolvedValue({ ...monitor, id: "auto1", auto: true, appId: "app1", intervalSec: 30 });
    await make({ monitor: { create } } as unknown as PrismaService, {} as TeamAccessService, { schedule: jest.fn() }).createForApp({ ...app, ipAllowlist: ["10.0.0.0/8"] });
    expect(create.mock.calls[0][0].data).toMatchObject({ target: "https://x.com/health", acceptedStatus: [], auto: true });
  });

  it("an owner's own rule is never overwritten, gated or not", async () => {
    const run = async (row: { target: string; acceptedStatus: string[] }, a: Record<string, unknown>) => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto1", type: "HTTP", ...row }]), update } } as unknown as PrismaService;
      await make(prisma, {} as TeamAccessService, {}).syncForApp({ ...app, ...a });
      return update.mock.calls[0]?.[0]?.data ?? null;
    };
    const own = ["200-299", "401"];
    expect(await run({ target: "https://x.com", acceptedStatus: own }, { forwardAuth: "https://a/v" })).toEqual({ target: "https://x.com/health" });
    expect(await run({ target: "https://x.com/health", acceptedStatus: own }, { basicAuthUsers: [{ user: "a", hash: "h" }] })).toBeNull();
    expect(await run({ target: "https://x.com/health", acceptedStatus: own }, {})).toBeNull();
  });

  it("an app that gained a gate drops the 2xx/3xx rule Tugra set on its health path, and keeps an owner's rule", async () => {
    const run = async (acceptedStatus: string[]) => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { monitor: { findMany: jest.fn().mockResolvedValue([{ id: "auto1", type: "HTTP", target: "https://x.com/health", acceptedStatus }]), update } } as unknown as PrismaService;
      await make(prisma, {} as TeamAccessService, {}).syncForApp({ ...app, ipAllowlist: ["10.0.0.0/8"] });
      return update.mock.calls[0]?.[0]?.data ?? null;
    };
    expect(await run(["200-399"])).toEqual({ acceptedStatus: [] });
    expect(await run(["200-299", "401"])).toBeNull();
  });
});

describe("MonitorsService.update target", () => {
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
  const run = async (row: Record<string, unknown>, dto: Record<string, unknown>) => {
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...monitor, ...row, ...data }));
    const prisma = { monitor: { findUnique: jest.fn().mockResolvedValue({ ...monitor, ...row }), update } } as unknown as PrismaService;
    const out = await make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() }).update("u1", "m1", dto as never);
    return { out, data: update.mock.calls[0]?.[0]?.data };
  };

  it("changes the address of a monitor the owner made", async () => {
    const { data } = await run({}, { target: "https://x.com/healthz" });
    expect(data.target).toBe("https://x.com/healthz");
  });

  it("refuses it for the app's own monitor (it follows the app) and for a metric monitor", async () => {
    await expect(run({ auto: true, appId: "app1" }, { target: "https://x.com/healthz" })).rejects.toThrow(/health check/);
    await expect(run({ type: "METRIC", metric: "DISK", serverId: "s1" }, { target: "x" })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("MonitorsService: who is told later, and who has taken an outage", () => {
  const down = { ...monitor, status: "DOWN", jobPing: null, escalations: [{ channelId: "c2", afterMin: 15 }], channels: [{ channelId: "c1" }] };
  const world = (over: object = {}) =>
    ({
      monitor: { findUnique: jest.fn().mockResolvedValue(down), findMany: jest.fn().mockResolvedValue([down]), update: jest.fn().mockResolvedValue(down) },
      monitorEscalation: { findMany: jest.fn().mockResolvedValue(down.escalations) },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([{ id: "c1", teamId: "t1" }]), count: jest.fn().mockResolvedValue(0) },
      ...over,
    }) as unknown as PrismaService;
  const outage = { startedAt: new Date(0), acknowledgedAt: new Date(1), acknowledgedBy: "ayse@example.com", escalated: 1 };
  beforeEach(() => jest.clearAllMocks());

  it("a step may only name a channel of the monitor's own team", async () => {
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const w = world();
    (w as unknown as { notificationChannel: { findMany: jest.Mock } }).notificationChannel.findMany.mockResolvedValue([]); // not one of team t1
    await expect(make(w, access, {}).update("u1", "m1", { escalation: [{ channelId: "other-team", afterMin: 5 }] })).rejects.toThrow();
    expect(alerting.setSteps).not.toHaveBeenCalled();
  });

  it("taking an outage needs the monitors permission", async () => {
    const denied = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    await expect(make(world(), denied, {}).acknowledge("u1", "m1")).rejects.toThrow(/nope/);
    await expect(make(world(), denied, {}).unacknowledge("u1", "m1")).rejects.toThrow(/nope/);
    expect(alerting.acknowledge).not.toHaveBeenCalled();
    expect(alerting.release).not.toHaveBeenCalled();
  });

  it("the list says who took it, since when, and what holds the alerts back; a customer does not see the people", async () => {
    alerting.views.mockResolvedValue(new Map([["m1", outage]]) as never);
    alerting.silences.mockResolvedValue(new Map([["m1", { until: new Date(9), title: "Move the rack" }]]) as never);
    const list = async (teamRole: object | null) => {
      const access = {
        accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { ...FULL, teamRole }]])),
        permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set<string>()]])),
      } as unknown as TeamAccessService;
      return (await make(world(), access, {}).list("u1"))[0];
    };
    expect(await list(null)).toMatchObject({ outage, escalation: [{ channelId: "c2", afterMin: 15 }], silence: { until: new Date(9), title: "Move the rack" } });
    expect(await list({ portal: true })).toMatchObject({ outage: { startedAt: new Date(0), acknowledgedBy: null, escalated: 0 }, escalation: [], silence: { until: new Date(9), title: "" } });
    // the title of a team's maintenance may name what a member of some projects cannot see
    const open = async (restrictedAccess: boolean) => {
      const access = {
        permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set<string>()]])),
        isPortalMember: jest.fn().mockResolvedValue(false),
        membershipAccess: jest.fn().mockResolvedValue({ ...FULL, role: Role.VIEWER, restrictedAccess }),
      } as unknown as TeamAccessService;
      return (await make({ ...world(), monitorChannel: { findMany: jest.fn().mockResolvedValue([]) } } as never, access, {}).get("u1", "m1")).silence?.title;
    };
    expect([await open(false), await open(true)]).toEqual(["Move the rack", ""]);
    // nor are they told the names of the team's servers
    points.views.mockResolvedValue(new Map([["m1", [{ serverId: "s1", name: "fra-1", state: "up", reason: null, ms: 1, msg: "HTTP 200", checkedAt: null }]]]) as never);
    expect((await list(null))!.points).toHaveLength(1);
    expect((await list({ portal: true }))!.points).toBeNull();
    points.views.mockResolvedValue(new Map());
    alerting.views.mockResolvedValue(new Map());
    alerting.silences.mockResolvedValue(new Map());
  });
});
