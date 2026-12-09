import { CryptoService } from "../src/crypto/crypto.service";
import { bootWorld, makeApp, makeProject, type Responder, type World } from "./helpers/move-world";

/**
 * Project-move matrix rows 52, 75, 77, 88, 89, 90, 91, 100, 101 and 102 through the hub's real HTTP API, the real project-move runner, real
 * Prisma and a real Postgres (the same world as project-move-db-links.e2e-spec.ts). The agents are fakes: they answer each script by the
 * markers the hub's own scripts carry. A failure is made by what the fake agent answers (a fence that cannot be lifted, a copy whose keys differ
 * from the source's, a write held in flight), never by touching the hub. The database is a Redis (a real fence, probe and comparison of the product
 * run; their answers are the agent's).
 */
const ACK = { domainChanges: true };
const NUMS = 69;

/** What the fake agent says about the Redis servers of the move. `srcId`: the source database (the other container is the copy). */
interface Knobs {
  srcId: string;
  srcKeys: number;
  copyKeys: number;
  /** The write fence of any server cannot be lifted (the rollback's first step fails). */
  unpauseFails?: boolean;
  /** The first backup (a `SAVE`) waits for this: the move is held in flight while the test acts. */
  gate?: { promise: Promise<void>; hit: () => void };
}

const fingerprint = (keys: number): string => {
  const sums = [keys, keys > 0 ? 111 * keys : 0, keys > 0 ? 222 * keys : 0, ...Array.from({ length: NUMS - 3 }, () => 0)];
  return `TUGRA_FP\tK\t0\t${sums.join("\t")}\nTUGRA_FP\tD\t1\nTUGRA_FP\tS\tnoacl\nTUGRA_FP_DONE\n`;
};

