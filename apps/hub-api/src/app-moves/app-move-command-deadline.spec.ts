import { FakeWorld, MOVE_ID } from "./testing/fake-world";

async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}
/** The move has `ms` left from the moment the source is stopped. */
const deadlineAfterStop = (w: FakeWorld, ms: number): void => {
  w.handlers.stop = [(_n, server) => (server === "s1" ? ((w.move.deadlineAt = new Date(Date.now() + ms)), undefined) : undefined)];
};

describe("pack and apply never run past the move's deadline (finding 6)", () => {
  it("the pack and the apply are sent with a time limit cut to what is left, not the size-based hours", async () => {
    const w = new FakeWorld();
    deadlineAfterStop(w, 5 * 60_000);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    const pack = w.onHost("pack")[0].timeoutMs!;
    const apply = w.onHost("apply")[0].timeoutMs!;
    expect(pack).toBeLessThanOrEqual(5 * 60_000);
    expect(apply).toBeLessThanOrEqual(5 * 60_000);
    expect(pack).toBeGreaterThan(60_000);
  });

  it("with no time left the pack is never started and the move rolls back with deadline_exceeded", async () => {
    const w = new FakeWorld();
    deadlineAfterStop(w, 30_000);
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deadline_exceeded" });
    expect(w.onHost("pack")).toEqual([]);
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
  });

  it("the apply is not started when the deadline came during the transfer (nothing is wiped on a move that is already out of time)", async () => {
    const w = new FakeWorld();
    w.handlers.drop = [(n) => (n === 3 ? ((w.move.deadlineAt = new Date(Date.now() + 30_000)), undefined) : undefined)];
    await go(w);
    expect(w.onHost("apply")).toEqual([]);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deadline_exceeded" });
  });
});
