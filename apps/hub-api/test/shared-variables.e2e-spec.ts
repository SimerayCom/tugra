import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { deploysEnded, until } from "./helpers/waits";

describe("Shared variables (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `sv-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let agent: WebSocket;
  let serverId = "";
  const commands: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "SV" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;

    const created = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "sv-node", teamId })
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
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: "Up" }));
        }
      });
    });
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("merges team shared vars into a deploy, with app env winning on conflicts", async () => {
    // team shared: FOO=team, SHARED=1
    await request(app.getHttpServer()).post("/shared-variables").set("Authorization", `Bearer ${token}`).send({ teamId, key: "FOO", value: "team" }).expect(201);
    await request(app.getHttpServer()).post("/shared-variables").set("Authorization", `Bearer ${token}`).send({ teamId, key: "SHARED", value: "1" }).expect(201);

    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "svapp", serverId, image: "nginx:alpine", hostPort: 8123 })
      .expect(201);
    const appId = appRes.body.id;
    await request(app.getHttpServer()).put(`/apps/${appId}/env`).set("Authorization", `Bearer ${token}`).send({ env: { FOO: "app", BAR: "x" } }).expect(200);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await deploysEnded(prisma, appId);

    const m = commands.join("\n").match(/printf %s '([A-Za-z0-9+/=]+)'/);
    expect(m).toBeTruthy();
    const envFile = Buffer.from(m![1], "base64").toString();
    expect(envFile).toContain("FOO=app"); // app overrides shared
    expect(envFile).not.toContain("FOO=team");
    expect(envFile).toContain("BAR=x");
    expect(envFile).toContain("SHARED=1"); // shared-only var present
  });

  it("lists + deletes shared variables", async () => {
    const list = await request(app.getHttpServer())
      .get(`/shared-variables?teamId=${teamId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    const foo = list.body.find((v: { key: string }) => v.key === "FOO");
    expect(foo.value).toBe("team");
    await request(app.getHttpServer())
      .delete(`/shared-variables/${foo.id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
  });

  it("an environment's variable beats its project's, which beats the team's, and only that project's apps get them", async () => {
    const auth = (r: request.Test) => r.set("Authorization", `Bearer ${token}`);
    const srv = app.getHttpServer();
    const set = (body: object) => auth(request(srv).post("/shared-variables")).send({ teamId, ...body }).expect(201);
    const project = await prisma.project.create({ data: { name: "scoped", teamId, environments: { create: { name: "production" } } }, include: { environments: true } });
    const environmentId = project.environments[0].id;
    await set({ key: "LAYER", value: "team" });
    await set({ key: "LAYER", value: "project", projectId: project.id });
    await set({ key: "LAYER", value: "environment", environmentId });
    await set({ key: "ONLY_PROJECT", value: "p", projectId: project.id });

    const envOf = async (name: string, hostPort: number, inEnv?: string) => {
      const created = await auth(request(srv).post("/apps")).send({ name, serverId, image: "nginx:alpine", hostPort, ...(inEnv ? { environmentId: inEnv } : {}) }).expect(201);
      commands.length = 0;
      await auth(request(srv).post(`/apps/${created.body.id}/deploy`)).expect(200);
      const find = () => commands.join("\n").match(/printf %s '([A-Za-z0-9+/=]+)'/);
      await until("the env file of the deploy", () => find() !== null);
      return Buffer.from(find()![1], "base64").toString();
    };
    const inside = await envOf("sv-in", 8124, environmentId);
    expect(inside).toContain("LAYER=environment");
    expect(inside).toContain("ONLY_PROJECT=p");
    const outside = await envOf("sv-out", 8125);
    expect(outside).toContain("LAYER=team");
    expect(outside).not.toContain("ONLY_PROJECT");

    const list = await auth(request(srv).get(`/shared-variables?teamId=${teamId}&projectId=${project.id}`)).expect(200);
    expect(list.body.map((v: { key: string }) => v.key)).toEqual(["LAYER", "ONLY_PROJECT"]);
    await auth(request(srv).get(`/shared-variables?teamId=${teamId}&projectId=${project.id}&environmentId=${environmentId}`)).expect(400);
  });

  it("another customer can neither read nor write this team's variables, nor reach its project or environment from their own team", async () => {
    const srv = app.getHttpServer();
    const project = await prisma.project.create({ data: { name: "private", teamId, environments: { create: { name: "production" } } }, include: { environments: true } });
    const environmentId = project.environments[0].id;
    await request(srv).post("/shared-variables").set("Authorization", `Bearer ${token}`).send({ teamId, key: "SECRET_SV", value: "mine", projectId: project.id }).expect(201);
    const otherEmail = `sv-other-${Date.now()}@tugra.test`;
    const other = await request(srv).post("/auth/register").send({ email: otherEmail, password, name: "Other" }).expect(201);
    const theirTeam = (await prisma.membership.findFirst({ where: { userId: other.body.user.id } }))!.teamId;
    const as = (r: request.Test) => r.set("Authorization", `Bearer ${other.body.tokens.accessToken}`);
    try {
      const before = await prisma.sharedVariable.count({ where: { teamId } });
      const reads = [
        await as(request(srv).get(`/shared-variables?teamId=${teamId}`)),
        await as(request(srv).get(`/shared-variables?teamId=${theirTeam}&projectId=${project.id}`)),
        await as(request(srv).get(`/shared-variables?teamId=${theirTeam}&environmentId=${environmentId}`)),
      ];
      const writes = [
        await as(request(srv).post("/shared-variables")).send({ teamId, key: "INJECTED", value: "x" }),
        await as(request(srv).post("/shared-variables")).send({ teamId: theirTeam, key: "INJECTED", value: "x", projectId: project.id }),
        await as(request(srv).post("/shared-variables")).send({ teamId: theirTeam, key: "INJECTED", value: "x", environmentId }),
      ];
      expect([...reads, ...writes].map((r) => r.status)).toEqual([403, 404, 404, 403, 404, 404]);
      for (const r of [...reads, ...writes]) expect(JSON.stringify(r.body)).not.toContain("mine");
      expect(await prisma.sharedVariable.count({ where: { teamId } })).toBe(before);
      expect(await prisma.sharedVariable.count({ where: { teamId: theirTeam } })).toBe(0);
      expect(await prisma.projectVariable.count({ where: { key: "INJECTED" } })).toBe(0);
      expect(await prisma.environmentVariable.count({ where: { key: "INJECTED" } })).toBe(0);
    } finally {
      await prisma.team.deleteMany({ where: { id: theirTeam } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { email: otherEmail } }).catch(() => undefined);
    }
  });

  it("the upgrade puts a preview left behind by an earlier move back in its parent's environment, and touches no other app", async () => {
    const project = await prisma.project.create({ data: { name: "moved", teamId, environments: { create: [{ name: "old" }, { name: "new" }] } }, include: { environments: true } });
    const env = (name: string) => project.environments.find((e) => e.name === name)!.id;
    const mk = (name: string, data: object) => prisma.application.create({ data: { name, teamId, serverId, image: "nginx:alpine", env: [], volumes: [], environmentId: env("old"), ...data } });
    const parent = await mk("mv-parent", { environmentId: env("new") });
    const preview = await mk("mv-preview", { isPreview: true, parentAppId: parent.id, prNumber: 1 });
    const other = await mk("mv-other", {});

    const sql = readFileSync(join(__dirname, "../prisma/migrations/20261222110000_scoped_variables/migration.sql"), "utf8");
    const backfill = sql.slice(sql.indexOf('UPDATE "Application"'));
    expect(backfill).toMatch(/^UPDATE "Application"/);
    await prisma.$executeRawUnsafe(backfill);

    const where = async (id: string) => (await prisma.application.findUniqueOrThrow({ where: { id } })).environmentId;
    expect([await where(parent.id), await where(preview.id), await where(other.id)]).toEqual([env("new"), env("new"), env("old")]);
  });
});
