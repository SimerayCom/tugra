import { APP_ID, FakeWorld, MOVE_ID } from "./testing/fake-world";

async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

describe("the app stays stopped for no longer than the move's deadline, in-flight attempts included (finding 6)", () => {
  it("a part attempt is given only the time that is left before the deadline (not the 14-minute default), and the agent's kill timer with it", async () => {
    const w = new FakeWorld();
    // 100 s left when the transfer starts
    w.handlers.pack = [() => ((w.move.deadlineAt = new Date(Date.now() + 100_000)), undefined)];
    await go(w);
    const first = w.transferLog[0];
    expect(first.maxTimeSec).toBeGreaterThanOrEqual(30);
    expect(first.maxTimeSec).toBeLessThanOrEqual(40);
    expect(first.timeoutMs).toBeLessThanOrEqual(100_000);
  });

  it("with too little time left for any attempt, the move rolls back with deadline_exceeded and not one part is sent", async () => {
    const w = new FakeWorld();
    w.handlers.pack = [() => ((w.move.deadlineAt = new Date(Date.now() + 70_000)), undefined)];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deadline_exceeded" });
    expect(w.transferCalls).toBe(0);
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(APP_ID).toBeTruthy();
  });

  it("a timeout that curl reports itself (exit 28, no rejection) gets the six tries of a slow link, not the three of an ordinary failure", async () => {
    const w = new FakeWorld();
    w.transferResults = Array(10).fill({ ok: false, sendExit: 28, recvExit: 28, detail: "curl: (28) Operation timed out", timedOut: true });
    await go(w);
    expect(w.transferCalls).toBe(6);
    expect(w.move.phase).toBe("ROLLED_BACK");
  });
});
