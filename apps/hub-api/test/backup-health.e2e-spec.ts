import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";

const HOUR = 3_600_000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);

/** The counts of the backup health page over data whose state is known, who sees them, and the bulk fix. */
describe("Backup health (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const users: Record<string, { id: string; token: string; teamId: string }> = {};
  const db: Record<string, string> = {};
  let teamId = "";
  let offsite = "";
  let appId = "";

  const call = (who: string, method: "get" | "post", path: string, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set("Authorization", `Bearer ${users[who].token}`);
    return body ? r.send(body) : r;
  };
  const health = async (who: string) => (await call(who, "get", "/backup-health").expect(200)).body;
  type Row = { databaseId: string; name: string; state: string; problems: string[]; unknown: string | null; canWrite: boolean };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.init();
    for (const who of ["owner", "viewer", "scoped", "stranger"]) {
      const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `bh-${who}-${run}@tugra.test`, password: "supersecret123" }).expect(201);
      const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
      users[who] = { id: r.body.user.id, token: r.body.tokens.accessToken, teamId: m.teamId };
    }
    teamId = users.owner.teamId;
    const server = await prisma.server.create({ data: { name: "bh-node", teamId, publicIp: "203.0.113.7", status: "ONLINE", lastSeenAt: new Date(), enrollToken: `bh-${run}` } });
    offsite = (await prisma.backupDestination.create({ data: { teamId, name: "offsite", type: "S3", s3Endpoint: "https://s3.example.com", encryptionEnabled: true } })).id;
    const onServer = (await prisma.backupDestination.create({ data: { teamId, name: "on-server", type: "S3", s3Endpoint: "http://203.0.113.7:9000" } })).id;
    const envs: Record<string, string> = {};
    for (const name of ["one", "two"]) {
      const project = await prisma.project.create({ data: { name, teamId } });
      envs[name] = (await prisma.environment.create({ data: { name: "production", projectId: project.id } })).id;
      if (name === "two") await prisma.membership.create({ data: { userId: users.scoped.id, teamId, role: "VIEWER", restrictedAccess: true, accessedProjects: [project.id] } });
    }
    await prisma.membership.create({ data: { userId: users.viewer.id, teamId, role: "VIEWER" } });

    const add = async (name: string, o: { engine?: "POSTGRES" | "LIBSQL"; status?: "NEW" | "RUNNING"; every?: number; ok?: [number, string | null]; pass?: number; fail?: number; cut?: number; env?: string }) => {
      const row = await prisma.database.create({
        data: { name, engine: o.engine ?? "POSTGRES", version: "16", image: "postgres:16-alpine", port: 5432, credentials: "x", serverId: server.id, teamId, environmentId: envs[o.env ?? "one"], status: o.status ?? "RUNNING", backupEnabled: !!o.every, backupIntervalHours: o.every ?? null },
      });
      db[name] = row.id;
      const backup = o.ok && (await prisma.backup.create({ data: { databaseId: row.id, status: "SUCCESS", filename: "a.gz", path: "/x", createdBy: "scheduler", destinationId: o.ok[1], sizeBytes: 2048n, createdAt: ago(o.ok[0]), completedAt: ago(o.ok[0]) } }));
      for (const [h, status, exitCode] of [[o.pass, "SUCCESS", 0], [o.fail, "FAILED", 1], [o.cut, "FAILED", null]] as const)
        if (h) await prisma.restore.create({ data: { databaseId: row.id, backupId: backup ? backup.id : null, kind: "VERIFY", status, exitCode, createdBy: "scheduler", createdAt: ago(h), completedAt: ago(h) } });
    };
    await add("bare", {});
    await add("late", { every: 24, ok: [72, null] });
    await add("good", { every: 24, ok: [2, offsite], pass: 24, env: "two" });
    await add("bad-test", { every: 24, ok: [2, offsite], pass: 48, fail: 3 });
    await add("cut-test", { every: 24, ok: [2, offsite], pass: 24, cut: 1 });
    await add("beside", { every: 24, ok: [2, onServer], pass: 24 });
    await add("waiting", { every: 24 });
    await add("gone", { every: 24, ok: [2, "deleted-destination"], pass: 24 });
    await add("lib", { engine: "LIBSQL" });
    await add("unstarted", { status: "NEW" });

    const a = await prisma.application.create({ data: { name: "shop", teamId, serverId: server.id, environmentId: envs.one, status: "RUNNING", env: [], volumes: [{ name: "data", path: "/data" }, { name: "cache", path: "/cache" }, { name: "late", path: "/late" }], volumeBackupEnabled: true, volumeBackupIntervalHours: 24 } });
    appId = a.id;
    await prisma.volumeBackupPolicy.create({ data: { appId, volumeName: "cache", enabled: false } });
    await prisma.volumeBackup.create({ data: { appId, volumeName: "data", status: "SUCCESS", filename: "a", path: "/x", destinationId: offsite, createdBy: "scheduler", createdAt: ago(2), completedAt: ago(2) } });
    await prisma.volumeBackup.create({ data: { appId, volumeName: "late", status: "SUCCESS", filename: "a", path: "/x", createdBy: "scheduler", createdAt: ago(72), completedAt: ago(72) } });
    await prisma.application.create({ data: { name: "blog", teamId, serverId: server.id, environmentId: envs.one, status: "RUNNING", env: [], volumes: [{ name: "files", path: "/f" }] } });
  });

  afterAll(async () => {
    await prisma.team.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.teamId) } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.id) } } }).catch(() => undefined);
    await app.close();
  });

  it("counts exactly what is wrong, and shows nothing unknown as healthy", async () => {
    const { databases } = await health("owner");
    const by = Object.fromEntries(databases.map((d: Row) => [d.name, [d.state, d.problems, d.unknown]]));
    expect(by).toEqual({
      bare: ["problem", ["no_schedule", "test_missing"], null],
      late: ["problem", ["overdue", "same_server", "test_missing"], null],
      good: ["healthy", [], null],
      "bad-test": ["problem", ["test_failed"], null],
      "cut-test": ["healthy", [], null],
      beside: ["problem", ["same_server"], null],
      waiting: ["problem", ["test_missing"], "first_backup_pending"],
      gone: ["unknown", [], "destination_removed"],
      lib: ["not_supported", [], null],
      unstarted: ["not_started", [], null],
    });
    const good = databases.find((d: Row) => d.name === "good");
    expect(good).toMatchObject({ place: "remote", destination: "offsite", encrypted: true, lastBackupBytes: "2048", serverName: "bh-node", serverOnline: true, lastTest: { result: "passed" }, testable: true, nextBackupAt: expect.any(String), canWrite: true });
    expect(databases.find((d: Row) => d.name === "cut-test").lastTest.result).toBe("interrupted");
    expect(databases.find((d: Row) => d.name === "gone")).toMatchObject({ place: "removed", encrypted: null });
  });

  it("says when the server is not connected: nothing can start there", async () => {
    await prisma.server.updateMany({ where: { name: "bh-node", teamId }, data: { status: "OFFLINE" } });
    const { databases, volumes } = await health("owner");
    expect([...databases, ...volumes].map((x: { serverOnline: boolean }) => x.serverOnline)).not.toContain(true);
    await prisma.server.updateMany({ where: { name: "bh-node", teamId }, data: { status: "ONLINE" } });
  });

  it("the volumes of an app are judged one by one; one the owner left out is not a problem", async () => {
    const { volumes } = await health("owner");
    expect(volumes.map((v: { appName: string; volume: string; state: string; problems: string[] }) => [v.appName, v.volume, v.state, v.problems])).toEqual([
      ["blog", "files", "problem", ["no_schedule"]],
      ["shop", "data", "healthy", []],
      ["shop", "cache", "excluded", []],
      ["shop", "late", "problem", ["overdue", "same_server"]],
    ]);
  });

  it("a reader sees it without being able to change it, a member of one project sees only that project, another team none of it", async () => {
    const seen = await health("viewer");
    expect(seen.databases).toHaveLength(10);
    expect([...seen.databases, ...seen.volumes].some((d: Row) => d.canWrite)).toBe(false);
    const scoped = await health("scoped");
    expect(scoped.databases.filter((d: Row) => Object.values(db).includes(d.databaseId)).map((d: Row) => d.name)).toEqual(["good"]);
    expect(scoped.volumes).toEqual([]);
    expect(await health("stranger")).toEqual({ databases: [], volumes: [] });
  });

  it("fixes many at once with an answer for each, and leaves alone what was not asked for", async () => {
    await prisma.database.update({ where: { id: db.beside }, data: { pitrEnabled: true, backupDestinationId: null } });
    const ids = [db.bare, db.late, db.beside, db.lib, "nothing-here"];
    const res = (await call("owner", "post", "/backup-health/bulk", { databaseIds: ids, schedule: { cron: "0 3 * * *" }, destinationId: offsite }).expect(200)).body;
    expect(res.map((r: { databaseId: string; ok: boolean; error: string | null }) => [r.databaseId, r.ok, r.error])).toEqual([
      [db.bare, true, null],
      [db.late, true, null],
      [db.beside, false, "refused"],
      [db.lib, false, "refused"],
      ["nothing-here", false, "denied"],
    ]);
    expect(res[2].message).toMatch(/destination/);
    expect(await prisma.database.findUniqueOrThrow({ where: { id: db.bare } })).toMatchObject({ backupEnabled: true, backupCron: "0 3 * * *", backupDestinationId: offsite });
    // only the destination: the schedule stays, and a database without one does not get one
    await prisma.database.update({ where: { id: db.bare }, data: { backupEnabled: false, backupCron: null } });
    await call("owner", "post", "/backup-health/bulk", { databaseIds: [db.good, db.bare], destinationId: null }).expect(200);
    expect(await prisma.database.findUniqueOrThrow({ where: { id: db.good } })).toMatchObject({ backupEnabled: true, backupIntervalHours: 24, backupDestinationId: null });
    expect((await prisma.database.findUniqueOrThrow({ where: { id: db.bare } })).backupEnabled).toBe(false);
    await call("owner", "post", "/backup-health/bulk", { databaseIds: [db.good] }).expect(400);
  });

  it("a reader, a member without the project and another team change nothing, all told the same", async () => {
    const before = await prisma.database.findUniqueOrThrow({ where: { id: db.late } });
    for (const who of ["viewer", "scoped", "stranger"]) {
      const res = (await call(who, "post", "/backup-health/bulk", { databaseIds: [db.late], schedule: { intervalHours: 1 } }).expect(200)).body;
      expect(res).toEqual([{ databaseId: db.late, ok: false, error: "denied", message: null }]);
    }
    expect(await prisma.database.findUniqueOrThrow({ where: { id: db.late } })).toEqual(before);
  });
});
