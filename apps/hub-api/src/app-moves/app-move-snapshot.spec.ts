import { releasePriorArchives, priorArchivesHeld, targetLeftovers } from "./app-move-archive";
import { AppMoveArchiveSweeper } from "./app-move-archive.sweeper";
import { APP_ID, FakeWorld, MOVE_ID } from "./testing/fake-world";

const SRC_VOL = `tugra_appv_${APP_ID}_data`;
const RB = `tugra_restore_rb_${MOVE_ID}_0`;
async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}
/** The target already holds an archive of an earlier move of this app (that archive is wanted until `until`). */
function overwriting(until: Date | null = new Date("2026-12-20T00:00:00.000Z")): FakeWorld {
  const w = new FakeWorld();
  w.volumesOnHost.s2.add(SRC_VOL);
  const find = w.prisma.appMove.findFirst;
  w.prisma.appMove.findFirst = async (a: { where: { phase?: string; sourceServerId?: string } }) => (a.where?.phase === "COMPLETED" && a.where.sourceServerId === "s2" ? { archiveUntil: until } : find(a as never));
  return w;
}

describe("the apply holds the previous generation until the new copy is verified AND recorded (finding 2)", () => {
  it("an apply over an earlier archive HOLDS its snapshot and passes the exact manifest; a fresh volume does neither hold nor leave anything", async () => {
    const o = overwriting();
    await go(o);
    const script = o.onHost("apply")[0].script;
    expect(script).toContain(".tugra_snapshot_complete"); // held snapshot, marked complete
    expect(script).toContain("TUGRA_MANIFEST");
    expect(script).toContain("TUGRA_VX_SNAPSHOT_HELD");
    const fresh = new FakeWorld();
    await go(fresh);
    expect(fresh.onHost("apply")[0].script).not.toContain("TUGRA_VX_SNAPSHOT_HELD");
    expect(fresh.onHost("apply")[0].script).toContain("TUGRA_MANIFEST");
  });

  it("the manifest is the sender's own part list (size and sha256 of each part), kept with the volume", async () => {
    const w = new FakeWorld();
    await go(w);
    expect(w.move.volumes[0].manifest).toEqual(Array(3).fill({ size: 1024, sha256: "a".repeat(64) }));
    expect(w.onHost("apply")[0].script.match(/^0000\d 1024 a{64}$/gm)).toHaveLength(3);
  });

  it("a verified apply over an archive records, in the same write, that the previous generation is kept; the move never releases it and cleanup never lists it", async () => {
    const w = overwriting();
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.move.volumes[0]).toMatchObject({ state: "APPLIED", archiveOverwritten: true, priorArchiveKept: true, priorArchiveUntil: "2026-12-20T00:00:00.000Z" });
    expect(w.move.warnings).toEqual([{ code: "prior_archive_kept", details: { volume: "data", snapshot: RB, until: "2026-12-20T00:00:00.000Z" } }]);
    expect(w.commands.some((c) => c.script.includes(`docker volume rm '${RB}'`) && c.kind !== "apply")).toBe(false);
    expect(targetLeftovers(w.move as never).removeRollbackFor).toEqual([]); // automatic cleanup skips it
    expect(targetLeftovers(w.move as never, { includeKept: true }).removeRollbackFor).toEqual([`${MOVE_ID}_0`]); // the owner's disposal does not
  });

  it("a later failure (the deploy fails) rolls back WITHOUT removing the held previous generation", async () => {
    const w = overwriting();
    w.deployOutcomes.move = "FAILED";
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    const cleanup = w.onHost("cleanup").find((c) => c.server === "s2")!.script;
    expect(cleanup).not.toContain(RB);
  });

  it("an apply whose outcome is unknown, when the 'keep it' flag cannot even be written, still never removes the snapshot in the rollback that follows", async () => {
    const w = overwriting();
    w.handlers.apply = [() => {
      throw new Error("command timed out");
    }];
    const update = w.prisma.appMove.update;
    w.prisma.appMove.update = async (a: { data: Record<string, unknown> }) => {
      if (Array.isArray(a.data.volumes) && (a.data.volumes as { rollbackKept?: boolean }[]).some((v) => v.rollbackKept)) throw new Error("db write failed");
      return update(a as never);
    };
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.onHost("cleanup").find((c) => c.server === "s2")!.script).not.toContain(RB);
  });

  it("an apply that was verified but whose record could not be written is not released either (the volume stays TRANSFERRED and the snapshot stays held)", async () => {
    const w = overwriting();
    const update = w.prisma.appMove.update;
    w.prisma.appMove.update = async (a: { data: Record<string, unknown> }) => {
      if (Array.isArray(a.data.volumes) && (a.data.volumes as { state?: string }[]).some((v) => v.state === "APPLIED")) throw new Error("db write failed");
      return update(a as never);
    };
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.onHost("cleanup").find((c) => c.server === "s2")!.script).not.toContain(RB);
    expect(w.commands.filter((c) => c.script.includes("docker volume rm") && c.script.includes(RB) && c.kind !== "cleanup" && c.kind !== "apply")).toEqual([]);
  });
});

