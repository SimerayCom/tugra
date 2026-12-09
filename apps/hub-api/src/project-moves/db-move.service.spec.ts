import type { ProjectMoveConsistencyDb } from "@tugra/shared";
import { DbMoveFailure } from "./db-consistency-run";
import { DbMoveService, type DbMoveCtx } from "./db-move.service";
import type { StoredDb } from "./project-move-state";

const SRC_ROW = { id: "d1", engine: "POSTGRES", backupEnabled: true, backupIntervalHours: null, backupCron: "0 3 * * *", backupRetention: 7, backupRetentionDays: null, backupMaxSizeGb: null, backupDestinationId: "dest1", verifyEnabled: false, verifyIntervalHours: null, verifyCron: null, baseBackupEnabled: false, baseBackupIntervalHours: null, baseBackupCron: null };
const ctx: DbMoveCtx = { moveId: "m1", actor: "u1", name: "main", srcId: "d1", copyId: "d1copy", sourceServerId: "s1", targetServerId: "s2" };
const stored = (o: Partial<StoredDb> = {}): StoredDb => ({ stage: "provisioned", configOnly: false, oldName: "main", targetDbId: "d1copy", ...o });

function make(o: { rows?: Record<string, Record<string, unknown> | null>; fence?: (serverId: string, cmd: string) => { exitCode: number; output: string } } = {}) {
  const rows: Record<string, Record<string, unknown> | null> = o.rows ?? { d1: { ...SRC_ROW }, d1copy: { ...SRC_ROW, id: "d1copy" } };
  const calls: string[] = [];
  const prisma = {
    database: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (rows[where.id] ? { ...rows[where.id] } : null)),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => void Object.assign(rows[where.id]!, data)),
    },
  };
  const agentWs = {
    sendCommand: jest.fn(async (serverId: string, cmd: string) => {
      if (cmd.includes("TUGRA_FENCE_HOLDS")) {
        calls.push(`holds:${serverId}`);
        return o.fence?.(serverId, cmd) ?? { exitCode: 0, output: "TUGRA_FENCE_HOLDS\n" };
      }
      if (cmd.includes("tugra-move-fence")) {
        const unfence = cmd.includes("TUGRA_UNFENCED");
        calls.push(`${unfence ? "unfence" : "fence"}:${serverId}`);
        return o.fence?.(serverId, cmd) ?? { exitCode: 0, output: unfence ? "TUGRA_UNFENCED\n" : "TUGRA_FENCED\n" };
      }
      return { exitCode: 0, output: "" };
    }),
  };
  const backups = {
    setSchedule: jest.fn(async (_u: string, id: string, cfg: Record<string, unknown>) => {
      calls.push(`schedule:${id}:${cfg.enabled ? "on" : "off"}`);
      Object.assign(rows[id]!, { backupEnabled: cfg.enabled });
    }),
    setVerifySchedule: jest.fn(async () => undefined),
    setBaseBackupSchedule: jest.fn(async () => undefined),
    backupNow: jest.fn(async (_u: string, id: string) => { calls.push(`backup:${id}`); return { id: "b9", status: "SUCCESS" }; }),
    restoreTo: jest.fn(async (_u: string, a: string, _b: string, c: string) => { calls.push(`restore:${a}->${c}`); }),
  };
  const runner = { toSpec: (r: { id: string }) => ({ id: r.id, engine: "POSTGRES", image: "x", port: 5432, credentials: { username: "tugra", password: "pw-secret", database: "app" } }) };
  const audit = { log: jest.fn(async () => undefined) };
  const databases = { provision: jest.fn(async (_u: string, id: string) => { calls.push(`provision:${id}`); return { status: "RUNNING" }; }) };
  const svc = new DbMoveService(prisma as never, audit as never, agentWs as never, {} as never, backups as never, runner as never, databases as never);
  // the comparison of two clusters (db-consistency-run.ts): every database the same unless a test says otherwise; records which side led
  const consistency = jest.fn(async (_d: unknown, a: { serverId: string }, b: { serverId: string }): Promise<ProjectMoveConsistencyDb[]> => {
    calls.push(`compare:${a.serverId}->${b.serverId}`);
    return [{ database: "app", state: "ok" as const, tablesFull: 1, tablesSampled: 0, rows: 1, tables: [] }];
  });
  svc.checkConsistency = consistency as never;
  const saves: string[] = [];
  return { svc, rows, calls, saves, backups, prisma, databases, consistency, save: (st: StoredDb) => async () => void saves.push(JSON.stringify(st.fence ?? null)) };
}

