import { DbMoveFailure } from "./db-consistency-run";
import { DbMoveService, type DbMoveCtx } from "./db-move.service";
import type { StoredDb } from "./project-move-state";

const SRC_ROW = { id: "d1", engine: "POSTGRES", backupEnabled: true, backupIntervalHours: null, backupCron: "0 3 * * *", backupRetention: 7, backupRetentionDays: null, backupMaxSizeGb: null, backupDestinationId: "dest1", verifyEnabled: false, verifyIntervalHours: null, verifyCron: null, baseBackupEnabled: false, baseBackupIntervalHours: null, baseBackupCron: null };
const ctx: DbMoveCtx = { moveId: "m1", actor: "u1", name: "main", srcId: "d1", copyId: "d1copy", sourceServerId: "s1", targetServerId: "s2" };
const stored = (o: Partial<StoredDb> = {}): StoredDb => ({ stage: "provisioned", configOnly: false, oldName: "main", targetDbId: "d1copy", ...o });

function make(o: { rows?: Record<string, Record<string, unknown> | null>; fence?: (serverId: string, cmd: string) => { exitCode: number; output: string } } = {}) {
  const rows: Record<string, Record<string, unknown> | null> = o.rows ?? { d1: { ...SRC_ROW }, d1copy: { ...SRC_ROW, id: "d1copy" } };
  const calls: string[] = [];
  const prisma = { database: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (rows[where.id] ? { ...rows[where.id] } : null)) } };
  const agentWs = {
    sendCommand: jest.fn(async (serverId: string, cmd: string) => {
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
  };
  const runner = { toSpec: (r: { id: string }) => ({ id: r.id, engine: "POSTGRES", image: "x", port: 5432, credentials: { username: "tugra", password: "pw-secret", database: "app" } }) };
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new DbMoveService(prisma as never, audit as never, agentWs as never, {} as never, backups as never, runner as never);
  const saves: string[] = [];
  return { svc, rows, calls, saves, backups, prisma, save: (st: StoredDb) => async () => void saves.push(JSON.stringify(st.fence ?? null)) };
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
    expect(err.detail).toContain("TUGRA_FENCE_BUSY 2");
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
    expect(t.calls).toEqual(["fence:s1", "fence:s2", "unfence:s2"]);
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
