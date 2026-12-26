import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { ObjectBackupsService } from "./object-backups.service";
import { CreateObjectBackupSchema, RestoreObjectBackupSchema } from "./dto";

const MINIO_APP = { id: "a1", teamId: "t1", environmentId: "e1", serverId: "s1", name: "minio-xcinex", source: "COMPOSE", image: null, composeFile: null, clusterId: null, composeAdopt: { services: [{ name: "minio-xcinex", image: "ghcr.io/coollabsio/minio" }] } };
const DEST = { type: "S3", s3Bucket: "db-backups", s3Endpoint: "fsn1.your-objectstorage.com", encryptionEnabled: true, encryptionKey: "enc:k", teamId: "t1" };

function make(o: { app?: unknown; dest?: unknown; perms?: Record<string, string[]>; destPerms?: string[] | null; policy?: unknown; projects?: string[] } = {}) {
  const perms = new Map<string, Set<string>>(Object.entries(o.perms ?? { t1: ["backups"] }).map(([t, p]) => [t, new Set(p)]));
  const policyRow = o.policy === undefined ? { id: "p1", teamId: "t1", name: "n", serverId: "s1", appId: "a1", sourceService: null, sourcePort: 9000, buckets: ["data"], destinationId: "d1", targetBucket: "objbk", targetPrefix: "t1/srv/", cron: "0 1 * * *", enabled: true, uploadLimitMiBps: 20, lastRunAt: null, lastStatus: null, createdAt: new Date(), updatedAt: new Date() } : o.policy;
  const prisma = {
    application: { findUnique: jest.fn(async () => ("app" in o ? o.app : MINIO_APP)), findMany: jest.fn(async () => [MINIO_APP, { ...MINIO_APP, id: "a2", name: "web", composeAdopt: null, image: "nginx", source: "IMAGE" }]) },
    server: { findUnique: jest.fn(async () => ({ id: "s1", name: "xcinex prod" })), findMany: jest.fn(async () => [{ id: "s1", name: "xcinex prod" }]) },
    backupDestination: {
      findUnique: jest.fn(async (args: { select?: Record<string, unknown> }) => ("dest" in o ? o.dest : args.select && "teamId" in args.select ? { teamId: "t1" } : DEST)),
      findMany: jest.fn(async () => [{ id: "d1", name: "Hetzner" }]),
    },
    objectBackupPolicy: {
      findUnique: jest.fn(async () => policyRow),
      findMany: jest.fn(async () => (policyRow ? [policyRow] : [])),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "p1", createdAt: new Date(), updatedAt: new Date(), lastRunAt: null, lastStatus: null, ...data })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...(policyRow as object), ...data })),
      delete: jest.fn(async () => ({})),
    },
    environment: { findMany: jest.fn(async () => [{ id: "e1", name: "production", project: { id: "pr1", name: "Shop" } }]) },
    objectBackupRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  };
  // `projects`: a member who reaches only those
  const member = { role: o.projects ? "VIEWER" : "ADMIN", teamRoleId: null, restrictedAccess: !!o.projects, accessedProjects: o.projects ?? [], accessedResources: [], teamRole: null };
  const access = {
    membershipAccess: jest.fn(async (_u: string, t: string) => (perms.has(t) ? member : null)),
    accessByTeam: jest.fn(async () => new Map([...perms.keys()].map((t) => [t, member]))),
    membershipPermissions: jest.fn(async (_u: string, t: string) => (t === "t-dest" ? (o.destPerms ? new Set(o.destPerms) : null) : (perms.get(t) ?? null))),
    permissionsByTeam: jest.fn(async () => perms),
    requirePermission: jest.fn(async (_u: string, t: string, p: string) => {
      if (!perms.get(t)?.has(p)) throw new ForbiddenException("insufficient permission for this team");
    }),
    requireResourceAccess: jest.fn(async () => undefined),
  };
  const runner = { start: jest.fn(async () => ({ id: "r1", policyId: "p1", kind: "BACKUP", trigger: "manual", status: "RUNNING", startedAt: new Date(), finishedAt: null, stats: null, error: null })), cleanup: jest.fn().mockResolvedValue(undefined), listSourceBuckets: jest.fn(async () => ({ buckets: ["data"], reachable: true, error: null })) };
  const scheduler = { sync: jest.fn().mockResolvedValue(undefined), unschedule: jest.fn().mockResolvedValue(undefined) };
  const alerts = { onScheduleChanged: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new ObjectBackupsService(prisma as never, access as never, audit as never, runner as never, scheduler as never, alerts as never);
  return { svc, prisma, access, runner, scheduler, alerts, audit };
}

