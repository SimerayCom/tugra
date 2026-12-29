import { INestApplication } from "@nestjs/common";
import { unwrapHostScript } from "../src/common/host-exec";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Bulk ops (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `bulk-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let agent: WebSocket;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "Bulk" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("runs a command across selected servers and records per-server results", async () => {
    // create a server + enroll a simulated agent that echoes commands
    const created = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "node-1", teamId })
      .expect(201);
    const serverId = created.body.server.id;
    const enrollToken = created.body.enrollToken;
    const { publicKey } = generateKeyPairSync("ed25519");
    const spkiB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

    agent = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    await new Promise<void>((resolve, reject) => {
      agent.on("error", reject);
      agent.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "challenge") {
          agent.send(JSON.stringify({ type: "enroll", protocol: 2, token: enrollToken, publicKey: spkiB64, agentVersion: "e2e", hostname: "h", fingerprint: "f", features: ["cmd_sensitive_v1"] }));
        } else if (msg.type === "enrolled") {
          resolve();
        } else if (msg.type === "command") {
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: `ran: ${msg.command}` }));
        }
      });
    });

    const op = await request(app.getHttpServer())
      .post("/bulk")
      .set("Authorization", `Bearer ${token}`)
      .send({ serverIds: [serverId], command: "echo hi" })
      .expect(201);
    const opId = op.body.opId;

    let task: { status: string; exitCode: number | null; output: string | null } | undefined;
    for (let i = 0; i < 30; i++) {
      const res = await request(app.getHttpServer())
        .get(`/bulk/${opId}`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
      task = res.body.tasks[0];
      if (task && (task.status === "DONE" || task.status === "FAILED")) break;
      await sleep(200);
    }
    expect(task?.status).toBe("DONE");
    expect(task?.exitCode).toBe(0);
    expect(unwrapHostScript(task?.output?.replace(/^ran: /, "") ?? "")).toContain("echo hi"); // the command runs in the host's namespaces
  });

  it("skips servers the user cannot write to", async () => {
    // a server in another team where the user has no role → SKIPPED
    const otherTeam = await prisma.team.create({ data: { name: "other" } });
    const foreign = await prisma.server.create({
      data: { name: "foreign", teamId: otherTeam.id, enrollToken: `tok-${Date.now()}` },
    });

    const op = await request(app.getHttpServer())
      .post("/bulk")
      .set("Authorization", `Bearer ${token}`)
      .send({ serverIds: [foreign.id], command: "echo hi" })
      .expect(201);

    const res = await request(app.getHttpServer())
      .get(`/bulk/${op.body.opId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.body.tasks[0].status).toBe("SKIPPED");

    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });

  it("bulk-applies cleanup config to writable servers and skips foreign ones", async () => {
    const mine = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "fleet-1", teamId })
      .expect(201);
    const mineId = mine.body.server.id;

    const otherTeam = await prisma.team.create({ data: { name: "fleet-other" } });
    const foreign = await prisma.server.create({
      data: { name: "fleet-foreign", teamId: otherTeam.id, enrollToken: `ftok-${Date.now()}` },
    });

    // enabled:false → exercises route + zod + role-gating + persistence without
    // scheduling a real long-lived cleanup timer in the test process.
    const res = await request(app.getHttpServer())
      .post("/fleet/cleanup-config")
      .set("Authorization", `Bearer ${token}`)
      .send({ serverIds: [mineId, foreign.id], enabled: false, intervalHours: 24 })
      .expect(200);
    expect(res.body.applied).toEqual([mineId]);
    expect(res.body.skipped).toEqual([foreign.id]);

    const srv = await prisma.server.findUnique({ where: { id: mineId } });
    expect(srv?.cleanupIntervalHours).toBe(24);
    expect(srv?.cleanupEnabled).toBe(false);

    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });

  it("sets the nightly update window on writable servers only and refuses a window without an hour", async () => {
    const mine = await request(app.getHttpServer()).post("/servers").set("Authorization", `Bearer ${token}`).send({ name: "window-1", teamId }).expect(201);
    const mineId = mine.body.server.id;
    const otherTeam = await prisma.team.create({ data: { name: "window-other" } });
    const foreign = await prisma.server.create({ data: { name: "window-foreign", teamId: otherTeam.id, enrollToken: `wtok-${Date.now()}` } });
    const send = (body: object) => request(app.getHttpServer()).post("/fleet/updates/window").set("Authorization", `Bearer ${token}`).send(body);

    await send({ serverIds: [mineId], enabled: true }).expect(400);
    const res = await send({ serverIds: [mineId, foreign.id], enabled: true, hour: 5 }).expect(200);
    expect(res.body).toEqual({ applied: [mineId], skipped: [foreign.id], protected: [] });
    expect(await prisma.server.findUnique({ where: { id: mineId } })).toMatchObject({ patchAutoApply: true, patchAutoHour: 5, patchAutoReboot: false });
    expect(await prisma.server.findUnique({ where: { id: foreign.id } })).toMatchObject({ patchAutoApply: false });

    await send({ serverIds: [mineId], enabled: false }).expect(200);
    expect(await prisma.server.findUnique({ where: { id: mineId } })).toMatchObject({ patchAutoApply: false, patchAutoHour: 5 });
    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });

  it("bulk-applies backup schedule to writable databases and skips foreign ones", async () => {
    const dbData = { serverId: "srv-x", name: "d", engine: "POSTGRES" as const, version: "16", image: "postgres:16-alpine", port: 5432, credentials: "x" };
    // Databases require an environment (FK). Reuse my team's default env; give the foreign team its own.
    // New teams start without a project: create one for my team (reuse it if an earlier test already did).
    const mineEnv =
      (await prisma.environment.findFirst({ where: { project: { teamId } } })) ??
      (await prisma.environment.create({ data: { name: "production", project: { create: { name: "bulk-p", teamId } } } }));
    const mineDb = await prisma.database.create({ data: { ...dbData, teamId, environmentId: mineEnv.id, name: "bulk-db" } });
    const otherTeam = await prisma.team.create({ data: { name: "db-other" } });
    const otherProject = await prisma.project.create({ data: { name: "p", teamId: otherTeam.id } });
    const otherEnv = await prisma.environment.create({ data: { name: "e", projectId: otherProject.id } });
    const foreignDb = await prisma.database.create({ data: { ...dbData, teamId: otherTeam.id, environmentId: otherEnv.id, name: "db-foreign" } });

    // enabled:false → no long-lived scheduler timer; still exercises route + role-gating + persistence.
    const res = await request(app.getHttpServer())
      .post("/fleet/backup-config")
      .set("Authorization", `Bearer ${token}`)
      .send({ databaseIds: [mineDb.id, foreignDb.id], enabled: false, intervalHours: 12, retention: 5 })
      .expect(200);
    expect(res.body.applied).toEqual([mineDb.id]);
    expect(res.body.skipped).toEqual([foreignDb.id]);

    const got = await prisma.database.findUnique({ where: { id: mineDb.id } });
    expect(got?.backupIntervalHours).toBe(12);
    expect(got?.backupRetention).toBe(5);
    expect(got?.backupEnabled).toBe(false);

    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });

  it("bulk-sets notification channels on writable monitors (same-team only)", async () => {
    const mon = await prisma.monitor.create({ data: { teamId, name: "m-bulk", type: "HTTP", target: "https://x.test" } });
    const ch = await prisma.notificationChannel.create({ data: { teamId, name: "ch-bulk", type: "webhook", configEnc: "x" } });
    const otherTeam = await prisma.team.create({ data: { name: "mon-other" } });
    const foreignMon = await prisma.monitor.create({ data: { teamId: otherTeam.id, name: "m-foreign", type: "HTTP", target: "https://y.test" } });

    const res = await request(app.getHttpServer())
      .post("/monitors/channels/bulk")
      .set("Authorization", `Bearer ${token}`)
      .send({ monitorIds: [mon.id, foreignMon.id], channelIds: [ch.id] })
      .expect(200);
    expect(res.body.applied).toEqual([mon.id]);
    expect(res.body.skipped).toEqual([foreignMon.id]);

    const links = await prisma.monitorChannel.findMany({ where: { monitorId: mon.id } });
    expect(links.map((l) => l.channelId)).toEqual([ch.id]);

    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });

  it("fleet metrics/latest returns the caller's servers' latest sample and never another team's", async () => {
    const mine = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "fm-mine", teamId })
      .expect(201);
    const mineId = mine.body.server.id;

    const otherTeam = await prisma.team.create({ data: { name: "fm-other" } });
    const foreign = await prisma.server.create({
      data: { name: "fm-foreign", teamId: otherTeam.id, enrollToken: `fmtok-${Date.now()}` },
    });

    // one metrics sample per server; the foreign one must never surface in my fleet view
    const B = (n: number) => BigInt(n);
    const base = { memUsed: B(100), memTotal: B(200), diskUsed: B(10), diskTotal: B(50), netRx: B(0), netTx: B(0) };
    await prisma.metric.create({ data: { serverId: mineId, cpu: 12.5, ...base } });
    await prisma.metric.create({ data: { serverId: foreign.id, cpu: 99, ...base } });

    const res = await request(app.getHttpServer())
      .get("/fleet/metrics/latest")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    const ids = res.body.map((r: { serverId: string }) => r.serverId);
    expect(ids).toContain(mineId);
    expect(ids).not.toContain(foreign.id); // cross-team isolation — the whole point of this endpoint
    const row = res.body.find((r: { serverId: string }) => r.serverId === mineId);
    expect(row.sample.cpu).toBe(12.5);
    expect(typeof row.sample.memUsed).toBe("number"); // BigInt widened for the wire

    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });

  it("fleet metrics/trend returns only the caller's servers' recent points, never another team's", async () => {
    const mine = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "ft-mine", teamId })
      .expect(201);
    const mineId = mine.body.server.id;

    const otherTeam = await prisma.team.create({ data: { name: "ft-other" } });
    const foreign = await prisma.server.create({
      data: { name: "ft-foreign", teamId: otherTeam.id, enrollToken: `fttok-${Date.now()}` },
    });

    const B = (n: number) => BigInt(n);
    const base = { memUsed: B(100), memTotal: B(200), diskUsed: B(10), diskTotal: B(50), netRx: B(0), netTx: B(0) };
    await prisma.metric.create({ data: { serverId: mineId, cpu: 20, ...base } });
    await prisma.metric.create({ data: { serverId: foreign.id, cpu: 99, ...base } });

    const res = await request(app.getHttpServer())
      .get("/fleet/metrics/trend?minutes=30")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    const ids = res.body.map((r: { serverId: string }) => r.serverId);
    expect(ids).toContain(mineId);
    expect(ids).not.toContain(foreign.id); // cross-team isolation — the trend endpoint must not leak another team

    await prisma.team.deleteMany({ where: { id: otherTeam.id } }).catch(() => undefined);
  });
});
