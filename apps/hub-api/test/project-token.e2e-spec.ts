import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { PrismaService as Prisma } from "../src/prisma/prisma.service";
import type { RedisService as Redis } from "../src/redis/redis.service";
import { seedWorld, type Customer, type World } from "./helpers/tenant-world";

/**
 * A token limited to one project. What it may open is written out here; everything else the running hub serves is tried with it and must
 * be closed, so a new route or tool has to be opened on purpose. Two projects of the same team: the owner of the token may open both.
 */
const READ_ROUTES = ["GET /projects", "GET /projects/:id", "GET /apps", "GET /apps/:id", "GET /databases", "GET /databases/:id", "POST /mcp"];
const LOG_ROUTES = ["GET /apps/:id/deployments", "GET /apps/:id/deployments/:depId", "GET /apps/:id/logs", "GET /apps/:id/logs/history"];
const READ_TOOLS = ["get_application", "get_database", "list_applications", "list_databases"];
const LOG_TOOLS = ["get_app_logs", "get_deployment_log", "list_deployments", "search_app_logs"];
const REFUSED = "project_token_not_allowed";
/** Marks: every name of the token's own project carries MINE, every other project's THEIRS, every secret SECRET. */
const MINE = "minepublic";
const THEIRS = "otherproj"; // short, so that the seeded ids are no longer than real ones
const SECRET = "s3cretvalue";

type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> } };

