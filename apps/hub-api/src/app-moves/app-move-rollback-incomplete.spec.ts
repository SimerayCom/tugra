import { AppMoveRecoveryService } from "./app-move-recovery.service";
import { AppMovesService } from "./app-moves.service";
import { retryTargetCleanup } from "./app-move-archive";
import { APP_ID, FakeWorld, MOVE_ID } from "./testing/fake-world";

const SRC_VOL = `tugra_appv_${APP_ID}_data`;
const fail = (exitCode: number, output = "boom\n") => ({ exitCode, output });
const only = (server: string, r: { exitCode: number; output: string }) => (_n: number, s: string) => (s === server ? r : undefined);
const offlineErr = (): never => {
  throw new Error("agent offline");
};

async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

const viewOf = (move: Record<string, unknown>, canWrite = true) => (Object.create(AppMovesService.prototype) as AppMovesService).toView(move as never, canWrite);

describe("a rollback that does not finish says exactly what is left (row 90) and what to do about it (row 91)", () => {
  it("the source cannot be started again: FAILED, the leftover list names the app and its server, and the view turns it into ordered steps", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    w.deployOutcomes.rb = "FAILED";
    w.handlers.start = [only("s1", fail(1))];
    await go(w);
    expect(w.move.phase).toBe("FAILED");
    expect(w.move.rollbackRemaining).toEqual({ cause: "deploy_failed", items: [{ kind: "app_not_restarted", server: "alpha", name: `tugra_${APP_ID}` }] });
    const v = viewOf(w.move);
    expect(v.rollback).toMatchObject({ cause: "deploy_failed", remaining: [{ kind: "app_not_restarted" }], steps: [{ code: "app_not_restarted", server: "alpha", name: `tugra_${APP_ID}`, command: "" }] });
    expect(viewOf(w.move, false).rollback).toBeNull(); // names are for writers
  });

  it("the target is unreachable after the cutover and the move is given up: the app's record, the container, the volume, the kept snapshot name and the staging dir are all listed with their server, in the order to deal with them", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    w.timingOverride = { agentReconnectWaitMs: 10 };
    w.handlers.remove = [(_n, server) => (server === "s2" ? ((w.online.s2 = false), offlineErr()) : undefined)];
    await go(w);
    expect(w.move.phase).toBe("ROLLING_BACK"); // the source is NOT started while the target is unconfirmed (app-move-fence.spec)
    await w.runner.failNeedsAttention(MOVE_ID, "deadline_exceeded"); // the recovery gives up past the deadline
    expect(w.move.phase).toBe("FAILED");
    const items = (w.move.rollbackRemaining as { items: { kind: string; server?: string; name?: string }[] }).items;
    expect(items).toEqual(
      expect.arrayContaining([
        { kind: "app_on_target", server: "beta", name: "blog" },
        { kind: "container", server: "beta", name: `tugra_${APP_ID}` },
        { kind: "volume", server: "beta", name: SRC_VOL },
        { kind: "snapshot", server: "beta", name: `tugra_restore_rb_${MOVE_ID}_0` },
        { kind: "staging", server: "beta", name: `/etc/tugra/app-moves/${MOVE_ID}` },
      ]),
    );
    const steps = viewOf(w.move).rollback!.steps;
    expect(steps.map((s) => s.code)).toEqual(["app_on_target", "container", "volume", "snapshot", "staging"]);
    expect(steps.find((s) => s.code === "container")).toMatchObject({ server: "beta", command: `docker rm -f tugra_${APP_ID}` });
    expect(steps.find((s) => s.code === "volume")).toMatchObject({ command: `docker volume rm ${SRC_VOL}` });
    expect(JSON.stringify(w.move.rollbackRemaining)).not.toMatch(/agent-vx|sig=|token|secret/i);
  });

  it("the app's record cannot be put back (it points at a server that is neither): FAILED with the app listed where it points, never guessed back", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    const orig = w.apps.cancelMoveDeployment;
    w.apps.cancelMoveDeployment = async (...a: unknown[]) => {
      w.app.serverId = "s9";
      return orig(...a);
    };
    w.deployments.push({ id: "stuck", appId: APP_ID, status: "QUEUED", idempotencyKey: `move:${MOVE_ID}` });
    await go(w);
    expect(w.move.phase).toBe("FAILED");
    expect((w.move.rollbackRemaining as { items: unknown[] }).items).toContainEqual({ kind: "app_on_target", server: "s9", name: "blog" });
  });

  it("a rollback that finished the app but could not reach the target stays ROLLED_BACK, and still lists the target's leftovers (the sweeper removes them later)", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => ((w.online.s2 = false), fail(71))];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", targetPurgedAt: null });
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    const items = (w.move.rollbackRemaining as { items: { kind: string }[] }).items.map((i) => i.kind);
    expect(items).toEqual(["volume", "snapshot", "staging"]);
  });

  it("a rollback that removed everything records nothing", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(71)];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.rollbackRemaining ?? null).toBeNull();
    expect(viewOf(w.move).rollback).toBeNull();
  });

  describe("the sweeper's cleanup takes the removed items off the list", () => {
    const base = (over: Record<string, unknown> = {}) => ({
      id: MOVE_ID, appId: APP_ID, phase: "ROLLED_BACK", sourceServerId: "s1", targetServerId: "s2", targetPurgedAt: null,
      volumes: [{ name: "data", dockerName: SRC_VOL, kind: "app", state: "PENDING", archiveOverwritten: false }],
      rollbackRemaining: { cause: "apply_rolled_back", items: [{ kind: "volume", server: "beta", name: SRC_VOL }, { kind: "container", server: "beta", name: "tugra_x" }] },
      ...over,
    });
    const deps = (updates: Record<string, unknown>[]) => ({
      prisma: {
        appMove: { update: async (a: { data: Record<string, unknown> }) => void updates.push(a.data), findFirst: async () => null },
        application: { findUnique: async () => ({ serverId: "s1" }) },
      },
      agentWs: { isOnline: () => true, sendCommand: async () => ({ exitCode: 0, output: `TUGRA_VX_VOL ${SRC_VOL} removed\nTUGRA_VX_VOL tugra_restore_rb_${MOVE_ID}_0 removed\nTUGRA_VX_CLEANUP_DONE\n` }) },
    });

    it("volumes, snapshots and staging go off the list; a container only the owner can remove stays on it", async () => {
      const updates: Record<string, unknown>[] = [];
      expect(await retryTargetCleanup(deps(updates) as never, base() as never)).toBe("purged");
      expect(updates[0].rollbackRemaining).toEqual({ cause: "apply_rolled_back", items: [{ kind: "container", server: "beta", name: "tugra_x" }] });
    });

    it("when nothing but those was on the list, the list is cleared", async () => {
      const updates: Record<string, unknown>[] = [];
      await retryTargetCleanup(deps(updates) as never, base({ rollbackRemaining: { cause: "x", items: [{ kind: "volume", name: SRC_VOL }] } }) as never);
      expect(String(updates[0].rollbackRemaining)).toContain("DbNull");
    });
  });
});

