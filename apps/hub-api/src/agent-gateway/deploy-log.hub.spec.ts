import { firstValueFrom, toArray } from "rxjs";
import { DeployLogHub, type DeployLogEvent } from "./deploy-log.hub";

describe("DeployLogHub", () => {
  beforeEach(() => jest.useRealTimers());
  afterEach(() => jest.useRealTimers());

  it("replays buffered chunks to a late subscriber", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "one ");
    hub.push("a", "two");
    const sub = hub.subscribe("a")!;
    expect(sub.replay).toEqual([
      { type: "chunk", data: "one " },
      { type: "chunk", data: "two" },
    ]);
  });

  it("streams live chunks to an active subscriber and completes on finish", async () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    const sub = hub.subscribe("a")!;
    const collected = firstValueFrom(sub.live.pipe(toArray()));
    hub.push("a", "live ");
    hub.finish("a", { status: "SUCCESS", exitCode: 0, deploymentId: "d1" });
    const events = await collected;
    expect(events).toEqual<DeployLogEvent[]>([
      { type: "chunk", data: "live " },
      { type: "done", status: "SUCCESS", exitCode: 0, deploymentId: "d1" },
    ]);
  });

  it("includes the done event in replay for a subscriber that joins after finish", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "x");
    hub.finish("a", { status: "FAILED", exitCode: 1, deploymentId: "d2" });
    const sub = hub.subscribe("a")!;
    expect(sub.replay).toEqual([
      { type: "chunk", data: "x" },
      { type: "done", status: "FAILED", exitCode: 1, deploymentId: "d2" },
    ]);
  });

  it("ignores pushes after finish", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.finish("a", { status: "SUCCESS", exitCode: 0, deploymentId: "d1" });
    hub.push("a", "late");
    const sub = hub.subscribe("a")!;
    expect(sub.replay.filter((e) => e.type === "chunk")).toEqual([]);
  });

  it("returns null when there is no stream for the app", () => {
    const hub = new DeployLogHub();
    expect(hub.subscribe("nope")).toBeNull();
  });

  it("caps the replay buffer at 64KB but appends a truncation marker", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "x".repeat(70 * 1024));
    hub.push("a", "more");
    const sub = hub.subscribe("a")!;
    const buffered = sub.replay
      .filter((e): e is { type: "chunk"; data: string } => e.type === "chunk")
      .map((e) => e.data)
      .join("");
    expect(buffered.length).toBeLessThanOrEqual(64 * 1024 + "\n…(truncated)".length);
    expect(buffered).toContain("…(truncated)");
  });

  it("cleans up the stream entry a while after finish", () => {
    jest.useFakeTimers();
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.finish("a", { status: "SUCCESS", exitCode: 0, deploymentId: "d1" });
    expect(hub.subscribe("a")).not.toBeNull();
    jest.advanceTimersByTime(30_000);
    expect(hub.subscribe("a")).toBeNull();
  });

  it("begin replaces a prior stream for the same app", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "old");
    hub.begin("a");
    const sub = hub.subscribe("a")!;
    expect(sub.replay).toEqual([]);
  });

  it("reads the build guard's markers from the live stream, even split across chunks and past the replay cap", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "x".repeat(70 * 1024) + "\n"); // past the 64 KB replay buffer
    hub.push("a", "TUGRA_BUILD_PEAK=1\nTUGRA_BUILD_PE");
    hub.push("a", "AK=2147483648\nTUGRA_IMAGE_BYTES=734003200\r\n");
    expect(hub.marks("a")).toEqual({ buildPeakBytes: 2147483648, imageBytes: 734003200 });
    expect(hub.marks("nope")).toEqual({ buildPeakBytes: null, imageBytes: null });
  });

  it("ignores a marker that is only part of a longer line", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "echo TUGRA_BUILD_PEAK=5\n");
    expect(hub.marks("a").buildPeakBytes).toBeNull();
  });

  it("reads the out-of-memory reason from the live stream when it carries the deploy's nonce (split across chunks, past the replay cap, the last one wins)", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const hub = new DeployLogHub();
    hub.begin("a", NONCE);
    hub.push("a", "x".repeat(70 * 1024) + "\n");
    hub.push("a", `TUGRA: the build ran out of memory (peak 1 MiB)\nTUGRA_FAIL`);
    hub.push("a", `URE=build_oom:${NONCE}\r\n`);
    expect(hub.marks("a").failureReason).toBe("build_oom");
  });

  it("reads the evidence line the same way, and keeps it apart from the cause", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const hub = new DeployLogHub();
    hub.begin("e", NONCE);
    hub.push("e", `TUGRA_EVIDENCE=oom_kill\nTUGRA_EVIDENCE=oom_kill:${"f".repeat(32)}\n`);
    expect(hub.marks("e").failureEvidence ?? null).toBeNull();
    hub.push("e", `TUGRA_EVIDENCE=oom_kill:${NONCE}\n`);
    expect(hub.marks("e").failureEvidence).toBe("oom_kill");
    expect(hub.marks("e").failureReason ?? null).toBeNull();
  });

  it("ignores a failure marker a build printed: no nonce, another nonce, or no nonce known to the stream", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const hub = new DeployLogHub();
    hub.begin("b", NONCE);
    hub.push("b", `TUGRA_FAILURE=build_oom\nTUGRA_FAILURE=build_oom:${"f".repeat(32)}\nTUGRA_FAILURE=unknown_thing:${NONCE}\necho TUGRA_FAILURE=build_oom:${NONCE}\n`);
    expect(hub.marks("b").failureReason ?? null).toBeNull();
    hub.begin("c"); // a stream with no nonce reads no reason at all
    hub.push("c", `TUGRA_FAILURE=build_oom:${NONCE}\n`);
    expect(hub.marks("c").failureReason ?? null).toBeNull();
  });
});
