import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { AppErrors } from "../src/errors-tugra/app-errors.service";
import { ConnectorPoller } from "../src/connectors/poller";
import { ConnectorError, type Connector, type ExternalGroup } from "../src/errors/connector";
import type { ErrorHost } from "../src/errors/host";
import type { Sample } from "../src/errors/core/sample";
import { personKey } from "../src/errors/core/privacy";
import type { Incoming } from "../src/errors/ledger";
import { ErrorStore, MAX_GROUPS } from "../src/errors/store";
import { PrismaService } from "../src/prisma/prisma.service";
import { CryptoService } from "../src/crypto/crypto.service";

/** Against the real database: what only shows when two writers meet, and what the routes answer to whom. */
describe("errors (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let store: ErrorStore;
  const run = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const DAY = 86_400_000;
  type Person = { id: string; token: string; teamId: string };
  let ann: Person;
  let bob: Person;
  let n = 0;

  const signUp = async (name: string): Promise<Person> => {
    const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `errors-${name}-${run}@tugra.test`, password: "supersecret123", name }).expect(201);
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
    return { id: r.body.user.id, token: r.body.tokens.accessToken, teamId: m.teamId };
  };
  const as = (p: Person, method: "get" | "post" | "patch" | "delete", path: string) => request(app.getHttpServer())[method](path).set("Authorization", `Bearer ${p.token}`);
  const source = (p: Person, more: object = {}) =>
    prisma.observeSource.create({ data: { kind: "crashlytics", teamId: p.teamId, name: "Shop", externalApp: `1:${++n}:android:abcdef`, personKeyEnc: app.get(CryptoService).encrypt("pk"), ...more } });
  const sample = (at: number, fn: string, more: Partial<Sample> = {}): Sample => ({
    at, kind: "error", release: "1.0.0", commit: null, thrown: [{ type: "TypeError", message: "x", frames: [{ fn, file: "/app/cart.js", line: 1, app: true }] }], context: { os: "Android 16" }, keys: {}, steps: [], person: null, trace: null, ...more,
  });
  const event = (key: string, fn = "total", at = Date.now(), more?: Partial<Sample>): Incoming => ({ key, scope: "", sample: sample(at, fn, more) });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    store = app.get(ErrorStore);
    await app.init();
    ann = await signUp("ann");
    bob = await signUp("bob");
  }, 300_000);
  afterAll(async () => {
    await prisma.team.deleteMany({ where: { id: { in: [ann?.teamId, bob?.teamId].filter(Boolean) as string[] } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => undefined);
    await app.close();
  });

  it("counts every event once, however many writers bring it at the same time", async () => {
    const { id } = await source(ann);
    const batch = Array.from({ length: 40 }, (_, i) => event(`k${i}`, `f${i % 8}`));
    const changes = await Promise.all(Array.from({ length: 8 }, (_, w) => store.record(id, w % 2 ? [...batch].reverse() : batch)));
    const groups = await prisma.errorGroup.findMany({ where: { sourceId: id }, include: { days: true, samples: true } });
    expect(groups.map((g) => g.count)).toEqual(Array(8).fill(5));
    expect(groups.map((g) => g.days.reduce((s, d) => s + d.count, 0))).toEqual(Array(8).fill(5));
    expect(Math.max(...groups.map((g) => g.samples.length))).toBeLessThanOrEqual(5);
    expect(changes.flatMap((c) => c.opened)).toHaveLength(8);
    expect((await prisma.observeSource.findUniqueOrThrow({ where: { id } })).lastEventAt).not.toBeNull();
  });

  it("loses no count when different events of one group are written at the same time", async () => {
    const { id } = await source(ann);
    await Promise.all(Array.from({ length: 20 }, (_, w) => store.record(id, [event(`w${w}`)])));
    expect(await prisma.errorGroup.findMany({ where: { sourceId: id }, select: { count: true } })).toEqual([{ count: 20 }]);
  });

  it("opens no more groups than there is room for, and says how many were left out", async () => {
    const { id } = await source(ann);
    const at = new Date();
    await prisma.errorGroup.createMany({ data: Array.from({ length: MAX_GROUPS - 1 }, (_, i) => ({ sourceId: id, fingerprint: `f${i}`, kind: "error", title: "x", firstAt: at, lastAt: at })) });
    const got = await store.record(id, [event("a", "one"), event("b", "two"), event("c", "three")]);
    expect([got.opened.length, got.dropped, await prisma.errorGroup.count({ where: { sourceId: id } })]).toEqual([1, 2, MAX_GROUPS]);
    expect((await prisma.observeSource.findUniqueOrThrow({ where: { id } })).dropped).toBe(2);
  });

  const external = (more: Partial<ExternalGroup> = {}): ExternalGroup => ({
    id: "i1", kind: "crash", title: "Cart.kt line 41", detail: "Cart.total", state: "open", link: "https://console.firebase.google.com/x", firstAt: Date.now() - 2 * DAY, lastAt: Date.now() - 1_000, firstRelease: "1.0", lastRelease: "1.1",
    days: [{ day: new Date().toISOString().slice(0, 10), count: 4, people: 3 }], sample: "ref1", ...more,
  });

  it("takes over a service's groups: twice is the same as once, and an example is asked for once", async () => {
    const { id } = await source(ann);
    await Promise.all([store.takeOver(id, [external()]), store.takeOver(id, [external()])]);
    const [group] = await prisma.errorGroup.findMany({ where: { sourceId: id }, include: { days: true } });
    expect([group!.count, group!.days.length, group!.days[0]!.people]).toEqual([4, 1, 3]);
    expect(await store.wanted(id, 10)).toEqual([{ groupId: group!.id, ref: "ref1" }]);
    await store.fill(id, [{ groupId: group!.id, ref: "ref1", sample: sample(Date.now(), "Cart.total", { kind: "crash", release: "1.1" }) }]);
    const last = Date.now();
    await store.takeOver(id, [external({ lastAt: last })]);
    expect(await store.wanted(id, 10)).toEqual([]);
    // the time of the last error, not of the read, and an older answer does not turn it back
    await store.takeOver(id, [external({ id: "i2", lastAt: last - 20 * DAY, days: [] })]);
    expect((await prisma.observeSource.findUniqueOrThrow({ where: { id } })).lastEventAt).toEqual(new Date(last));
    const detail = await as(ann, "get", `/errors/groups/${group!.id}`).expect(200);
    expect(detail.body).toMatchObject({ title: "Cart.kt line 41", culprit: "Cart.total (app/cart.js)", samples: [{ context: { os: "Android 16" }, thrown: [{ type: "TypeError" }] }], first: null });
    expect(detail.body.trend).toHaveLength(14);
    expect(detail.body.trend[13]).toBe(4);
  });

  it("reads a service that is due once, however many hubs look, and not before its time", async () => {
    const kind = `fake${run}`; // a kind of its own: nothing else in the database is read here
    const opened: string[] = [];
    let refuse = false;
    const connector: Connector = {
      kind,
      historyDays: 90,
      account: (typed) => typed,
      open: (account) => ({
        calls: 2,
        async *groups() {
          opened.push(account.app);
          await new Promise((r) => setTimeout(r, 50));
          if (refuse) throw new ConnectorError("permission", "no");
          yield { groups: [external({ id: account.app.replace(/\W/g, "") })], more: false };
        },
        samples: async (refs) => new Map(refs.map((r) => [r, sample(Date.now(), "Cart.total")])),
      }),
    };
    const crypto = app.get(CryptoService);
    const host = { decrypt: (s: string) => crypto.decrypt(s) } as ErrorHost;
    const hubs = [1, 2, 3].map(() => new ConnectorPoller(prisma, store, host, [connector]));
    const [a, b, later] = [
      await source(ann, { kind, keyEnc: crypto.encrypt("k"), nextAt: new Date(Date.now() - 60_000) }),
      await source(ann, { kind, keyEnc: crypto.encrypt("k"), nextAt: new Date(Date.now() - 60_000) }),
      await source(ann, { kind, keyEnc: crypto.encrypt("k"), nextAt: new Date(Date.now() + 3_600_000) }),
    ];
    await Promise.all(hubs.map((h) => h.tick()));
    expect([...opened].sort()).toEqual(expect.arrayContaining([a.externalApp, b.externalApp]));
    expect(opened).not.toContain(later.externalApp);
    // each was opened for its groups by one hub only
    expect(opened).toHaveLength(2);
    const after = await prisma.observeSource.findUniqueOrThrow({ where: { id: a.id }, include: { groups: { include: { samples: true } } } });
    expect(after).toMatchObject({ failure: null, failures: 0, leaseBy: null, leaseUntil: null, syncedAt: expect.any(Date), groups: [{ count: 4, sampleRef: null, samples: [{ key: "ref1" }] }] });
    expect(after.nextAt!.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);

    refuse = true;
    await as(ann, "post", `/errors/sources/${a.id}/check`).expect(200);
    // due by any clock: that of the database may be behind the hub's
    await prisma.observeSource.update({ where: { id: a.id }, data: { nextAt: new Date(Date.now() - 60_000) } });
    await hubs[0]!.tick();
    expect((await as(ann, "get", "/errors/sources").expect(200)).body.find((s: { id: string }) => s.id === a.id)).toMatchObject({ state: "failing", failure: "permission", open: 1 });
  });

  it("does not shorten a wait the service asked for when a source is turned off and on", async () => {
    const nextAt = new Date(Date.now() + 3_600_000);
    const { id } = await source(ann, { failure: "quota", failures: 1, nextAt });
    for (const enabled of [false, true]) await as(ann, "patch", `/errors/sources/${id}`).send({ enabled }).expect(200);
    expect(await prisma.observeSource.findUniqueOrThrow({ where: { id } })).toMatchObject({ enabled: true, failure: "quota", nextAt });
  });

  it("resolves an error, and opens it again when it is seen after the fix", async () => {
    const { id } = await source(ann);
    await store.record(id, [event("a", "total", Date.now() - 5_000)]);
    const { id: group } = await prisma.errorGroup.findFirstOrThrow({ where: { sourceId: id } });
    expect((await as(ann, "patch", `/errors/groups/${group}`).send({ status: "resolved", release: "1.1.0" }).expect(200)).body).toMatchObject({ status: "resolved", resolvedIn: "1.1.0" });
    expect((await store.record(id, [event("b", "total", Date.now() + 1_000)])).returned).toEqual([]); // from 1.0.0
    expect((await store.record(id, [event("c", "total", Date.now() + 2_000, { release: "1.1.0" })])).returned).toEqual([group]);
    expect((await as(ann, "get", `/errors/groups/${group}`).expect(200)).body).toMatchObject({ status: "open", count: 3, returnedAt: expect.any(String), resolvedIn: null });
    await as(ann, "patch", `/errors/groups/${group}`).send({ status: "open", release: "1.1.0" }).expect(400);
  });

  it("shows a team's errors to nobody else", async () => {
    const { id } = await source(ann);
    await store.record(id, [event("a")]);
    const { id: group } = await prisma.errorGroup.findFirstOrThrow({ where: { sourceId: id } });
    for (const [method, path] of [["get", `/errors/groups/${group}`], ["patch", `/errors/groups/${group}`], ["patch", `/errors/sources/${id}`], ["delete", `/errors/sources/${id}`], ["post", `/errors/sources/${id}/check`], ["get", `/errors/groups?sourceId=${id}`]] as const) {
      expect([path, (await as(bob, method, path).send({ status: "resolved" })).status]).toEqual([path, 403]);
    }
    await as(bob, "post", `/errors/sources/${id}/forget`).send({ person: "x" }).expect(403);
    expect((await as(bob, "get", "/errors/sources").expect(200)).body).toEqual([]);
    expect((await as(bob, "get", "/errors/groups").expect(200)).body).toEqual({ groups: [], next: null });
    await as(bob, "get", `/errors/groups?after=${group}`).expect(400);
    expect((await as(ann, "get", "/errors/groups").expect(200)).body.groups.map((g: { id: string }) => g.id)).toContain(group);
  });

  it("shows a viewer, and a member of some projects only, nothing", async () => {
    const eve = await signUp("eve");
    await prisma.membership.create({ data: { userId: eve.id, teamId: ann.teamId, role: "VIEWER" } });
    const { id } = await source(ann);
    await as(eve, "get", `/errors/groups?sourceId=${id}`).expect(403);
    expect((await as(eve, "get", "/errors/sources").expect(200)).body).toEqual([]);
  });

  it("connects an app only with a key that can be read, and never gives the key back", async () => {
    const body = { teamId: ann.teamId, kind: "crashlytics", name: "Shop", app: "1:1234567890:android:0a1b2c3d4e5f", key: "no json" };
    await as(ann, "post", "/errors/sources").send(body).expect(400);
    await as(ann, "post", "/errors/sources").send({ ...body, kind: "other" }).expect(400);
    await as(bob, "post", "/errors/sources").send(body).expect(403);
    const { privateKey } = await import("node:crypto").then((c) => c.generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }));
    const key = JSON.stringify({ type: "service_account", client_email: "reader@shop.example.com", private_key_id: "k", private_key: privateKey });
    const made = await as(ann, "post", "/errors/sources").send({ ...body, key }).expect(201);
    expect(made.body).toMatchObject({ kind: "crashlytics", state: "waiting", app: body.app, open: 0 });
    expect(made.text).not.toMatch(/PRIVATE KEY|reader@/);
    const row = await prisma.observeSource.findUniqueOrThrow({ where: { id: made.body.id } });
    expect(`${row.keyEnc}`).not.toContain("PRIVATE KEY");
    await as(ann, "post", "/errors/sources").send({ ...body, key }).expect(409);
    expect(JSON.stringify(await prisma.auditLog.findMany({ where: { target: made.body.id } }))).not.toMatch(/PRIVATE KEY|reader@/);
  });

  it("forgets what one person left, keeps the numbers, and deletes a source with everything in it", async () => {
    const { id } = await source(ann);
    await store.record(id, [event("a", "total", Date.now(), { person: personKey("pk", "ann") }), event("b", "total", Date.now(), { person: personKey("pk", "eve") })]);
    expect((await as(ann, "post", `/errors/sources/${id}/forget`).send({ person: "ann" }).expect(200)).body).toEqual({ removed: 1 });
    const group = await prisma.errorGroup.findFirstOrThrow({ where: { sourceId: id }, include: { samples: true } });
    expect([group.count, group.samples.length]).toEqual([2, 1]);
    await as(ann, "delete", `/errors/sources/${id}`).expect(204);
    expect([await prisma.errorGroup.count({ where: { sourceId: id } }), await prisma.errorSample.count({ where: { sourceId: id } }), await prisma.errorSeen.count({ where: { sourceId: id } }), await prisma.errorDay.count({ where: { groupId: group.id } })]).toEqual([0, 0, 0, 0]);
  });

  it("deletes examples after the days of their source, and groups after 13 months", async () => {
    const [short, long] = [await source(ann, { retentionDays: 3 }), await source(ann, { retentionDays: 30 })];
    for (const s of [short, long]) await store.record(s.id, [event("a", "total", Date.now() - 5 * DAY), event("old", "gone", Date.now() - 400 * DAY)]);
    await store.sweep();
    const left = async (sourceId: string) => [await prisma.errorSample.count({ where: { sourceId } }), await prisma.errorGroup.count({ where: { sourceId } })];
    expect([await left(short.id), await left(long.id)]).toEqual([[0, 1], [1, 1]]);
  });

  it("counts what an app sends by itself, and links it to the deployment of its commit", async () => {
    const project = await prisma.project.create({ data: { name: `p${run}`, teamId: ann.teamId } });
    const environment = await prisma.environment.create({ data: { name: "production", projectId: project.id } });
    const server = await prisma.server.create({ data: { name: `s${run}`, teamId: ann.teamId, enrollToken: `errors${run}` } });
    const shop = await prisma.application.create({ data: { name: `shop${run}`, teamId: ann.teamId, environmentId: environment.id, serverId: server.id, env: {} } });
    const commit = "3f2a1b9c".repeat(5);
    const deployment = await prisma.deployment.create({ data: { appId: shop.id, status: "SUCCESS", commitSha: commit } });
    const errors = app.get(AppErrors);
    const one = { key: "k1", at: Date.now(), kind: "error" as const, service: "api", type: "TypeError", message: "x", stack: "", release: "1.0", commit, context: {}, attributes: {}, person: "", trace: null };
    errors.take(shop.id, { found: [one, { ...one }, { ...one, key: "k2" }], left: 3 });
    await errors.flush();
    const { groups } = (await as(ann, "get", "/errors/groups").expect(200)).body as { groups: { id: string; appId: string | null; count: number }[] };
    const mine = groups.find((g) => g.appId === shop.id)!;
    expect(mine.count).toBe(2);
    // an app's source belongs to the team of the app
    expect((await as(ann, "get", "/errors/sources").expect(200)).body.find((s: { appId: string | null }) => s.appId === shop.id)).toMatchObject({ teamId: ann.teamId, name: shop.name });
    const of = async (p: Person, teamId: string) => ((await as(p, "get", `/errors/groups?teamId=${teamId}`).expect(200)).body as { groups: { id: string }[] }).groups.map((g) => g.id);
    expect(await of(ann, ann.teamId)).toContain(mine.id);
    expect([await of(ann, bob.teamId), await of(bob, ann.teamId)]).toEqual([[], []]);
    expect((await as(ann, "get", `/errors/groups/${mine.id}`).expect(200)).body.first).toMatchObject({ commit, deploymentId: deployment.id });
    expect((await prisma.observeSource.findUniqueOrThrow({ where: { appId: shop.id } })).dropped).toBe(3);
    expect((await as(bob, "get", `/errors/groups/${mine.id}`)).status).toBe(403);
    // an app that is deleted takes its errors with it, and what still waits for it is let go
    errors.take(shop.id, { found: [{ ...one, key: "k3" }], left: 0 });
    await prisma.application.delete({ where: { id: shop.id } });
    await errors.flush();
    await errors.flush();
    expect(await prisma.errorGroup.count({ where: { id: mine.id } })).toBe(0);
  });

  it("pages through the list without showing one twice", async () => {
    const { id } = await source(ann);
    const at = Date.now();
    await store.record(id, Array.from({ length: 70 }, (_, i) => event(`p${i}`, `page${i}`, at)));
    const one = (await as(ann, "get", `/errors/groups?sourceId=${id}`).expect(200)).body;
    // the last one of the page is seen again before the next page is asked for
    await store.record(id, [event("again", one.groups[49].culprit.split(" ")[0], at + 1)]);
    const two = (await as(ann, "get", `/errors/groups?sourceId=${id}&after=${one.next}`).expect(200)).body;
    expect([one.groups.length, two.groups.length, two.next, new Set([...one.groups, ...two.groups].map((g: { id: string }) => g.id)).size]).toEqual([50, 20, null, 70]);
  });

  it("does not let a source belong to nobody or to two", async () => {
    await expect(prisma.observeSource.create({ data: { kind: "app", name: "", personKeyEnc: "x" } })).rejects.toThrow();
  });
});
