import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { walNs } from "../backups/wal-ship-script";
import { baseNs } from "../backups/base-backup-script";
import { anchorPitrOnCopy, enablePitrOnCopy, oneScrubbedLine, type DbRow, type PitrCtx, type PitrDeps } from "./db-pitr-reenable";

const SECRET = "s3cret-pw-9f2";
const ctx: PitrCtx = { moveId: "m1", actor: "u1", srcId: "src1", copyId: "copy1", targetServerId: "s2" };
const row = (o: Partial<DbRow> = {}): DbRow => ({ engine: "POSTGRES", pitrEnabled: true, backupDestinationId: "dest1", baseBackupEnabled: false, baseBackupIntervalHours: null, baseBackupCron: null, ...o });

function deps(o: { src?: DbRow | null; online?: boolean; caps?: Partial<Record<"database" | "backup", boolean>>; enable?: () => Promise<unknown>; base?: () => Promise<{ status: string }>; sched?: (id: string) => Promise<unknown> } = {}) {
  const calls: string[] = [];
  const d: PitrDeps = {
    prisma: {
      database: {
        findUnique: jest.fn(async () => (o.src === undefined ? row() : o.src)),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: { backupDestinationId: string | null } }) => void calls.push(`dest:${where.id}:${data.backupDestinationId}`)),
      },
    },
    agentWs: { isOnline: () => o.online !== false, isCapabilityGranted: async (_s, cap) => o.caps?.[cap] !== false },
    pitr: { enable: jest.fn(async (_u: string, id: string) => { calls.push(`enable:${id}`); return o.enable?.(); }) },
    backups: {
      baseBackupNow: jest.fn(async (_u: string, id: string) => { calls.push(`base:${id}`); return o.base ? o.base() : { status: "SUCCESS" }; }),
      setBaseBackupSchedule: jest.fn(async (_u: string, id: string, cfg: { enabled: boolean }) => { calls.push(`sched:${id}:${cfg.enabled}`); await o.sched?.(id); }),
    },
    audit: { log: jest.fn(async () => undefined) },
    secrets: async () => [SECRET],
  };
  return { d, calls };
}

describe("enablePitrOnCopy", () => {
  it("a source without recovery (or an engine that has none) gets nothing", async () => {
    expect(await enablePitrOnCopy(deps({ src: row({ pitrEnabled: false }) }).d, ctx)).toBeNull();
    expect(await enablePitrOnCopy(deps({ src: row({ engine: "MONGO" }) }).d, ctx)).toBeNull();
    expect(await enablePitrOnCopy(deps({ src: null }).d, ctx)).toBeNull();
  });

  it("points the copy at the source's storage, then enables recovery on the COPY, never on the source", async () => {
    const { d, calls } = deps();
    expect(await enablePitrOnCopy(d, ctx)).toEqual({ state: "active" });
    expect(calls).toEqual(["dest:copy1:dest1", "enable:copy1"]);
  });

  it("the copy archives under its own id: a prefix the source's WAL and base backups never share", () => {
    expect(walNs(ctx.copyId)).not.toBe(walNs(ctx.srcId));
    expect(baseNs(ctx.copyId)).not.toBe(baseNs(ctx.srcId));
    expect(walNs(ctx.copyId)).toContain(ctx.copyId);
  });

  it.each([
    ["no storage on the source", { src: row({ backupDestinationId: null }) }, { reason: "no_destination" }],
    ["target agent offline", { online: false }, { reason: "agent_offline" }],
    ["database capability missing", { caps: { database: false } }, { reason: "capability_missing", detail: "database" }],
    ["backup capability missing", { caps: { backup: false } }, { reason: "capability_missing", detail: "backup" }],
    ["agent drops during the enable", { enable: async () => { throw new AgentOfflineException(); } }, { reason: "agent_offline" }],
  ])("says exactly why when it cannot: %s", async (_n, o, want) => {
    const { d, calls } = deps(o as never);
    expect(await enablePitrOnCopy(d, ctx)).toEqual({ state: "not_enabled", ...want });
    if (want.reason !== "agent_offline" || (o as { online?: boolean }).online === false) expect(calls.some((c) => c.startsWith("enable:"))).toBe(false);
  });

  it("an enable that fails keeps its scrubbed words (never the password)", async () => {
    const { d } = deps({ enable: async () => { throw new Error(`PITR could not be enabled (verify): archive_command failed for ${SECRET}\nsecond line`); } });
    const r = await enablePitrOnCopy(d, ctx);
    expect(r).toMatchObject({ state: "not_enabled", reason: "enable_failed" });
    expect(r!.detail).toContain("archive_command failed");
    expect(r!.detail).not.toContain(SECRET);
    expect(r!.detail).not.toContain("\n");
  });

  it("oneScrubbedLine keeps the end of a long message on one line", () => {
    expect(oneScrubbedLine(new Error("x".repeat(1000) + " END")).length).toBeLessThanOrEqual(300);
    expect(oneScrubbedLine(new Error("a\n b")).includes("\n")).toBe(false);
  });
});

