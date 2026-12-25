import { INestApplication, RequestMethod } from "@nestjs/common";
import { ModulesContainer } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Membership, Team, User } from "@prisma/client";
import type { ZodTypeAny } from "zod";
import type { CryptoService as Crypto } from "../src/crypto/crypto.service";
import type { PrismaService as Prisma } from "../src/prisma/prisma.service";
import { kindOf, meant, nobody, seedWorld, type Customer, type World } from "./helpers/tenant-world";
import { fill, variants } from "./helpers/zod-fill";
import { GUARDED_ROUTES, OPEN_BY_SECRET, UNPROVEN_ROUTES, UNPROVEN_TOOLS } from "./helpers/tenant-unproven";

/**
 * One hub, many customers. Bob is a customer who knows every id that belongs to Ann and tries all of the hub's routes and tools with
 * them. The routes and what their bodies look like come from the running app, so a new one is attacked without anybody adding it here.
 *
 * Every place that takes an id (path, query, body) is attacked on its own, with Bob's own resources in the others, and then all at once.
 * A refusal only counts when the same request with Bob's own id is answered differently: otherwise something else refused it, and the
 * route must be listed, with the reason, in tenant-unproven.ts.
 *
 * An answer that is not a refusal ("skipped", an empty list) is held against the answer to an id that belongs to nobody. When a read
 * gives the same for both, it told Bob nothing. A write that does is listed with its reason too: silence is no proof that it did nothing.
 */
const ANN = "annprivate";
const BOB = "bobown";
type Row = { status: number; route: string; at?: string; note?: string };
type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> } };
/** `asks`: ids taken one by one with `@Query("name")`, without a schema. */
type Shape = { body?: ZodTypeAny; query?: ZodTypeAny; asks?: string[] };
type Route = Shape & { method: string; path: string };
type Reply = { status: number; text: string };
/** `TENANT_PART=2/4` attacks the second quarter of the routes, so that several runs, each with its own database, can share the work. */
const [PART, PARTS] = (process.env.TENANT_PART ?? "1/1").split("/").map(Number);

