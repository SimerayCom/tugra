import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { CryptoService } from "../src/crypto/crypto.service";

describe("Monitors + Channels (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `mon-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "Mon" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;
  });

  afterAll(async () => {
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  let monitorId = "";

  it("creates an HTTP monitor and checks it UP against the hub's own /health", async () => {
    const res = await request(app.getHttpServer())
      .post("/monitors")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "self", type: "HTTP", target: `http://127.0.0.1:${port}/health`, teamId })
      .expect(201);
    monitorId = res.body.id;
    expect(res.body.canWrite).toBe(true);

    const check = await request(app.getHttpServer())
      .post(`/monitors/${monitorId}/check`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(check.body.status).toBe("UP");

    const beats = await request(app.getHttpServer())
      .get(`/monitors/${monitorId}/heartbeats`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(beats.body.length).toBeGreaterThanOrEqual(1);
    expect(beats.body[beats.body.length - 1].status).toBe("UP");
  });

  it("creates a METRIC (disk threshold) monitor and checks it", async () => {
    // A METRIC monitor must target a server that belongs to the team (authz, assertTeamOwnsTargets),
    // so create a real one first instead of a made-up id.
    const srv = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "metric-box", teamId })
      .expect(201);
    const serverId = srv.body.server.id;
    const res = await request(app.getHttpServer())
      .post("/monitors")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "disk-watch", type: "METRIC", serverId, metric: "DISK", thresholdPct: 80, teamId })
      .expect(201);
    expect(res.body.type).toBe("METRIC");
    expect(res.body.metric).toBe("DISK");
    expect(res.body.thresholdPct).toBe(80);

    const check = await request(app.getHttpServer())
      .post(`/monitors/${res.body.id}/check`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    // no metrics for this server yet → no false alarm
    expect(check.body.status).toBe("UP");
  });

  it("rejects a METRIC monitor missing threshold", async () => {
    await request(app.getHttpServer())
      .post("/monitors")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "bad", type: "METRIC", serverId: "s", metric: "CPU", teamId })
      .expect(400);
  });

  it("lists monitors cross-team", async () => {
    const res = await request(app.getHttpServer())
      .get("/monitors")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.body.some((m: { id: string }) => m.id === monitorId)).toBe(true);
  });

  it("creates and lists a webhook channel", async () => {
    await request(app.getHttpServer())
      .post("/channels")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "hook", type: "webhook", teamId, config: { url: "https://example.com/hook" } })
      .expect(201);

    const res = await request(app.getHttpServer())
      .get("/channels")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.body.some((c: { name: string }) => c.name === "hook")).toBe(true);
  });

  it("T7 (real PostgreSQL): a recovery after a hub that stopped mid-fire goes only where the outage was SENT, and the queued one follows once it is", async () => {
    // The channels point at a loopback address: the SSRF guard refuses the send before any connection, so nothing leaves the test.
    const crypto = app.get(CryptoService);
    const mon = await request(app.getHttpServer())
      .post("/monitors")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "t7", type: "HTTP", target: `http://127.0.0.1:${port}/health`, teamId })
      .expect(201);
    const id = mon.body.id as string;
    const ch: string[] = [];
    for (const n of ["t7-a", "t7-b", "t7-c"]) {
      const c = await prisma.notificationChannel.create({ data: { name: n, type: "webhook", teamId, configEnc: crypto.encrypt(JSON.stringify({ url: "http://127.0.0.1:9/hook" })) } });
      await prisma.monitorChannel.create({ data: { monitorId: id, channelId: c.id } });
      ch.push(c.id);
    }
    const outageKey = `o-${id}`;
    // The stopped hub had written the outage, handed it to a (SENT) and b (still queued), never reached c, and its claim ran out.
    await prisma.notificationDelivery.createMany({
      data: [
        { channelId: ch[0], event: "monitor_down", level: "failure", title: "down", summary: "down", status: "SENT", attempts: 1, alertKey: outageKey },
        { channelId: ch[1], event: "monitor_down", level: "failure", title: "down", summary: "down", status: "PENDING", attempts: 0, alertKey: outageKey },
      ],
    });
    await prisma.monitor.update({
      where: { id },
      data: {
        status: "DOWN", failCount: 1, downCount: 1, recoveryChecks: 1,
        alertPending: { status: "DOWN", channels: null, at: new Date(Date.now() - 120_000).toISOString(), id: outageKey, owner: "stopped", until: new Date(Date.now() - 1000).toISOString() },
      },
    });
    const ups = async () => (await prisma.notificationDelivery.findMany({ where: { channelId: { in: ch }, event: "monitor_up" } })).map((d) => d.channelId).sort();

    const first = await request(app.getHttpServer()).post(`/monitors/${id}/check`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(first.body.status).toBe("UP");
    expect(await ups()).toEqual([ch[0]]);
    const waiting = (await prisma.monitor.findUnique({ where: { id } }))!.alertPending as { status: string; channels: string[]; waiting: string[]; handed?: string[] };
    expect(waiting).toMatchObject({ status: "UP", channels: [], waiting: [ch[1]] });
    expect(waiting.handed).toEqual([ch[0]]); // the hand-over record was written with a jsonb compare-and-set

    await request(app.getHttpServer()).post(`/monitors/${id}/check`).set("Authorization", `Bearer ${token}`).expect(200); // b still queued
    expect(await ups()).toEqual([ch[0]]);

    await prisma.notificationDelivery.updateMany({ where: { alertKey: outageKey, channelId: ch[1] }, data: { status: "SENT" } });
    await request(app.getHttpServer()).post(`/monitors/${id}/check`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(await ups()).toEqual([ch[0], ch[1]].sort());
    expect((await prisma.monitor.findUnique({ where: { id } }))!.alertPending).toBeNull();
    const recoveryRows = await prisma.notificationDelivery.findMany({ where: { channelId: { in: ch }, event: "monitor_up" } });
    expect(new Set(recoveryRows.map((r) => r.alertKey)).size).toBe(1); // one recovery alert: the follow-up to b carries the same key
  });

  it("rejects an unsupported channel type", async () => {
    await request(app.getHttpServer())
      .post("/channels")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "x", type: "carrier-pigeon", teamId, config: {} })
      .expect(400);
  });
});
