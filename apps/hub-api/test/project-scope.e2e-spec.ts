import type { INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Prisma as P } from "@prisma/client";
import { PROJECT_ROLE_PERMISSIONS } from "@tugra/shared";
import type { CryptoService as Crypto } from "../src/crypto/crypto.service";
import type { PrismaService as Prisma } from "../src/prisma/prisma.service";
import { composeWith, gistOf, hubRoutes, sendAs, type Reply, type Route } from "./helpers/hub-routes";
import { GUARDED_ROUTES, OPEN_BY_SECRET, SERVER_AWAY_ROUTES, UNPROVEN_ROUTES } from "./helpers/tenant-unproven";
import { kindOf, meant, nobody, seedWorld, type Customer, type World } from "./helpers/tenant-world";
import { variants } from "./helpers/zod-fill";

/**
 * One team, two projects. Two of its members were given one of them: one through a role that is limited to projects, one as a viewer with
 * chosen projects. Every route the running hub serves is tried with the other project's ids and must tell and do nothing there, so a new
 * route is held to it without anybody adding it here. What belongs to the team and not to a project (servers, channels, registries) they
 * may read, but nothing in it may name something of the other project.
 *
 * The owner sends every read first: an answer the hub keeps for a moment must not be handed on to someone who may see less.
 */
const OWN = "ownproject";
const OTHER = "otherproj"; // short, so that the seeded ids are no longer than real ones, and not as long as the other mark: one id of the seeded world is made of its length
/** What lives in a project, or tells about something that does. */
const IN_PROJECT = [
  "project", "environment", "app", "movedApp", "database", "deployment", "domain", "task", "monitor", "secretRef", "databaseLink", "volumeBackup", "restoreTest", "backup", "baseBackup", "archived",
  "policyException", "appDrain", "appMove", "projectMove", "testProfile", "testRun", "objectBackup", "objectRun", "objectMigration",
];
/** The names the seeded world gives them. */
const NAMES = [
  "project", "env", "app", "moved", "db", "task", "command", "monitor", "key", "volume.tgz", "base.tgz", "dump.gz", "build-log", "reason", "app-drain", "tests", "image", "test-command", "test-key", "test-output",
  "bucket", "object-run", "objects", "path",
].map((n) => `${OTHER}-${n}`);

type Found = { who: string; route: string; at: string; status: number; note: string };

