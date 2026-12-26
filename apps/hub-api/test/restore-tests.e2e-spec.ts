import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";

/** Who may see and change the scheduled restore tests, and what a new and an older team start with. */
describe("Restore test settings (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const users: Record<string, { id: string; token: string; teamId: string }> = {};
  const db: Record<string, string> = {};
  let teamId = "";

  const call = (who: string, method: "get" | "put" | "post", path: string, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set("Authorization", `Bearer ${users[who].token}`);
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.init();
    for (const who of ["owner", "viewer", "scoped", "stranger"]) {
      const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `rt-${who}-${run}@tugra.test`, password: "supersecret123" }).expect(201);
      const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
      users[who] = { id: r.body.user.id, token: r.body.tokens.accessToken, teamId: m.teamId };
    }
    teamId = users.owner.teamId;
    const server = await prisma.server.create({ data: { name: "rt-node", teamId, enrollToken: `rt-${run}-${Math.random()}` } });
    for (const name of ["seen", "hidden"]) {
      const project = await prisma.project.create({ data: { name, teamId } });
      const env = await prisma.environment.create({ data: { name: "production", projectId: project.id } });
      const row = await prisma.database.create({ data: { name: `${name}-pg`, engine: "POSTGRES", version: "16", image: "postgres:16-alpine", port: 5432, credentials: "x", serverId: server.id, teamId, environmentId: env.id } });
      db[name] = row.id;
      if (name === "seen") await prisma.membership.create({ data: { userId: users.scoped.id, teamId, role: "VIEWER", restrictedAccess: true, accessedProjects: [project.id] } });
    }
    await prisma.membership.create({ data: { userId: users.viewer.id, teamId, role: "VIEWER" } });
  });

  afterAll(async () => {
    await prisma.team.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.teamId) } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.id) } } }).catch(() => undefined);
    await app.close();
  });

  const team = async (who: string) => (await call(who, "get", "/backup-health/restore-tests").expect(200)).body.find((t: { teamId: string }) => t.teamId === teamId);

  it("a new team has them on: its databases are tested weekly without any setting, and there is no notice", async () => {
    const t = await team("owner");
    expect(t).toMatchObject({ enabled: true, cron: null, notice: false, canWrite: true });
    expect(t.databases).toHaveLength(2);
    for (const d of t.databases) expect(d).toMatchObject({ mode: "default", active: true, scheduleFrom: "default", nextRun: expect.any(String) });
    // nothing is written on the row: a hub that goes back to an older version reads this column alone
    expect(await prisma.database.findUniqueOrThrow({ where: { id: db.seen } })).toMatchObject({ verifyEnabled: false, restoreTestMode: null });
  });

  it("an older team has them off and one notice; turning them on answers it", async () => {
    await prisma.team.update({ where: { id: teamId }, data: { restoreTestEnabled: false, restoreTestNotice: true } });
    expect(await team("owner")).toMatchObject({ enabled: false, notice: true, nextRun: null });
    expect((await team("viewer")).notice).toBe(false);
    const on = await call("owner", "put", "/backup-health/restore-tests", { teamId, enabled: true, cron: "0 3 * * 1" }).expect(200);
    expect(on.body).toMatchObject({ enabled: true, notice: false, cron: "0 3 * * 1", nextRun: expect.any(String) });
    expect(on.body.databases[0]).toMatchObject({ active: true, scheduleFrom: "team" });
  });

  it("a dismissed notice stays away for the team", async () => {
    await prisma.team.update({ where: { id: teamId }, data: { restoreTestEnabled: false, restoreTestNotice: true } });
    await call("owner", "post", "/backup-health/restore-tests/dismiss-notice", { teamId }).expect(200);
    expect(await team("owner")).toMatchObject({ enabled: false, notice: false });
  });

  it("a database says off, on and default for itself", async () => {
    await prisma.team.update({ where: { id: teamId }, data: { restoreTestEnabled: true } });
    const set = (body: object) => call("owner", "put", `/databases/${db.seen}/verify-config`, body).expect(200);
    const one = async () => (await call("owner", "get", `/databases/${db.seen}/restore-test`).expect(200)).body;
    await set({ enabled: false });
    expect(await one()).toMatchObject({ mode: "off", active: false, nextRun: null });
    await set({ enabled: true, intervalHours: 24 });
    expect(await one()).toMatchObject({ mode: "on", active: true, scheduleFrom: "database", intervalHours: 24 });
    await set({ enabled: false, mode: "default" });
    expect(await one()).toMatchObject({ mode: "default", active: true });
  });

  it("may not run more often than every 12 hours", async () => {
    await call("owner", "put", "/backup-health/restore-tests", { teamId, enabled: true, cron: "0 * * * *" }).expect(400);
  });

  it("shows a database's runs with the skipped ones among them, and the raw output only to someone who may run tests", async () => {
    const backup = await prisma.backup.create({ data: { databaseId: db.seen, status: "SUCCESS", filename: "a.dump.gz", path: "/x", createdBy: "scheduler", sizeBytes: 2048n } });
    const bad = await prisma.restore.create({
      data: { databaseId: db.seen, backupId: backup.id, kind: "VERIFY", status: "FAILED", exitCode: 1, errorTail: "pg_restore: error", createdBy: "scheduler", createdAt: new Date(Date.now() - 60_000), completedAt: new Date(), steps: [{ key: "start", state: "done", ms: 1000 }, { key: "restore", state: "failed", ms: null }] },
    });
    const skip = await prisma.restoreSkip.create({ data: { databaseId: db.seen, backupId: backup.id, reason: "no_disk", detail: { needBytes: 10, freeBytes: 1 }, createdBy: "scheduler" } });
    const other = await prisma.restore.create({ data: { databaseId: db.seen, kind: "RESTORE", status: "SUCCESS", createdBy: "u" } });
    for (const who of ["owner", "viewer", "scoped"]) {
      const list = (await call(who, "get", `/databases/${db.seen}/restore-tests`).expect(200)).body;
      expect(list.map((r: { id: string; result: string }) => [r.id, r.result])).toEqual([[skip.id, "skipped"], [bad.id, "failed"]]);
      expect(JSON.stringify(list)).not.toContain("pg_restore");
      const one = (await call(who, "get", `/databases/${db.seen}/restore-tests/${bad.id}`).expect(200)).body;
      expect(one).toMatchObject({ reason: "restore", serverOnline: false, canWrite: who === "owner", output: who === "owner" ? "pg_restore: error" : null, backup: { filename: "a.dump.gz", sizeBytes: "2048", destination: null } });
    }
    expect((await call("viewer", "get", `/databases/${db.seen}/restore-tests/${skip.id}`).expect(200)).body).toMatchObject({ result: "skipped", reason: "no_disk", needBytes: 10, steps: [] });
    // another kind of restore is not a test, and a run is found only under its own database
    await call("owner", "get", `/databases/${db.seen}/restore-tests/${other.id}`).expect(404);
    await call("owner", "get", `/databases/${db.hidden}/restore-tests/${bad.id}`).expect(404);
    for (const [who, id] of [["scoped", db.hidden], ["stranger", db.seen]]) {
      await call(who, "get", `/databases/${id}/restore-tests`).expect(403);
      await call(who, "get", `/databases/${id}/restore-tests/${bad.id}`).expect(403);
    }
  });

  it("a reader sees and changes nothing; a member of one project sees only its database; another team sees none of it", async () => {
    expect((await team("viewer")).databases).toHaveLength(2);
    expect(await team("viewer")).toMatchObject({ canWrite: false });
    expect((await team("scoped")).databases.map((d: { databaseId: string }) => d.databaseId)).toEqual([db.seen]);
    expect(await team("stranger")).toBeUndefined();
    await call("scoped", "get", `/databases/${db.hidden}/restore-test`).expect(403);
    await call("stranger", "get", `/databases/${db.seen}/restore-test`).expect(403);
    for (const who of ["viewer", "scoped", "stranger"]) {
      await call(who, "put", "/backup-health/restore-tests", { teamId, enabled: false }).expect(403);
      await call(who, "post", "/backup-health/restore-tests/dismiss-notice", { teamId }).expect(403);
    }
    expect((await prisma.team.findUniqueOrThrow({ where: { id: teamId } })).restoreTestEnabled).toBe(true);
  });
});
