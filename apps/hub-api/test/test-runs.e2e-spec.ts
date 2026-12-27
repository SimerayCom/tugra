import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AppModule } from "../src/app.module";
import { AppMovesService } from "../src/app-moves/app-moves.service";
import { ApplicationsService } from "../src/applications/applications.service";
import { DatabasesService } from "../src/databases/databases.service";
import { AgentOfflineException } from "../src/agent-gateway/agent-offline.exception";
import { PrismaService } from "../src/prisma/prisma.service";
import { ServersService } from "../src/servers/servers.service";
import type { SubmitTestRunInput, WaitReason } from "../src/test-runs/dto";
import { filesDigest, shardWordOf, type FileTime } from "../src/test-runs/shards";
import { CLEAN_TRIES, LOST_MS, MAX_ATTEMPTS, MAX_OPEN_RUNS, START_LOST_MS, TestEngineService } from "../src/test-runs/test-engine.service";
import { TEST_EXECUTOR, type AttemptRef, type Leftovers, type StartAnswer, type StartSpec, type StatusAnswer, type TestExecutor } from "../src/test-runs/test-executor";
import { TestRunsService } from "../src/test-runs/test-runs.service";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What goes on for real while a test holds the clock (Date): the database and the worker still need their timers. */
const REAL_TIMERS = ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] as const;

/** A worker that exists only in memory: containers by name, and switches for everything that can go wrong. */
class FakeWorker implements TestExecutor {
  containers = new Map<string, { status: StatusAnswer; out: string; serverId: string }>();
  started: string[] = [];
  down = false;
  stuck = false;
  refuse: StartAnswer | null = null;
  busy: WaitReason | null = null;
  most = new Map<string, number>();
  key = (r: AttemptRef) => `${r.run}-${r.attempt}`;
  private up() {
    if (this.down) throw new AgentOfflineException();
  }
  async unavailable() {
    return this.down ? ("offline" as const) : this.busy;
  }
  async start(serverId: string, s: StartSpec): Promise<StartAnswer> {
    this.up();
    if (this.refuse) return this.refuse;
    await sleep(5);
    if (!this.containers.has(this.key(s))) {
      this.started.push(this.key(s));
      this.containers.set(this.key(s), { status: { state: "running", cpuMs: 10, memPeakBytes: 1_048_576 }, out: "", serverId });
      const here = [...this.containers.values()].filter((c) => c.serverId === serverId).length;
      this.most.set(serverId, Math.max(here, this.most.get(serverId) ?? 0));
    }
    return { ok: true, revisionMatch: null };
  }
  async status(_: string, r: AttemptRef): Promise<StatusAnswer> {
    this.up();
    return this.containers.get(this.key(r))?.status ?? { state: "missing" };
  }
  async logs(_: string, r: AttemptRef) {
    this.up();
    return this.containers.get(this.key(r))?.out ?? "";
  }
  async cleanup(_: string, r: AttemptRef): Promise<Leftovers> {
    this.up();
    if (this.stuck) return { containers: 1, volumes: 0, networks: 0 };
    this.containers.delete(this.key(r));
    return { containers: 0, volumes: 0, networks: 0 };
  }
  end(run: string, exitCode: number, out = "", more: { oom?: boolean; pastDeadline?: boolean } = {}) {
    for (const [k, c] of this.containers) if (k.startsWith(`${run}-`)) Object.assign(c, { status: { state: "ended", exitCode, oom: false, pastDeadline: false, ...more }, out });
  }
}