describe("DbMoveService: the write fence", () => {
  it("fencing the source keeps its original jobs first, records the fence as pending BEFORE the script runs, and as on after", async () => {
    const t = make();
    const st = stored();
    await t.svc.fenceSource(ctx, st, t.save(st));
    expect(st.jobs).toMatchObject({ backup: { enabled: true, cron: "0 3 * * *", retention: 7, destinationId: "dest1" } });
    expect(t.saves).toContain(JSON.stringify({ source: "pending" }));
    expect(t.saves.indexOf(JSON.stringify({ source: "pending" }))).toBeLessThan(t.saves.indexOf(JSON.stringify({ source: "on" })));
    expect(t.calls).toEqual(["fence:s1"]);
    // a second call (a resumed move) does nothing
    await t.svc.fenceSource(ctx, st, t.save(st));
    expect(t.calls).toEqual(["fence:s1"]);
  });

  it("another engine has no fence (it is a pg_hba.conf mechanism): nothing is run for it, but its jobs are still kept for a rollback", async () => {
    const t = make({ rows: { d1: { ...SRC_ROW, engine: "MYSQL" }, d1copy: { ...SRC_ROW, id: "d1copy", engine: "MYSQL" } } });
    const st = stored();
    await t.svc.fenceSource(ctx, st, t.save(st));
    await t.svc.fenceTarget(ctx, st, t.save(st));
    expect(t.calls).toEqual([]);
    expect(st.fence).toBeUndefined();
    expect(st.jobs?.backup.enabled).toBe(true);
  });

  it("a fence that does not hold ends the step with its reason, and stays recorded as pending so a rollback still lifts it", async () => {
    const t = make({ fence: () => ({ exitCode: 6, output: "TUGRA_FENCE_BUSY 2 pw-secret" }) });
    const st = stored();
    const err = await t.svc.fenceSource(ctx, st, t.save(st)).catch((e) => e);
    expect(err).toBeInstanceOf(DbMoveFailure);
    expect(err).toMatchObject({ code: "db_fence_failed" });
    expect(err.detail).toContain("2 network session(s) could not be ended");
    expect(err.detail).not.toContain("pw-secret");
    expect(st.fence).toEqual({ source: "pending" });
  });

  it("an exit 0 without the proof line is not a fence", async () => {
    const t = make({ fence: () => ({ exitCode: 0, output: "" }) });
    await expect(t.svc.fenceTarget(ctx, stored(), async () => undefined)).rejects.toMatchObject({ code: "db_fence_failed" });
  });

  it("the copy's fence is lifted when it is verified; the source's stays", async () => {
    const t = make();
    const st = stored();
    await t.svc.fenceSource(ctx, st, t.save(st));
    await t.svc.fenceTarget(ctx, st, t.save(st));
    await t.svc.afterRestore(ctx, st, t.save(st));
    expect(t.calls).toEqual(["fence:s1", "fence:s2", "holds:s1", "unfence:s2"]);
    expect(st.fence).toEqual({ source: "on", target: "off" });
  });
});

