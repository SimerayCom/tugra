import { buildMoveFenceApplyScript, buildMoveFenceReadScript, buildMoveFenceRestoreScript, parseMoveFence } from "./app-move-scripts";
import { AppMoveRecoveryService } from "./app-move-recovery.service";
import { APP_ID, FakeWorld, MOVE_ID } from "./testing/fake-world";

async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}
const fail = (exitCode: number, output = "boom\n") => ({ exitCode, output });

describe("a write fence that survives a reboot holds through the cutover (finding 3)", () => {
  it("the source's containers are told not to restart BEFORE the first byte is packed, and their own policies are recorded in the move BEFORE they are changed", async () => {
    const w = new FakeWorld();
    let recordedWhenFenced: unknown;
    const base = w.beforeCommand;
    w.beforeCommand = async (rec) => {
      await base?.(rec);
      if (rec.kind === "fence") recordedWhenFenced = (w.move.plan as { fence?: unknown }).fence;
    };
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(recordedWhenFenced).toEqual([{ name: `tugra_${APP_ID}`, policy: "unless-stopped" }]);
    const order = w.kinds();
    expect(order.indexOf("fence@s1")).toBeGreaterThan(order.indexOf("verify@s1"));
    expect(order.indexOf("fence@s1")).toBeLessThan(order.indexOf("pack@s1"));
    expect(w.onHost("fence")[0].script).toContain(`docker update --restart=no 'tugra_${APP_ID}'`);
  });

  it("a fence that cannot be applied (or whose policies cannot be read) stops the move before anything is copied, and the move rolls back", async () => {
    for (const kind of ["fence", "fence-read"] as const) {
      const w = new FakeWorld();
      w.handlers[kind] = [() => fail(1, "TUGRA_VX_FENCE_FAILED\n")];
      await go(w);
      expect(w.move.phase).toBe("ROLLED_BACK");
      expect(w.move.failureReason).toBe("stop_unverified");
      expect(w.onHost("pack")).toEqual([]);
      expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    }
  });

  it("a rollback gives the containers their recorded policies back BEFORE the app is started again", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(71)];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    const order = w.kinds();
    expect(order.indexOf("fence-restore@s1")).toBeGreaterThan(-1);
    expect(order.indexOf("fence-restore@s1")).toBeLessThan(order.indexOf("start@s1"));
    expect(w.onHost("fence-restore")[0].script).toContain(`docker update --restart=unless-stopped 'tugra_${APP_ID}'`);
  });

  it("a restore that fails is a warning (the app runs, but would not survive a reboot) - never a silent loss of the restart policy", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(71)];
    w.handlers["fence-restore"] = [() => fail(1, "TUGRA_VX_FENCE_FAILED\n")];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "restart_policy_not_restored", details: { containers: `tugra_${APP_ID}` } }]));
  });

  it("a hub restart in the middle of the transfer rolls back with the policies from the move's own record (nothing is read again, the 'no' it now sees is not mistaken for the original)", async () => {
    const w = new FakeWorld();
    w.move.phase = "TRANSFERRING";
    w.move.ownerId = "boot-dead";
    w.move.plan = { ...w.move.plan, fence: [{ name: `tugra_${APP_ID}`, policy: "always" }] };
    w.running.s1 = false;
    w.lease.bootId = "boot-2";
    w.build();
    await new AppMoveRecoveryService(w.prisma as never, w.agentWs as never, w.lease as never, w.runner).recover();
    for (let i = 0; i < 200 && w.move.phase !== "ROLLED_BACK"; i++) await new Promise((r) => setTimeout(r, 3));
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.onHost("fence-read")).toEqual([]);
    expect(w.onHost("fence-restore")[0].script).toContain("--restart=always");
  });
});

describe("the fence scripts", () => {
  const ID = "ckappabcdefghijklmnopqrstu";
  it("the read lists each container with its policy and is only trusted when it ended with its marker", () => {
    expect(buildMoveFenceReadScript(ID)).toContain(`'name=^/tugra_${ID}'`);
    expect(parseMoveFence("TUGRA_VX_FENCE tugra_a always\nTUGRA_VX_FENCE tugra_b no\nTUGRA_VX_FENCE_READ_DONE\n")).toEqual([
      { name: "tugra_a", policy: "always" },
      { name: "tugra_b", policy: "no" },
    ]);
    expect(parseMoveFence("TUGRA_VX_FENCE tugra_a always\n")).toBeNull(); // cut off
    expect(parseMoveFence("TUGRA_VX_FENCE tugra_a bogus\nTUGRA_VX_FENCE_READ_DONE\n")).toBeNull();
    expect(parseMoveFence("TUGRA_VX_FENCE_READ_DONE\n")).toEqual([]);
  });

  it("names and policies are validated before they reach a shell", () => {
    expect(() => buildMoveFenceApplyScript([{ name: "a;rm -rf /", policy: "no" }])).toThrow();
    expect(() => buildMoveFenceRestoreScript([{ name: "ok", policy: "evil" as never }])).toThrow();
    expect(() => buildMoveFenceReadScript("x; y")).toThrow();
    expect(buildMoveFenceApplyScript([{ name: "tugra_a", policy: "always" }])).toContain("docker update --restart=no 'tugra_a'");
    expect(buildMoveFenceRestoreScript([{ name: "tugra_a", policy: "on-failure" }])).toContain("--restart=on-failure 'tugra_a'");
  });
});