describe("test runs (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tests: TestRunsService;
  let engine: TestEngineService;
  let worker: FakeWorker;
  const tag = `tests-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const sha = "a".repeat(40);
  const digest = `sha256:${"b".repeat(64)}`;
  let n = 0;
  type Side = { user: string; team: string; server: string; profile: string };
  let ann: Side;
  let bob: Side;

  const side = async (name: string): Promise<Side> => {
    const user = await prisma.user.create({ data: { email: `${name}-${tag}@tugra.test`, password: "x", name } });
    const team = await prisma.team.create({ data: { name: `${name}-${tag}`, memberships: { create: { userId: user.id, role: "OWNER" } } } });
    const server = await prisma.server.create({ data: { name: `${name}-${tag}`, teamId: team.id, enrollToken: `${name}-${tag}`, capabilities: ["deploy", "tests"] } });
    await tests.saveWorker(user.id, server.id, { enabled: true, cpuMilli: 4000, memMb: 4096, maxRuns: 2, besideApps: false });
    const profile = await tests.createProfile(user.id, { teamId: team.id, projectId: null, name: "unit", image: "ghcr.io/acme/tests", os: "linux", arch: null, command: ["npm", "test"], cpuMilli: 1000, memMb: 512, scratchMb: 64, pids: 128, timeoutSec: 600, priority: "gate" });
    return { user: user.id, team: team.id, server: server.id, profile: profile.id };
  };
  const input = (s: Side, over: Partial<SubmitTestRunInput> = {}): SubmitTestRunInput => ({ profileId: s.profile, commit: sha, digest, idempotencyKey: `${tag}-${++n}`, ...over });
  const submit = (s: Side, over: Partial<SubmitTestRunInput> = {}) => tests.submit(s.user, input(s, over));
  const row = (id: string) => prisma.testRun.findUniqueOrThrow({ where: { id }, include: { leases: { orderBy: { attempt: "asc" } } } });
  const long = (ms: number) => new Date(Date.now() - ms - 1000);
  /** What a restarted hub is: a new engine with nothing in memory. */
  const restarted = () => new TestEngineService(prisma, app.get(TestEngineService)["audit"], worker);

  beforeAll(async () => {
    worker = new FakeWorker();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(TEST_EXECUTOR).useValue(worker).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    tests = app.get(TestRunsService);
    engine = app.get(TestEngineService);
    ann = await side("ann");
    bob = await side("bob");
  });
  beforeEach(async () => {
    await prisma.testRun.deleteMany({ where: { teamId: { in: [ann.team, bob.team] } } });
    await prisma.testWorker.updateMany({ where: { serverId: { in: [ann.server, bob.server] } }, data: { quarantinedAt: null, quarantineReason: null, maxRuns: 2, cpuMilli: 4000, memMb: 4096, enabled: true, besideApps: false } });
    await tests.setEnabled(ann.user, true);
    engine["since"] = 0; // this hub has been up all along; restarted() has not
    Object.assign(worker, { containers: new Map(), started: [], down: false, stuck: false, refuse: null, busy: null, most: new Map() });
  });
  afterAll(async () => {
    await prisma.testEngineSettings.deleteMany();
    await prisma.team.deleteMany({ where: { id: { in: [ann?.team, bob?.team].filter(Boolean) } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: [ann?.user, bob?.user].filter(Boolean) } } }).catch(() => undefined);
    await app.close();
  });

  it("off by default: nothing is taken, and what was already asked for still gets its answer", async () => {
    await prisma.testEngineSettings.deleteMany();
    expect(await tests.settings()).toEqual({ enabled: false });
    await expect(submit(ann)).rejects.toMatchObject({ response: { code: "TEST_ENGINE_OFF" } });
    await tests.setEnabled(ann.user, true);
    const same = input(ann);
    const r = await tests.submit(ann.user, same);
    await tests.setEnabled(ann.user, false);
    await engine.tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "QUEUED", reason: "engine_off" });
    expect(await tests.submit(ann.user, same)).toMatchObject({ id: r.id, duplicate: true });
    expect(worker.started).toEqual([]);
  });

  it("a passing test: started once, its result kept apart from the cleanup, room given back with a receipt", async () => {
    const r = await submit(ann);
    expect(r).toMatchObject({ state: "QUEUED", result: null, duplicate: false, cleanup: "none" });
    await engine.tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "RUNNING", attempt: 1, serverId: ann.server, cleanup: "pending" });
    worker.end(r.id, 0, "ok 12 tests\u0000 \u001b[32mgreen\u001b[0m\nPOSTGRES=postgres://u:hunter2secret@db/x");
    await engine.tick();
    const done = await tests.get(ann.user, r.id);
    expect(done).toMatchObject({ state: "FINISHED", result: "PASSED", reason: null, exitCode: 0, cleanup: "verified" });
    const res = await tests.results(ann.user, r.id);
    expect(res.output).toContain("ok 12 tests green");
    expect(res.output).not.toContain("hunter2secret");
    expect(res.attempts).toEqual([expect.objectContaining({ attempt: 1, receipt: expect.objectContaining({ containers: 0, volumes: 0, networks: 0 }) })]);
    expect(worker.containers.size).toBe(0);
    expect(await tests.plan(ann.user, input(ann))).toMatchObject({ wait: null, previous: { id: r.id, result: "PASSED" }, history: { runs: 1 } });
  });

  it.each([
    ["a failing test", 3, {}, "FAILED", null],
    ["a test over its memory", 137, { oom: true }, "FAILED", "out_of_memory"],
    ["a test its worker stopped at the limit", 137, { pastDeadline: true }, "TIMED_OUT", null],
    ["a test that killed itself early", 137, { pastDeadline: false }, "FAILED", null],
    ["a test that ended well, but past its limit", 0, { pastDeadline: true }, "TIMED_OUT", null],
    ["a test that failed by itself past its limit", 1, { pastDeadline: true }, "FAILED", null],
  ])("%s", async (_name, code, more, result, reason) => {
    const r = await submit(ann);
    await engine.tick();
    worker.end(r.id, code, "out", more);
    await engine.tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result, reason, exitCode: code, cleanup: "verified" });
  });

  it("the hub stops a test that is past its limit and whose worker did not", async () => {
    const r = await submit(ann);
    await engine.tick();
    await prisma.testRun.update({ where: { id: r.id }, data: { startedAt: long(700_000) } });
    await engine.tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "TIMED_OUT", cleanup: "verified" });
    expect(worker.containers.size).toBe(0);
  });

  it("a refusal of the worker is an ERROR with its reason, never a pass and never tried again", async () => {
    worker.refuse = { ok: false, reason: "revision_mismatch", detail: "" };
    const r = await submit(ann);
    await engine.tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "revision_mismatch", revisionMatch: false, attempt: 1 });
  });

  it("the same key is the same run, also when sent at the same moment; with other inputs it is refused", async () => {
    const one = input(ann);
    const all = await Promise.all(Array.from({ length: 8 }, () => tests.submit(ann.user, one)));
    expect(new Set(all.map((r) => r.id)).size).toBe(1);
    expect(all.filter((r) => !r.duplicate)).toHaveLength(1);
    await expect(tests.submit(ann.user, { ...one, commit: "c".repeat(40) })).rejects.toMatchObject({ response: { code: "IDEMPOTENCY_KEY_REUSED" } });
    // the same key of another team is another run
    expect(await tests.submit(bob.user, { ...input(bob), idempotencyKey: one.idempotencyKey })).toMatchObject({ duplicate: false });
  });

  it("cancel: a waiting run is over at once, a running one is stopped and cleaned, a finished one keeps its result", async () => {
    worker.busy = "server_busy";
    const waiting = await submit(ann);
    await engine.tick();
    expect(await tests.get(ann.user, waiting.id)).toMatchObject({ reason: "server_busy" });
    expect(await tests.cancel(ann.user, waiting.id, "not needed")).toMatchObject({ state: "FINISHED", result: "CANCELLED", reason: null, canCancel: false });
    worker.busy = null;
    const r = await submit(ann);
    await engine.tick();
    expect(await tests.cancel(ann.user, r.id)).toMatchObject({ state: "RUNNING", cancelRequested: true, canCancel: false });
    await engine.tick();
    expect(await tests.cancel(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "CANCELLED", cleanup: "verified" });
    const kept = await submit(ann);
    await engine.tick();
    worker.end(kept.id, 0);
    await engine.tick();
    expect(await tests.cancel(ann.user, kept.id)).toMatchObject({ result: "PASSED" });
    expect(worker.started).toHaveLength(2);
  });

  it("two hubs' passes at once never give out the same room twice, nor start a run twice", async () => {
    const runs = await Promise.all(Array.from({ length: 12 }, () => submit(ann)));
    const hubs = [engine, restarted(), restarted(), restarted()];
    for (let i = 0; i < 30; i++) {
      await Promise.all(hubs.map((h) => h.tick()));
      for (const r of runs) if (Math.random() < 0.5) worker.end(r.id, 0);
      const held = await prisma.testLease.aggregate({ where: { serverId: ann.server, releasedAt: null }, _count: true, _sum: { memMb: true } });
      expect(held._count).toBeLessThanOrEqual(2);
      if ((await prisma.testRun.count({ where: { teamId: ann.team, state: { not: "FINISHED" } } })) === 0) break;
    }
    expect(await prisma.testRun.count({ where: { teamId: ann.team, result: "PASSED", state: "FINISHED" } })).toBe(12);
    expect(worker.most.get(ann.server)).toBeLessThanOrEqual(2);
    expect(new Set(worker.started).size).toBe(12);
    expect(worker.started).toHaveLength(12);
  }, 120_000); // many passes against the database: 15 s on a busy machine

  it("different runs reserved at the same moment get no more than there is room for", async () => {
    const runs = await Promise.all(Array.from({ length: 8 }, () => submit(ann)));
    const got = await Promise.all((await Promise.all(runs.map((r) => row(r.id)))).map((r) => engine.reserve(r, ann.server)));
    expect(got.filter((g) => g === "taken")).toHaveLength(2);
    expect(got.filter((g) => g === "full")).toHaveLength(6);
    expect(await prisma.testLease.count({ where: { serverId: ann.server, releasedAt: null } })).toBe(2);
  });

  it("each limit of a worker counts by itself: CPU, memory, number of runs", async () => {
    for (const limit of [{ cpuMilli: 1500 }, { memMb: 700 }, { maxRuns: 1 }]) {
      await prisma.testRun.deleteMany({ where: { teamId: ann.team } });
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { cpuMilli: 4000, memMb: 4096, maxRuns: 2, ...limit } });
      const [a, b] = [await submit(ann), await submit(ann)];
      await engine.tick();
      expect([(await row(a.id)).state, (await row(b.id)).state, (await row(b.id)).reason]).toEqual(["RUNNING", "QUEUED", "no_room"]);
    }
    await prisma.testRun.deleteMany({ where: { teamId: ann.team } });
    await prisma.testWorker.update({ where: { serverId: ann.server }, data: { memMb: 256 } });
    const big = await submit(ann);
    await engine.tick();
    expect((await row(big.id)).reason).toBe("too_large");
  });

  it("a run only goes to a server of the processor its profile asks for", async () => {
    await prisma.testProfile.update({ where: { id: ann.profile }, data: { arch: "arm64" } });
    try {
      const r = await submit(ann);
      for (const arch of [null, "x86_64"]) {
        await prisma.server.update({ where: { id: ann.server }, data: { arch } });
        await engine.tick();
        expect(await row(r.id)).toMatchObject({ state: "QUEUED", reason: "wrong_platform", arch: "arm64" });
      }
      await prisma.server.update({ where: { id: ann.server }, data: { arch: "aarch64" } });
      expect((await tests.workers(ann.user, ann.team))[0]).toMatchObject({ os: "linux", arch: "arm64" });
      await engine.tick();
      expect((await row(r.id)).state).toBe("RUNNING");
    } finally {
      await prisma.testProfile.update({ where: { id: ann.profile }, data: { arch: null } });
    }
  });

  it("a run for another system than the worker's waits, and says so", async () => {
    const r = await submit(ann);
    await prisma.testWorker.update({ where: { serverId: ann.server }, data: { os: "macos" } });
    try {
      await engine.tick();
      expect(await row(r.id)).toMatchObject({ state: "QUEUED", reason: "wrong_platform", os: "linux" });
    } finally {
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { os: "linux" } });
    }
  });

  it("what a run waited for, and how long, is still known after it started and when it was cancelled", async () => {
    // Only the clock stands still, and moves when told to: how long the steps themselves take is then no part of the answer.
    let clock = Date.now();
    const pass = (ms: number) => jest.setSystemTime((clock += ms));
    jest.useFakeTimers({ now: clock, doNotFake: [...REAL_TIMERS] });
    try {
      const r = await submit(ann);
      worker.busy = "server_busy";
      await engine.tick();
      pass(40_000);
      expect((await tests.get(ann.user, r.id)).waits).toEqual([{ reason: "server_busy", seconds: 40 }]); // still in it
      worker.busy = null;
      worker.down = true;
      await engine.tick();
      pass(4_000);
      await engine.tick(); // the same reason: the clock goes on
      pass(3_000);
      worker.down = false;
      await engine.tick();
      pass(60_000); // it runs: no wait any more
      const v = await tests.get(ann.user, r.id);
      expect(v).toMatchObject({ state: "RUNNING", reason: null });
      expect(v.waits).toEqual([{ reason: "server_busy", seconds: 40 }, { reason: "offline", seconds: 7 }]);

      worker.busy = "server_busy";
      const c = await submit(ann);
      await engine.tick();
      pass(5_000);
      await tests.cancel(ann.user, c.id);
      pass(60_000);
      expect(await tests.get(ann.user, c.id)).toMatchObject({ result: "CANCELLED", reason: null, waits: [{ reason: "server_busy", seconds: 5 }] });
    } finally {
      jest.useRealTimers();
    }
  });

  it("goes by priority, then age; a small run does not overtake one that has waited long", async () => {
    await prisma.testWorker.update({ where: { serverId: ann.server }, data: { maxRuns: 2, memMb: 1000 } });
    const holder = await submit(ann); // 512 of 1000
    await engine.tick();
    const big = await submit(ann); // needs 512, 488 are free
    const small = await submit(ann);
    await prisma.testRun.update({ where: { id: small.id }, data: { memMb: 100 } });
    await prisma.testRun.update({ where: { id: big.id }, data: { createdAt: long(11 * 60_000) } });
    await engine.tick();
    expect((await row(big.id)).reason).toBe("no_room");
    expect(await row(small.id)).toMatchObject({ state: "QUEUED", reason: "waiting_turn" });
    await prisma.testRun.update({ where: { id: small.id }, data: { priority: 0 } });
    await engine.tick();
    expect((await row(small.id)).state).toBe("RUNNING");
    expect((await row(holder.id)).state).toBe("RUNNING");
  });

  it("a run that has waited long keeps only the servers it could go to: another server's room is not held back", async () => {
    const extra = await prisma.server.create({ data: { name: `amd-${tag}`, teamId: ann.team, enrollToken: `amd-${tag}`, arch: "x86_64", capabilities: ["tests"] } });
    await prisma.server.update({ where: { id: ann.server }, data: { arch: "aarch64" } });
    await prisma.testWorker.update({ where: { serverId: ann.server }, data: { maxRuns: 1 } });
    try {
      const as = async (arch: string | null) => {
        const r = await submit(ann);
        await prisma.testRun.update({ where: { id: r.id }, data: { arch } });
        return r.id;
      };
      const holder = await as("arm64");
      await engine.tick();
      await tests.saveWorker(ann.user, extra.id, { enabled: true, cpuMilli: 4000, memMb: 4096, maxRuns: 2, besideApps: false });
      const old = await as("arm64");
      await prisma.testRun.update({ where: { id: old }, data: { createdAt: long(11 * 60_000) } });
      const [amd, any, arm] = [await as("amd64"), await as(null), await as("arm64")];
      await engine.tick();
      expect(await row(old)).toMatchObject({ state: "QUEUED", reason: "no_room" });
      for (const id of [amd, any]) expect(await row(id)).toMatchObject({ state: "RUNNING", leases: [{ serverId: extra.id }] });
      expect(await row(arm)).toMatchObject({ state: "QUEUED", reason: "waiting_turn" });
      worker.end(holder, 0);
      await engine.tick();
      expect(await row(old)).toMatchObject({ state: "RUNNING", leases: [{ serverId: ann.server }] });
      expect((await row(arm)).state).toBe("QUEUED");
    } finally {
      await prisma.testRun.deleteMany({ where: { teamId: ann.team } });
      await prisma.server.delete({ where: { id: extra.id } });
      await prisma.server.update({ where: { id: ann.server }, data: { arch: null } });
    }
  });

  describe("the permission of a server is taken away", () => {
    const caps = async () => (await prisma.server.findUniqueOrThrow({ where: { id: ann.server } })).capabilities;
    const revoke = () => app.get(ServersService).setCapabilities(ann.user, ann.server, ["deploy"]);
    afterEach(() => prisma.server.update({ where: { id: ann.server }, data: { capabilities: ["deploy", "tests"] } }));

    it("not while a test holds room there: it stays, the test goes on and is cleaned up, and then it is taken", async () => {
      const pushed = jest.spyOn(app.get(ServersService) as unknown as { capabilityPusher: () => void }, "capabilityPusher");
      const r = await submit(ann);
      await engine.tick();
      await expect(revoke()).rejects.toMatchObject({ status: 409, response: { code: "SERVER_HAS_TEST_RUNS" } });
      expect(await caps()).toEqual(["deploy", "tests"]);
      expect(pushed).not.toHaveBeenCalled(); // the agent was not told either
      await app.get(ServersService).setCapabilities(ann.user, ann.server, ["tests"]); // any other may go meanwhile
      worker.stuck = true;
      await tests.cancel(ann.user, r.id);
      await engine.tick();
      await expect(revoke()).rejects.toMatchObject({ status: 409 }); // ended, but not proven to be gone
      worker.stuck = false;
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "CANCELLED", cleanup: "verified" });
      await revoke();
      expect(await caps()).toEqual(["deploy"]);
      expect(pushed).toHaveBeenLastCalledWith(ann.server, ["deploy"]);
      pushed.mockRestore();
    });

    it("at the moment a room is taken: one of the two happens, never both", async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 24; i++) {
        await prisma.testRun.deleteMany({ where: { teamId: ann.team } });
        await prisma.server.update({ where: { id: ann.server }, data: { capabilities: ["deploy", "tests"] } });
        const run = await row((await submit(ann)).id);
        const took = engine.reserve(run, ann.server);
        if (i % 3) await sleep(i % 5);
        const [got, gone] = await Promise.all([took, revoke().then(() => true, () => false)]);
        expect([got, gone]).toEqual(got === "taken" ? ["taken", false] : ["full", true]);
        expect((await caps()).includes("tests")).toBe(got === "taken");
        seen.add(got);
      }
      expect(seen.has("taken")).toBe(true);
    });

    it("a reservation that began before it was taken away waits for it, and gets no room", async () => {
      const run = await row((await submit(ann)).id);
      let got: Promise<string> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.server.update({ where: { id: ann.server }, data: { capabilities: ["deploy"] } });
        got = engine.reserve(run, ann.server);
        expect(await Promise.race([got, sleep(300).then(() => "waits")])).toBe("waits");
      });
      expect(await got).toBe("full");
      expect(await prisma.testLease.count({ where: { serverId: ann.server, releasedAt: null } })).toBe(0);
    });
  });

  it("one team's long queue does not hide another team's run", async () => {
    await prisma.testProfile.update({ where: { id: ann.profile }, data: { cpuMilli: 200_000, priority: 0 } });
    try {
      const { id: _id, waitedMs: _w, shardReport: _s, ...like } = await prisma.testRun.findUniqueOrThrow({ where: { id: (await submit(ann)).id } });
      await prisma.testRun.createMany({ data: Array.from({ length: 300 }, (_, i) => ({ ...like, idempotencyKey: `${tag}-many-${i}` })) });
      const r = await submit(bob);
      await engine.tick();
      expect((await row(r.id)).state).toBe("RUNNING");
    } finally {
      await prisma.testProfile.update({ where: { id: ann.profile }, data: { cpuMilli: 1000, priority: 1 } });
    }
  });

  describe("the hub stops in the middle", () => {
    it("for longer than a worker may be silent: a test that ended meanwhile keeps its verdict, also when its worker is back only later", async () => {
      const r = await submit(ann);
      await engine.tick();
      worker.end(r.id, 0);
      worker.down = true;
      await prisma.testLease.updateMany({ where: { runId: r.id }, data: { seenAt: long(LOST_MS) } });
      const hub = restarted();
      await hub.tick();
      expect((await row(r.id)).state).toBe("RUNNING");
      worker.down = false;
      await hub.tick();
      expect(await row(r.id)).toMatchObject({ state: "FINISHED", result: "PASSED" });
    });
    it("between the proof of a cleanup and opening the worker again: the next hub opens it", async () => {
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { quarantinedAt: new Date(), quarantineReason: "x" } });
      const r = await submit(ann);
      await restarted().tick();
      expect((await row(r.id)).state).toBe("RUNNING");
    });
    it("a second hub that gives up on a start leaves alone the test the first one saw running", async () => {
      const r = await submit(ann);
      await engine.reserve(await row(r.id), ann.server);
      const before = await prisma.testLease.findFirstOrThrow({ where: { runId: r.id }, include: { run: true } });
      await engine.tick();
      await engine["putBack"](before, "worker_lost");
      expect(await row(r.id)).toMatchObject({ state: "RUNNING", attempt: 1 });
      expect(worker.containers.size).toBe(1);
    });
    it("before the start was sent: the next hub starts it, once", async () => {
      const r = await submit(ann);
      expect(await engine.reserve(await row(r.id), ann.server)).toBe("taken"); // and here it stopped
      await restarted().tick();
      expect((await row(r.id)).state).toBe("RUNNING");
      expect(worker.started).toEqual([`${r.id}-1`]);
    });
    it("after the start, before writing it down: the container is found, not started again", async () => {
      const r = await submit(ann);
      await engine.tick();
      await prisma.testRun.update({ where: { id: r.id }, data: { state: "STARTING", startedAt: null } });
      await restarted().tick();
      expect(await row(r.id)).toMatchObject({ state: "RUNNING", attempt: 1 });
      expect(worker.started).toHaveLength(1);
    });
    it("after the verdict, before the cleanup: the next hub cleans up and keeps the verdict", async () => {
      const r = await submit(ann);
      await engine.tick();
      await prisma.testRun.update({ where: { id: r.id }, data: { state: "CLEANING", result: "FAILED" } });
      await restarted().tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "FAILED", cleanup: "verified" });
    });
  });

  describe("the worker goes away", () => {
    it("for a moment: the run goes on", async () => {
      const r = await submit(ann);
      await engine.tick();
      worker.down = true;
      await engine.tick();
      expect((await row(r.id)).state).toBe("RUNNING");
      worker.down = false;
      worker.end(r.id, 0);
      await engine.tick();
      expect((await row(r.id)).result).toBe("PASSED");
    });
    it("before the test began: another attempt, at most three, and the old attempt's room stays held until it is seen gone", async () => {
      const r = await submit(ann);
      let state = await row(r.id);
      for (let i = 1; i <= MAX_ATTEMPTS; i++) {
        worker.down = false;
        expect(await engine.reserve(state, ann.server)).toBe(i <= 2 ? "taken" : "full"); // two rooms, both held by attempts not seen gone
        if (i > 2) break;
        worker.down = true;
        await prisma.testLease.updateMany({ where: { runId: r.id, attempt: i }, data: { seenAt: long(START_LOST_MS) } });
        await engine.tick();
        state = await row(r.id);
        expect(state).toMatchObject({ state: "QUEUED", attempt: i, result: null });
      }
      expect(state.leases.filter((l) => !l.releasedAt)).toHaveLength(2);
      worker.down = false;
      await engine.tick();
      const after = await row(r.id);
      expect(after).toMatchObject({ state: "RUNNING", attempt: 3 });
      expect(after.leases.map((l) => !!l.releasedAt)).toEqual([true, true, false]);
      worker.down = true;
      await prisma.testRun.update({ where: { id: r.id }, data: { state: "STARTING" } });
      await prisma.testLease.updateMany({ where: { runId: r.id, attempt: 3 }, data: { seenAt: long(START_LOST_MS) } });
      await engine.tick();
      expect(await row(r.id)).toMatchObject({ state: "CLEANING", result: "ERROR", reason: "worker_lost" });
    });
    it("for good while it ran: no verdict, and it is not run again", async () => {
      const r = await submit(ann);
      await engine.tick();
      worker.down = true;
      await prisma.testLease.updateMany({ where: { runId: r.id }, data: { seenAt: long(LOST_MS) } });
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "CLEANING", result: "ERROR", reason: "worker_lost", cleanup: "pending" });
      worker.down = false;
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "ERROR", cleanup: "verified", attempt: 1 });
    });
    it("its container is gone: no verdict", async () => {
      const r = await submit(ann);
      await engine.tick();
      worker.containers.clear();
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ result: "ERROR", reason: "container_lost" });
    });
    it("a server deleted in the middle of a run ends the run", async () => {
      const extra = await prisma.server.create({ data: { name: `gone-${tag}`, teamId: ann.team, enrollToken: `gone-${tag}`, capabilities: ["tests"] } });
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { enabled: false } });
      await tests.saveWorker(ann.user, extra.id, { enabled: true, cpuMilli: 4000, memMb: 4096, maxRuns: 1, besideApps: false });
      const r = await submit(ann);
      await engine.tick();
      expect((await row(r.id)).leases[0].serverId).toBe(extra.id);
      await expect(tests.removeWorker(ann.user, extra.id)).rejects.toMatchObject({ response: { code: "TEST_WORKER_BUSY" } });
      await prisma.server.delete({ where: { id: extra.id } });
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "worker_removed" });
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { enabled: true } });
    });
  });

  it("an answer about an older attempt changes nothing (the fence)", async () => {
    const r = await submit(ann);
    await engine.tick();
    const old = await prisma.testLease.findFirstOrThrow({ where: { runId: r.id }, include: { run: true } });
    await prisma.testRun.update({ where: { id: r.id }, data: { attempt: 2, state: "RUNNING" } });
    worker.end(r.id, 0);
    await engine["advance"](old); // a pass that read the run before
    expect(await row(r.id)).toMatchObject({ state: "RUNNING", result: null, attempt: 2 });
  });

  it("an older attempt that still runs is removed, not followed", async () => {
    const r = await submit(ann);
    await engine.tick();
    await prisma.testRun.update({ where: { id: r.id }, data: { attempt: 2, state: "RUNNING" } });
    await engine["advance"](await prisma.testLease.findFirstOrThrow({ where: { runId: r.id }, include: { run: true } }));
    expect(worker.containers.size).toBe(0);
    expect((await row(r.id)).leases[0].releasedAt).not.toBeNull();
  });

  it("a cleanup that is not proven keeps the room, then closes the worker; it opens again only when it is", async () => {
    const r = await submit(ann);
    await engine.tick();
    worker.stuck = true;
    worker.end(r.id, 0);
    for (let i = 0; i < CLEAN_TRIES; i++) await engine.tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "CLEANING", result: "PASSED", cleanup: "unverified" });
    expect((await tests.workers(ann.user, ann.team))[0]).toMatchObject({ wait: "quarantined", runs: 1 });
    const next = await submit(ann);
    await restarted().tick();
    expect(await row(next.id)).toMatchObject({ state: "QUEUED", reason: "quarantined" });
    expect(await prisma.auditLog.count({ where: { action: "test_worker.quarantine", target: ann.server } })).toBe(1);
    worker.stuck = false;
    await restarted().tick();
    expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "PASSED", cleanup: "verified" });
    expect((await row(next.id)).state).toBe("RUNNING");
  });

  it("turned off while a test runs: it is seen through, nothing new starts", async () => {
    const [a, b] = [await submit(ann), await submit(ann)];
    await prisma.testWorker.update({ where: { serverId: ann.server }, data: { maxRuns: 1 } });
    await engine.tick();
    await tests.setEnabled(ann.user, false);
    worker.end(a.id, 0);
    await engine.tick();
    expect(await row(a.id)).toMatchObject({ state: "FINISHED", result: "PASSED" });
    expect(await row(b.id)).toMatchObject({ state: "QUEUED", reason: "engine_off" });
  });

  describe("a run split into parts", () => {
    const FILES = ["a", "b", "c", "d", "e", "f"].map((f) => `src/${f}.spec.ts`);
    let split: Side;
    const body = { projectId: null, name: "split", image: "ghcr.io/acme/tests", os: "linux" as const, arch: null, command: ["node", "shard.js", "npx", "jest"], cpuMilli: 500, memMb: 256, scratchMb: 64, pids: 128, timeoutSec: 600, priority: "gate" as const };
    const partsOf = (id: string) => prisma.testRun.findMany({ where: { parentId: id }, orderBy: { shardIndex: "asc" }, include: { leases: { orderBy: { attempt: "asc" } } } });
    type Part = Awaited<ReturnType<typeof partsOf>>[number];
    /** What the runner in the image prints at the end. */
    const report = (p: Part, ran: FileTime[], all = FILES, set = filesDigest(all)) => {
      const { k, i, n: of } = shardWordOf(p.command)!;
      return [`TUGRA_SHARD v=1 k=${k} i=${i} n=${of} total=${all.length} ran=${ran.length} set=${set}`, ...ran.map(([path, ms]) => `TUGRA_SHARD_FILE ${ms} ${path}`)].join("\n") + "\n";
    };
    const share = (i: number): FileTime[] => FILES.filter((_, f) => f % 4 === i).map((path) => [path, path.includes("/a.") ? 9000 : 100]);
    const pass = (p: Part) => worker.end(p.id, 0, `PASS\n${report(p, share(p.shardIndex!))}`);
    /** A split run with all four parts running. */
    const running = async () => {
      const r = await submit(split);
      await engine.tick();
      const parts = await partsOf(r.id);
      expect(parts.map((p) => p.state)).toEqual(Array(4).fill("RUNNING"));
      return { id: r.id, parts };
    };

    beforeAll(async () => {
      split = { ...ann, profile: (await tests.createProfile(ann.user, { ...body, teamId: ann.team, shards: 4 })).id };
    });
    beforeEach(async () => {
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { maxRuns: 4 } });
    });
    afterAll(() => prisma.testProfile.delete({ where: { id: split.profile } }));

    it("passes once, when all parts did, and is one run to whoever asked", async () => {
      const r = await submit(split);
      expect(r).toMatchObject({ state: "RUNNING", shards: 4, duplicate: false, cleanup: "none", startedAt: null });
      await engine.tick();
      const parts = await partsOf(r.id);
      expect(parts.map((p) => p.command.slice(0, -1))).toEqual(Array(4).fill(body.command));
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "RUNNING", result: null, cleanup: "pending", startedAt: expect.any(String), parts: [0, 1, 2, 3].map((index) => expect.objectContaining({ index, state: "RUNNING", attempt: 1 })) });
      parts.slice(0, 3).forEach(pass);
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "RUNNING", result: null, cleanup: "pending" }); // three of four are no verdict
      pass(parts[3]);
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "PASSED", reason: null, exitCode: 0, cleanup: "verified", canCancel: false });
      expect((await tests.list(ann.user, { teamId: ann.team, limit: 30 })).runs.map((x) => x.id)).toEqual([r.id]);
      const res = await tests.results(ann.user, r.id);
      expect(res.command).toEqual(body.command);
      expect(res.attempts.map((a) => [a.shard, a.attempt, !!a.receipt])).toEqual([[1, 1, true], [2, 1, true], [3, 1, true], [4, 1, true]]);
      expect(await tests.plan(ann.user, input(split))).toMatchObject({ previous: { id: r.id, result: "PASSED" }, history: { runs: 1 } });
      expect(worker.started).toHaveLength(4);
    });

    it("a run that is not split has no parts and keeps its command", async () => {
      const r = await submit(ann);
      expect(r).toMatchObject({ state: "QUEUED", shards: 1 });
      expect(r).not.toHaveProperty("parts");
      expect(await row(r.id)).toMatchObject({ command: ["npm", "test"], parentId: null, shardIndex: null, shardCount: null });
      await engine.tick();
      worker.end(r.id, 0, "no report");
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ result: "PASSED", reason: null });
      expect((await tests.results(ann.user, r.id)).attempts).toEqual([expect.objectContaining({ shard: null, attempt: 1 })]);
    });

    it("a failed part decides over one without a verdict, and the others still run to their end", async () => {
      const { id, parts } = await running();
      worker.end(parts[1].id, 1, "FAIL src/b.spec.ts");
      await engine.tick();
      expect((await partsOf(id)).map((p) => p.state)).toEqual(["RUNNING", "FINISHED", "RUNNING", "RUNNING"]);
      worker.end(parts[0].id, 0, "no report at all");
      pass(parts[2]);
      pass(parts[3]);
      await engine.tick();
      expect(await tests.get(ann.user, id)).toMatchObject({ state: "FINISHED", result: "FAILED", exitCode: 1 });
      expect((await tests.results(ann.user, id)).output).toContain("FAIL src/b.spec.ts");
    });

    it("a part that ended well but does not say what it ran is no pass", async () => {
      const { id, parts } = await running();
      parts.slice(1).forEach(pass);
      worker.end(parts[0].id, 0, "Tests: 974 passed");
      await engine.tick();
      expect((await partsOf(id))[0]).toMatchObject({ result: "ERROR", reason: "shard_unreported" });
      expect(await tests.get(ann.user, id)).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "shard_unreported" });
    });

    it.each<[string, (p: Part) => string]>([
      ["a file nobody ran", (p) => report(p, p.shardIndex === 0 ? share(0).slice(1) : share(p.shardIndex!))],
      ["a file that ran twice", (p) => report(p, p.shardIndex === 0 ? [...share(0), ["src/b.spec.ts", 1]] : share(p.shardIndex!))],
      ["parts that saw different files", (p) => report(p, share(p.shardIndex!), FILES, p.shardIndex === 0 ? "0".repeat(64) : undefined)],
      ["no test file at all", (p) => report(p, [], [])],
    ])("%s: no pass", async (_name, says) => {
      const { id, parts } = await running();
      for (const p of parts) worker.end(p.id, 0, says(p));
      await engine.tick();
      expect((await partsOf(id)).map((p) => p.result)).toEqual(Array(4).fill("PASSED"));
      expect(await tests.get(ann.user, id)).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "shard_mismatch" });
    });

    it("a lost part runs again and only that one; what its old attempt says no longer counts", async () => {
      const { id, parts } = await running();
      pass(parts[1]);
      pass(parts[2]);
      const old = await prisma.testLease.findFirstOrThrow({ where: { runId: parts[0].id }, include: { run: true } });
      worker.containers.delete(`${parts[0].id}-1`);
      await engine.tick();
      expect((await partsOf(id)).map((p) => [p.state, p.attempt])).toEqual([["RUNNING", 2], ["FINISHED", 1], ["FINISHED", 1], ["RUNNING", 1]]);
      expect(worker.started).toHaveLength(5);
      await engine["end"](old, "FAILED", null); // a pass that read the run before
      expect((await partsOf(id))[0]).toMatchObject({ state: "RUNNING", result: null, attempt: 2 });
      pass(parts[0]);
      pass(parts[3]);
      await engine.tick();
      expect(await tests.get(ann.user, id)).toMatchObject({ state: "FINISHED", result: "PASSED", cleanup: "verified" });
      expect(await prisma.testRun.count({ where: { parentId: id } })).toBe(4);
    });

    it("a part whose server stays away goes to another one, a few times and not for ever", async () => {
      const { id, parts } = await running();
      worker.down = true;
      await prisma.testLease.updateMany({ where: { runId: parts[0].id }, data: { seenAt: long(LOST_MS) } });
      await engine.tick();
      expect((await partsOf(id))[0]).toMatchObject({ state: "QUEUED", attempt: 1, result: null, startedAt: null });
      worker.down = false;
      for (let i = 2; i <= MAX_ATTEMPTS; i++) {
        await engine.tick();
        expect((await partsOf(id))[0]).toMatchObject({ state: "RUNNING", attempt: i });
        worker.containers.delete(`${parts[0].id}-${i}`);
      }
      await engine.tick();
      expect((await partsOf(id))[0]).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "container_lost" });
      parts.slice(1).forEach(pass);
      await engine.tick();
      expect(await tests.get(ann.user, id)).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "container_lost" });
    });

    it("asked for at the same moment it is there once, and two hubs write one verdict", async () => {
      const one = input(split);
      const all = await Promise.all(Array.from({ length: 6 }, () => tests.submit(ann.user, one)));
      expect(new Set(all.map((r) => r.id)).size).toBe(1);
      expect(await prisma.testRun.count({ where: { teamId: ann.team } })).toBe(5);
      const hubs = [engine, restarted(), restarted()];
      await Promise.all(hubs.map((h) => h.tick()));
      await engine.tick();
      const parts = await partsOf(all[0].id);
      parts.forEach(pass);
      await Promise.all(hubs.map((h) => h.tick()));
      await engine.tick();
      const done = await row(all[0].id);
      expect(done).toMatchObject({ state: "FINISHED", result: "PASSED" });
      await Promise.all(hubs.map((h) => h.tick()));
      expect(await row(all[0].id)).toEqual(done);
      expect(new Set(worker.started).size).toBe(4);
      expect(await tests.submit(ann.user, one)).toMatchObject({ id: done.id, duplicate: true, result: "PASSED" });
    });

    it("cancelled: the parts that wait are over at once, those that run are stopped, then the run is", async () => {
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { maxRuns: 2 } });
      const r = await submit(split);
      await engine.tick();
      expect(await tests.cancel(ann.user, r.id, "not needed")).toMatchObject({ state: "RUNNING", result: null, cancelRequested: true, canCancel: false });
      expect((await partsOf(r.id)).map((p) => p.state).sort()).toEqual(["FINISHED", "FINISHED", "RUNNING", "RUNNING"]);
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "CANCELLED", cleanup: "verified" });
      expect(worker.containers.size).toBe(0);
      expect(worker.started).toHaveLength(2);
      // before anything began
      worker.busy = "server_busy";
      const waiting = await submit(split);
      await engine.tick();
      expect(await tests.cancel(ann.user, waiting.id)).toMatchObject({ state: "FINISHED", result: "CANCELLED", startedAt: null });
    });

    it("holds no room itself and is not taken for a run whose server is gone; a part whose server is gone ends it", async () => {
      worker.busy = "server_busy";
      const r = await submit(split);
      await engine.tick();
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "RUNNING", result: null });
      expect(await prisma.testLease.count({ where: { runId: r.id } })).toBe(0);
      worker.busy = null;
      await engine.tick();
      const parts = await partsOf(r.id);
      await prisma.testLease.deleteMany({ where: { runId: parts[0].id } }); // what deleting its server does
      parts.slice(1).forEach(pass);
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", result: "ERROR", reason: "worker_removed" });
    });

    it("turned off: parts that run are seen through, no other starts", async () => {
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { maxRuns: 2 } });
      const r = await submit(split);
      await engine.tick();
      await tests.setEnabled(ann.user, false);
      (await partsOf(r.id)).filter((p) => p.state === "RUNNING").forEach(pass);
      await engine.tick();
      expect((await partsOf(r.id)).map((p) => p.state).sort()).toEqual(["FINISHED", "FINISHED", "QUEUED", "QUEUED"]);
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "RUNNING", result: null });
      expect(worker.started).toHaveLength(2);
    });

    it("the next run is cut by how long the files took in the last one that passed", async () => {
      const { id, parts } = await running();
      expect(shardWordOf(parts[0].command)).toMatchObject({ i: 0, n: 4, d: 1000, w: {} });
      parts.forEach(pass);
      await engine.tick();
      expect(await tests.get(ann.user, id)).toMatchObject({ result: "PASSED" });
      const next = await partsOf((await submit(split)).id);
      expect(next.map((p) => shardWordOf(p.command)!.w)).toEqual(Array(4).fill({ "src/a.spec.ts": 9000 }));
      expect(shardWordOf(next[0].command)!.d).toBe(100);
      // and it asks for the same thing as before
      expect((await row(next[0].parentId!)).inputDigest).toBe((await row(id)).inputDigest);
    });

    it("its parts count among the unfinished runs of the team, and are deleted with it", async () => {
      const r = await submit(split);
      await prisma.testRun.delete({ where: { id: r.id } });
      expect(await prisma.testRun.count({ where: { teamId: ann.team } })).toBe(0);
      const one = await submit(ann);
      const { profileName, image, commitSha, command, cpuMilli, memMb, scratchMb, pids, timeoutSec, priority, inputDigest, requestedBy } = await row(one.id);
      const data = { teamId: ann.team, profileName, image, commitSha, command, cpuMilli, memMb, scratchMb, pids, timeoutSec, priority, inputDigest, requestedBy };
      await prisma.testRun.createMany({ data: Array.from({ length: MAX_OPEN_RUNS - 5 }, (_, i) => ({ ...data, idempotencyKey: `${tag}-full-${i}` })) });
      await expect(submit(split)).rejects.toMatchObject({ response: { code: "TEST_QUEUE_FULL" } }); // 496 and 5 more
      expect(await submit(ann)).toMatchObject({ duplicate: false });
    });

    it("saving the profile without the number keeps it, and a command too long for parts is refused", async () => {
      expect(await tests.updateProfile(ann.user, split.profile, body)).toMatchObject({ shards: 4 });
      await expect(tests.updateProfile(ann.user, split.profile, { ...body, command: Array(64).fill("x") })).rejects.toMatchObject({ status: 400 });
      expect((await tests.listProfiles(ann.user, ann.team)).find((p) => p.id === ann.profile)).toMatchObject({ shards: 1 });
    });
  });

  describe("between teams", () => {
    it("nobody sees, reads, cancels or starts another team's, and a foreign id reads like one that does not exist", async () => {
      const r = await submit(ann);
      const gone = { status: 404 };
      for (const id of [r.id, "nope"]) {
        await expect(tests.get(bob.user, id)).rejects.toMatchObject(gone);
        await expect(tests.results(bob.user, id)).rejects.toMatchObject(gone);
        await expect(tests.cancel(bob.user, id)).rejects.toMatchObject(gone);
      }
      await expect(tests.submit(bob.user, input(ann))).rejects.toMatchObject(gone);
      await expect(tests.plan(bob.user, input(ann))).rejects.toMatchObject(gone);
      await expect(tests.deleteProfile(bob.user, ann.profile)).rejects.toMatchObject(gone);
      await expect(tests.saveWorker(bob.user, ann.server, { enabled: true, cpuMilli: 1000, memMb: 512, maxRuns: 1, besideApps: false })).rejects.toMatchObject(gone);
      await expect(tests.list(bob.user, { teamId: ann.team, limit: 30 })).rejects.toMatchObject({ status: 403 });
      expect((await tests.list(bob.user, { limit: 30 })).runs).toEqual([]);
      expect((await tests.workers(bob.user)).map((w) => w.serverId)).toEqual([bob.server]);
    });
    it("a run never goes to another team's worker, also not to one that changed hands", async () => {
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { enabled: false } });
      const r = await submit(ann);
      await engine.tick();
      expect(await row(r.id)).toMatchObject({ state: "QUEUED", reason: "no_worker" });
      await prisma.testWorker.update({ where: { serverId: ann.server }, data: { enabled: true } });
      await prisma.server.update({ where: { id: ann.server }, data: { teamId: bob.team } });
      await engine.tick();
      expect(await row(r.id)).toMatchObject({ state: "QUEUED", reason: "no_worker" });
      await prisma.server.update({ where: { id: ann.server }, data: { teamId: ann.team } });
    });
    it("the name a server gets from its next team is not shown to the former one", async () => {
      const r = await submit(ann);
      await engine.tick();
      worker.end(r.id, 0);
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "FINISHED", serverName: `ann-${tag}` });
      try {
        await prisma.server.update({ where: { id: ann.server }, data: { teamId: bob.team, name: `secret-of-bob-${tag}` } });
        const key = (await row(r.id)).idempotencyKey;
        const all = { get: await tests.get(ann.user, r.id), list: await tests.list(ann.user, { limit: 30 }), results: await tests.results(ann.user, r.id), again: await tests.submit(ann.user, { ...input(ann), idempotencyKey: key }), cancel: await tests.cancel(ann.user, r.id), plan: await tests.plan(ann.user, input(ann)), workers: await tests.workers(ann.user) };
        expect(all.get.serverName).toBeNull();
        expect(all.list.runs.map((x) => x.serverName)).toEqual([null]);
        expect(JSON.stringify(all)).not.toContain("secret-of-bob");
      } finally {
        await prisma.server.update({ where: { id: ann.server }, data: { teamId: ann.team, name: `ann-${tag}` } });
      }
      expect((await tests.get(ann.user, r.id)).serverName).toBe(`ann-${tag}`);
    });
    it("a server that changes hands after the room was taken never starts the former team's test", async () => {
      const r = await submit(ann);
      const waiting = await row(r.id);
      try {
        await prisma.server.update({ where: { id: ann.server }, data: { teamId: bob.team } });
        expect(await engine.reserve(waiting, ann.server)).toBe("full"); // moved between choosing it and taking the room
        await prisma.server.update({ where: { id: ann.server }, data: { teamId: ann.team } });
        expect(await engine.reserve(waiting, ann.server)).toBe("taken");
        await prisma.server.update({ where: { id: ann.server }, data: { teamId: bob.team } });
        await engine.tick();
        expect(worker.started).toEqual([]);
        expect(await row(r.id)).toMatchObject({ state: "QUEUED", reason: "no_worker" });
        expect(await prisma.testLease.count({ where: { serverId: ann.server, releasedAt: null } })).toBe(0);
      } finally {
        await prisma.server.update({ where: { id: ann.server }, data: { teamId: ann.team } });
      }
    });
    it("a viewer sees runs but not their output, and starts nothing; one held to some projects sees those only", async () => {
      const user = await prisma.user.create({ data: { email: `viewer-${tag}@tugra.test`, password: "x", name: "v" } });
      await prisma.membership.create({ data: { userId: user.id, teamId: ann.team, role: "VIEWER" } });
      const r = await submit(ann);
      expect(await tests.get(user.id, r.id)).toMatchObject({ id: r.id, canCancel: false });
      await expect(tests.results(user.id, r.id)).rejects.toMatchObject({ status: 403 });
      await expect(tests.submit(user.id, input(ann))).rejects.toMatchObject({ status: 403 });
      await expect(tests.cancel(user.id, r.id)).rejects.toMatchObject({ status: 403 });
      await prisma.membership.updateMany({ where: { userId: user.id }, data: { restrictedAccess: true } });
      await expect(tests.get(user.id, r.id)).rejects.toMatchObject({ status: 404 });
      expect((await tests.list(user.id, { limit: 30 })).runs).toEqual([]);
      const project = await prisma.project.create({ data: { name: tag, teamId: ann.team } });
      await prisma.membership.updateMany({ where: { userId: user.id }, data: { accessedProjects: [project.id] } });
      await prisma.testRun.update({ where: { id: r.id }, data: { projectId: project.id } });
      expect((await tests.list(user.id, { limit: 30 })).runs.map((x) => x.id)).toEqual([r.id]);
      await prisma.user.delete({ where: { id: user.id } });
    });
  });

  describe("a server opened to tests is for tests only", () => {
    const open = { enabled: true, cpuMilli: 4000, memMb: 4096, maxRuns: 2, besideApps: false };
    let environmentId: string;
    beforeAll(async () => {
      environmentId = (await prisma.project.create({ data: { name: `role-${tag}`, teamId: ann.team, environments: { create: { name: "production" } } }, include: { environments: true } })).environments[0].id;
    });
    const appOn = (serverId: string) => prisma.application.create({ data: { name: `shop-${++n}`, source: "IMAGE", image: "nginx", teamId: ann.team, serverId, environmentId, env: {}, volumes: [] } });
    const container = (s: Side, containerName: string, status = "running") => prisma.containerState.create({ data: { serverId: s.server, containerName, containerId: containerName, status } });
    const clear = async () => {
      await prisma.application.deleteMany({ where: { serverId: ann.server } });
      await prisma.database.deleteMany({ where: { serverId: ann.server } });
      await prisma.containerState.deleteMany({ where: { serverId: ann.server } });
      await prisma.server.update({ where: { id: ann.server }, data: { swarmRole: null } });
    };
    afterEach(clear);

    it("it is not opened while anything else lives there, unless a person allows it; closing it is always possible", async () => {
      const refused = { response: { code: "TEST_WORKER_HOSTS_APPS" } };
      const things: (() => Promise<unknown>)[] = [
        () => appOn(ann.server),
        () => prisma.database.create({ data: { name: `db-${tag}`, engine: "POSTGRES", version: "16", image: "postgres:16", port: 5432, credentials: "x", teamId: ann.team, serverId: ann.server, environmentId } }),
        () => container(ann, "coolify"),
        () => container(ann, "tugra-hub-api-1"),
        () => prisma.server.update({ where: { id: ann.server }, data: { swarmRole: "WORKER" } }),
      ];
      for (const put of things) {
        await put();
        await expect(tests.saveWorker(ann.user, ann.server, open)).rejects.toMatchObject(refused);
        expect(await tests.saveWorker(ann.user, ann.server, { ...open, besideApps: true })).toMatchObject({ besideApps: true, wait: null });
        expect(await tests.saveWorker(ann.user, ann.server, { ...open, enabled: false })).toMatchObject({ enabled: false });
        await clear();
      }
      // what Tugra itself puts on a server, and what does not run, is no reason
      for (const name of ["tugra-agent", "tugra-proxy", "tugra-updater"]) await container(ann, name);
      await container(ann, "old-shop", "exited");
      expect(await tests.saveWorker(ann.user, ann.server, open)).toMatchObject({ enabled: true, besideApps: false, wait: null });
    });

    it("something that got there anyway keeps new runs away, also at the moment a room is taken", async () => {
      const shop = await appOn(ann.server);
      const r = await submit(ann);
      await engine.tick();
      expect(await tests.get(ann.user, r.id)).toMatchObject({ state: "QUEUED", reason: "hosts_apps" });
      expect(await engine.reserve(await row(r.id), ann.server)).toBe("full");
      expect(worker.started).toEqual([]);
      await prisma.application.delete({ where: { id: shop.id } });
      await engine.tick();
      expect((await row(r.id)).state).toBe("RUNNING");
    });

    it("no app or database is put there; one closed to tests, or open to both, takes them", async () => {
      const refused = { response: { code: "SERVER_TESTS_ONLY" } };
      const other = await prisma.server.create({ data: { name: `other-${tag}`, teamId: ann.team, enrollToken: `other-${tag}`, capabilities: ["deploy"] } });
      const src = await appOn(other.id);
      const apps = app.get(ApplicationsService);
      const dbs = app.get(DatabasesService);
      const make = () => apps.create(ann.user, { name: `web-${++n}`, source: "IMAGE", image: "nginx", serverId: ann.server } as never);
      const makeDb = () => dbs.create(ann.user, { name: `pg-${++n}`, engine: "POSTGRES", serverId: ann.server } as never);
      await expect(make()).rejects.toMatchObject(refused);
      await expect(makeDb()).rejects.toMatchObject(refused);
      await expect(apps.clone(ann.user, src.id, { serverId: ann.server } as never)).rejects.toMatchObject(refused);
      await expect(app.get(AppMovesService).requireTarget(src, ann.server)).rejects.toMatchObject(refused);
      expect(await prisma.application.count({ where: { serverId: ann.server } })).toBe(0);
      await tests.saveWorker(ann.user, ann.server, { ...open, enabled: false });
      await make();
      await tests.saveWorker(ann.user, ann.server, { ...open, besideApps: true });
      await makeDb();
      await prisma.server.delete({ where: { id: other.id } });
    });
  });
});