describe("a member who was given one project of the team (e2e)", () => {
  let app: INestApplication;
  let prisma: Prisma;
  let crypto: Crypto;
  const saved = { edition: process.env.TUGRA_EDITION, limit: process.env.THROTTLE_LIMIT, hub: process.env.HUB_PUBLIC_URL };
  const run = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;
  let owner: Customer;
  let deployer: Customer;
  let viewer: Customer;
  let own: World;
  let other: World;
  let routes: Route[] = [];
  let hidden: string[] = [];
  const memberships: P.MembershipUncheckedCreateInput[] = [];

  const send = (u: Customer, method: string, url: string, body?: unknown, query?: object) => sendAs(app, u, method, url, body, query);
  const signUp = async (n: string): Promise<Customer> => {
    const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `scope-${n}-${run}@tugra.test`, password: "supersecret123", name: n }).expect(201);
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
    // the sign-in the hub gave, made to outlast the test
    const jwt = new JwtService({ secret: process.env.JWT_ACCESS_SECRET });
    const { exp: _exp, iat: _iat, ...claims } = await jwt.verifyAsync<Record<string, unknown>>(r.body.tokens.accessToken);
    return { id: r.body.user.id, token: await jwt.signAsync(claims, { expiresIn: "6h" }), teamId: m.teamId };
  };

  /** Their places in the team as they were, and proof that the project they were given is open to both. */
  const settle = async () => {
    for (const m of memberships) await prisma.membership.upsert({ where: { userId_teamId: { userId: m.userId, teamId: m.teamId } }, create: m, update: m });
    for (const u of [deployer, viewer]) expect((await send(u, "get", `/apps/${own.app}`)).status).toBe(200);
  };

  beforeAll(async () => {
    process.env.TUGRA_EDITION = "cloud";
    process.env.HUB_PUBLIC_URL = "https://hub.tugra.test";
    process.env.THROTTLE_LIMIT = "1000000"; // read when the app module is loaded, hence the imports below
    const { AppModule } = await import("../src/app.module");
    const { PrismaService } = await import("../src/prisma/prisma.service");
    const { CryptoService } = await import("../src/crypto/crypto.service");
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    crypto = app.get(CryptoService);
    await app.init();
    const real = globalThis.fetch;
    jest.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
      return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host) ? real(input, init) : Promise.reject(new TypeError("fetch failed: no network in this test"));
    });
    await signUp("first"); // the first account runs the instance; none of these may be it
    owner = await signUp("owner");
    deployer = await signUp("deployer");
    viewer = await signUp("viewer");
    const third = await signUp("third");

    const seal = (plain: string) => crypto.encrypt(plain);
    own = await seedWorld(prisma, owner, OWN, run, seal);
    await prisma.statusPage.deleteMany({ where: { teamId: owner.teamId } }); // a team has one status page, and the second set brings its own
    other = await seedWorld(prisma, owner, OTHER, run, seal);
    hidden = [...IN_PROJECT.map((k) => other[k]), ...NAMES, `${OTHER}${run}.example.com`, `${OTHER}.example.com`];
    expect(hidden.filter((x) => !x)).toEqual([]);

    const role = await prisma.teamRole.create({ data: { teamId: owner.teamId, name: `limited-${run}`, projectScoped: true, projectPermissions: [...PROJECT_ROLE_PERMISSIONS] } });
    const given = { teamId: owner.teamId, role: "VIEWER" as const, restrictedAccess: true, accessedResources: [] };
    memberships.push(
      { ...given, userId: deployer.id, teamRoleId: role.id, accessedProjects: [own.project] },
      { ...given, userId: viewer.id, teamRoleId: null, accessedProjects: [own.project] },
      { ...given, userId: third.id, teamRoleId: null, accessedProjects: [other.project] }, // a third member's grant is news about the other project too
    );

    // What a server knows of the apps on it: both projects' containers, their state, and what was done to them.
    await prisma.objectBackupPolicy.update({ where: { id: other.objectBackup }, data: { appId: other.app } });
    const containers = [[`tugra_${other.app}`, 90], [`tugra_db_${other.database}`, 80], [`${OTHER}-app-web-1`, 70], [`tugra_${own.app}`, 5]] as const;
    for (const serverId of [own.server, other.server]) {
      await prisma.containerMetric.createMany({
        data: containers.map(([containerName, cpu]) => ({ serverId, containerName, containerId: "c", ts: new Date(Date.now() + 86_400_000), cpu, memUsed: 1n, memTotal: 2n, memPct: 50, netRx: 0n, netTx: 0n, blkRead: 0n, blkWrite: 0n })),
      });
      await prisma.containerState.createMany({ data: containers.map(([containerName]) => ({ serverId, containerName, containerId: "c", status: "running", composeProject: containerName.endsWith("-web-1") ? `${OTHER}-app` : "" })) });
      await prisma.auditLog.create({ data: { actor: owner.id, action: "server.container.restart", target: serverId, teamId: owner.teamId, meta: { container: `tugra_${other.app}` } } });
    }
    routes = hubRoutes(app);
    await settle();
  }, 900_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const [k, v] of [["TUGRA_EDITION", saved.edition], ["THROTTLE_LIMIT", saved.limit], ["HUB_PUBLIC_URL", saved.hub]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (!prisma) return;
    await prisma.team.deleteMany({ where: { id: owner?.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => undefined);
    await app.close();
  });

  /** What of the other project a reply names, beyond the ids that were sent. */
  const told = (text: string, sent: string[]) => {
    const rest = [...sent].sort((a, b) => b.length - a.length).reduce((t, id) => t.split(id).join("SENT"), text);
    const hit = hidden.find((x) => rest.includes(x));
    return hit === undefined ? null : rest.slice(Math.max(0, rest.indexOf(hit) - 60), rest.indexOf(hit) + 120);
  };
  const strangers = () => nobody(other);
  const gist = (r: Reply) => gistOf(r, [own, other, strangers()], [OWN, OTHER]);
  const kindAt = (r: Route, at: string) => {
    const name = at.split(".").pop()!.replace(/^:|\[\]|\{\}/g, "");
    const parts = r.path.split("/");
    const kind = kindOf(name, at.startsWith(":") ? (parts[parts.indexOf(at) - 1] ?? "") : "");
    return kind && meant(r.path, name, kind);
  };
  const refused = (r: Reply) => r.status === 401 || r.status === 403 || r.status === 404 || /^\s*event: error/.test(r.text) || /"ok":false,"error":"forbidden"/.test(r.text);
  const done = (r: Reply) => r.status >= 200 && r.status < 400 && !refused(r);

  /** Every place of a route that takes an id, one by one and then all together, with the other project's id there. */
  const attempts = (r: Route) => {
    const out: { at: string; variant: number; ofProject: boolean; ask: (outside: World) => ReturnType<typeof composeWith> }[] = [];
    const many = Math.max(r.body ? variants(r.body) : 1, r.query ? variants(r.query) : 1);
    for (let variant = 0; variant < many; variant++) {
      const { places } = composeWith(r, variant, () => own);
      const ofProject = (at: string) => IN_PROJECT.includes(kindAt(r, at) ?? "");
      for (const at of places) out.push({ at, variant, ofProject: ofProject(at), ask: (outside) => composeWith(r, variant, (p) => (p === at ? outside : own)) });
      if (places.length > 1) out.push({ at: "all", variant, ofProject: places.some(ofProject), ask: (outside) => composeWith(r, variant, () => outside) });
    }
    return out;
  };
  /** The same request about something that does not exist; what belongs to the team stays. */
  const missing = (): World => ({ ...other, ...Object.fromEntries(IN_PROJECT.map((k) => [k, strangers()[k]])) });
  const listed = (route: string, at: string) => `${route} ${at}` in UNPROVEN_ROUTES || route in UNPROVEN_ROUTES || route in GUARDED_ROUTES;

  const open: Found[] = [];
  const broken: Found[] = [];
  /** Places where something else said no before the question whose it is: they prove nothing, and need a reason in tenant-unproven.ts. */
  const unproven = new Map<string, string>();
  let proven = 0;

  /** One attempt at something of the other project: refused, or answered like something that does not exist. */
  const judge = async (who: string, u: Customer, r: Route, a: ReturnType<typeof attempts>[number]) => {
    const route = `${r.method.toUpperCase()} ${r.path}`;
    const c = a.ask(other);
    const reply = await send(u, r.method, c.url, c.body, c.query);
    const found = (note: string): Found => ({ who, route, at: a.at, status: reply.status, note: note.slice(0, 240) });
    const names = told(reply.text, c.sent);
    if (names) return void open.push(found(names));
    const read = r.method === "get" || r.method === "head";
    // A read of the team's server went through to the server, which is away in this test: what it would tell needs a reason too.
    if (read && !a.ofProject && reply.status === 503 && reply.text.includes("The agent is offline")) {
      if (!(`${route} ${a.at}` in SERVER_AWAY_ROUTES)) unproven.set(`${route} ${a.at}`, "THE SERVER IS AWAY");
      return;
    }
    if (reply.status >= 500) return void broken.push(found(reply.text));
    if (!read && done(reply)) await settle();
    if (!a.ofProject) {
      // Of the team and of no project: they read it, and that is all.
      if (read || !done(reply)) return;
      const none = composeWith(r, a.variant, () => strangers());
      const same = gist(reply) === gist(await send(u, r.method, none.url, none.body, none.query));
      if (!same) open.push(found(`taken: ${reply.text}`));
      else if (!listed(route, a.at)) unproven.set(`${route} ${a.at}`, `SAME AS FOR NOTHING ${reply.status} ${reply.text.slice(0, 160)}`);
      return;
    }
    if (refused(reply)) return void proven++;
    const none = a.ask(missing());
    const same = gist(reply) === gist(await send(u, r.method, none.url, none.body, none.query));
    if (!same) return void open.push(found(`told apart from one that does not exist: ${reply.text}`));
    if (read && done(reply)) return void proven++;
    const mine = composeWith(r, a.variant, () => own);
    const usual = await send(u, r.method, mine.url, mine.body, mine.query);
    if (!read && done(usual)) await settle();
    if (!done(reply) && gist(usual) !== gist(reply)) return void proven++;
    if (!listed(route, a.at)) unproven.set(`${route} ${a.at}`, `${c.invalid ? `INVALID ${c.invalid} ` : ""}${reply.status} ${reply.text.slice(0, 160)}`);
  };

  it("the role gives what the reasons in tenant-unproven.ts count on", () => {
    // They say which permission of the whole team a route asks for. When a role limited to projects can hold more, read them again.
    expect([...PROJECT_ROLE_PERMISSIONS]).toEqual(["apps:deploy"]);
    expect(routes.length).toBeGreaterThan(600);
  });

  it("the hub shows the owner both projects, and each of the two members their own", async () => {
    for (const path of ["/apps", "/databases", "/projects", "/fleet/containers/hottest?limit=50", `/servers/${other.server}/metrics/containers`]) {
      const all = (await send(owner, "get", path)).text;
      expect([path, all.includes(own.app) || all.includes(`${OWN}-`), told(all, []) !== null]).toEqual([path, true, true]);
      for (const u of [deployer, viewer]) {
        const r = await send(u, "get", path);
        expect([path, r.status, r.text.includes(own.app) || r.text.includes(`${OWN}-`), told(r.text, [])]).toEqual([path, 200, true, null]);
      }
    }
    for (const u of [deployer, viewer]) {
      const r = await send(u, "get", `/servers/${other.server}/metrics/containers?name=tugra_${other.app}`);
      expect([r.status, JSON.parse(r.text)]).toEqual([200, { containers: [] }]);
      const others = JSON.parse((await send(u, "get", `/servers/${other.server}/audit`)).text) as { entries: unknown[] };
      expect(others.entries).toEqual([]);
    }
  });

  it("no read names anything of the other project", async () => {
    for (const r of routes) {
      if (r.method !== "get" || r.path.includes("*")) continue;
      const route = `GET ${r.path}`;
      if (route in OPEN_BY_SECRET) continue;
      if (!r.path.includes(":")) {
        await send(owner, "get", r.path);
        for (const [who, u] of [["deployer", deployer], ["viewer", viewer]] as const) {
          const reply = await send(u, "get", r.path);
          const names = told(reply.text, []);
          if (names) open.push({ who, route, at: "", status: reply.status, note: names });
        }
      }
      for (const a of attempts(r)) {
        const c = a.ask(other);
        await send(owner, "get", c.url, undefined, c.query);
        await judge("deployer", deployer, r, a);
        await judge("viewer", viewer, r, a);
      }
    }
    // eslint-disable-next-line no-console
    if (open.length || broken.length) console.log([...open.map((o) => `OPEN ${JSON.stringify(o)}`), ...broken.map((o) => `BROKEN ${JSON.stringify(o)}`)].join("\n"));
    expect(open).toEqual([]);
    expect(broken).toEqual([]);
  }, 1_800_000);

  it("no write reaches the other project, or what belongs to the whole team", async () => {
    open.length = broken.length = 0;
    const theirs = () => {
      const app = { where: { appId: other.app }, orderBy: { id: "asc" as const } };
      const ofProject = { where: { environment: { projectId: other.project } }, orderBy: { id: "asc" as const } };
      return Promise.all([
        prisma.project.findUnique({ where: { id: other.project } }), prisma.environment.findMany({ where: { projectId: other.project } }), prisma.application.findMany(ofProject), prisma.database.findMany(ofProject),
        prisma.deployment.findMany(app), prisma.scheduledTask.findMany(app), prisma.volumeBackup.findMany(app), prisma.backup.findMany({ where: { databaseId: other.database } }), prisma.monitor.findMany({ where: { id: other.monitor } }),
        prisma.server.findUnique({ where: { id: other.server }, select: { name: true, teamId: true, tags: true } }), prisma.membership.findMany({ where: { teamId: owner.teamId }, orderBy: { id: "asc" } }),
      ]).then((rows) => JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
    };
    const before = await theirs();
    // Deletes last, so there is something left to try.
    for (const r of routes.filter((x) => x.method !== "get" && x.method !== "head").sort((a, b) => Number(a.method === "delete") - Number(b.method === "delete"))) {
      if (`${r.method.toUpperCase()} ${r.path}` in OPEN_BY_SECRET) continue;
      for (const a of attempts(r)) await judge("deployer", deployer, r, a);
    }
    // eslint-disable-next-line no-console
    if (open.length || broken.length) console.log([...open.map((o) => `OPEN ${JSON.stringify(o)}`), ...broken.map((o) => `BROKEN ${JSON.stringify(o)}`)].join("\n"));
    expect(open).toEqual([]);
    expect(broken).toEqual([]);
    expect(await theirs()).toBe(before);
  }, 1_800_000);

  it("every route was really tried, or its reason is written down", () => {
    // eslint-disable-next-line no-console
    console.log(`proven ${proven}, unproven ${unproven.size}\n${[...unproven].map(([k, n]) => `UNPROVEN ${k} | ${n}`).join("\n")}`);
    expect([...unproven.keys()]).toEqual([]);
    expect(proven).toBeGreaterThan(300);
  });
});
