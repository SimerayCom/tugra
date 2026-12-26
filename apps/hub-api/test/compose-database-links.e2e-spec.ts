import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { deploysEnded } from "./helpers/waits";

// A real shape: an app stack that reads its managed database and cache from the variables a link injects.
const COMPOSE = "services:\n  web:\n    image: nginx:alpine\n    environment:\n      DATABASE_URL: ${DATABASE_URL}\n      REDIS_URL: ${REDIS_URL}\n  worker:\n    image: nginx:alpine\n";

describe("Database links of a COMPOSE app (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `clink-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let agent: WebSocket;
  let serverId = "";
  let appId = "";
  let dbId = "";
  let redisId = "";
  const commands: string[] = [];

  async function makeDb(name: string, engine: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post("/databases")
      .set("Authorization", `Bearer ${token}`)
      .send({ name, serverId, engine })
      .expect(201);
    return res.body.id;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "Linker" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;

    const created = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "link-node", teamId })
      .expect(201);
    serverId = created.body.server.id;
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
          commands.push(msg.command);
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: "Up 2 seconds" }));
        }
      });
    });

    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "galaxy-stack", serverId, source: "COMPOSE", composeFile: COMPOSE })
      .expect(201);
    appId = appRes.body.id;
    dbId = await makeDb("galaxy-mariadb", "MARIADB");
    redisId = await makeDb("galaxy-cache", "REDIS");
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });

  it("links a managed MariaDB and a Redis to a compose app: internal route, and the app joins the managed-DB network", async () => {
    const a = await request(app.getHttpServer()).post(`/apps/${appId}/database-links`).set(auth()).send({ databaseId: dbId }).expect(201);
    expect(a.body).toMatchObject({ envVar: "DATABASE_URL", route: "internal", engine: "MARIADB" });
    const b = await request(app.getHttpServer()).post(`/apps/${appId}/database-links`).set(auth()).send({ databaseId: redisId }).expect(201);
    expect(b.body).toMatchObject({ envVar: "REDIS_URL", route: "internal", engine: "REDIS" });
    expect(JSON.stringify([a.body, b.body])).not.toMatch(/mysql:\/\/|redis:\/\/|password/i);
    const appAfter = await request(app.getHttpServer()).get(`/apps/${appId}`).set(auth()).expect(200);
    expect(appAfter.body.dbNetwork).toBe(true);
    const list = await request(app.getHttpServer()).get(`/apps/${appId}/database-links`).set(auth()).expect(200);
    expect(list.body.map((l: { route: string }) => l.route)).toEqual(["internal", "internal"]);
  });

  it("the deploy injects both connection URIs and the platform joins the stack to the managed-DB network after `up`", async () => {
    commands.length = 0;
    const dep = await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set(auth()).expect(200);
    expect(dep.body.status).toBe("SUCCESS");
    await deploysEnded(prisma, appId);
    const sent = commands.join("\n");
    expect(sent).toContain(`docker compose -p tugra_${appId}`);
    // the step the platform adds: after the stack is up, every (non one-off) container of the project joins the network
    const up = sent.indexOf(" up -d ");
    const attach = sent.indexOf("docker network connect tugra-net");
    expect(up).toBeGreaterThan(-1);
    expect(attach).toBeGreaterThan(up);
    expect(sent).toContain(`label=com.docker.compose.project=tugra_${appId}`);
    // the variables carry the managed containers' own names
    const decoded = [...sent.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => Buffer.from(m[1], "base64").toString());
    const envFile = decoded.find((d) => d.includes("DATABASE_URL=")) ?? "";
    expect(envFile).toMatch(/DATABASE_URL=mysql:\/\/.*@tugra_db_[a-z0-9]+:3306\//);
    expect(envFile).toMatch(/REDIS_URL=redis:\/\/.*@tugra_db_[a-z0-9]+:6379/);
    // and nothing the tenant (or the override) wrote names the shared network: it is the platform's step alone
    expect(decoded.filter((d) => d.includes("services:")).every((d) => !d.includes("tugra-net"))).toBe(true);
  });

  it("the same app cannot take a reserved name or write the network itself (the rule that protects the proxy name)", async () => {
    const put = (composeFile: string) => request(app.getHttpServer()).put(`/apps/${appId}/compose-file`).set(auth()).send({ composeFile });
    const res = await put("services:\n  web:\n    image: nginx\n    hostname: tugra-proxy\n").expect(400);
    expect(JSON.stringify(res.body)).toMatch(/reserved name/);
    await put("services:\n  tugra-proxy:\n    image: nginx\n").expect(400);
    await put("services:\n  web:\n    image: nginx\n    networks: [tugra-net]\nnetworks:\n  tugra-net:\n    external: true\n").expect(400);
    // a legitimate edit still goes through
    await put(COMPOSE.replace("worker", "jobs")).expect(200);
  });

  it("unlinking the databases stops injecting their URIs; the stack is still a normal compose deploy", async () => {
    const list = await request(app.getHttpServer()).get(`/apps/${appId}/database-links`).set(auth()).expect(200);
    for (const l of list.body) await request(app.getHttpServer()).delete(`/apps/${appId}/database-links/${l.linkId}`).set(auth()).expect(200);
    commands.length = 0;
    const dep = await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set(auth()).expect(200);
    expect(dep.body.status).toBe("SUCCESS");
    await deploysEnded(prisma, appId);
    const sent = commands.join("\n");
    const decoded = [...sent.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => Buffer.from(m[1], "base64").toString());
    expect(decoded.some((d) => d.includes("DATABASE_URL=mysql://"))).toBe(false);
    expect(sent).toContain(`docker compose -p tugra_${appId}`);
  });
});