describe("DbMoveService.releaseSource: what a rollback gives back", () => {
  it("lifts the fence and puts the source's jobs back, and does it once", async () => {
    const t = make();
    const st = stored();
    await t.svc.fenceSource(ctx, st, t.save(st));
    t.rows.d1!.backupEnabled = false; // the handover switched them off
    await t.svc.releaseSource(ctx, st, t.save(st));
    expect(t.calls).toEqual(["fence:s1", "unfence:s1", "schedule:d1:on"]);
    expect(t.rows.d1!.backupEnabled).toBe(true);
    expect(st.fence?.source).toBe("off");
    await t.svc.releaseSource(ctx, st, t.save(st));
    expect(t.calls).toHaveLength(3);
  });

  it("a fence recorded as pending (the hub died while raising it) is lifted too", async () => {
    const t = make();
    const st = stored({ fence: { source: "pending" } });
    await t.svc.releaseSource(ctx, st, t.save(st));
    expect(t.calls).toEqual(["unfence:s1"]);
  });

  it("a source whose fence cannot be lifted, or whose jobs cannot be put back, fails the rollback instead of finishing it", async () => {
    const stuck = make({ fence: (_s, cmd) => (cmd.includes("TUGRA_UNFENCED") ? { exitCode: 5, output: "TUGRA_FENCE_STILL" } : { exitCode: 0, output: "TUGRA_FENCED" }) });
    const a = stored({ fence: { source: "on" } });
    await expect(stuck.svc.releaseSource(ctx, a, stuck.save(a))).rejects.toMatchObject({ code: "db_fence_failed" });
    const t = make();
    t.backups.setSchedule.mockImplementation(async () => { throw new Error("scheduler down"); });
    const b = stored();
    await t.svc.fenceSource(ctx, b, t.save(b));
    t.rows.d1!.backupEnabled = false;
    await expect(t.svc.releaseSource(ctx, b, t.save(b))).rejects.toMatchObject({ code: "rollback_incomplete" });
    expect(b.post?.sourceReleased).toBeUndefined();
  });

  it("a move that never fenced or snapshotted anything has nothing to give back", async () => {
    const t = make();
    const st = stored();
    await t.svc.releaseSource(ctx, st, t.save(st));
    expect(t.calls).toEqual([]);
  });
});

describe("DbMoveService.verifyRestore: nothing missing can pass", () => {
  it("a database row that vanished fails the comparison (it is not 'nothing to compare')", async () => {
    const t = make({ rows: { d1: { ...SRC_ROW }, d1copy: null } });
    await expect(t.svc.verifyRestore(ctx, stored())).rejects.toMatchObject({ code: "db_consistency_failed", detail: expect.stringContaining("disappeared") });
    const u = make({ rows: { d1: null, d1copy: { ...SRC_ROW } } });
    await expect(u.svc.verifyRestore(ctx, stored())).rejects.toMatchObject({ code: "db_consistency_failed" });
  });
});

describe("DbMoveService.afterRestore: the order in which a copy is opened", () => {
  it("the source's fence is proven live first; the copy is recorded writable and SAVED before its port is published and its fence lifted", async () => {
    const t = make();
    const st = stored({ hostPort: 5432, fence: { source: "on", target: "on" } });
    const seen: Array<boolean | undefined> = [];
    await t.svc.afterRestore(ctx, st, async () => void seen.push(st.targetWritable));
    // the first save that carries the writable state comes before the container is recreated with its port, and that before the unfence
    expect(t.calls).toEqual(["holds:s1", "provision:d1copy", "unfence:s2"]);
    expect(seen[0]).toBe(true);
    expect(st.targetWritable).toBe(true);
    expect(st.post?.portPublished).toBe(true);
    expect(t.rows.d1copy!.hostPort).toBe(5432);
  });

  it("records it BEFORE the unfence script runs (what a crash right after the lifting finds)", async () => {
    let writableWhenLifted: boolean | undefined;
    const st = stored({ fence: { source: "on", target: "on" } });
    const t = make({ fence: (_s, cmd) => { if (cmd.includes("TUGRA_UNFENCED")) writableWhenLifted = st.targetWritable; return { exitCode: 0, output: cmd.includes("TUGRA_UNFENCED") ? "TUGRA_UNFENCED\n" : "TUGRA_FENCE_HOLDS\n" }; } });
    const persisted: boolean[] = [];
    await t.svc.afterRestore(ctx, st, async () => void persisted.push(st.targetWritable === true));
    expect(writableWhenLifted).toBe(true);
    expect(persisted[0]).toBe(true);
  });

  it("a source whose fence no longer holds stops it all: the copy is never recorded writable, never published, never opened", async () => {
    const t = make({ fence: (_s, cmd) => (cmd.includes("TUGRA_FENCE_HOLDS") ? { exitCode: 9, output: "TUGRA_FENCE_SOCKET 3" } : { exitCode: 0, output: "TUGRA_FENCED\n" }) });
    const st = stored({ hostPort: 5432, fence: { source: "on", target: "on" } });
    await expect(t.svc.afterRestore(ctx, st, t.save(st))).rejects.toMatchObject({ code: "db_fence_failed", detail: expect.stringContaining("3 other session(s) keep using the database's local socket") });
    expect(st.targetWritable).toBeUndefined();
    expect(t.calls).toEqual(["holds:s1"]);
  });

  it("a source that was stopped for its extra volumes is not asked (nothing runs there to write)", async () => {
    const t = make();
    const st = stored({ sourceStopped: true, fence: { source: "on", target: "on" } });
    await t.svc.afterRestore(ctx, st, t.save(st));
    expect(t.calls).toEqual(["unfence:s2"]);
  });

  it("a copy that publishes no port is opened without being recreated; one that is resumed does not publish twice", async () => {
    const a = make();
    const sa = stored({ fence: { source: "on", target: "on" } });
    await a.svc.afterRestore(ctx, sa, a.save(sa));
    expect(a.calls).toEqual(["holds:s1", "unfence:s2"]);
    const b = make();
    const sb = stored({ hostPort: 5432, fence: { source: "on", target: "on" }, post: { portPublished: true } });
    await b.svc.afterRestore(ctx, sb, b.save(sb));
    expect(b.calls).toEqual(["holds:s1", "unfence:s2"]);
  });

  it("a copy that does not come back up with its port ends the step (still fenced)", async () => {
    const t = make();
    t.databases.provision.mockImplementation(async () => ({ status: "FAILED" }));
    const st = stored({ hostPort: 5432, fence: { source: "on", target: "on" } });
    await expect(t.svc.afterRestore(ctx, st, t.save(st))).rejects.toMatchObject({ code: "db_copy_failed" });
    expect(t.calls).not.toContain("unfence:s2");
  });
});

