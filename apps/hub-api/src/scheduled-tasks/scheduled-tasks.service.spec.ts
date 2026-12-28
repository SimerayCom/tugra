import { ForbiddenException } from "@nestjs/common";
import { Role } from "@prisma/client";
import { ScheduledTasksService } from "./scheduled-tasks.service";
import { PrismaService } from "../prisma/prisma.service";
import type { CryptoService } from "../crypto/crypto.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { ScheduledTasksSchedulerService } from "./scheduled-tasks.scheduler.service";
import type { TemplateCatalogService } from "../catalog/template-catalog.service";
import { composeContentHash } from "../deploy/compose-effective";
import { TEMPLATES } from "../templates/catalog";
import { ScheduledTaskRunnerService } from "./scheduled-task-runner.service";

const audit = { log: jest.fn() } as unknown as AuditService;

function make(
  prisma: Partial<PrismaService>,
  access: Partial<TeamAccessService>,
  scheduler: Partial<ScheduledTasksSchedulerService>,
  runner: Partial<ScheduledTaskRunnerService> = { runTask: jest.fn().mockResolvedValue(undefined) },
) {
  return new ScheduledTasksService(
    prisma as PrismaService,
    access as TeamAccessService,
    scheduler as ScheduledTasksSchedulerService,
    audit,
    runner as ScheduledTaskRunnerService,
    { get: (slug: string) => TEMPLATES[slug] } as unknown as TemplateCatalogService,
    { decrypt: (v: string) => v, encrypt: (v: string) => v } as unknown as CryptoService,
  );
}

const app = { id: "app1", teamId: "t1" };