describe("a hub restart in TRANSFERRING rolls back the same way every time", () => {
  async function restartIn(w: FakeWorld): Promise<void> {
    w.move.phase = "TRANSFERRING";
    w.move.ownerId = "boot-dead";
    w.lease.bootId = "boot-2";
    w.build();
    const rec = new AppMoveRecoveryService(w.prisma as never, w.agentWs as never, w.lease as never, w.runner);
    await rec.recover();
    for (let i = 0; i < 200 && w.move.phase !== "ROLLED_BACK" && w.move.phase !== "FAILED"; i++) await new Promise((r) => setTimeout(r, 3));
    await new Promise((r) => setImmediate(r));
  }
  const vol = (over: Record<string, unknown>) => ({ name: "data", dockerName: SRC_VOL, kind: "app", sizeBytes: 4096, state: "PENDING", parts: 3, partsDone: 3, bytesDone: 3072, entries: 5, createdOnTarget: false, archiveOverwritten: false, ...over });

  it("an apply of unknown outcome over an earlier move's archive keeps that archive's rollback snapshot (the only intact copy) and says so", async () => {
    const w = new FakeWorld({ volumes: [vol({ state: "TRANSFERRED", archiveOverwritten: true })] });
    w.volumesOnHost.s2.add(SRC_VOL);
    w.running.s1 = false;
    await restartIn(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "hub_restarted", failurePhase: "TRANSFERRING" });
    expect(w.move.volumes[0].rollbackKept).toBe(true);
    expect(w.move.warnings).toEqual([{ code: "apply_snapshot_kept", details: { volume: "data", snapshot: `tugra_restore_rb_${MOVE_ID}_0` } }]);
    expect(w.onHost("cleanup").find((c) => c.server === "s2")!.script).not.toContain(`tugra_restore_rb_${MOVE_ID}_0`);
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
  });

  it("a fresh volume (nothing overwritten) keeps nothing; a volume whose parts are still moving has no apply to worry about", async () => {
    const fresh = new FakeWorld({ volumes: [vol({ state: "TRANSFERRED" })] });
    fresh.running.s1 = false;
    await restartIn(fresh);
    expect(fresh.move.volumes[0].rollbackKept).toBeUndefined();
    expect(fresh.move.warnings).toEqual([]);
    const moving = new FakeWorld({ volumes: [vol({ state: "PACKED", partsDone: 1, archiveOverwritten: true })] });
    moving.running.s1 = false;
    await restartIn(moving);
    expect(moving.move.volumes[0].rollbackKept).toBeUndefined();
  });
});
