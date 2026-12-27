import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app-config";
import { CryptoService } from "../src/crypto/crypto.service";
import { JobPingService } from "../src/monitors/job-ping.service";
import { PrismaService } from "../src/prisma/prisma.service";

const MIN = 60_000;

/** Monitors that wait for a scheduled job's ping, against a real database and the real routes. */
describe("Job pings (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: JobPingService;
  let token = "";
  let teamId = "";
  let channelId = "";
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const email = `job-${stamp}@tugra.test`;
  const viewerEmail = `job-viewer-${stamp}@tugra.test`;
  let viewer = "";

  const srv = () => app.getHttpServer();
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const create = async (body: object = {}) =>
    (await request(srv()).post("/api/v1/monitors").set(as(token)).send({ name: "backup", type: "HEARTBEAT", everySec: 3600, graceSec: 300, teamId, channelIds: [channelId], ...body }).expect(201)).body as { id: string };
  const view = async (id: string, t = token) => (await request(srv()).get(`/api/v1/monitors/${id}`).set(as(t)).expect(200)).body;
  const urlOf = async (id: string) => new URL((await request(srv()).get(`/api/v1/monitors/${id}/ping-url`).set(as(token)).expect(200)).body.url).pathname;
  const history = (id: string) => prisma.heartbeat.findMany({ where: { monitorId: id }, orderBy: { ts: "asc" } });
  const alerts = async (id: string) => {
    const rows = await prisma.notificationDelivery.findMany({ where: { channelId }, orderBy: { createdAt: "asc" } });
    return rows.filter((r) => r.summary.includes(names.get(id)!)).map((r) => r.event);
  };
  const names = new Map<string, string>();
  const named = async (name: string, body: object = {}) => {
    const m = await create({ name, ...body });
    names.set(m.id, name);
    return m.id;
  };
  /** Moves a monitor's clock back, as if `ms` had passed since its last ping. */
  const age = async (id: string, ms: number) => {
    const j = await prisma.jobPing.findUniqueOrThrow({ where: { monitorId: id } });
    const back = (d: Date | null) => (d ? new Date(d.getTime() - ms) : null);
    await prisma.jobPing.update({ where: { monitorId: id }, data: { lastPingAt: back(j.lastPingAt), nextExpectedAt: back(j.nextExpectedAt) } });
  };
  const sent = () => prisma.notificationDelivery.updateMany({ where: { channelId }, data: { status: "SENT", attempts: 1 } });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication({ rawBody: true });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    jobs = app.get(JobPingService);
    const reg = await request(srv()).post("/api/v1/auth/register").send({ email, password: "supersecret123", name: "Job" }).expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirstOrThrow({ where: { userId: reg.body.user.id } })).teamId;
    const crypto = app.get(CryptoService);
    // a loopback address: the SSRF guard refuses the send before any connection
    channelId = (await prisma.notificationChannel.create({ data: { name: "c", type: "webhook", teamId, configEnc: crypto.encrypt(JSON.stringify({ url: "http://127.0.0.1:9/hook" })) } })).id;
    const other = await request(srv()).post("/api/v1/auth/register").send({ email: viewerEmail, password: "supersecret123", name: "V" }).expect(201);
    viewer = other.body.tokens.accessToken;
    await prisma.membership.create({ data: { userId: other.body.user.id, teamId, role: "VIEWER" } });
    await jobs.tick(); // the first look of this process is over
  });

  afterAll(async () => {
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { in: [email, viewerEmail] } } }).catch(() => undefined);
    await app.close();
  });

  it("waits for the first ping without calling the job up or down, however long that takes", async () => {
    const id = await named("never");
    expect(await view(id)).toMatchObject({ type: "HEARTBEAT", status: "PENDING", metric: null, target: "", job: { state: "waiting", lastPingAt: null, everySec: 3600 } });
    await jobs.tick(new Date(Date.now() + 48 * 60 * MIN));
    await jobs.tick();
    expect(await view(id)).toMatchObject({ status: "PENDING", job: { state: "waiting" } });
    expect(await history(id)).toHaveLength(0);
    expect(await alerts(id)).toEqual([]);
  });

  it("is up on a ping, late inside the grace time, down once after it, and up again on the next ping", async () => {
    const id = await named("nightly");
    const url = await urlOf(id);
    await request(srv()).get(`${url}?ms=1500`).expect(200, { ok: true });
    expect(await view(id)).toMatchObject({ status: "UP", job: { state: "up" } });
    expect(await history(id)).toMatchObject([{ status: "UP", ms: 1500, msg: null }]);

    await age(id, 62 * MIN);
    await jobs.tick();
    expect(await view(id)).toMatchObject({ status: "UP", job: { state: "late" } });
    expect(await alerts(id)).toEqual([]);

    await age(id, 5 * MIN);
    await jobs.tick();
    await jobs.tick();
    expect(await view(id)).toMatchObject({ status: "DOWN", job: { state: "down", failed: false } });
    expect(await alerts(id)).toEqual(["monitor_down"]);
    expect((await history(id)).map((h) => [h.status, h.cause, h.important])).toEqual([["UP", null, false], ["DOWN", "job:missed", true]]);

    await sent();
    await request(srv()).post(url).expect(200);
    expect(await view(id)).toMatchObject({ status: "UP", job: { state: "up" } });
    expect(await alerts(id)).toEqual(["monitor_down", "monitor_up"]);
  });

  it("goes down at once when the job reports a failure, keeps the masked end of its output, and does not put it in the alert", async () => {
    const id = await named("failing");
    const url = await urlOf(id);
    await request(srv()).post(url).expect(200);
    const output = `${"x".repeat(300_000)}\npg_dump: error\nPGPASSWORD=correct-horse-battery\n`;
    await request(srv()).post(`${url}/fail`).set("Content-Type", "application/x-www-form-urlencoded").send(output).expect(200);
    expect(await view(id)).toMatchObject({ status: "DOWN", job: { state: "down", failed: true } });
    const last = (await history(id)).at(-1)!;
    expect(last).toMatchObject({ status: "DOWN", cause: "job:failed" });
    expect(last.msg).toContain("pg_dump: error");
    expect(last.msg).not.toContain("correct-horse");
    expect(await alerts(id)).toEqual(["monitor_down"]);
    const delivery = await prisma.notificationDelivery.findFirstOrThrow({ where: { channelId, summary: { contains: "failing" } } });
    expect(JSON.stringify(delivery)).not.toContain("pg_dump");
  });

  it("a ping that came while the hub was stopped raises no false alarm", async () => {
    const id = await named("restart");
    await request(srv()).get(await urlOf(id)).expect(200);
    // the hub stopped 70 minutes ago, 10 minutes before the ping was due, and starts now
    await age(id, 120 * MIN);
    await prisma.jobPing.update({ where: { monitorId: id }, data: { watchedAt: new Date(Date.now() - 70 * MIN) } });
    const { MonitorRunnerService } = await import("../src/monitors/runner.service");
    const restarted = new JobPingService(prisma, app.get(MonitorRunnerService), app.get(CryptoService));
    await restarted.tick();
    await restarted.tick();
    expect(await view(id)).toMatchObject({ status: "UP", job: { state: "up" } });
    expect(await alerts(id)).toEqual([]);
    // a job that is really gone is still found out, one window later
    await age(id, 66 * MIN);
    await restarted.tick();
    expect(await alerts(id)).toEqual(["monitor_down"]);
  });

  it("a restart in the grace time does not put off the alert for a job that did not run", async () => {
    const id = await named("quick-restart");
    await request(srv()).get(await urlOf(id)).expect(200);
    await age(id, 62 * MIN);
    await prisma.jobPing.update({ where: { monitorId: id }, data: { watchedAt: new Date(Date.now() - 20_000) } });
    const { MonitorRunnerService } = await import("../src/monitors/runner.service");
    const restarted = new JobPingService(prisma, app.get(MonitorRunnerService), app.get(CryptoService));
    await restarted.tick();
    expect(await view(id)).toMatchObject({ status: "UP", job: { state: "late" } });
    await age(id, 5 * MIN);
    await restarted.tick();
    expect(await alerts(id)).toEqual(["monitor_down"]);
  });

  it("a failure with more output than the hub reads is still a failure", async () => {
    const id = await named("long-log");
    const url = await urlOf(id);
    await request(srv()).post(`${url}/fail`).set("Content-Type", "application/x-www-form-urlencoded").send("x".repeat(9 * 1024 * 1024)).expect(200);
    expect(await view(id)).toMatchObject({ status: "DOWN", job: { failed: true } });
  });

  it("a member who does not see the monitor gets no address, whatever else they may do", async () => {
    const id = await named("hidden");
    const mail = `job-scoped-${stamp}@tugra.test`;
    const reg = await request(srv()).post("/api/v1/auth/register").send({ email: mail, password: "supersecret123", name: "S" }).expect(201);
    try {
      const role = await prisma.teamRole.create({ data: { teamId, name: `watch-${stamp}`, permissions: [], projectScoped: true, projectPermissions: ["apps:deploy"] } });
      await prisma.membership.create({ data: { userId: reg.body.user.id, teamId, role: "VIEWER", teamRoleId: role.id, restrictedAccess: true } });
      for (const call of [request(srv()).get(`/api/v1/monitors/${id}`), request(srv()).get(`/api/v1/monitors/${id}/ping-url`), request(srv()).post(`/api/v1/monitors/${id}/ping-url`)]) {
        await call.set(as(reg.body.tokens.accessToken)).expect(403);
      }
    } finally {
      await prisma.user.deleteMany({ where: { email: mail } });
    }
  });

  it("a ping and a look at the same moment never leave a pinged job down", async () => {
    const id = await named("race");
    const url = await urlOf(id);
    await request(srv()).get(url).expect(200);
    for (let i = 0; i < 5; i++) {
      await age(id, 70 * MIN);
      await Promise.all([jobs.tick(), request(srv()).get(url).expect(200)]);
      expect((await view(id)).status).toBe("UP");
    }
  });

  it("replacing the address ends the old one at once", async () => {
    const id = await named("rotate");
    const old = await urlOf(id);
    const next = new URL((await request(srv()).post(`/api/v1/monitors/${id}/ping-url`).set(as(token)).expect(200)).body.url).pathname;
    expect(next).not.toBe(old);
    await request(srv()).get(old).expect(404);
    await request(srv()).get(next).expect(200);
    await request(srv()).get("/webhooks/heartbeat/nope").expect(404);
    const row = await prisma.jobPing.findUniqueOrThrow({ where: { monitorId: id } });
    expect(JSON.stringify(row)).not.toContain(next.split("/").pop());
  });

  it("a member who may only read sees the state, never the address", async () => {
    const id = await named("readonly");
    const seen = await view(id, viewer);
    expect(seen).toMatchObject({ canWrite: false, job: { state: "waiting" } });
    expect(JSON.stringify(seen)).not.toMatch(/webhooks|token/i);
    await request(srv()).get(`/api/v1/monitors/${id}/ping-url`).set(as(viewer)).expect(403);
    await request(srv()).post(`/api/v1/monitors/${id}/ping-url`).set(as(viewer)).expect(403);
  });

  it("a paused monitor takes a ping without recording it; resuming starts a new window", async () => {
    const id = await named("paused");
    const url = await urlOf(id);
    await request(srv()).get(url).expect(200);
    await request(srv()).put(`/api/v1/monitors/${id}`).set(as(token)).send({ enabled: false }).expect(200);
    await age(id, 300 * MIN);
    await request(srv()).get(url).expect(200);
    await jobs.tick();
    expect(await history(id)).toHaveLength(1);
    const back = (await request(srv()).put(`/api/v1/monitors/${id}`).set(as(token)).send({ enabled: true, cron: "0 3 * * *", timezone: "Europe/Istanbul" }).expect(200)).body;
    expect(back).toMatchObject({ status: "UP", job: { state: "up", everySec: null, cron: "0 3 * * *", timezone: "Europe/Istanbul" } });
    await jobs.tick();
    expect(await alerts(id)).toEqual([]);
  });

  it("the status page says no data before the first ping, up while the job is late, and shows neither address nor output", async () => {
    const waiting = await named("page-waiting");
    const late = await named("page-late");
    const url = await urlOf(late);
    await request(srv()).post(url).send("job output here").expect(200);
    await age(late, 62 * MIN);
    const slug = `job-${stamp}`;
    await request(srv())
      .put(`/api/v1/teams/${teamId}/status-page`)
      .set(as(token))
      .send({ slug, title: "S", enabled: true, monitors: [{ monitorId: waiting }, { monitorId: late }] })
      .expect(200);
    const page = (await request(srv()).get(`/api/v1/public/status/${slug}`).expect(200)).body;
    expect(page.monitors.map((m: { name: string; status: string }) => [m.name, m.status])).toEqual([["page-waiting", "waiting"], ["page-late", "up"]]);
    expect(page.overall).toBe("operational");
    expect(JSON.stringify(page)).not.toMatch(/webhooks|job output/);
  });
});