describe("ScheduledTasksService", () => {
  it("forbids a non-writer from creating a task", async () => {
    const prisma = { application: { findUnique: jest.fn().mockResolvedValue(app) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    await expect(
      make(prisma, access, {}).create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "echo" }),
    ).rejects.toThrow(/nope/);
  });

  it("a task in a template that holds the server takes the shell permission; renaming it or switching it off does not", async () => {
    const composeFile = "services:\n  x:\n    image: x\n";
    const run = async (slug: string, hashes: string[], dto?: Record<string, unknown> | "now") => {
      const row = { id: "k1", appId: "app1", name: "x", schedule: "0 2 * * *", command: "old", container: null, timezone: null, enabled: false, createdAt: new Date() };
      const prisma = {
        application: { findUnique: jest.fn().mockResolvedValue({ ...app, source: "COMPOSE", templateSlug: slug, composeFile, templateComposeHashes: hashes }) },
        scheduledTask: { create: jest.fn().mockResolvedValue(row), findFirst: jest.fn().mockResolvedValue(row), update: jest.fn().mockResolvedValue(row) },
      } as unknown as PrismaService;
      const access = {
        requirePermission: jest.fn(async (_u: string, _t: string, p: string) => {
          if (p === "terminal") throw new ForbiddenException("terminal needed");
        }),
        requireResourceAccess: jest.fn().mockResolvedValue(undefined),
      } as unknown as TeamAccessService;
      const svc = make(prisma, access, { schedule: jest.fn(), unschedule: jest.fn() });
      if (dto === "now") return svc.runNow("u1", "app1", "k1").then(() => "ran");
      return dto ? svc.update("u1", "app1", "k1", dto as never) : svc.create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "id" });
    };
    const own = [composeContentHash(composeFile)];
    await expect(run("portainer", own)).rejects.toThrow("terminal needed");
    for (const dto of [{ command: "id" }, { container: "x" }, { enabled: true }]) await expect(run("portainer", own, dto)).rejects.toThrow("terminal needed");
    for (const dto of [{ name: "y" }, { enabled: false }, { name: "y", schedule: "0 2 * * *", command: "old", timeoutSec: 60 }]) await expect(run("portainer", own, dto)).resolves.toBeDefined();
    await expect(run("portainer", own, "now")).rejects.toThrow("terminal needed");
    await expect(run("wordpress", own, "now")).resolves.toBe("ran");
    await expect(run("wordpress", own)).resolves.toBeDefined();
    await expect(run("portainer", [])).rejects.toThrow("terminal needed"); // the file was edited, the container that runs still holds the socket
  });

  it("a member restricted to other projects writes no task here", async () => {
    const prisma = { application: { findUnique: jest.fn().mockResolvedValue(app) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockRejectedValue(new ForbiddenException("no access to this resource")) } as unknown as TeamAccessService;
    await expect(make(prisma, access, {}).create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "id" })).rejects.toThrow(/no access/);
  });

  it("list propagates a per-resource scoping denial (restricted member, ungranted app)", async () => {
    const prisma = { application: { findUnique: jest.fn().mockResolvedValue(app) } } as unknown as PrismaService;
    const access = {
      teamRole: jest.fn().mockResolvedValue(Role.VIEWER),
      requireResourceAccess: jest.fn().mockRejectedValue(new ForbiddenException("no access to this resource")),
    } as unknown as TeamAccessService;
    await expect(make(prisma, access, {}).list("u1", "app1")).rejects.toThrow(/no access/);
  });

  it("creates an enabled task and schedules it", async () => {
    const created = { id: "tk1", appId: "app1", name: "x", schedule: "0 2 * * *", command: "echo", enabled: true, lastRunAt: null };
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: { create: jest.fn().mockResolvedValue(created) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const v = await make(prisma, access, scheduler).create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "echo" });
    expect(scheduler.schedule).toHaveBeenCalledWith("tk1", "0 2 * * *", undefined);
    expect(v.enabled).toBe(true);
  });

  it("keeps a moved task's time zone and compose service, and schedules it in that zone", async () => {
    const create = jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: "tk1", lastRunAt: null, ...data }));
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: { create },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const v = await make(prisma, access, scheduler).create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "echo", timezone: "Europe/Istanbul", container: "worker" });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ timezone: "Europe/Istanbul", container: "worker" }) });
    expect(scheduler.schedule).toHaveBeenCalledWith("tk1", "0 2 * * *", "Europe/Istanbul");
    expect(v).toMatchObject({ timezone: "Europe/Istanbul", container: "worker" });
  });

  it("an internal caller can choose the new task's id (a move records its hold row before the task exists)", async () => {
    const create = jest.fn().mockImplementation(({ data }) => Promise.resolve({ lastRunAt: null, ...data }));
    const prisma = { application: { findUnique: jest.fn().mockResolvedValue(app) }, scheduledTask: { create } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const v = await make(prisma, access, scheduler).create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "echo", enabled: false }, { id: "held-task-1" });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: "held-task-1", enabled: false }) });
    expect(v.id).toBe("held-task-1");
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it("persists a per-task timeout on create and clears it with null on update", async () => {
    const create = jest.fn().mockResolvedValue({ id: "tk1", appId: "app1", name: "x", schedule: "0 2 * * *", command: "echo", enabled: true, timeoutSec: 1800, lastRunAt: null });
    const update = jest.fn().mockResolvedValue({ id: "tk1", appId: "app1", name: "x", schedule: "0 2 * * *", command: "echo", enabled: true, timeoutSec: null, lastRunAt: null });
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: { create, findFirst: jest.fn().mockResolvedValue({ id: "tk1", appId: "app1" }), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const svc = make(prisma, access, scheduler);
    const v = await svc.create("u1", "app1", { name: "x", schedule: "0 2 * * *", command: "echo", timeoutSec: 1800 });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ timeoutSec: 1800 }) }));
    expect(v.timeoutSec).toBe(1800);
    // null explicitly clears to the default (not a no-op).
    await svc.update("u1", "app1", "tk1", { timeoutSec: null });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ timeoutSec: null }) }));
  });

  it("unschedules when a task is disabled on update", async () => {
    const updated = { id: "tk1", appId: "app1", name: "x", schedule: "0 2 * * *", command: "echo", enabled: false, lastRunAt: null };
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: {
        findFirst: jest.fn().mockResolvedValue({ id: "tk1", appId: "app1" }),
        update: jest.fn().mockResolvedValue(updated),
      },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    await make(prisma, access, scheduler).update("u1", "app1", "tk1", { enabled: false });
    expect(scheduler.unschedule).toHaveBeenCalledWith("tk1");
  });

  it("unschedules and deletes on remove", async () => {
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: {
        findFirst: jest.fn().mockResolvedValue({ id: "tk1", appId: "app1" }),
        delete: jest.fn().mockResolvedValue({}),
      },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    await make(prisma, access, scheduler).remove("u1", "app1", "tk1");
    expect(scheduler.unschedule).toHaveBeenCalledWith("tk1");
  });

  it("runNow requires write, finds the task, and fires a forced run", async () => {
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: { findFirst: jest.fn().mockResolvedValue({ id: "tk1", appId: "app1" }) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const runner = { runTask: jest.fn().mockResolvedValue(undefined) } as unknown as ScheduledTaskRunnerService;
    await make(prisma, access, scheduler, runner).runNow("u1", "app1", "tk1");
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(runner.runTask).toHaveBeenCalledWith("tk1", { force: true, trigger: "manual" });
  });

  it("runNow 404s a task that belongs to another app", async () => {
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const runner = { runTask: jest.fn() } as unknown as ScheduledTaskRunnerService;
    await expect(make(prisma, access, scheduler, runner).runNow("u1", "app1", "nope")).rejects.toThrow(/not found/);
    expect(runner.runTask).not.toHaveBeenCalled();
  });

  it("listRuns requires write, scopes the task to the app, and maps the history rows", async () => {
    const findMany = jest.fn().mockResolvedValue([
      { id: "r1", status: "SUCCESS", trigger: "manual", exitCode: 0, output: "ok nobody-reads-this", error: null, startedAt: new Date(), finishedAt: new Date(), durationMs: 12 },
    ]);
    const none = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue({ ...app, envEnc: JSON.stringify({ PW: "nobody-reads-this" }), writeOnlyEnv: ["PW"] }) },
      sharedVariable: none,
      projectVariable: none,
      environmentVariable: none,
      appRunSecrets: { findUnique: jest.fn().mockResolvedValue(null) },
      scheduledTask: { findFirst: jest.fn().mockResolvedValue({ id: "tk1", appId: "app1" }) },
      scheduledTaskRun: { findMany },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    const runs = await make(prisma, access, scheduler).listRuns("u1", "app1", "tk1");
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { taskId: "tk1" } }));
    expect(runs[0]).toMatchObject({ id: "r1", status: "SUCCESS", exitCode: 0, output: "ok ••••" });
  });

  it("listRuns 404s a task that belongs to another app", async () => {
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      scheduledTask: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const scheduler = { schedule: jest.fn(), unschedule: jest.fn() } as unknown as ScheduledTasksSchedulerService;
    await expect(make(prisma, access, scheduler).listRuns("u1", "app1", "nope")).rejects.toThrow(/not found/);
  });
});

