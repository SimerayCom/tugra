import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { MonitorType, Role } from "@prisma/client";
import { MonitorsService } from "./monitors.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { MonitorRunnerService } from "./runner.service";
import { MonitorSchedulerService } from "./scheduler.service";

const audit = { log: jest.fn() } as unknown as AuditService;

// OWNER/ADMIN hold every granular permission; VIEWER holds none.
const ALL_PERMS = new Set<string>([
  "apps:deploy", "apps:config", "databases", "backups", "servers:manage",
  "servers:ops", "terminal", "bulk", "monitors", "projects", "integrations", "variables",
]);

function make(prisma: Partial<PrismaService>, access: Partial<TeamAccessService>, scheduler: Partial<MonitorSchedulerService>) {
  return new MonitorsService(
    prisma as PrismaService,
    access as TeamAccessService,
    audit,
    {} as MonitorRunnerService,
    scheduler as MonitorSchedulerService,
    { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace(/^enc:/, "") } as unknown as CryptoService,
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
      { ...monitor, id: "m-ok", appId: "a-ok" },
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
    const rows = [{ ...monitor, id: "m1", appId: null }, { ...monitor, id: "m2", appId: "a1" }];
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
    expect(out.map((m) => m.id).sort()).toEqual(["m1", "m2"]);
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
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t2", new Set<string>()]])) } as unknown as TeamAccessService;
    const res = await make(prisma, access, {}).setChannelsBulk("u1", ["m2"], ["c2"]);
    expect(res.applied).toEqual([]);
    expect(res.skipped).toEqual(["m2"]);
    expect($transaction).not.toHaveBeenCalled();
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
    expect(data).toMatchObject({ type: "METRIC", metric: "DISK", thresholdPct: 90, serverId: "s1", teamId: "t1", auto: true });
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
    const beats = await svc.heartbeats("u1", "m1", 10);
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