describe("the previous generation is released only at its own deadline, or on the owner's word", () => {
  const completed = (until: string | null, over: Record<string, unknown> = {}) => ({
    id: MOVE_ID, appId: APP_ID, phase: "COMPLETED", sourceServerId: "s1", targetServerId: "s2", sourcePurgedAt: new Date(),
    volumes: [{ name: "data", dockerName: SRC_VOL, kind: "app", state: "APPLIED", archiveOverwritten: true, priorArchiveKept: true, priorArchiveUntil: until }],
    warnings: [{ code: "prior_archive_kept", details: {} }, { code: "history_splits" }], ...over,
  });
  function deps(online = true) {
    const sent: string[] = [];
    const updates: Record<string, unknown>[] = [];
    return {
      sent, updates,
      deps: {
        prisma: { appMove: { update: async (a: { data: Record<string, unknown> }) => void updates.push(a.data) } },
        agentWs: { isOnline: () => online, sendCommand: async (_s: string, script: string) => (sent.push(script), { exitCode: 0, output: `TUGRA_VX_VOL ${RB} removed\nTUGRA_VX_RELEASE_DONE\n` }) },
      },
    };
  }
  const now = new Date("2026-12-10T00:00:00.000Z");

  it("before the deadline nothing is sent; after it, the snapshot is released, the flag and the warning go, other warnings stay", async () => {
    const d = deps();
    expect(await releasePriorArchives(d.deps as never, completed("2026-12-20T00:00:00.000Z") as never, { force: false, now })).toBe("waiting");
    expect(d.sent).toEqual([]);
    expect(await releasePriorArchives(d.deps as never, completed("2026-12-05T00:00:00.000Z") as never, { force: false, now })).toBe("released");
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0]).toContain(RB);
    expect((d.updates[0].volumes as { priorArchiveKept: boolean }[])[0].priorArchiveKept).toBe(false);
    expect(d.updates[0].warnings).toEqual([{ code: "history_splits" }]);
  });

  it("an archive with no recorded deadline is never released automatically, only by the owner's explicit disposal", async () => {
    const d = deps();
    expect(await releasePriorArchives(d.deps as never, completed(null) as never, { force: false, now })).toBe("waiting");
    expect(await releasePriorArchives(d.deps as never, completed(null) as never, { force: true, now })).toBe("released");
  });

  it("an offline target is retried later; a failed removal is reported and nothing is marked released", async () => {
    expect(await releasePriorArchives(deps(false).deps as never, completed("2026-12-05T00:00:00.000Z") as never, { force: false, now })).toBe("offline");
    const bad = deps();
    bad.deps.agentWs.sendCommand = async () => ({ exitCode: 0, output: `TUGRA_VX_VOL ${RB} kept\nTUGRA_VX_RELEASE_DONE\n` });
    expect(await releasePriorArchives(bad.deps as never, completed("2026-12-05T00:00:00.000Z") as never, { force: false, now })).toBe("failed");
    expect(bad.updates).toEqual([]);
    expect(priorArchivesHeld(completed("2026-12-05T00:00:00.000Z") as never)).toHaveLength(1);
  });

  it("the hourly sweep does it for completed moves that carry the warning", async () => {
    const d = deps();
    const m = completed("2026-12-05T00:00:00.000Z");
    const prisma = {
      appMove: {
        findMany: async ({ where }: { where: Record<string, unknown> }) => (where.warnings ? [m] : []),
        update: d.deps.prisma.appMove.update,
      },
    };
    const out = await new AppMoveArchiveSweeper(prisma as never, d.deps.agentWs as never).sweep(now);
    expect(out[`${MOVE_ID}:prior`]).toBe("prior:released");
  });
});