const infra: Responder = (_s, script) => {
  if (script.includes("TUGRA_VX_QUIESCED")) return { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" };
  if (script.includes("TUGRA_REACH")) return { exitCode: 0, output: "TUGRA_REACH 200\n" };
  if (script.includes("TUGRA_VX_FENCE_READ_DONE")) {
    const names = [...script.matchAll(/name=\^\/(tugra_[A-Za-z0-9]+)/g)].map((m) => m[1]);
    return { exitCode: 0, output: [...new Set(names)].map((n) => `TUGRA_VX_FENCE ${n} unless-stopped`).join("\n") + "\nTUGRA_VX_FENCE_READ_DONE\n" };
  }
  if (script.includes("TUGRA_VX_FENCE_RESTORED")) return { exitCode: 0, output: "TUGRA_VX_FENCE_RESTORED\n" };
  if (script.includes("TUGRA_VX_FENCE_DONE")) return { exitCode: 0, output: "TUGRA_VX_FENCE_DONE\n" };
  if (script.includes("TUGRA_VX_CLEANUP_DONE")) return { exitCode: 0, output: "TUGRA_VX_CLEANUP_DONE\n" };
  return undefined;
};

const redisWorld = (k: Knobs): Responder => async (_s, script) => {
  if (script.includes("tugra-fence")) {
    if (k.unpauseFails && script.includes("UNPAUSE")) return { exitCode: 1, output: "TUGRA_FENCE_ERROR unpause\n" };
    return { exitCode: 0, output: "TUGRA_FENCE_RUN run-1\nTUGRA_FENCE_OK\n" };
  }
  if (script.includes("TUGRA_FP_DONE")) return { exitCode: 0, output: fingerprint(script.includes(`tugra_db_${k.srcId}`) ? k.srcKeys : k.copyKeys) };
  if (script.includes("TUGRA_PROBE version=")) return { exitCode: 0, output: "TUGRA_PROBE version=7.2.4\nTUGRA_PROBE role=master\nTUGRA_PROBE replicas=0\nTUGRA_PROBE mode=standalone\nTUGRA_PROBE accounts=ok\nTUGRA_PROBE fence=ok\n" };
  if (k.gate && script.includes(" SAVE")) {
    const g = k.gate;
    k.gate = undefined;
    g.hit();
    await g.promise;
  }
  return undefined;
};

describe("Project move flows (e2e, rows 52, 75, 77, 88-91, 100-102)", () => {
  let w: World;
  let crypto: CryptoService;
  beforeAll(async () => {
    w = await bootWorld("pm-flows");
    crypto = w.app.get(CryptoService);
  }, 120_000);
  afterAll(async () => {
    w.hold = null;
    await w.close();
  });
  beforeEach(() => {
    w.hold = null;
    w.responders.length = 0;
    w.sent.length = 0;
    w.unhandled.length = 0;
  });

  const TERMINAL = ["COMPLETED", "ROLLED_BACK", "FAILED"];
  const waitFor = async (moveId: string, phases: string[], ms = 60_000) => {
    let row = await w.prisma.projectMove.findUnique({ where: { id: moveId } });
    for (let i = 0; i < ms / 100 && !phases.includes(row!.phase); i++) {
      await new Promise((r) => setTimeout(r, 100));
      row = await w.prisma.projectMove.findUnique({ where: { id: moveId } });
    }
    return row!;
  };
  const summary = (row: { phase: string; failureReason: string | null; plan: unknown }) =>
    `phase=${row.phase} failure=${row.failureReason} info=${JSON.stringify((row.plan as { failureInfo?: unknown }).failureInfo)}\nSENT:\n${w.sent.map((u) => `${u.serverId === w.s1 ? "s1" : "s2"} ${u.cap}: ${u.script.split("\n")[0].slice(0, 90)}`).join("\n")}`;
  const startMove = async (projectId: string, name: string) => {
    const s = await w.http().post("/project-moves").set(w.auth()).send({ projectId, targetServerId: w.s2, acknowledge: ACK, confirmName: name, retainDays: 0 });
    if (s.status !== 202) throw new Error(`start refused ${s.status}: ${JSON.stringify(s.body).slice(0, 1500)}`);
    return s.body.moveId as string;
  };
  const view = async (moveId: string) => (await w.http().get(`/project-moves/${moveId}`).set(w.auth()).expect(200)).body;
  const dest = async () =>
    (await w.http().post("/backup-destinations").set(w.auth()).send({ teamId: w.teamId, name: `dest-${Math.random()}`, type: "S3", s3Bucket: "bk", s3Endpoint: "https://s3.example.com", s3AccessKey: "ak", s3SecretKey: "sk", encryptionEnabled: false }).expect(201)).body.id as string;

  /** A project with a Redis (running, with a backup storage) and an app linked to it. */
  const redisProject = async (name: string, dbOver: Record<string, unknown> = {}) => {
    const p = await makeProject(w, name);
    const env = Object.values(p.envs)[0];
    const d = await dest();
    const db = (await w.http().post("/databases").set(w.auth()).send({ name: "cache", serverId: w.s1, engine: "REDIS", environmentId: env }).expect(201)).body.id as string;
    await w.prisma.database.update({ where: { id: db }, data: { status: "RUNNING", backupDestinationId: d, ...dbOver } });
    const web = await makeApp(w, "web", w.s1, env);
    await w.http().post(`/apps/${web}/database-links`).set(w.auth()).send({ databaseId: db }).expect(201);
    return { ...p, env, db, dest: d, web };
  };
  /** Nothing of the project is left on the target and everything is where it was on the source (scoped to this project's environment: other tests leave their own rows). */
  const sourceIntact = async (p: { db: string; web: string; env: string }, link: { databaseId: string; envVar: string }) => {
    expect(await w.prisma.database.findUnique({ where: { id: p.db } })).toMatchObject({ serverId: w.s1, status: "RUNNING", name: "cache" });
    expect(await w.prisma.database.count({ where: { environmentId: p.env, serverId: w.s2 } })).toBe(0); // no copy left on the target
    expect(await w.prisma.application.findUnique({ where: { id: p.web } })).toMatchObject({ serverId: w.s1, status: "RUNNING" });
    expect(await w.prisma.appDatabaseLink.findMany({ where: { appId: p.web } })).toEqual([expect.objectContaining(link)]);
    expect(await w.prisma.appMove.count({ where: { teamId: w.teamId, appId: p.web } })).toBe(0);
  };

  describe("rows 88, 89", () => {
    it("row 88: a cancel before the first app moves rolls the move back: the source database and app are as they were, no copy exists on the target, and nothing was sent to the target about them", async () => {
      const p = await redisProject("early-cancel");
      const link = (await w.prisma.appDatabaseLink.findFirst({ where: { appId: p.web } }))!;
      let reached!: () => void;
      const seen = new Promise<void>((r) => (reached = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held = false;
      w.responders.push(
        async (_s, script) => {
          // the move's first command: the access check of the backup storage. It waits here, before any copy is made.
          if (!held && script.includes("TUGRA_REACH")) {
            held = true;
            reached();
            await gate;
          }
          return undefined;
        },
        infra,
        redisWorld({ srcId: p.db, srcKeys: 3, copyKeys: 3 }),
      );
      const id = await startMove(p.projectId, "early-cancel");
      await seen;
      await w.http().post(`/project-moves/${id}/cancel`).set(w.auth()).expect((r) => expect([200, 202, 204]).toContain(r.status));
      release();
      const row = await waitFor(id, TERMINAL);
      if (row.phase !== "ROLLED_BACK") throw new Error(summary(row));
      expect(row.failureReason).toBe("cancelled");
      await sourceIntact(p, { databaseId: p.db, envVar: link.envVar });
      expect(w.sent.filter((s) => s.serverId === w.s2 && s.script.includes(`tugra_db_`))).toEqual([]);
      expect((await view(id)).rollback ?? null).toBeNull(); // nothing is left to do
    }, 120_000);

    it("row 88 (a cancel once a Redis copy exists and was verified): the copy cannot be proven unchanged, so the rollback keeps BOTH databases and ends FAILED rollback_incomplete with the source untouched; the owner decides which copy to keep", async () => {
      const p = await redisProject("mid-cancel");
      const link = (await w.prisma.appDatabaseLink.findFirst({ where: { appId: p.web } }))!;
      const knobs: Knobs = { srcId: p.db, srcKeys: 3, copyKeys: 3 };
      let hit!: () => void;
      const seen = new Promise<void>((r) => (hit = r));
      let release!: () => void;
      knobs.gate = { promise: new Promise<void>((r) => (release = r)), hit };
      w.responders.push(infra, redisWorld(knobs));
      const id = await startMove(p.projectId, "mid-cancel");
      await seen; // the source is being dumped; the copy exists on the target, no app has moved
      await w.http().post(`/project-moves/${id}/cancel`).set(w.auth()).expect((r) => expect([200, 202, 204]).toContain(r.status));
      release();
      const row = await waitFor(id, TERMINAL);
      expect(row.phase).toBe("FAILED");
      expect(row.failureReason).toBe("rollback_incomplete");
      expect((row.plan as { failureInfo?: { detail: string } }).failureInfo?.detail).toContain("both databases were kept");
      // the source side is exactly as it was: database running on its server, the app on its server, linked to it
      expect(await w.prisma.database.findUnique({ where: { id: p.db } })).toMatchObject({ serverId: w.s1, status: "RUNNING", name: "cache" });
      expect(await w.prisma.application.findUnique({ where: { id: p.web } })).toMatchObject({ serverId: w.s1 });
      expect(await w.prisma.appDatabaseLink.findMany({ where: { appId: p.web } })).toEqual([expect.objectContaining({ databaseId: p.db, envVar: link.envVar })]);
      expect(await w.prisma.appMove.count({ where: { teamId: w.teamId, appId: p.web } })).toBe(0);
      expect((await view(id)).rollback.remaining).toEqual([{ kind: "db_copy", server: "node-b", name: "cache" }]);
    }, 120_000);

    it("row 89: a cancel after an app has moved is taken as a request and ignored by the runner: the move goes on to COMPLETED with both apps on the target, and a cancel of the finished move is refused 409", async () => {
      const p = await makeProject(w, "late-cancel");
      const env = Object.values(p.envs)[0];
      const a = await makeApp(w, "alpha", w.s1, env);
      const b = await makeApp(w, "beta", w.s1, env);
      const order = (await w.http().post("/project-moves/preview").set(w.auth()).send({ projectId: p.projectId, targetServerId: w.s2, acknowledge: ACK }).expect(200)).body.items.map((i: { refId?: string; name: string }) => i.name);
      const [firstName, secondName] = order as string[];
      const ids: Record<string, string> = { alpha: a, beta: b };
      const first = ids[firstName];
      const second = ids[secondName];
      let hit!: () => void;
      const seen = new Promise<void>((r) => (hit = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let gated = false;
      w.responders.push(infra, async (_s, script) => {
        // the first command about the SECOND app, once the first one is on the target: the move is held between the two apps
        if (!gated && script.includes(second) && (await w.prisma.application.findUnique({ where: { id: first } }))?.serverId === w.s2) {
          gated = true;
          hit();
          await gate;
        }
        return undefined;
      });
      const id = await startMove(p.projectId, "late-cancel");
      await seen;
      expect(await w.prisma.application.findUnique({ where: { id: first } })).toMatchObject({ serverId: w.s2 });
      expect(await w.prisma.application.findUnique({ where: { id: second } })).toMatchObject({ serverId: w.s1 });
      const c = await w.http().post(`/project-moves/${id}/cancel`).set(w.auth());
      const accepted = c.status < 300;
      expect((await w.prisma.projectMove.findUnique({ where: { id } }))!.cancelRequested).toBe(accepted); // the request is recorded (or refused) ...
      release();
      const row = await waitFor(id, TERMINAL);
      if (row.phase !== "COMPLETED") throw new Error(summary(row)); // ... and the runner does not act on it: an app already moved cannot be un-moved by a cancel
      expect(await w.prisma.application.findUnique({ where: { id: first } })).toMatchObject({ serverId: w.s2 });
      expect(await w.prisma.application.findUnique({ where: { id: second } })).toMatchObject({ serverId: w.s2 });
      const late = await w.http().post(`/project-moves/${id}/cancel`).set(w.auth());
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("move_not_cancellable");
    }, 120_000);
  });

  describe("rows 90, 91", () => {
    it("row 90: a rollback step that fails ends the move FAILED rollback_incomplete, with exactly what is left stored on the move; row 91: the owner's view lists it and the steps to take", async () => {
      const p = await redisProject("rollback-fails");
      const knobs: Knobs = { srcId: p.db, srcKeys: 3, copyKeys: 3, unpauseFails: true };
      let hit!: () => void;
      const seen = new Promise<void>((r) => (hit = r));
      let release!: () => void;
      knobs.gate = { promise: new Promise<void>((r) => (release = r)), hit };
      w.responders.push(infra, redisWorld(knobs));
      const id = await startMove(p.projectId, "rollback-fails");
      await seen;
      await w.http().post(`/project-moves/${id}/cancel`).set(w.auth());
      release();
      const row = await waitFor(id, TERMINAL);
      if (row.phase !== "FAILED") throw new Error(summary(row));
      expect(row.failureReason).toBe("rollback_incomplete");
      // row 90: what the move stored: the database copy that is still on the new server
      const stored = (row.plan as { rollbackRemaining?: Array<{ kind: string; server?: string; name?: string }> }).rollbackRemaining;
      expect(stored).toEqual([{ kind: "db_copy", server: "node-b", name: "cache" }]);
      expect(await w.prisma.database.count({ where: { environmentId: p.env, serverId: w.s2 } })).toBe(1); // it really is still there
      // row 91: the owner's view: the same list and the steps, in words and in what to run
      const v = await view(id);
      expect(v.phase).toBe("FAILED");
      expect(v.failureCode).toBe("rollback_incomplete");
      expect(v.rollback.remaining).toEqual(stored);
      expect(v.rollback.steps).toEqual([expect.objectContaining({ code: "db_copy", server: "node-b", name: "cache" })]);
      expect(v.rollback.steps[0].command).toEqual(expect.any(String));
    }, 120_000);
  });

  describe("rows 100, 101, 102", () => {
    it("rows 100 and 101: a copy that differs from the source stops the move BEFORE any app moves: the source keeps running and authoritative, nothing is relinked, and the owner is told what differed", async () => {
      const p = await redisProject("differs");
      const link = (await w.prisma.appDatabaseLink.findFirst({ where: { appId: p.web } }))!;
      w.responders.push(infra, redisWorld({ srcId: p.db, srcKeys: 3, copyKeys: 2 }));
      const id = await startMove(p.projectId, "differs");
      const row = await waitFor(id, TERMINAL);
      if (row.phase !== "ROLLED_BACK") throw new Error(summary(row));
      expect(row.failureReason).toBe("db_data_mismatch");
      const info = (row.plan as { failureInfo?: { app: string; detail: string } }).failureInfo!;
      expect(info.app).toBe("cache");
      expect(info.detail).toContain("keys without an expiry: 3 on the source, 2 on the copy");
      await sourceIntact(p, { databaseId: p.db, envVar: link.envVar });
      // no app move was ever started and the source database was never stopped
      expect(w.sent.filter((s) => s.serverId === w.s1 && /docker (stop|rename)/.test(s.script) && s.script.includes(`tugra_db_${p.db}`))).toEqual([]);
      expect(w.sent.some((s) => s.script.includes(`tugra_${p.web}`) && s.serverId === w.s2)).toBe(false);
      // what the owner is shown: the code and the words of what differed
      const v = await view(id);
      expect(v.phase).toBe("ROLLED_BACK");
      expect(v.failureCode).toBe("db_data_mismatch");
      expect(v.failureDetail.detail).toContain("keys without an expiry: 3 on the source, 2 on the copy");
    }, 120_000);

    it("rows 100 and 102: with a copy that matches, the comparison runs before the first app moves and before the source is stopped; the copy then carries the source's backup schedule and storage, and the source's are off", async () => {
      const p = await redisProject("matches", { backupEnabled: true, backupCron: "0 3 * * *", backupRetention: 5, backupRetentionDays: 14 });
      const before = (await w.prisma.database.findUnique({ where: { id: p.db } }))!;
      w.responders.push(infra, redisWorld({ srcId: p.db, srcKeys: 3, copyKeys: 3 }));
      const id = await startMove(p.projectId, "matches");
      const row = await waitFor(id, TERMINAL);
      if (row.phase !== "COMPLETED") throw new Error(summary(row));
      const copyId = (row.plan as { dbs: Record<string, { targetDbId: string }> }).dbs[p.db].targetDbId;
      // row 100: the order of what the agents were asked
      const firstFp = w.sent.findIndex((s) => s.script.includes("TUGRA_FP_DONE"));
      const firstAppOnTarget = w.sent.findIndex((s) => s.serverId === w.s2 && s.script.includes(p.web));
      const stopSource = w.sent.findIndex((s) => s.serverId === w.s1 && /docker (stop|rename)/.test(s.script) && s.script.includes(`tugra_db_${p.db}`));
      expect(firstFp).toBeGreaterThan(-1);
      expect(firstAppOnTarget).toBeGreaterThan(firstFp);
      if (stopSource > -1) expect(stopSource).toBeGreaterThan(firstFp);
      // row 102: the schedule and the storage moved to the copy, the source's are off
      const copy = (await w.prisma.database.findUnique({ where: { id: copyId } }))!;
      expect(copy).toMatchObject({ serverId: w.s2, backupEnabled: true, backupIntervalHours: null, backupCron: "0 3 * * *", backupRetention: 5, backupRetentionDays: 14, backupDestinationId: p.dest });
      const source = (await w.prisma.database.findUnique({ where: { id: p.db } }))!;
      expect(source.backupEnabled).toBe(false);
      expect(before.backupEnabled).toBe(true);
      // the move's own record of the handover: the copy holds every job, then the source's were switched off
      const handed = await w.prisma.auditLog.findFirst({ where: { action: "project.move.jobs", target: copyId } });
      expect(handed?.meta).toMatchObject({ moveId: id, moved: true, reasons: [] });
    }, 120_000);
  });

  describe("rows 52, 75, 77", () => {
    /** Every environment file the hub wrote to a server in this test (the deploy scripts carry it as base64). */
    const envFilesOn = (serverId: string): string[] =>
      w.sent
        .filter((s) => s.serverId === serverId)
        .flatMap((s) => [...s.script.matchAll(/printf %s '([A-Za-z0-9+/=]{16,})'/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8")))
        .filter((t) => /^[A-Za-z_][A-Za-z0-9_]*=/m.test(t));

    it("row 52: a single-container app moves end to end: COMPLETED, its server is the target, the report has no failing check; and row 75: the team's shared variable reaches it on the target next to its own", async () => {
      await w.http().post("/shared-variables").set(w.auth()).send({ teamId: w.teamId, key: "SHARED_PM", value: "from-the-team" }).expect(201);
      const p = await makeProject(w, "single");
      const web = await makeApp(w, "solo", w.s1, Object.values(p.envs)[0]);
      await w.http().put(`/apps/${web}/env`).set(w.auth()).send({ env: { OWN_VAR: "mine" } }).expect(200);
      w.responders.push(infra);
      const id = await startMove(p.projectId, "single");
      const row = await waitFor(id, TERMINAL);
      if (row.phase !== "COMPLETED") throw new Error(summary(row));
      const app = (await w.prisma.application.findUnique({ where: { id: web } }))!;
      expect(app.serverId).toBe(w.s2);
      expect(app.status).toBe("RUNNING");
      const v = await view(id);
      expect(v.report.checks.filter((c: { ok: boolean; blocking?: boolean }) => !c.ok && c.blocking !== false)).toEqual([]);
      expect(v.report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ code: "app_running", itemRef: web, ok: true })]));
      // row 75: the deploy that ran on the target carried the shared variable and the app's own one
      const files = envFilesOn(w.s2);
      expect(files.some((f) => f.includes("SHARED_PM=from-the-team") && f.includes("OWN_VAR=mine"))).toBe(true);
      expect(v.report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ code: "env_integrity", itemRef: web, ok: true })]));
    }, 120_000);

    it("row 77: the env check compares the variables before and after: a variable that is gone after the move fails the report and the move ends FAILED (verify_failed), the lost count in the line", async () => {
      const p = await makeProject(w, "env-lost");
      const web = await makeApp(w, "leaky", w.s1, Object.values(p.envs)[0]);
      await w.http().put(`/apps/${web}/env`).set(w.auth()).send({ env: { KEEP_ME: "1", LOSE_ME: "2" } }).expect(200);
      let dropped = false;
      w.responders.push(infra, async (serverId, script) => {
        // the app's own move deploys it on the target: a variable disappears meanwhile
        if (!dropped && serverId === w.s2 && script.includes(web)) {
          dropped = true;
          await w.prisma.application.update({ where: { id: web }, data: { envEnc: crypto.encrypt(JSON.stringify({ KEEP_ME: "1" })) } });
        }
        return undefined;
      });
      const id = await startMove(p.projectId, "env-lost");
      const row = await waitFor(id, TERMINAL);
      expect(dropped).toBe(true);
      expect(row.phase).toBe("FAILED");
      expect(row.failureReason).toBe("verify_failed");
      const v = await view(id);
      const line = v.report.checks.find((c: { code: string; itemRef: string }) => c.code === "env_integrity" && c.itemRef === web);
      expect(line).toMatchObject({ ok: false, detail: { before: expect.any(Number), after: expect.any(Number) } });
      expect(line.detail.after).toBe(line.detail.before - 1);
    }, 120_000);
  });
});