const input = (over: Record<string, unknown> = {}) => CreateObjectBackupSchema.parse({ appId: "a1", name: "xcinex storage", buckets: ["data"], destinationId: "d1", targetBucket: "objbk", ...over });

describe("ObjectBackupsService.create: authorization and validation", () => {
  it("creates the policy on the app's team + server with the nightly UTC defaults, registers the schedule and the watchdog window", async () => {
    const t = make();
    const v = await t.svc.create("u1", input());
    expect(t.prisma.objectBackupPolicy.create.mock.calls[0][0].data).toMatchObject({ teamId: "t1", serverId: "s1", appId: "a1", cron: "0 1 * * *", uploadLimitMiBps: 20, sourcePort: 9000, targetBucket: "objbk", targetPrefix: "t1/xcinex-prod/" });
    expect(t.scheduler.sync).toHaveBeenCalled();
    expect(t.alerts.onScheduleChanged).toHaveBeenCalledWith("object", "p1");
    expect(v).toMatchObject({ name: "xcinex storage", serverName: "xcinex prod", appName: "minio-xcinex", destinationName: "Hetzner", canWrite: true });
  });

  it("another team's app is refused (no `backups` on its team)", async () => {
    const t = make({ perms: { t1: [] } });
    await expect(t.svc.create("u1", input())).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.prisma.objectBackupPolicy.create).not.toHaveBeenCalled();
  });

  it("a missing app is a 404; an app that does not run MinIO is refused", async () => {
    await expect(make({ app: null }).svc.create("u1", input())).rejects.toBeInstanceOf(NotFoundException);
    await expect(make({ app: { ...MINIO_APP, composeAdopt: null, source: "IMAGE", image: "nginx" } }).svc.create("u1", input())).rejects.toThrow(/does not run MinIO/);
    await expect(make({ app: { ...MINIO_APP, clusterId: "c1" } }).svc.create("u1", input())).rejects.toThrow(/single-server/);
  });

  it("a foreign team's destination is refused unless the caller manages `integrations` there", async () => {
    const t = make({ dest: { ...DEST, teamId: "t-dest" }, destPerms: [] });
    t.prisma.backupDestination.findUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) => (args.select && "teamId" in args.select ? { teamId: "t-dest" } : DEST) as never);
    await expect(t.svc.create("u1", input())).rejects.toThrow(/destination not found/);
    const ok = make({ destPerms: ["integrations"] });
    ok.prisma.backupDestination.findUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) => (args.select && "teamId" in args.select ? { teamId: "t-dest" } : DEST) as never);
    ok.access.membershipPermissions.mockImplementation(async (_u: string, tm: string) => new Set(tm === "t-dest" ? ["integrations"] : ["backups"]) as never);
    await expect(ok.svc.create("u1", input())).resolves.toBeDefined();
  });

  it("the destination must be an encrypted S3 one and the target a SEPARATE bucket", async () => {
    await expect(make({ dest: { ...DEST, type: "LOCAL", s3Endpoint: null } }).svc.create("u1", input())).rejects.toThrow(/S3 backup destination/);
    await expect(make({ dest: { ...DEST, encryptionEnabled: false } }).svc.create("u1", input())).rejects.toThrow(/encryption enabled/);
    await expect(make({ dest: { ...DEST, encryptionKey: null } }).svc.create("u1", input())).rejects.toThrow(/encryption enabled/);
    await expect(make().svc.create("u1", input({ targetBucket: "db-backups" }))).rejects.toThrow(/separate bucket/);
  });

  it("an unknown compose service is refused", async () => {
    await expect(make().svc.create("u1", input({ sourceService: "nope" }))).rejects.toThrow(/unknown MinIO service/);
  });
});

