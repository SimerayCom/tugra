import { AppMoveRecoveryService } from "./app-move-recovery.service";
import { APP_ID, FakeWorld, MOVE_ID } from "./testing/fake-world";

const fail = (exitCode: number, output = "boom\n") => ({ exitCode, output });
const offlineErr = (): never => {
  throw new Error("agent disconnected");
};
const settle = async (): Promise<void> => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

/** The forward deploy on the target failed, so the rollback runs after the cutover: the app's container ran (or may still run) on s2. */
function postCutoverRollback(): FakeWorld {
  const w = new FakeWorld();
  w.deployOutcomes.move = "FAILED";
  w.timingOverride = { agentReconnectWaitMs: 15 };
  return w;
}

describe("a rollback never starts a second live copy (finding 1)", () => {
  it("the target's agent drops after its container started: the source is NOT restarted while the target is unconfirmed; the move stays ROLLING_BACK with both copies kept", async () => {
    const w = postCutoverRollback();
    // the target goes away exactly when the rollback tries to remove its container, and stays away
    w.handlers.remove = [(_n, server) => (server === "s2" ? ((w.online.s2 = false), offlineErr()) : undefined)];
    await w.build().run(MOVE_ID);
    await settle();
    expect(w.move.phase).toBe("ROLLING_BACK");
    expect(w.move.ownerId).toBeNull(); // released for recovery
    expect(w.onHost("start")).toEqual([]); // the source was never started
    expect(w.running.s1).toBe(false);
    expect(w.app.serverId).toBe("s2"); // the row was not pointed back either
    expect(w.events).toEqual([]);
  });

  it("when the target's agent is back, the recovery loop removes the container, PROVES it is gone, and only then restarts the source - in that order", async () => {
    const w = postCutoverRollback();
    let dropped = false;
    w.handlers.remove = [(_n, server) => (server === "s2" && !dropped ? ((dropped = true), (w.online.s2 = false), offlineErr()) : undefined)];
    await w.build().run(MOVE_ID);
    await settle();
    expect(w.move.phase).toBe("ROLLING_BACK");
    // the target comes back (rebooted: its container is gone) and a fresh process recovers the move
    w.online.s2 = true;
    w.running.s2 = false;
    w.lease.bootId = "boot-2";
    w.build();
    await new AppMoveRecoveryService(w.prisma as never, w.agentWs as never, w.lease as never, w.runner).recover();
    for (let i = 0; i < 200 && w.move.phase !== "ROLLED_BACK"; i++) await new Promise((r) => setTimeout(r, 3));
    await settle();
    expect(w.move.phase).toBe("ROLLED_BACK");
    const order = w.kinds();
    const removeAt = order.lastIndexOf("remove@s2");
    const verifyAt = order.indexOf("verify@s2", removeAt);
    const startAt = order.indexOf("start@s1");
    expect(removeAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeGreaterThan(removeAt);
    expect(startAt).toBeGreaterThan(verifyAt);
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(w.running).toEqual({ s1: true, s2: false });
  });

  it("a removal that 'succeeds' while the app still shows up on the target (a restart policy, a late deploy) is not a fence", async () => {
    const w = postCutoverRollback();
    w.handlers.remove = [(_n, server) => (server === "s2" ? (w.running.s2 = true, { exitCode: 0, output: "" }) : undefined)];
    await w.build().run(MOVE_ID);
    await settle();
    expect(w.move.phase).toBe("ROLLING_BACK");
    expect(w.onHost("start")).toEqual([]);
  });

  it("a deploy of the move that is still live blocks the fence (it could start the container after the check)", async () => {
    const w = postCutoverRollback();
    w.deployOutcomes.move = "HANG";
    w.apps.cancelMoveDeployment = async () => false; // the engine cannot cancel it
    w.timingOverride = { agentReconnectWaitMs: 15, cancelWaitMs: 10 };
    const submit = w.apps.submitMoveDeploy;
    w.apps.submitMoveDeploy = async (...a: unknown[]) => {
      const r = await submit(...a);
      w.move.deadlineAt = new Date(Date.now() - 1); // the forward wait ends in TIMEOUT -> rollback, deploy still RUNNING
      return r;
    };
    await w.build().run(MOVE_ID);
    await settle();
    expect(w.move.phase).toBe("ROLLING_BACK");
    expect(w.onHost("start")).toEqual([]);
    expect(w.running.s1).toBe(false);
  });

  it("the target stays unreachable past the move's deadline: the recovery gives up as FAILED (needs a human) and the source is STILL not started; the leftover list names the container", async () => {
    const w = postCutoverRollback();
    w.handlers.remove = [(_n, server) => (server === "s2" ? ((w.online.s2 = false), offlineErr()) : undefined)];
    await w.build().run(MOVE_ID);
    await settle();
    expect(w.move.phase).toBe("ROLLING_BACK");
    w.move.deadlineAt = new Date(Date.now() - 1000);
    w.lease.bootId = "boot-2";
    w.build();
    await new AppMoveRecoveryService(w.prisma as never, w.agentWs as never, w.lease as never, w.runner).recover();
    await settle();
    expect(w.move.phase).toBe("FAILED");
    expect(w.onHost("start")).toEqual([]);
    const items = (w.move.rollbackRemaining as { items: { kind: string; name?: string }[] }).items;
    expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "container", name: `tugra_${APP_ID}` })]));
  });

  it("a rollback BEFORE the cutover never needs the target to be fenced (the app never ran there) and still restarts the source at once", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(71)];
    w.online.s2 = true;
    await w.build().run(MOVE_ID);
    await settle();
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.onHost("start").map((c) => c.server)).toEqual(["s1"]);
  });
});