describe("task DTO: time zone and compose service", () => {
  const { CreateTaskSchema } = jest.requireActual("./dto") as typeof import("./dto");
  it("accepts a known IANA zone and a compose service name, refuses others", () => {
    expect(CreateTaskSchema.safeParse({ name: "x", schedule: "0 2 * * *", command: "e", timezone: "Europe/Istanbul", container: "worker-1" }).success).toBe(true);
    expect(CreateTaskSchema.safeParse({ name: "x", schedule: "0 2 * * *", command: "e", timezone: "Mars/Olympus" }).success).toBe(false);
    expect(CreateTaskSchema.safeParse({ name: "x", schedule: "0 2 * * *", command: "e", container: "a b" }).success).toBe(false);
  });
});

describe("ScheduledTasksSchedulerService: the zone reaches the repeat", () => {
  const { ScheduledTasksSchedulerService: S } = jest.requireActual("./scheduled-tasks.scheduler.service") as typeof import("./scheduled-tasks.scheduler.service");
  it("passes tz to the repeatable job, and none when no zone is set", async () => {
    const add = jest.fn().mockResolvedValue(undefined);
    const svc = new S({} as never, {} as never, {} as never, {} as never);
    (svc as unknown as { queue: unknown }).queue = { add, getRepeatableJobs: jest.fn().mockResolvedValue([]), removeRepeatableByKey: jest.fn() };
    await svc.schedule("tk1", "0 2 * * *", "Europe/Istanbul");
    await svc.schedule("tk2", "0 2 * * *");
    expect(add.mock.calls[0][2]).toEqual({ repeat: { pattern: "0 2 * * *", tz: "Europe/Istanbul" } });
    expect(add.mock.calls[1][2]).toEqual({ repeat: { pattern: "0 2 * * *" } });
  });
});
