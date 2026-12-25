import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { MigratorService } from "../src/migrator/migrator.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { DokployClientFactory } from "../src/importer/sources/dokploy-client.factory";

// The Dokploy path over HTTP against the real DB: connect -> plan -> apply -> migration token and targets -> remap -> rollback. The real
// Dokploy adapter runs; only its HTTP client is a stub. No Docker/WS. Routes are at the bare paths, like the other import e2e specs.
describe("Dokploy import (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const email = `impdk-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  let token = "";
  let userId = "";
  let teamId = "";
  let serverId = "";
  let webEnv = "";

  const DB_HOST = "shop-db-a1b2c3";
  const WEB = "shop-web-d4e5f6";
  const table = (): Record<string, unknown> => ({
    "/project.all": [{ projectId: "p1", name: "Shop", env: `PGPW=s3cret-pg\nREGION=eu`, environments: [{ environmentId: "e1", name: "production", isDefault: true, env: "STAGE=live", applications: [{ applicationId: "a1" }], postgres: [{ postgresId: "pg1" }], compose: [], mysql: [], mariadb: [], mongo: [], redis: [], libsql: [] }] }],
    "/application.one?applicationId=a1": { applicationId: "a1", appName: WEB, name: "web", sourceType: "docker", dockerImage: "nginx:1.27", env: webEnv, domains: [], mounts: [{ type: "volume", volumeName: "shop-web-data", mountPath: "/data" }] },
    "/postgres.one?postgresId=pg1": { postgresId: "pg1", appName: DB_HOST, name: "orders", databaseUser: "shop", databaseName: "orders", databasePassword: "s3cret-pg", dockerImage: "postgres:16" },
    "/server.all": [],
    "/gitProvider.getAll": [],
  });
  const client = {
    get: async (path: string) => {
      const t = table();
      if (!(path in t)) throw new Error(`404 ${path}`);
      return t[path];
    },
  };

  const srv = () => app.getHttpServer();
  const auth = (r: request.Test) => r.set("Authorization", `Bearer ${token}`);
  const plan = async () => {
    const sessionId = (await auth(request(srv()).post("/import/connect")).send({ sourceKind: "dokploy", teamId, baseUrl: "https://dokploy.example.com", token: "key" }).expect(201)).body.sessionId as string;
    const body = (await auth(request(srv()).post("/import/plan")).send({ sourceKind: "dokploy", sessionId }).expect(201)).body;
    return { sessionId, body };
  };
  const apply = async (sessionId: string, planHash: string) => {
    const opId = (await auth(request(srv()).post("/import/apply")).send({ sourceKind: "dokploy", sessionId, targetServerId: serverId, planHash }).expect(201)).body.opId as string;
    for (let i = 0; i < 100; i++) {
      const op = (await auth(request(srv()).get(`/import/operations/${opId}`)).expect(200)).body;
      if (op.status !== "RUNNING") return { opId, op };
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("import did not settle");
  };

  const savedHubUrl = process.env.HUB_PUBLIC_URL;
  beforeAll(async () => {
    process.env.HUB_PUBLIC_URL = "https://hub.tugra.test";
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(DokployClientFactory).useValue({ create: () => client }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    const reg = await request(srv()).post("/auth/register").send({ email, password: "supersecret123", name: "D" }).expect(201);
    token = reg.body.tokens.accessToken;
    userId = reg.body.user.id;
    teamId = (await prisma.membership.findFirst({ where: { userId } }))!.teamId;
    serverId = (await auth(request(srv()).post("/servers")).send({ name: "dk-box", teamId }).expect(201)).body.server.id;
    await prisma.server.update({ where: { id: serverId }, data: { status: "ONLINE" } });
  });

  afterAll(async () => {
    if (savedHubUrl === undefined) delete process.env.HUB_PUBLIC_URL;
    else process.env.HUB_PUBLIC_URL = savedHubUrl;
    await prisma.bulkOperation.deleteMany({ where: { actorId: userId } }).catch(() => undefined);
    await prisma.importSession.deleteMany({ where: { teamId } }).catch(() => undefined);
    await prisma.application.deleteMany({ where: { teamId } }).catch(() => undefined);
    await prisma.database.deleteMany({ where: { teamId } }).catch(() => undefined);
    await prisma.server.deleteMany({ where: { id: serverId } }).catch(() => undefined);
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("creates no app while a variable cannot be read, and names it in the plan", async () => {
    webEnv = "BILLING_KEY=${{project.NOPE}}\nOK=1";
    const { sessionId, body } = await plan();
    const item = body.items.find((i: { kind: string }) => i.kind === "app");
    expect(JSON.stringify(item.risks)).toContain("BILLING_KEY");
    expect(item.risks.map((r: { code: string }) => r.code)).toContain("app.env.unresolved");
    const { op } = await apply(sessionId, body.planHash);
    const task = op.tasks.find((t: { itemRef: string }) => t.itemRef.startsWith("app:"));
    expect(task.status).not.toBe("DONE");
    expect(await prisma.application.count({ where: { teamId } })).toBe(0);
    await prisma.bulkOperation.deleteMany({ where: { actorId: userId } });
    await prisma.database.deleteMany({ where: { teamId } });
  });

  it("imports with the references expanded, lists migration targets, rewrites the database host and rolls back by removing", async () => {
    webEnv = `DATABASE_URL=postgresql://shop:\${{project.PGPW}}@${DB_HOST}:5432/orders\nSTAGE=\${{environment.STAGE}}\nWHERE=\${{project.REGION}}-\${{environment.STAGE}}`;
    const { sessionId, body } = await plan();
    expect(JSON.stringify(body)).not.toContain("s3cret-pg");
    const { opId, op } = await apply(sessionId, body.planHash);
    expect(op.status).toBe("SUCCEEDED");
    const appId = op.tasks.find((t: { itemRef: string }) => t.itemRef.startsWith("app:")).resourceId as string;
    const dbId = op.tasks.find((t: { itemRef: string }) => t.itemRef.startsWith("database:")).resourceId as string;

    const envOf = async () => (await auth(request(srv()).get(`/apps/${appId}/env`)).expect(200)).body as Record<string, string>;
    expect(await envOf()).toMatchObject({ DATABASE_URL: `postgresql://shop:s3cret-pg@${DB_HOST}:5432/orders`, STAGE: "live", WHERE: "eu-live" });

    // migrate + ingest: a Dokploy operation may mint a token, and the migrator is told the appName (the Swarm service name)
    const mint = await auth(request(srv()).post(`/import/operations/${opId}/migration-token`)).expect(201);
    const targets = (await request(srv()).get("/import/migration/targets").set("Authorization", `Bearer ${mint.body.token}`).expect(200)).body.targets as Array<{ itemRef: string }>;
    expect(targets.map((t) => t.itemRef).some((r) => r.startsWith("database:") && r.endsWith(`:${DB_HOST}`))).toBe(true);

    // remap
    const remap = (await auth(request(srv()).get(`/import/operations/${opId}/remap-env/plan`)).expect(200)).body;
    expect(JSON.stringify(remap)).toContain("DATABASE_URL");

    // rollback removes what the import created; it never takes the adopt path (`unadopt` renames a container back)
    const unadopt = jest.spyOn(app.get(MigratorService), "unadopt");
    await auth(request(srv()).post(`/import/operations/${opId}/rollback`)).expect(201);
    expect(unadopt).not.toHaveBeenCalled();
    expect(await prisma.application.findUnique({ where: { id: appId } })).toBeNull();
    expect(await prisma.database.findUnique({ where: { id: dbId } })).toBeNull();
  });
});
