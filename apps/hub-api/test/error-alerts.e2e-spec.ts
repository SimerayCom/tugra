import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { CryptoService } from "../src/crypto/crypto.service";
import { ErrorAlerts, SINGLE } from "../src/errors-tugra/error-alerts.service";
import { announce } from "../src/errors/alerts/alerts";
import type { ExternalGroup } from "../src/errors/connector";
import { asDay, dayOf, type Incoming } from "../src/errors/ledger";
import { ErrorStore } from "../src/errors/store";
import { MaintenanceService } from "../src/maintenance/maintenance.service";
import { NotificationsService } from "../src/notifications/notifications.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { TickSchedulerService } from "../src/scheduler/tick-scheduler.service";

/** From the error that is written to the message that is handed over, against the real database. Only the channels' own sending is replaced. */
describe("alerts about errors (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let store: ErrorStore;
  let alerts: ErrorAlerts;
  const run = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const MIN = 60_000;
  const DAY = 86_400_000;
  type Person = { id: string; token: string; teamId: string };
  type Message = { type: string; to: string[]; ctx: Record<string, unknown> };
  let ann: Person;
  let bob: Person;
  let n = 0;
  let sent: Message[] = [];
  /** Channels that cannot be handed anything. */
  let broken: string[] = [];
  let subscribed: string[] = [];
  /** Channels that open and close an incident. */
  let tools: string[] = [];

  const signUp = async (name: string): Promise<Person> => {
    const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `alerts-${name}-${run}@tugra.test`, password: "supersecret123", name }).expect(201);
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
    return { id: r.body.user.id, token: r.body.tokens.accessToken, teamId: m.teamId };
  };
  const as = (p: Person, method: "get" | "post" | "patch", path: string) => request(app.getHttpServer())[method](path).set("Authorization", `Bearer ${p.token}`);
  const source = (more: object = {}) =>
    prisma.observeSource.create({ data: { kind: "crashlytics", teamId: ann.teamId, name: "Shop", externalApp: `1:${++n}:android:abcdef`, personKeyEnc: app.get(CryptoService).encrypt("pk"), syncedAt: new Date(), ...more } });
  const event = (key: string, fn = "total", at = Date.now()): Incoming => ({
    key, scope: "", sample: { at, kind: "error", release: "1.0.0", commit: null, thrown: [{ type: "TypeError", message: "no cart for ann.lee@example.com", frames: [{ fn, file: "/app/cart.js", line: 1, app: true }] }], context: {}, keys: {}, steps: [], person: null, trace: null },
  });
  const channel = async (p: Person) => (await prisma.notificationChannel.create({ data: { teamId: p.teamId, name: `c${++n}`, type: "webhook", configEnc: "x" } })).id;
  const groupOf = (sourceId: string) => prisma.errorGroup.findFirstOrThrow({ where: { sourceId } });
  /** The clock of the hub, some minutes from now. Only what was sent for Ann counts: other suites may use the same database. */
  const at = (min = 0) => new Date(Date.now() + min * MIN + 1_000);
  const send = async (min = 0): Promise<Message[]> => {
    sent = [];
    await alerts.send(at(min));
    return sent;
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    store = app.get(ErrorStore);
    alerts = app.get(ErrorAlerts);
    await app.init();
    ann = await signUp("ann");
    bob = await signUp("bob");
    const notifications = app.get(NotificationsService);
    jest.spyOn(notifications, "subscribed").mockImplementation(async (teamId) => (teamId === ann.teamId ? subscribed : []));
    jest.spyOn(notifications, "incidentTools").mockImplementation(async (ids) => ids.filter((c) => tools.includes(c)));
    jest.spyOn(notifications, "fireForEventFailed").mockImplementation(async (teamId, type, ctx = {}, opts = {}) => {
      if (teamId === ann.teamId) sent.push({ type, to: [...(opts.only ?? [])], ctx });
      return (opts.only ?? []).filter((c) => broken.includes(c));
    });
  }, 300_000);
  beforeEach(async () => {
    broken = [];
    subscribed = ["ops"];
    tools = [];
    await prisma.observeSource.deleteMany({ where: { teamId: ann.teamId } });
  });
  afterAll(async () => {
    await prisma.team.deleteMany({ where: { id: { in: [ann?.teamId, bob?.teamId].filter(Boolean) as string[] } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => undefined);
    await app.close();
  });

  it("tells of a new error once, of its end, and of its return, without what the error says", async () => {
    const { id } = await source();
    await store.record(id, [event("a"), event("b")]);
    const [first, ...more] = await send();
    expect(first).toMatchObject({ type: "error_new", to: ["ops"], ctx: { errorTitle: "TypeError", sourceName: "Shop", errorKind: "error", release: "1.0.0" } });
    expect(JSON.stringify(first)).not.toMatch(/ann\.lee|example\.com|no cart/);
    await store.record(id, [event("c")]);
    expect([more, await send(5), await send(500)]).toEqual([[], [], []]);

    const group = await groupOf(id);
    await as(ann, "patch", `/errors/groups/${group.id}`).send({ status: "resolved" }).expect(200);
    expect(await send()).toEqual([expect.objectContaining({ type: "error_resolved", to: ["ops"], ctx: expect.objectContaining({ errorGroupId: group.id, how: "resolved" }) })]);
    expect(await prisma.errorAlert.count({ where: { groupId: group.id } })).toBe(0);
    await store.record(id, [event("d", "total", Date.now() + 1_000)]);
    expect((await send(1)).map((m) => m.type)).toEqual(["error_returned"]);
    expect(await send(2)).toEqual([]);
  });

  it("says nothing of an error that is gone before anybody heard of it", async () => {
    const { id } = await source();
    await store.record(id, [event("a")]);
    const group = await groupOf(id);
    await as(ann, "patch", `/errors/groups/${group.id}`).send({ status: "ignored" }).expect(200);
    expect(await send()).toEqual([]);
    // and an ignored one is not announced however often it happens
    await store.record(id, [event("b"), event("c")]);
    expect(await send()).toEqual([]);
  });

  it("loses nothing when the hub is started anew, and sends again only where it was not taken", async () => {
    const { id } = await source();
    subscribed = ["ops", "pager"];
    broken = ["pager"];
    await store.record(id, [event("a")]);
    const another = new ErrorAlerts(prisma, app.get(TickSchedulerService), app.get(NotificationsService), app.get(MaintenanceService));
    sent = [];
    await another.send(at());
    expect(sent.map((m) => m.to)).toEqual([["ops", "pager"]]);
    broken = [];
    expect((await send(2)).map((m) => m.to)).toEqual([["pager"]]);
    expect(await send(4)).toEqual([]);

    // a hub that stopped in the middle of it: the next one looks when its time is over
    const { id: groupId } = await groupOf(id);
    await prisma.errorAlert.update({ where: { groupId }, data: { announcedAt: null, told: ["~ops"], nextAt: at(5) } });
    expect(await send(4)).toEqual([]);
    expect((await send(6)).map((m) => m.to)).toEqual([["ops", "pager"]]);
  });

  it("tells of it once when two hubs look at the same time", async () => {
    const { id } = await source();
    await store.record(id, [event("a")]);
    sent = [];
    const when = at();
    await Promise.all([alerts.send(when), alerts.send(when), alerts.send(when)]);
    expect(sent).toHaveLength(1);
  });

  it("makes one message of many new errors, and one of their end", async () => {
    const { id } = await source();
    await store.record(id, Array.from({ length: SINGLE + 3 }, (_, i) => event(`k${i}`, `f${i}`)));
    const messages = await send();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ type: "error_new", ctx: { many: SINGLE + 3, errorSourceId: id, errorTitles: "TypeError" } });
    expect(await send(5)).toEqual([]);
    for (const g of await prisma.errorGroup.findMany({ where: { sourceId: id } })) await as(ann, "patch", `/errors/groups/${g.id}`).send({ status: "resolved" }).expect(200);
    expect(await send()).toEqual([expect.objectContaining({ type: "error_resolved", ctx: expect.objectContaining({ many: SINGLE + 3 }) })]);
  });

  it("closes every incident that was opened, also one that is about many errors", async () => {
    subscribed = ["ops", "pager"];
    tools = ["pager"];
    const { id } = await source();
    await store.record(id, Array.from({ length: SINGLE + 1 }, (_, i) => event(`k${i}`, `f${i}`)));
    expect(await send()).toHaveLength(1);
    await store.record(id, [event("late", "late")]);
    expect(await send(2)).toHaveLength(1);
    const groups = await prisma.errorGroup.findMany({ where: { sourceId: id }, orderBy: { culprit: "asc" } });
    const late = groups.find((g) => g.culprit.startsWith("late"))!;
    for (const g of groups) if (g.id !== late.id) await as(ann, "patch", `/errors/groups/${g.id}`).send({ status: "resolved" }).expect(200);
    const over = await send(3);
    expect(over.filter((m) => m.to.includes("ops")).map((m) => m.ctx.many)).toEqual([SINGLE + 1]);
    // each by its own key; the one of the source stays open for the late one
    expect(over.filter((m) => m.to.includes("pager")).map((m) => m.ctx.errorGroupId).sort()).toEqual(groups.filter((g) => g.id !== late.id).map((g) => g.id).sort());
    await as(ann, "patch", `/errors/groups/${late.id}`).send({ status: "resolved" }).expect(200);
    expect((await send(4)).map((m) => [m.to, m.ctx.errorGroupId || m.ctx.errorSourceId])).toEqual([[["ops"], late.id], [["pager"], id], [["pager"], late.id]]);
  });

  it("sends the name of an error only, never its text, also when it has no name and its text was cut", async () => {
    const { id } = await source();
    const nameless = event("a");
    nameless.sample.thrown[0] = { ...nameless.sample.thrown[0]!, type: "", message: `Could not load the cart of Ann Lee, 12 Some Street, ${"x".repeat(135)} order 8812345678901234 is locked` };
    await store.record(id, [nameless]);
    const [m] = await send();
    expect(m!.ctx.errorTitle).toBe("");
    expect(JSON.stringify(m)).not.toMatch(/Ann Lee|Some Street/);
  });

  it("makes one message of many old errors when somebody new is to be told", async () => {
    const { id } = await source();
    const lead = await channel(ann);
    for (let i = 0; i <= SINGLE; i++) {
      await store.record(id, [event(`k${i}`, `f${i}`)]);
      await send(i);
    }
    await as(ann, "patch", `/errors/sources/${id}`).send({ escalation: [{ channelId: lead, afterMin: 10 }] }).expect(200);
    expect((await send(60)).map((m) => [m.to, m.ctx.many])).toEqual([[[lead], SINGLE + 1]]);
    expect(await send(90)).toEqual([]);
  });

  it("announces what came back while its source was off once it is on again", async () => {
    const { id } = await source();
    await store.record(id, [event("a")]);
    await send();
    const { id: group } = await groupOf(id);
    await prisma.$transaction((tx) => announce(tx, id, { returned: [group] }, Date.now()));
    await as(ann, "patch", `/errors/sources/${id}`).send({ enabled: false }).expect(200);
    expect(await send()).toEqual([]);
    expect((await as(ann, "get", `/errors/groups/${group}`).expect(200)).body.alert).toBeNull();
    await as(ann, "patch", `/errors/sources/${id}`).send({ enabled: true }).expect(200);
    expect((await send(10)).map((m) => m.type)).toEqual(["error_returned"]);
  });

  it("takes what a service collected before for history, and what comes later for news", async () => {
    const { id } = await source({ syncedAt: null });
    const external = (x: string, over: Partial<ExternalGroup> = {}): ExternalGroup => ({
      id: x, kind: "crash", title: `Cart${x}`, detail: "boom", state: "open", firstRelease: "1.0", lastRelease: "1.0", firstAt: null, lastAt: Date.now(), days: [{ day: dayOf(Date.now()), count: 3, people: 1 }], link: null, sample: null, ...over,
    });
    await store.takeOver(id, [external("old")]);
    expect(await send()).toEqual([]);
    await prisma.observeSource.update({ where: { id }, data: { syncedAt: new Date() } });
    await store.takeOver(id, [external("old"), external("late"), external("closed", { state: "resolved" })]);
    expect((await send()).map((m) => [m.type, m.ctx.errorTitle, m.ctx.errorKind])).toEqual([["error_new", "Cartlate", "crash"]]);
    // somebody closes it at the service
    await store.takeOver(id, [external("late", { state: "resolved" })]);
    expect((await send()).map((m) => m.type)).toEqual(["error_resolved"]);
  });

  it("waits for the end of planned maintenance, says so, and then tells only what is still open", async () => {
    const window = await prisma.maintenanceWindow.create({ data: { teamId: ann.teamId, title: "move", everything: true, monitorIds: [], serverIds: [], startsAt: new Date(Date.now() - MIN), endsAt: new Date(Date.now() + 30 * MIN), createdBy: ann.id } });
    const { id } = await source();
    await store.record(id, [event("a", "gone"), event("b", "stays")]);
    expect(await send()).toEqual([]);
    const groups = await prisma.errorGroup.findMany({ where: { sourceId: id } });
    const gone = groups.find((g) => g.culprit.startsWith("gone"))!;
    expect((await as(ann, "get", `/errors/groups/${gone.id}`).expect(200)).body.alert).toMatchObject({ reason: "new", announcedAt: null, waitsUntil: window.endsAt!.toISOString() });
    await as(ann, "patch", `/errors/groups/${gone.id}`).send({ status: "resolved" }).expect(200);
    expect((await send(31)).map((m) => [m.type, m.ctx.culprit])).toEqual([["error_new", expect.stringMatching(/^stays/)]]);
    await prisma.maintenanceWindow.delete({ where: { id: window.id } });
  });

  it("goes further while nobody takes it, and not when somebody does", async () => {
    const { id } = await source();
    const [lead, foreign] = [await channel(ann), await channel(bob)];
    await as(ann, "patch", `/errors/sources/${id}`).send({ escalation: [{ channelId: foreign, afterMin: 10 }] }).expect(403);
    await as(ann, "patch", `/errors/sources/${id}`).send({ escalation: [{ channelId: lead, afterMin: 10 }, { channelId: lead, afterMin: 20 }] }).expect(400);
    expect((await as(ann, "patch", `/errors/sources/${id}`).send({ escalation: [{ channelId: lead, afterMin: 10 }] }).expect(200)).body).toMatchObject({ escalation: [{ channelId: lead, afterMin: 10 }], alertOn: ["new", "returned", "rising"] });

    await store.record(id, [event("a")]);
    const { id: group } = await groupOf(id);
    await as(bob, "post", `/errors/groups/${group}/acknowledge`).expect(403);
    await send();
    expect((await as(ann, "post", `/errors/groups/${group}/acknowledge`).expect(200)).body).toMatchObject({ acknowledgedAt: expect.any(String), alert: { acknowledgedBy: `alerts-ann-${run}@tugra.test`, escalated: 0 } });
    expect((await as(ann, "get", `/errors/groups?sourceId=${id}`).expect(200)).body.groups[0].acknowledgedAt).toEqual(expect.any(String));
    expect(await send(60)).toEqual([]);
    expect((await as(ann, "post", `/errors/groups/${group}/unacknowledge`).expect(200)).body.alert.acknowledgedBy).toBeNull();
    expect(await send(60)).toEqual([expect.objectContaining({ type: "error_new", to: [lead], ctx: expect.objectContaining({ unacknowledgedMin: 60 }) })]);
    expect(await send(90)).toEqual([]);
    // both hear that it is over
    await as(ann, "patch", `/errors/groups/${group}`).send({ status: "resolved" }).expect(200);
    expect((await send(90)).map((m) => [m.type, m.to])).toEqual([["error_resolved", [lead, "ops"].sort()]]);
    await as(ann, "post", `/errors/groups/${group}/acknowledge`).expect(409);
  });

  it("does not announce what is not asked for", async () => {
    const { id } = await source();
    await as(ann, "patch", `/errors/sources/${id}`).send({ alertOn: ["rising"] }).expect(200);
    await store.record(id, [event("a")]);
    const { id: group } = await groupOf(id);
    expect(await send()).toEqual([]);
    expect((await as(ann, "get", `/errors/groups/${group}`).expect(200)).body.alert).toBeNull();
    await as(ann, "post", `/errors/groups/${group}/acknowledge`).expect(409);
    await as(ann, "patch", `/errors/sources/${id}`).send({ alertOn: ["sometimes"] }).expect(400);
  });

  it("tells of an error that happens much more often than usual, once", async () => {
    const { id } = await source();
    const today = asDay(dayOf(Date.now())).getTime();
    const group = await prisma.errorGroup.create({
      data: {
        sourceId: id, fingerprint: "1:x", kind: "error", title: "TypeError", named: true, detail: "x", firstAt: new Date(today - 20 * DAY), lastAt: new Date(),
        days: { create: [...Array.from({ length: 7 }, (_, i) => ({ day: new Date(today - (i + 1) * DAY), count: 4 })), { day: new Date(today), count: 19 }] },
      },
    });
    const count = (n: number) => prisma.errorDay.update({ where: { groupId_day: { groupId: group.id, day: new Date(today) } }, data: { count: n } });
    await alerts.rise(new Date());
    expect(await send()).toEqual([]);
    await count(40);
    await alerts.rise(new Date());
    expect(await send()).toEqual([expect.objectContaining({ type: "error_rising", ctx: expect.objectContaining({ errorTitle: "TypeError", inADay: 40, usual: 4 }) })]);
    await count(400);
    await alerts.rise(new Date());
    expect(await send(5)).toEqual([]);
    // one that came back was just told of
    await as(ann, "patch", `/errors/groups/${group.id}`).send({ status: "resolved" }).expect(200);
    await send();
    await prisma.$transaction((tx) => announce(tx, id, { returned: [group.id] }, Date.now()));
    await prisma.errorGroup.update({ where: { id: group.id }, data: { status: "open" } });
    expect((await send(1)).map((m) => m.type)).toEqual(["error_returned"]);
    await alerts.rise(new Date());
    expect(await send(2)).toEqual([]);
  });
});