describe("anchorPitrOnCopy", () => {
  const scheduled = row({ baseBackupEnabled: true, baseBackupCron: "0 4 * * *" });

  it("takes a fresh base backup of the copy and carries the schedule; the source's schedule is left for the handover (it goes off only once the copy is shown to hold it)", async () => {
    const { d, calls } = deps({ src: scheduled });
    expect(await anchorPitrOnCopy(d, ctx, { state: "active" })).toEqual({ state: "active", anchored: true, baseBackup: "taken", baseSchedule: "carried" });
    expect(calls).toEqual(["base:copy1", "sched:copy1:true"]);
  });

  it("an interval schedule is carried as an interval", async () => {
    const { d } = deps({ src: row({ baseBackupEnabled: true, baseBackupIntervalHours: 12 }) });
    await anchorPitrOnCopy(d, ctx, { state: "active" });
    expect(d.backups.setBaseBackupSchedule).toHaveBeenCalledWith("u1", "copy1", { enabled: true, intervalHours: 12 });
  });

  it("no schedule on the source: a base backup only, nothing to carry or turn off", async () => {
    const { d, calls } = deps();
    expect(await anchorPitrOnCopy(d, ctx, { state: "active" })).toMatchObject({ baseBackup: "taken", baseSchedule: "none" });
    expect(calls).toEqual(["base:copy1"]);
  });

  it("a failed base backup (a FAILED row or a throw) is reported and the schedule is still carried", async () => {
    for (const base of [async () => ({ status: "FAILED" }), async () => { throw new Error("boom"); }]) {
      const { d } = deps({ src: scheduled, base });
      expect(await anchorPitrOnCopy(d, ctx, { state: "active" })).toMatchObject({ baseBackup: "failed", baseSchedule: "carried" });
    }
  });

  it("a schedule that cannot be set is reported as not set", async () => {
    const { d } = deps({ src: scheduled, sched: async (id) => { if (id === "copy1") throw new Error("nope"); } });
    expect(await anchorPitrOnCopy(d, ctx, { state: "active" })).toMatchObject({ baseBackup: "taken", baseSchedule: "not_set" });
  });

  it("recovery that never came on: no base backup and no schedule on the copy, and nothing is switched off on the source", async () => {
    const { d, calls } = deps({ src: scheduled });
    expect(await anchorPitrOnCopy(d, ctx, { state: "not_enabled", reason: "enable_failed" })).toEqual({ state: "not_enabled", reason: "enable_failed", anchored: true, baseBackup: "skipped", baseSchedule: "not_set" });
    expect(calls).toEqual([]);
  });

  it("anchored once: a second call changes nothing", async () => {
    const { d, calls } = deps({ src: scheduled });
    const once = await anchorPitrOnCopy(d, ctx, { state: "active" });
    calls.length = 0;
    expect(await anchorPitrOnCopy(d, ctx, once)).toBe(once);
    expect(calls).toEqual([]);
  });
});