describe("ObjectBackupsService: reads, updates, runs, restore", () => {
  it("a team member (viewer) can read but not write; a non-member sees nothing", async () => {
    const viewer = make({ perms: { t1: [] } });
    const v = await viewer.svc.get("u1", "p1");
    expect(v.canWrite).toBe(false);
    await expect(viewer.svc.runNow("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(viewer.svc.update("u1", "p1", { enabled: false })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(viewer.svc.remove("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(viewer.svc.restore("u1", "p1", RestoreObjectBackupSchema.parse({ bucket: "data", targetBucket: "x-restore", confirm: "x-restore" }))).rejects.toBeInstanceOf(ForbiddenException);
    const stranger = make({ perms: { other: ["backups"] } });
    await expect(stranger.svc.get("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(stranger.svc.listRuns("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(viewer.runner.start).not.toHaveBeenCalled();
  });

  it("a view carries no credential, key or secret field at all", async () => {
    const t = make();
    const json = JSON.stringify(await t.svc.get("u1", "p1"));
    expect(json).not.toMatch(/secret|password|passphrase|accessKey|encryptionKey|envEnc/i);
  });

  it("list: only the teams the caller belongs to; an explicit foreign team is refused", async () => {
    const t = make();
    expect(await t.svc.list("u1")).toHaveLength(1);
    expect((t.prisma.objectBackupPolicy.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ teamId: { in: ["t1"] } });
    await expect(t.svc.list("u1", "other")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("a member who reaches only some projects reads the backups of the apps there", async () => {
    const inside = make({ perms: { t1: [] }, projects: ["pr1"] });
    expect(await inside.svc.list("u1")).toHaveLength(1);
    expect((await inside.svc.get("u1", "p1")).id).toBe("p1");
    const outside = make({ perms: { t1: [] }, projects: ["pr2"] });
    expect(await outside.svc.list("u1")).toEqual([]);
    await expect(outside.svc.get("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(outside.svc.listRuns("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    const gone = make({ perms: { t1: [] }, projects: ["pr1"] });
    gone.prisma.application.findMany.mockResolvedValue([]); // the app was deleted: its backup is the team's now
    expect(await gone.svc.list("u1")).toEqual([]);
  });

  it("update re-checks the destination only when it or the target changes, re-syncs the schedule and re-arms the watchdog", async () => {
    const t = make();
    await t.svc.update("u1", "p1", { name: "renamed" });
    expect(t.prisma.backupDestination.findUnique).not.toHaveBeenCalled();
    await t.svc.update("u1", "p1", { cron: "0 3 * * *", enabled: false });
    expect(t.scheduler.sync).toHaveBeenLastCalledWith(expect.objectContaining({ cron: "0 3 * * *", enabled: false }));
    expect(t.alerts.onScheduleChanged).toHaveBeenCalledWith("object", "p1");
    await expect(t.svc.update("u1", "p1", { targetBucket: "db-backups" })).rejects.toThrow(/separate bucket/);
  });

  it("run now delegates to the runner as a manual run by the caller; delete unschedules and removes the helper of a live run", async () => {
    const t = make();
    await t.svc.runNow("u1", "p1");
    expect(t.runner.start).toHaveBeenCalledWith("p1", "manual", "u1");
    t.prisma.objectBackupRun.findMany.mockResolvedValueOnce([{ id: "r9" }] as never);
    await t.svc.remove("u1", "p1");
    expect(t.scheduler.unschedule).toHaveBeenCalledWith("p1");
    expect(t.runner.cleanup).toHaveBeenCalledWith("s1", "r9");
    expect(t.prisma.objectBackupPolicy.delete).toHaveBeenCalled();
  });

  it("restore needs the typed confirmation (the target bucket's name), a bucket of the policy, and defaults to NO overwrite", async () => {
    const t = make();
    const body = (o: Record<string, unknown>) => RestoreObjectBackupSchema.parse({ bucket: "data", targetBucket: "data-restored", confirm: "data-restored", ...o });
    expect(RestoreObjectBackupSchema.parse({ bucket: "data", targetBucket: "x-y", confirm: "x-y" }).overwrite).toBe(false);
    await expect(t.svc.restore("u1", "p1", body({ confirm: "yes" }))).rejects.toThrow(/confirmation/);
    await expect(t.svc.restore("u1", "p1", body({ bucket: "other-bucket" }))).rejects.toThrow(/not part of the policy/);
    expect(t.runner.start).not.toHaveBeenCalled();
    await t.svc.restore("u1", "p1", body({ prefix: "uploads/2026/" }));
    expect(t.runner.start).toHaveBeenCalledWith("p1", "manual", "u1", { bucket: "data", targetBucket: "data-restored", prefix: "uploads/2026/", overwrite: false });
    await t.svc.restore("u1", "p1", body({ overwrite: true }));
    expect(t.runner.start).toHaveBeenLastCalledWith("p1", "manual", "u1", expect.objectContaining({ overwrite: true, prefix: "" }));
  });

  it("source discovery: MinIO apps of the teams where the caller has `backups`; the bucket probe needs the same right", async () => {
    const t = make();
    const c = await t.svc.candidates("u1");
    expect(c).toEqual([{ appId: "a1", teamId: "t1", appName: "minio-xcinex", serverId: "s1", serverName: "xcinex prod", source: "COMPOSE", services: ["minio-xcinex"] }]);
    expect(JSON.stringify(c)).not.toMatch(/env|secret|password/i);
    expect(await make({ perms: { t1: [] } }).svc.candidates("u1")).toEqual([]);
    expect(await t.svc.sourceBuckets("u1", "a1", 9000, null)).toMatchObject({ buckets: ["data"], reachable: true });
    await expect(make({ perms: { t1: [] } }).svc.sourceBuckets("u1", "a1", 9000, null)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ app: { ...MINIO_APP, composeAdopt: null, source: "IMAGE", image: "nginx" } }).svc.sourceBuckets("u1", "a1", 9000, null)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("dto", () => {
  it("defaults: nightly 01:00 UTC, 20 MiB/s, all buckets; the cron may not run more often than hourly", () => {
    const p = CreateObjectBackupSchema.parse({ appId: "a", name: "n", destinationId: "d", targetBucket: "abc-bucket" });
    expect(p).toMatchObject({ cron: "0 1 * * *", uploadLimitMiBps: 20, buckets: [], sourcePort: 9000, enabled: true });
    expect(() => CreateObjectBackupSchema.parse({ appId: "a", name: "n", destinationId: "d", targetBucket: "abc-bucket", cron: "*/5 * * * *" })).toThrow();
    expect(() => CreateObjectBackupSchema.parse({ appId: "a", name: "n", destinationId: "d", targetBucket: "abc-bucket", uploadLimitMiBps: 0 })).toThrow();
    expect(() => CreateObjectBackupSchema.parse({ appId: "a", name: "n", destinationId: "d", targetBucket: "Bad Bucket" })).toThrow();
  });

  it("the prefix is normalised to path segments and refuses traversal and metacharacters", () => {
    const parse = (targetPrefix: string) => CreateObjectBackupSchema.safeParse({ appId: "a", name: "n", destinationId: "d", targetBucket: "abc-bucket", targetPrefix });
    expect(parse("/team/srv").success && parse("/team/srv").data!.targetPrefix).toBe("team/srv/");
    expect(parse("").success && parse("").data!.targetPrefix).toBe("");
    expect(parse("../x").success).toBe(false);
    expect(parse("a$(id)").success).toBe(false);
    expect(parse("a;b").success).toBe(false);
    expect(parse("a b/c").success && parse("a b/c").data!.targetPrefix).toBe("a b/c/");
  });
});