describe("DbMoveService.reverseSync: a copy that may hold commits is carried back before it is discarded", () => {
  const sync = (t: ReturnType<typeof make>, st: StoredDb, force = false) => t.svc.reverseSync(ctx, st, t.save(st), async (id) => void t.calls.push(`run:${id}`), force);

  it("fences the copy again, backs it up and restores it over the source, once", async () => {
    const t = make();
    const st = stored({ targetWritable: true, fence: { source: "on", target: "off" } });
    expect(await sync(t, st)).toBe(true);
    // the source's fence is proven to hold first, and what the source holds afterwards is compared with the copy both ways
    // the copy's fence is proven after it is raised, and the source's once more right before its data is replaced
    expect(t.calls).toEqual(["run:d1", "run:d1copy", "holds:s1", "fence:s2", "holds:s2", "backup:d1copy", "holds:s1", "restore:d1copy->d1", "compare:s2->s1", "compare:s1->s2"]);
    expect(st.post?.reversed).toBe(true);
    expect(await sync(t, st)).toBe(false);
    expect(t.calls).toHaveLength(10);
  });

  it("a copy that was never opened has nothing to carry back, unless the caller knows an app wrote to it", async () => {
    const t = make();
    const st = stored({ fence: { source: "on", target: "on" } });
    expect(await sync(t, st)).toBe(false);
    expect(t.calls).toEqual([]);
    expect(await sync(t, st, true)).toBe(true);
  });

  it("an automatic rollback never carries the copy over a source whose fence is not proven: never raised, lifted, or not holding now - both stay, nothing is backed up or restored", async () => {
    for (const [fence, holds] of [[{ target: "off" as const }, true], [{ source: "off" as const, target: "off" as const }, true], [{ source: "pending" as const, target: "off" as const }, true], [{ source: "on" as const, target: "off" as const }, false]] as const) {
      const t = make({ fence: (_s, cmd) => (cmd.includes("TUGRA_FENCE_HOLDS") && !holds ? { exitCode: 6, output: "TUGRA_FENCE_BUSY 1" } : cmd.includes("TUGRA_UNFENCED") ? { exitCode: 0, output: "TUGRA_UNFENCED\n" } : cmd.includes("TUGRA_FENCE_HOLDS") ? { exitCode: 0, output: "TUGRA_FENCE_HOLDS\n" } : { exitCode: 0, output: "TUGRA_FENCED\n" }) });
      const st = stored({ targetWritable: true, fence });
      const err = await sync(t, st).catch((e) => e);
      expect(err).toMatchObject({ code: "rollback_incomplete" });
      expect(err.detail).toContain("both databases were kept");
      expect(t.backups.backupNow).not.toHaveBeenCalled();
      expect(t.backups.restoreTo).not.toHaveBeenCalled();
      expect(st.post?.reversed).toBeUndefined();
    }
  });

  it("a source stopped for its extra volumes and started again by the rollback is asked too (its fence lives in its data directory)", async () => {
    const t = make();
    const st = stored({ targetWritable: true, sourceStopped: true, fence: { source: "on", target: "off" } });
    expect(await sync(t, st)).toBe(true);
    expect(t.calls).toContain("holds:s1");
  });

  it("after the restore the source must BE the copy: a database the copy no longer has (dropped while it was open) keeps both and stops, nothing marked done", async () => {
    const t = make();
    t.consistency.mockImplementation(async (_d: unknown, a: { serverId: string }) =>
      a.serverId === "s1"
        ? [{ database: "app", state: "ok", tablesFull: 1, tablesSampled: 0, rows: 1, tables: [] }, { database: "reports", state: "missing", tablesFull: 0, tablesSampled: 0, rows: 0, tables: [] }]
        : [{ database: "app", state: "ok", tablesFull: 1, tablesSampled: 0, rows: 1, tables: [] }],
    );
    const st = stored({ targetWritable: true, fence: { source: "on", target: "off" } });
    const err = await sync(t, st).catch((e) => e);
    expect(err).toMatchObject({ code: "rollback_incomplete" });
    expect(err.detail).toContain("both databases were kept");
    expect(err.detail).toContain("reports");
    expect(st.post?.reversed).toBeUndefined();
  });

  it("a comparison that cannot run is no proof either; the owner's undo (forced) is checked the same way after its own restore", async () => {
    const t = make();
    t.consistency.mockImplementation(async () => { throw new Error("agent dropped"); });
    const st = stored({ targetWritable: true, fence: { source: "on", target: "off" } });
    await expect(sync(t, st)).rejects.toMatchObject({ code: "rollback_incomplete" });
    const u = make();
    u.consistency.mockImplementation(async (_d: unknown, a: { serverId: string }) => (a.serverId === "s2" ? [{ database: "app", state: "data_differs", tablesFull: 1, tablesSampled: 0, rows: 1, tables: [] }] : [{ database: "app", state: "ok", tablesFull: 1, tablesSampled: 0, rows: 1, tables: [] }]));
    const su = stored({ fence: { source: "off", target: "off" } });
    const restore = jest.fn(async () => undefined);
    const err = await u.svc.reverseSync(ctx, su, u.save(su), async () => undefined, true, { restore }).catch((e) => e);
    expect(restore).toHaveBeenCalled();
    expect(err).toMatchObject({ code: "rollback_incomplete" });
    expect(su.post?.reversed).toBeUndefined();
  });

  it("a backup that fails, a restore that fails and a fence that does not hold each end it as rollback_incomplete, with nothing marked done", async () => {
    const mk = () => stored({ targetWritable: true, fence: { source: "on", target: "off" } });
    const a = make();
    a.backups.backupNow.mockImplementation(async () => ({ id: "b9", status: "FAILED" }));
    const sa = mk();
    await expect(sync(a, sa)).rejects.toMatchObject({ code: "rollback_incomplete" });
    const b = make();
    b.backups.restoreTo.mockImplementation(async () => { throw new Error("no"); });
    const sb = mk();
    await expect(sync(b, sb)).rejects.toMatchObject({ code: "rollback_incomplete" });
    const c = make({ fence: (_s, cmd) => (cmd.includes("TUGRA_UNFENCED") ? { exitCode: 0, output: "TUGRA_UNFENCED\n" } : { exitCode: 6, output: "TUGRA_FENCE_BUSY 1" }) });
    const sc = mk();
    await expect(sync(c, sc)).rejects.toMatchObject({ code: "rollback_incomplete" });
    for (const x of [sa, sb, sc]) expect(x.post?.reversed).toBeUndefined();
  });
});