describe("one customer against another's resources (e2e)", () => {
  let app: INestApplication;
  let prisma: Prisma;
  let crypto: Crypto;
  const saved = { edition: process.env.TUGRA_EDITION, limit: process.env.THROTTLE_LIMIT, hub: process.env.HUB_PUBLIC_URL };
  const run = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;
  let ann: Customer;
  let bob: Customer;
  let hers: World;
  let his: World;
  const routes: Route[] = [];
  /** Bob, his team and his place in it, before he attacked anything. */
  let bobWas: Team & { user: Pick<User, "password" | "emailVerified" | "isInstanceOwner" | "twoFaEnabled" | "twoFaSecret">; membership: Membership };

  const seal = (plain: string) => crypto.encrypt(plain);

  const signUp = async (n: string): Promise<Customer> => {
    const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `iso-${n}-${run}@tugra.test`, password: "supersecret123", name: n }).expect(201);
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
    // The sign-in the hub gave, made to last: its own ends after 15 minutes, and the attacks take longer.
    const jwt = new JwtService({ secret: process.env.JWT_ACCESS_SECRET });
    const { exp: _exp, iat: _iat, ...claims } = await jwt.verifyAsync<Record<string, unknown>>(r.body.tokens.accessToken);
    return { id: r.body.user.id, token: await jwt.signAsync(claims, { expiresIn: "6h" }), teamId: m.teamId };
  };

  /** The zod schemas each route validates its body and its query with. */
  const schemas = (): Map<string, Shape> => {
    const found = new Map<string, Shape>();
    const BODY = 3;
    const QUERY = 4;
    for (const mod of app.get(ModulesContainer).values()) {
      for (const { metatype } of mod.controllers.values()) {
        if (typeof metatype !== "function") continue;
        const bases = [Reflect.getMetadata("path", metatype) ?? ""].flat() as string[];
        const proto = metatype.prototype as Record<string, unknown>;
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (name === "constructor") continue; // the controller itself: it has a path, and no method
          const handler = Object.getOwnPropertyDescriptor(proto, name)?.value as object | undefined;
          if (typeof handler !== "function" || !Reflect.hasMetadata("path", handler)) continue;
          const args = (Reflect.getMetadata("__routeArguments__", metatype, name) ?? {}) as Record<string, { data?: unknown; pipes: unknown[] }>;
          const schemaOf = (type: number) =>
            Object.entries(args).filter(([k]) => k.startsWith(`${type}:`)).flatMap(([, a]) => a.pipes).map((p) => (p as { schema?: ZodTypeAny }).schema).find(Boolean);
          const asks = Object.entries(args).filter(([k]) => k.startsWith(`${QUERY}:`)).map(([, a]) => a.data).filter((d): d is string => typeof d === "string" && kindOf(d) !== null);
          const verb = RequestMethod[Reflect.getMetadata("method", handler) as number].toLowerCase();
          for (const base of bases) {
            for (const own of [Reflect.getMetadata("path", handler)].flat() as string[]) {
              found.set(`${verb} ${`/${base}/${own}`.replace(/\/+/g, "/").replace(/(.)\/$/, "$1")}`, { body: schemaOf(BODY), query: schemaOf(QUERY), asks });
            }
          }
        }
      }
    }
    return found;
  };

  beforeAll(async () => {
    process.env.TUGRA_EDITION = "cloud";
    process.env.HUB_PUBLIC_URL = "https://hub.tugra.test"; // without it the migration command answers everybody the same
    process.env.THROTTLE_LIMIT = "1000000"; // read when the app module is loaded, hence the imports below
    const { AppModule } = await import("../src/app.module");
    const { PrismaService } = await import("../src/prisma/prisma.service");
    const { CryptoService } = await import("../src/crypto/crypto.service");
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    crypto = app.get(CryptoService);
    await app.init();
    // Bob's own request goes through where Ann's is refused, and saving a provider's token asks the provider: nothing leaves the machine here.
    const real = globalThis.fetch;
    jest.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
      return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host) ? real(input, init) : Promise.reject(new TypeError("fetch failed: no network in this test"));
    });
    await signUp("first"); // the first account runs the instance; neither customer may be it
    ann = await signUp("ann");
    bob = await signUp("bob");
    hers = await seedWorld(prisma, ann, ANN, run, seal);
    const { password, emailVerified, isInstanceOwner, twoFaEnabled, twoFaSecret } = await prisma.user.findUniqueOrThrow({ where: { id: bob.id } });
    bobWas = {
      ...(await prisma.team.findUniqueOrThrow({ where: { id: bob.teamId } })),
      user: { password, emailVerified, isInstanceOwner, twoFaEnabled, twoFaSecret },
      membership: await prisma.membership.findFirstOrThrow({ where: { userId: bob.id, teamId: bob.teamId } }),
    };
    his = await seedWorld(prisma, bob, BOB, run, seal);

    const known = schemas();
    const stack = (app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } }).router.stack;
    for (const l of stack) {
      if (!l.route) continue;
      for (const path of [l.route.path].flat().map(String)) for (const method of Object.keys(l.route.methods)) if (method !== "_all") routes.push({ method, path, ...known.get(`${method} ${path}`) });
    }
  }, 900_000); // the whole hub is compiled in here, not while the file loads

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const [k, v] of [["TUGRA_EDITION", saved.edition], ["THROTTLE_LIMIT", saved.limit], ["HUB_PUBLIC_URL", saved.hub]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (!prisma) return; // the hub never came up: leave that error as the only one
    await prisma.team.deleteMany({ where: { id: { in: [ann?.teamId, bob?.teamId].filter(Boolean) as string[] } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => undefined);
    await app.close();
  });

  const send = async (u: Customer, method: string, url: string, body?: unknown, query?: object): Promise<Reply> => {
    const agent = request(app.getHttpServer()) as unknown as Record<string, (p: string) => request.Test>;
    const req = agent[method](url).set("Authorization", `Bearer ${u.token}`).timeout({ response: 10_000, deadline: 12_000 }).redirects(0);
    if (query) void req.query(query);
    try {
      const r = await (method === "get" || method === "head" ? req : req.send((body ?? {}) as object));
      return { status: r.status, text: r.text ?? "" };
    } catch (e) {
      return { status: -1, text: String((e as Error).message) };
    }
  };

  /** Everything of Ann's, as one string: an attack that changed any of it shows. */
  const snapshot = async () => {
    const w = { where: { teamId: ann.teamId }, orderBy: { id: "asc" as const } };
    const a = { where: { appId: hers.app }, orderBy: { id: "asc" as const } };
    const d = { where: { databaseId: hers.database }, orderBy: { id: "asc" as const } };
    return JSON.stringify([
      await prisma.server.findMany(w), await prisma.application.findMany(w), await prisma.database.findMany(w), await prisma.project.findMany(w), await prisma.monitor.findMany(w),
      await prisma.notificationChannel.findMany(w), await prisma.backupDestination.findMany(w), await prisma.gitSource.findMany(w), await prisma.dnsCredential.findMany(w),
      await prisma.registry.findMany(w), await prisma.cloudCredential.findMany(w), await prisma.cluster.findMany(w), await prisma.secretProvider.findMany(w),
      await prisma.sharedVariable.findMany(w), await prisma.teamRole.findMany(w), await prisma.teamInvitation.findMany(w), await prisma.membership.findMany(w),
      await prisma.migrationRun.findMany(w), await prisma.migrationCampaign.findMany(w), await prisma.appMove.findMany(w), await prisma.projectMove.findMany(w),
      await prisma.rollout.findMany(w), await prisma.objectMigration.findMany(w), await prisma.coolifyTakeover.findMany(w), await prisma.coolifyCleanup.findMany(w),
      await prisma.objectBackupPolicy.findMany(w), await prisma.coolifyRetire.findMany(w), await prisma.coolifyHostGrant.findMany(w), await prisma.coolifyInventory.findMany(w), await prisma.importSession.findMany(w),
      await prisma.importMapping.findMany(w), await prisma.costBaseline.findMany(w), await prisma.statusPage.findMany(w), await prisma.statusMaintenance.findMany({ where: { pageId: hers.statusPage } }),
      await prisma.deployment.findMany(a), await prisma.scheduledTask.findMany(a), await prisma.secretRef.findMany(a), await prisma.appDatabaseLink.findMany(a), await prisma.volumeBackup.findMany(a),
      await prisma.volumeBackupPolicy.findMany(a), await prisma.policyException.findMany(a), await prisma.archivedDeployment.findMany(a), await prisma.domain.findMany({ where: { applicationId: hers.app } }),
      await prisma.backup.findMany(d), await prisma.baseBackup.findMany(d), await prisma.logDrain.findMany({ where: { serverId: hers.server } }), await prisma.environment.findMany({ where: { projectId: hers.project } }),
      await prisma.gitSourceInstallation.findMany({ where: { sourceId: hers.gitSource } }), await prisma.bulkOperation.findMany({ where: { actorId: ann.id } }),
      await prisma.savedView.findMany({ where: { userId: ann.id } }), await prisma.apiToken.findMany({ where: { userId: ann.id } }), await prisma.pushSubscription.findMany({ where: { userId: ann.id } }), await prisma.passkey.findMany({ where: { userId: ann.id } }),
      await prisma.team.findUnique({ where: { id: ann.teamId } }), await prisma.user.findUnique({ where: { id: ann.id } }),
    ], (_k, v) => (typeof v === "bigint" ? String(v) : v));
  };

  /**
   * Bob's things as they were, and proof that he is still signed in: without that every refusal would mean nothing. His team is made anew,
   * not mended: a setting an earlier attack left behind would otherwise decide what a later one proves. One transaction, so one wait for
   * the disk instead of one for each of his rows.
   */
  const restoreBob = async () => {
    const { membership, user, ...team } = bobWas;
    his = await prisma.$transaction(
      async (tx) => {
        await tx.user.update({ where: { id: bob.id }, data: user });
        await tx.team.deleteMany({ where: { id: bob.teamId } });
        await tx.team.create({ data: team });
        await tx.membership.create({ data: membership });
        return seedWorld(tx, bob, BOB, run, seal);
      },
      { timeout: 60_000, maxWait: 30_000 },
    );
    expect((await send(bob, "get", `/servers/${his.server}`)).status).toBe(200);
  };

  /** Ids and names of Ann's in a reply, other than the ones Bob sent himself. */
  const tells = (text: string, sent: string[]) => {
    const rest = [...sent].sort((a, b) => b.length - a.length).reduce((t, id) => t.split(id).join("SENT"), text);
    return rest.toLowerCase().includes(ANN) || [ann.teamId, ann.id].some((id) => rest.includes(id));
  };

  /** What a reply says once ids, names and times (also the time axis of a chart) are left out, to tell two refusals apart. */
  const gist = (r: Reply) => {
    let t = r.text;
    for (const world of [hers, his, nobody(hers)]) for (const v of Object.values(world)) t = t.split(v).join("ID");
    t = t.replace(/\b(c[a-z0-9]{24}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/g, "NEW"); // made for this very request
    return `${r.status} ${t.split(ANN).join("WHO").split(BOB).join("WHO").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME").replace(/"times":\[[\d,]*\]/g, "TIMES").replace(/"(requestId|traceId|path)":"[^"]*",?/g, "").replace(/(confirmToken\W{1,6})[0-9a-f]+/g, "$1TOKEN")}`;
  };

  type Chosen = (at: string) => boolean;
  /** Values for parameters that name no resource, so that the request gets as far as the question whose it is. */
  const PARAMS: Record<string, string> = { ":key": "IMPORT", ":slug": "redis" };
  /** The request with Ann's ids (or those of `other`) at the places `pick` chooses and Bob's everywhere else. */
  const compose = (r: Route, variant: number, pick: Chosen, other: World = hers) => {
    const places: string[] = [];
    const sent: string[] = [];
    const id = (kind: string, at: string) => {
      if (!places.includes(at)) places.push(at);
      const name = at.split(".").pop()!.replace(/^:|\[\]|\{\}/g, "");
      const value = (pick(at) ? other : his)[meant(r.path, name, kind)];
      sent.push(value);
      return value;
    };
    const parts = r.path.split("/");
    const url = parts
      .map((s, i) => {
        if (!s.startsWith(":")) return s;
        const kind = kindOf(s.slice(1), parts[i - 1] ?? "");
        return kind ? id(kind, `:${s.slice(1)}`) : (PARAMS[s] ?? "x");
      })
      .join("/");
    const b = r.body && fill(r.body, variant, (k, at) => id(k, `body.${at}`));
    const q = r.query && fill(r.query, variant, (k, at) => id(k, `query.${at}`));
    const asked = Object.fromEntries((r.asks ?? []).map((name) => [name, id(kindOf(name)!, `query.${name}`)]));
    return { url, body: b?.value, query: { ...(q?.value as object | undefined), ...asked }, places, sent, invalid: [b, q].filter((x) => x && !x.ok).map((x) => x!.issue).join("; ") };
  };

  it("finds the routes, and Ann herself can open her resources with the ids used below", async () => {
    expect(routes.length).toBeGreaterThan(600);
    expect(routes.filter((r) => r.body).length).toBeGreaterThan(300);
    for (const p of [`/servers/${hers.server}`, `/apps/${hers.app}`, `/databases/${hers.database}`, `/projects/${hers.project}`]) {
      const r = await send(ann, "get", p);
      expect([p, r.status]).toEqual([p, 200]);
      expect(r.text).toContain(ANN);
    }
  });

  /** The place in a reply that names her. */
  const around = (text: string, typed: string[]) => {
    const words = text.split(new RegExp(`(?=.{0,80}${ANN})`, "i"));
    return (words.find((w) => tells(w, typed)) ?? text).slice(0, 240);
  };

  /** `typed`: ids Bob sent in his attacks. They stand in his own records (his audit log), and tell him nothing he did not write there. */
  const lists = async (typed: string[], queries = ["", `?teamId=${ann.teamId}`, `?serverId=${hers.server}&appId=${hers.app}&projectId=${hers.project}`]) => {
    const seen: Row[] = [];
    for (const { method, path } of routes) {
      if (method !== "get" || path.includes(":") || path.includes("*")) continue;
      for (const q of queries) {
        const r = await send(bob, "get", path + q);
        if (tells(r.text, typed)) seen.push({ status: r.status, route: `GET ${path}${q}`, note: around(r.text, typed) });
      }
    }
    return seen;
  };

  /**
   * What Bob himself wrote in his attacks. The audit log keeps what a tool was called with, so also the names he typed to confirm;
   * anywhere else a name of hers is a leak.
   */
  const written = () => [...Object.values(hers), ...["db", "app", "cluster", "server", "project", "deployment", "monitor"].flatMap((k) => [`"confirmName":"${ANN}-${k}"`, `"confirmName": "${ANN}-${k}"`])];
  /** A write that was taken may show something of hers only later, in a list. Asked before Bob is made anew, or it would be gone. */
  const afterwards = async (by: string) => (await lists(written(), [""])).map((row) => ({ ...row, at: `after ${by}` }));

  it("shows nothing of hers in any list, also when her team is asked for", async () => {
    expect(await lists([])).toEqual([]);
  }, 300_000);

  it("refuses her ids in every path, query and body", async () => {
    const before = await snapshot();
    const open: Row[] = [];
    const broken: Row[] = [];
    const unproven = new Map<string, string>();
    const slow: [number, string][] = [];
    let refused = 0;
    let attacks = 0;
    try {
      // Deletes last, so there is something left to attack.
      for (const r of routes.filter((_, i) => i % PARTS === PART - 1).sort((a, b) => Number(a.method === "delete") - Number(b.method === "delete"))) {
        const route = `${r.method.toUpperCase()} ${r.path}`;
        const began = Date.now();
        const many = Math.max(r.body ? variants(r.body) : 1, r.query ? variants(r.query) : 1);
        const proven = new Set<string>();
        const seen = new Map<string, string>();
        for (let v = 0; v < many; v++) {
          const { places } = compose(r, v, () => false);
          const picks: [string, Chosen][] = places.map((p) => [p, (at) => at === p]);
          if (places.length > 1) picks.push(["all", () => true]);
          let control: Reply | null = null;
          for (const [at, pick] of picks) {
            const c = compose(r, v, pick);
            const a = await send(bob, r.method, c.url, c.body, c.query);
            attacks++;
            const row = { status: a.status, route, at, note: `${c.invalid} ${a.text}`.trim().slice(0, 200) };
            const ok = a.status >= 200 && a.status < 400 && !/^\s*event: error/.test(a.text) && !/"ok":false,"error":"forbidden"/.test(a.text); // a stream says no in its first event, a list of results in each
            if (route in OPEN_BY_SECRET) continue;
            if (tells(a.text, c.sent)) {
              open.push(row);
              await restoreBob();
              continue;
            }
            if (ok) {
              if (r.method !== "get" && r.method !== "head") open.push(...(await afterwards(`${route} ${at}`)));
              await restoreBob();
              const none = compose(r, v, pick, nobody(hers));
              const same = gist(a) === gist(await send(bob, r.method, none.url, none.body, none.query));
              await restoreBob();
              if (!same) open.push(row);
              else if (r.method === "get" || r.method === "head") {
                refused++;
                proven.add(at);
              } else seen.set(at, `SAME AS FOR NOBODY'S ${row.status} ${row.note}`);
              continue;
            }
            if (!control) {
              const own = compose(r, v, () => false);
              control = await send(bob, r.method, own.url, own.body, own.query);
              if (control.status < 400 || control.status === -1) await restoreBob();
            }
            if (gist(a) === gist(control)) seen.set(at, `${c.invalid ? "INVALID " : ""}${row.status} ${row.note}`);
            else if (a.status >= 500 || a.status === -1) broken.push(row);
            else {
              refused++;
              proven.add(at);
            }
          }
        }
        for (const [at, note] of seen) if (!proven.has(at)) unproven.set(`${route} ${at}`, note);
        slow.push([Math.round((Date.now() - began) / 1000), route]);
      }
    } finally {
      // Also when something stops it half way: what was found until then is what the next run needs.
      // eslint-disable-next-line no-console
      console.log(`attacks ${attacks}, refused ${refused}, unproven ${unproven.size}\n${slow.sort((a, b) => b[0] - a[0]).slice(0, 15).map(([s, n]) => `TOOK ${s} s ${n}`).join("\n")}\n${[...unproven].map(([k, n]) => `UNPROVEN ${k} | ${n}`).join("\n")}\n${open.map((o) => `OPEN ${JSON.stringify(o)}`).join("\n")}\n${broken.map((o) => `BROKEN ${JSON.stringify(o)}`).join("\n")}`);
    }
    expect(open).toEqual([]);
    expect(broken).toEqual([]);
    expect([...unproven.keys()].filter((k) => !(k in UNPROVEN_ROUTES) && !(k.slice(0, k.lastIndexOf(" ")) in GUARDED_ROUTES))).toEqual([]);
    expect(refused).toBeGreaterThan(500 / PARTS);
    expect(await snapshot()).toBe(before);
  }, 3_000_000);

  it("knows every route that takes an id it cannot attack", () => {
    const unknown = routes
      .filter((r) => r.path.split("/").some((s, i, all) => s.startsWith(":") && !kindOf(s.slice(1), all[i - 1] ?? "")))
      .filter((r) => compose(r, 0, () => false).places.length === 0)
      .map((r) => `${r.method.toUpperCase()} ${r.path}`);
    // eslint-disable-next-line no-console
    console.log(unknown.map((u) => `NOID ${u}`).join("\n"));
    expect(unknown.filter((u) => !(u in UNPROVEN_ROUTES) && !(u in GUARDED_ROUTES))).toEqual([]);
  });

  it("refuses her resources in the MCP tools", async () => {
    const before = await snapshot();
    type Answer = { result?: { tools?: Tool[]; isError?: boolean }; error?: unknown };
    const rpc = async (method: string, params: object): Promise<Answer> => {
      for (;;) {
        const r = await send(bob, "post", "/mcp", { jsonrpc: "2.0", id: 1, method, params });
        if (r.status !== 429) return JSON.parse(r.text) as Answer;
        await new Promise((done) => setTimeout(done, 2_000)); // the tools allow so many calls in ten seconds
      }
    };
    type Prop = { type?: string; enum?: string[] };
    type Tool = { name: string; inputSchema: { properties?: Record<string, Prop>; required?: string[] } };
    const tools = (await rpc("tools/list", {})).result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(20);
    const open: { tool: string; note: string }[] = [];
    const unproven = new Map<string, string>();
    let refused = 0;
    // What a tool wants said right before it looks whose the ids are.
    const RIGHT: Record<string, unknown> = { stepKey: "IMPORT", planHash: "a".repeat(32), boundHash: "a".repeat(64), mapping: { version: 1 }, domain: "new.example.com", sourceKind: "coolify", acknowledgeDataLoss: true };
    const ALSO: Record<string, Record<string, unknown>> = {
      migration_run_set_inputs: { sourceController: "manual" },
      // each wants something to change before it looks at the app
      set_app_extra_domains: { add: ["new.example.com"] },
      set_app_service_domains: { remove: ["old.example.com"] },
      set_app_labels: { set: { tenant: "test" } },
      plan_test_run: { commit: "0".repeat(40), digest: `sha256:${"0".repeat(64)}` },
      submit_test_run: { commit: "0".repeat(40), digest: `sha256:${"0".repeat(64)}`, idempotencyKey: "tenant-key" },
    };
    for (const t of tools.filter((_, i) => i % PARTS === PART - 1)) {
      const props = Object.entries(t.inputSchema.properties ?? {});
      const about = { application: "app", deployment: "deployment", database: "database", monitor: "monitor", cluster: "cluster", project: "project", app: "app", server: "server" }[(/application|deployment|database|monitor|cluster|project|app|server/.exec(t.name) ?? ["server"])[0]]!;
      const kind = (k: string) => {
        const plain = k === "id" ? about : kindOf(k);
        return plain && meant(t.name, k, plain);
      };
      const places = props.map(([k]) => k).filter((k) => kind(k));
      if (!places.length) continue;
      const called: Record<string, string> = { app: "app", database: "db", cluster: "cluster", server: "server", project: "project" };
      const args = (whose: (k: string) => World, at = "") => {
        const out: Record<string, unknown> = Object.fromEntries(props.filter(([k]) => kind(k) || k === "acknowledgeDataLoss" || t.inputSchema.required?.includes(k)).map(([k, s]) => [k, k in RIGHT ? RIGHT[k] : kind(k) ? (s.type === "array" ? [whose(k)[kind(k)!]] : whose(k)[kind(k)!]) : (s.enum?.[0] ?? { number: 1, integer: 1, boolean: false, array: [], object: {} }[s.type ?? ""] ?? "x")]).concat(Object.entries(ALSO[t.name] ?? {})));
        if (at === "serverId" && "sourceKind" in out) out.sourceKind = "local-docker"; // the only one that reads a server
        // The irreversible ones want the name typed out (an operation's name is its id), before they look whose it is.
        if ("confirmName" in out) out.confirmName = out.opId ?? out.runId ?? ("databaseId" in out ? `${whose("databaseId") === hers ? ANN : BOB}-db` : `${whose("id") === hers ? ANN : BOB}-${called[about] ?? about}`);
        return out;
      };
      const text = (r: object) => gist({ status: 0, text: JSON.stringify(r) });
      const asked = async (at: string) => {
        const r = await rpc("tools/call", { name: t.name, arguments: args(() => his, at) });
        await restoreBob();
        return r;
      };
      const usual = await asked("");
      for (const at of places) {
        const own = at === "serverId" && "sourceKind" in (t.inputSchema.properties ?? {}) ? await asked(at) : usual;
        const attack = (other: World) => rpc("tools/call", { name: t.name, arguments: args((k) => (k === at ? other : his), at) });
        const r = await attack(hers);
        const raw = JSON.stringify(r);
        const row = { tool: `${t.name} ${at}`, note: raw.slice(0, 200) };
        if (tells(raw, [hers[kind(at)!], `${ANN}-${called[about] ?? about}`])) open.push(row);
        else if (!r.error && !r.result?.isError) {
          open.push(...(await afterwards(row.tool)).map((l) => ({ tool: `${l.at}: ${l.route}`, note: l.note ?? "" })));
          await restoreBob();
          const same = text(r) === text(await attack(nobody(hers)));
          await restoreBob();
          if (!same) open.push(row);
          else if (/^(list|get)_|_(list|status|rollup|apps)$/.test(t.name)) refused++;
          else unproven.set(row.tool, `SAME AS FOR NOBODY'S ${row.note}`);
        } else if (text(r) === text(own)) unproven.set(row.tool, row.note);
        else refused++;
      }
    }
    // eslint-disable-next-line no-console
    console.log(`tools refused ${refused}\n${[...unproven].map(([k, n]) => `UNPROVEN-TOOL ${k} | ${n}`).join("\n")}\n${open.map((o) => `OPEN-TOOL ${JSON.stringify(o)}`).join("\n")}`);
    expect(open).toEqual([]);
    expect([...unproven.keys()].filter((k) => !(k in UNPROVEN_TOOLS))).toEqual([]);
    expect(refused).toBeGreaterThan(80 / PARTS);
    expect(await snapshot()).toBe(before);
  }, 600_000);

  it("still shows nothing of hers in any list, after all the attacks, but the ids Bob typed", async () => {
    expect(await lists(written())).toEqual([]);
  }, 300_000);
});