describe("a token limited to one project (e2e)", () => {
  let app: INestApplication;
  let prisma: Prisma;
  const saved = process.env.THROTTLE_LIMIT;
  const run = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;
  let owner: Customer;
  let mine: World;
  let theirs: World;
  let readToken = "";
  let logToken = "";
  let redis: Redis;
  const routes: string[] = [];

  const http = () => app.getHttpServer();
  const call = (route: string, token: string | null, path?: string) => {
    const [method, pattern] = route.split(" ");
    const url = path ?? pattern.replace(/:[A-Za-z]+(\([^)]*\))?\??|\*[A-Za-z]*/g, "x");
    const r = (request(http()) as unknown as Record<string, (u: string) => request.Test>)[method.toLowerCase()](url).timeout(20_000);
    return token ? r.set("Authorization", `Bearer ${token}`) : r;
  };
  const own = (route: string, w: World = mine) => route.split(" ")[1].replace("/projects/:id", `/projects/${w.project}`).replace("/apps/:id", `/apps/${w.app}`).replace("/databases/:id", `/databases/${w.database}`).replace(":depId", w.deployment);
  const mint = async (body: object, status = 201) => (await request(http()).post("/api-tokens").set("Authorization", `Bearer ${owner.token}`).send({ name: "one project", ...body }).expect(status)).body;
  const rpc = async (token: string, method: string, params: object = {}) => {
    await redis.del(`mcp:burst:${owner.id}`); // the limit of calls per moment has its own tests
    return (await request(http()).post("/mcp").set("Authorization", `Bearer ${token}`).send({ jsonrpc: "2.0", id: 1, method, params }).expect(200)).body;
  };
  const toolArgs = (name: string, w: World) => (name.startsWith("list_") && name !== "list_deployments" ? {} : name === "get_database" ? { id: w.database } : name === "get_deployment_log" ? { id: w.app, deploymentId: w.deployment } : { id: w.app });

  beforeAll(async () => {
    process.env.THROTTLE_LIMIT = "1000000"; // read when the app module is loaded, hence the imports below
    const { AppModule } = await import("../src/app.module");
    const { PrismaService } = await import("../src/prisma/prisma.service");
    const { CryptoService } = await import("../src/crypto/crypto.service");
    const { RedisService } = await import("../src/redis/redis.service");
    const { AgentWsServer } = await import("../src/agent-gateway/agent-ws.server");
    const { AppSecretRefsService } = await import("../src/applications/app-secret-refs.service");
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await app.init();
    // the secret store the app reads a value from, and a server that answers a log request with a line that holds the app's secrets
    jest.spyOn(app.get(AppSecretRefsService), "resolveSecretEnv").mockResolvedValue({ REF: `${SECRET}-store` });
    jest.spyOn(app.get(AgentWsServer), "sendCommand").mockResolvedValue({ exitCode: 0, output: `started with ${SECRET}-env and ${SECRET}-store` } as never);

    const reg = await request(http()).post("/auth/register").send({ email: `prj-${run}@tugra.test`, password: "supersecret123", name: "Owner" }).expect(201);
    const teamId = (await prisma.membership.findFirstOrThrow({ where: { userId: reg.body.user.id } })).teamId;
    owner = { id: reg.body.user.id, token: reg.body.tokens.accessToken, teamId };
    const seal = (plain: string) => app.get(CryptoService).encrypt(plain.replace(/-secret/g, `-${SECRET}`));
    mine = await seedWorld(prisma, owner, MINE, run, seal);
    await prisma.statusPage.deleteMany({ where: { teamId } }); // a team has one status page, and the second set brings its own
    theirs = await seedWorld(prisma, owner, THEIRS, run, seal);
    for (const w of [mine, theirs]) {
      const hidden = (k: string) => `${SECRET}-${k}`;
      await prisma.application.update({
        where: { id: w.app },
        data: {
          envEnc: app.get(CryptoService).encrypt(JSON.stringify({ API_KEY: hidden("env") })),
          gitUrl: `https://user:${hidden("git")}@example.com/x.git`,
          preDeployCommand: hidden("pre"),
          postDeployCommand: hidden("post"),
          containerCommand: [hidden("command")],
          composeFile: `# ${hidden("compose")}`,
          webhookToken: `${hidden("webhook")}${w.app}`,
          webhookSecret: app.get(CryptoService).encrypt(hidden("hook")),
          customLabels: { "x.key": hidden("label") },
          hostMounts: [{ hostPath: `/data/${hidden("mount")}`, containerPath: "/d", readOnly: true }],
          basicAuthUsers: [{ user: "u", hash: hidden("hash") }],
        },
      });
      await prisma.deployment.update({ where: { id: w.deployment }, data: { logs: `building with ${hidden("env")}`, configSnapshot: { composeFile: hidden("snapshot") } } });
    }

    const stack = (app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } }).router.stack;
    const all = new Set<string>(); // a middleware of one route is there a second time, with a slash at its end
    for (const l of stack) {
      if (!l.route) continue;
      for (const path of [l.route.path].flat().map(String)) for (const method of Object.keys(l.route.methods)) if (method !== "_all") all.add(`${method.toUpperCase()} ${path.replace(/(.)\/$/, "$1")}`);
    }
    routes.push(...all);
    readToken = (await mint({ projectId: mine.project })).token;
    logToken = (await mint({ projectId: mine.project, scopes: ["read", "read:logs"] })).token;
  }, 900_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.THROTTLE_LIMIT;
    else process.env.THROTTLE_LIMIT = saved;
    if (!prisma) return;
    await prisma.team.deleteMany({ where: { id: owner?.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => undefined);
    await app.close();
  });

  describe("what it opens", () => {
    it.each(READ_ROUTES.filter((r) => r !== "POST /mcp"))("%s: its own project, nothing of another one, no secret", async (route) => {
      const r = await call(route, readToken, own(route)).expect(200);
      expect(r.text).toContain(MINE);
      expect(r.text).not.toContain(THEIRS);
      expect(r.text).not.toContain(SECRET);
      if (Array.isArray(r.body) && route === "GET /projects") expect(r.body.map((p: { id: string }) => p.id)).toEqual([mine.project]);
    });

    it.each(LOG_ROUTES)("%s: only with the log permission, secrets hidden", async (route) => {
      const closed = await call(route, readToken, own(route)).expect(403);
      expect(closed.body.code).toBe(REFUSED);
      const r = await call(route, logToken, own(route)).expect(200);
      expect(r.text).not.toContain(SECRET);
      expect(r.text).toMatch(/started with|building with/);
    });

    it.each([...READ_ROUTES, ...LOG_ROUTES].filter((r) => r.includes(":id")))("%s: another project of the same team is closed", async (route) => {
      await call(route, owner.token, own(route, theirs)).expect(200); // the person may open it
      const r = await call(route, logToken, own(route, theirs));
      expect([403, 404]).toContain(r.status);
      expect(r.text).not.toContain(THEIRS);
      expect(r.text).not.toContain(SECRET);
    });

    it("the person's own session still sees everything it did", async () => {
      const r = await call("GET /apps", owner.token).expect(200);
      expect(r.text).toContain(MINE);
      expect(r.text).toContain(THEIRS);
      expect(r.body.find((a: { id: string }) => a.id === mine.app)).toHaveProperty("gitUrl");
    });
  });

  it("every other route of the hub is closed to it", async () => {
    const allowed = new Set([...READ_ROUTES, ...LOG_ROUTES]);
    expect([...allowed].filter((r) => !routes.includes(r))).toEqual([]);
    const open: string[] = [];
    let refused = 0;
    for (const route of routes.filter((r) => !allowed.has(r))) {
      const r = await call(route, logToken).catch((e: Error) => ({ status: `failed: ${e.message}`, body: {} as { code?: string } }));
      if (r.status === 403 && r.body?.code === REFUSED) {
        refused++;
        continue;
      }
      // Not a route for tokens at all: it answers the same to somebody who has none.
      const nobody = await call(route, null).catch((e: Error) => ({ status: `failed: ${e.message}` }));
      if (r.status !== nobody.status) open.push(`${route}: ${r.status}, without a token ${nobody.status}`);
    }
    expect(open).toEqual([]);
    expect(refused).toBeGreaterThan(400);
  }, 900_000);

  describe("over MCP", () => {
    it("has only the tools opened to it", async () => {
      const names = async (t: string) => (await rpc(t, "tools/list")).result.tools.map((x: { name: string }) => x.name).sort();
      expect(await names(readToken)).toEqual(READ_TOOLS);
      expect(await names(logToken)).toEqual([...READ_TOOLS, ...LOG_TOOLS].sort());
    });

    it("every other tool does not exist for it", async () => {
      const { MCP_TOOLS } = await import("../src/mcp/mcp-tools");
      const others = MCP_TOOLS.map((t) => t.name).filter((n) => ![...READ_TOOLS, ...LOG_TOOLS].includes(n));
      expect(others.length).toBeGreaterThan(40);
      for (const name of others) expect((await rpc(logToken, "tools/call", { name, arguments: { id: mine.app } })).error).toMatchObject({ code: -32602, message: `Unknown tool: ${name}` });
      for (const name of LOG_TOOLS) expect((await rpc(readToken, "tools/call", { name, arguments: toolArgs(name, mine) })).error?.code).toBe(-32602);
    }, 120_000);

    it.each([...READ_TOOLS, ...LOG_TOOLS])("%s: its own project, nothing of another one, no secret", async (name) => {
      const ok = await rpc(logToken, "tools/call", { name, arguments: toolArgs(name, mine) });
      expect(ok.result.isError).not.toBe(true);
      expect(JSON.stringify(ok)).not.toContain(SECRET);
      expect(JSON.stringify(ok)).not.toContain(THEIRS);
      if (Object.keys(toolArgs(name, mine)).length === 0) return;
      const other = await rpc(logToken, "tools/call", { name, arguments: toolArgs(name, theirs) });
      expect(other.result?.isError).toBe(true);
      expect(JSON.stringify(other)).not.toContain(SECRET);
    });
  });

  describe("making and changing one", () => {
    it.each(["write", "deploy", "tests", "delete", "read:secrets", "admin"])("cannot hold %s", async (scope) => {
      await mint({ projectId: mine.project, scopes: ["read", scope] }, 400);
      const { view } = await mint({ projectId: mine.project, scopes: ["read", "read:logs"] });
      await request(http()).patch(`/api-tokens/${view.id}`).set("Authorization", `Bearer ${owner.token}`).send({ scopes: ["read", scope] }).expect(400);
    });

    it("only for a project the person may open", async () => {
      await mint({ projectId: "cnobody000000000000000000" }, 404);
      const reg = await request(http()).post("/auth/register").send({ email: `prj2-${run}@tugra.test`, password: "supersecret123", name: "Other" }).expect(201);
      await request(http()).post("/api-tokens").set("Authorization", `Bearer ${reg.body.tokens.accessToken}`).send({ name: "x", projectId: mine.project }).expect(403);
    });

    it("the list names its project, and a new secret keeps the limit", async () => {
      const { token, view } = await mint({ projectId: mine.project, scopes: ["read", "read:logs"] });
      expect(view).toMatchObject({ project: { id: mine.project, name: `${MINE}-project` }, scopes: ["read", "read:logs"] });
      const list = await request(http()).get("/api-tokens").set("Authorization", `Bearer ${owner.token}`).expect(200);
      expect(list.body.find((t: { id: string }) => t.id === view.id).project).toEqual({ id: mine.project, name: `${MINE}-project` });
      const next = (await request(http()).post(`/api-tokens/${view.id}/rotate`).set("Authorization", `Bearer ${owner.token}`).expect(200)).body.token;
      await call("GET /projects", token).expect(401);
      expect((await call("GET /projects", next).expect(200)).body).toHaveLength(1);
      expect((await call("GET /servers", next).expect(403)).body.code).toBe(REFUSED);
    });
  });

  it("a hub that does not know the limit cannot find the token, and would find no scope on it", async () => {
    const { hashToken } = await import("../src/api-tokens/api-token.util");
    const { ApiTokensService } = await import("../src/api-tokens/api-tokens.service");
    expect(await prisma.apiToken.findUnique({ where: { tokenHash: hashToken(logToken) } })).toBeNull();
    const rows = await prisma.apiToken.findMany({ where: { projectId: mine.project } });
    expect(rows.length).toBeGreaterThan(1);
    for (const r of rows) expect(r.scopes).toEqual([]);
    // the entry points that did not ask for such a token (the terminal) do not get one either
    expect(await app.get(ApiTokensService).validate(logToken)).toBeNull();
  });

  it("follows the person: without their access to the project, or without the log permission, it opens nothing", async () => {
    const m = { userId_teamId: { userId: owner.id, teamId: owner.teamId } };
    try {
      await prisma.membership.update({ where: m, data: { role: "VIEWER" } });
      await call("GET /apps/:id", logToken, own("GET /apps/:id")).expect(200);
      await call("GET /apps/:id/logs", logToken, own("GET /apps/:id/logs")).expect(403);
      await prisma.membership.update({ where: m, data: { restrictedAccess: true, accessedProjects: [theirs.project] } });
      expect((await call("GET /apps", logToken).expect(200)).body).toEqual([]);
      expect((await call("GET /projects", logToken).expect(200)).body).toEqual([]);
      const listed = (await request(http()).get("/api-tokens").set("Authorization", `Bearer ${owner.token}`).expect(200)).body as { project: { id: string; name: string | null } | null }[];
      expect(listed.filter((x) => x.project?.id === mine.project).map((x) => x.project!.name)).toEqual(expect.arrayContaining([null]));
      expect(JSON.stringify(listed)).not.toContain(`${MINE}-project`);
      expect([403, 404]).toContain((await call("GET /apps/:id", logToken, own("GET /apps/:id"))).status);
      expect([403, 404]).toContain((await call("GET /apps/:id", logToken, own("GET /apps/:id", theirs))).status);
    } finally {
      await prisma.membership.update({ where: m, data: { role: "OWNER", restrictedAccess: false, accessedProjects: [] } });
    }
  });

  it("opens nothing once the project is deleted, and the list says so", async () => {
    // as in the hub: a project goes when nothing is left in it
    await prisma.application.deleteMany({ where: { environmentId: mine.environment } }); // first: a linked database cannot go before its app
    await prisma.database.deleteMany({ where: { environmentId: mine.environment } });
    await prisma.project.delete({ where: { id: mine.project } });
    for (const route of ["GET /projects", "GET /apps", "GET /servers"]) await call(route, logToken).expect(401);
    const list = await request(http()).get("/api-tokens").set("Authorization", `Bearer ${owner.token}`).expect(200);
    const gone = list.body.filter((t: { project: { id: string } | null }) => t.project?.id === mine.project);
    expect(gone.length).toBeGreaterThan(1);
    for (const t of gone) expect(t.project.name).toBeNull();
  });
});
