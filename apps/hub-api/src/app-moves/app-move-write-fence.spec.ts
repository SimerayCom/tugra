import { APP_ID, FakeWorld, MOVE_ID } from "./testing/fake-world";

const offlineErr = (): never => {
  throw new Error("agent disconnected");
};
async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}
const noCutover = (w: FakeWorld): void => {
  expect(w.move.cutoverAt).toBeNull();
  expect(w.app.serverId).toBe("s1");
  expect(w.deployments).toEqual([]);
};

describe("the source's write fence survives a reconnect or a reboot (finding 3)", () => {
  it("the source reboots after the pack and its restart policy brings the app back: the move does NOT apply or cut over with the old pack", async () => {
    const w = new FakeWorld();
    // The wait is bounded by a real clock; the agent is brought back by the runner's own look at it (not by a timer racing that clock), so a
    // busy machine cannot make the reconnect late.
    w.timingOverride = { agentReconnectWaitMs: 30_000 };
    // the agent drops while a part is measured; when it is back the app runs again (Docker restarted it on boot)
    w.handlers.stat = [
      (n) => {
        if (n !== 2) return undefined;
        w.online.s1 = false;
        const agentWs = w.agentWs as { isOnline: (id: string) => boolean };
        const real = agentWs.isOnline;
        let looks = 0;
        agentWs.isOnline = (id: string) => {
          if (id === "s1" && w.online.s1 === false && (looks += 1) >= 2) {
            w.online.s1 = true;
            w.running.s1 = true;
            agentWs.isOnline = real;
          }
          return real(id);
        };
        return offlineErr();
      },
    ];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "source_restarted" });
    expect(w.onHost("apply")).toEqual([]);
    noCutover(w);
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(w.running).toEqual({ s1: true, s2: false });
  });

  it("the app comes back up after the LAST part and before the apply: the apply is never sent", async () => {
    const w = new FakeWorld();
    w.handlers.drop = [(n) => (n === 3 ? ((w.running.s1 = true), undefined) : undefined)];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "source_restarted" });
    expect(w.onHost("apply")).toEqual([]);
    noCutover(w);
  });

  it("the app comes back up between the apply and the switch: the cutover is not committed and the target's copy is cleaned up", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => ((w.running.s1 = true), undefined)]; // default apply result follows
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "source_restarted" });
    noCutover(w);
    expect(w.onHost("cleanup").map((c) => c.server).sort()).toEqual(["s1", "s2"]);
  });

  it("a part that is re-sent after a reconnect is only trusted while the source is still stopped", async () => {
    const w = new FakeWorld();
    w.timingOverride = { agentReconnectWaitMs: 40 };
    w.transferResults = [{ ok: false, sendExit: null, recvExit: null, detail: "source: agent disconnected", agentOffline: true }];
    w.handlers.pack = [() => undefined];
    // after the transfer reports the drop, the source shows the app running again
    const orig = w.transfers.transfer;
    w.transfers.transfer = async (req: Record<string, unknown>, h: never) => {
      const r = await orig(req, h);
      if (!(r as { ok: boolean }).ok) w.running.s1 = true;
      return r;
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "source_restarted" });
    expect(w.transferLog.map((r) => r.part)).toEqual([0]); // not one more part was sent
  });

  it("a source that stays stopped is verified at each apply and before the cutover without disturbing a normal move", async () => {
    const w = new FakeWorld();
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    // stop's own proof + one look before the apply + one before the cutover
    expect(w.onHost("verify").filter((c) => c.server === "s1")).toHaveLength(3);
    expect(APP_ID).toBeTruthy();
  });
});
