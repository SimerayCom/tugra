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

  it("L1: a LAST chunk that overflows the cap is marked as cut at once (a late subscriber sees the replay is incomplete)", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "x".repeat(64 * 1024 + 1));
    hub.finish("a", { status: "SUCCESS", exitCode: 0, deploymentId: "d1" });
    const text = hub.subscribe("a")!.replay.map((e) => (e.type === "chunk" ? e.data : "")).join("");
    expect(text.endsWith("…(truncated)")).toBe(true);
    // exactly at the cap nothing was cut and nothing is marked
    const exact = new DeployLogHub();
    exact.begin("a");
    exact.push("a", "x".repeat(64 * 1024));
    exact.finish("a", { status: "SUCCESS", exitCode: 0, deploymentId: "d1" });
    expect(exact.subscribe("a")!.replay.map((e) => (e.type === "chunk" ? e.data : "")).join("")).not.toContain("truncated");
  });

  it("L4: the cut never splits a character made of two UTF-16 units", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "x".repeat(64 * 1024 - 1) + "🌱tail");
    const text = hub.subscribe("a")!.replay.map((e) => (e.type === "chunk" ? e.data : "")).join("");
    expect(text).toBe("x".repeat(64 * 1024 - 1) + "\n…(truncated)");
    expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text); // no lone surrogate (would not survive UTF-8)
  });

  it("S04/S06: what arrives between taking the replay and subscribing to live is not lost, and the end is seen once", async () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "A");
    const sub = hub.subscribe("a")!; // the controller sends the replay, then subscribes to live later
    hub.push("a", "B");
    hub.finish("a", { status: "SUCCESS", exitCode: 0, deploymentId: "d1" });
    const live = await firstValueFrom(sub.live.pipe(toArray()));
    expect([...sub.replay, ...live]).toEqual<DeployLogEvent[]>([
      { type: "chunk", data: "A" },
      { type: "chunk", data: "B" },
      { type: "done", status: "SUCCESS", exitCode: 0, deploymentId: "d1" },
    ]);
    // still running at subscribe time: the gap chunk first, then the live ones, in order
    const hub2 = new DeployLogHub();
    hub2.begin("a");
    hub2.push("a", "A");
    const sub2 = hub2.subscribe("a")!;
    hub2.push("a", "B");
    const got = firstValueFrom(sub2.live.pipe(toArray()));
    hub2.push("a", "C");
    hub2.finish("a", { status: "FAILED", exitCode: 1, deploymentId: "d2" });
    expect((await got).map((e) => (e.type === "chunk" ? e.data : e.type))).toEqual(["B", "C", "done"]);
  });

  it("remembers the LAST rollout state line of the live stream, split across chunks", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "TUGRA_ROLLOUT: soak_failed_no_prev\nbuild noise\nTUGRA_ROLL");
    hub.push("a", "OUT: healthy\n");
    expect(hub.marks("a").rolloutState).toBe("healthy");
    hub.push("a", "TUGRA_ROLLOUT: soak_failed_no_prev\n");
    expect(hub.marks("a").rolloutState).toBe("soak_failed_no_prev");
  });

  it("remembers what the health check got, from this deploy's own line only", () => {
    const hub = new DeployLogHub();
    hub.begin("a", "ab".repeat(16));
    hub.push("a", `TUGRA_HEALTH=answered:${"cd".repeat(16)}\nTUGRA_HEALTH=answered\n`);
    expect(hub.marks("a").healthAnswer).toBeUndefined();
    hub.push("a", `TUGRA_HEALTH=silent:${"ab".repeat(16)}\n`);
    expect(hub.marks("a").healthAnswer).toBe("silent");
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

  it("reads both sizes of the image and the Docker that measured them", () => {
    const hub = new DeployLogHub();
    hub.begin("a");
    hub.push("a", "TUGRA_IMAGE_BYTES=1116000000\nTUGRA_IMAGE_CONTENT_BYTES=216000000\nTUGRA_IMAGE_ENGINE=29.1.3/containerd\nTUGRA_IMAGE_ENGINE=29 <b>/other\n");
    expect(hub.marks("a")).toEqual({ buildPeakBytes: null, imageBytes: 1116000000, imageContentBytes: 216000000, imageEngine: "29.1.3/containerd" });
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

  it("tells its listeners once that the build of a deploy is over, only with the deploy's nonce", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const hub = new DeployLogHub();
    const seen: string[] = [];
    hub.onBuildDone((appId) => seen.push(appId));
    hub.begin("a", NONCE);
    hub.push("a", `echo TUGRA_BUILD_DONE=${NONCE}\nTUGRA_BUILD_DONE=${"f".repeat(32)}\nTUGRA_BUILD_DONE\n`); // a build printing it, another nonce, none
    expect(seen).toEqual([]);
    hub.push("a", `TUGRA_BUILD_DO`);
    hub.push("a", `NE=${NONCE}\r\nTUGRA_BUILD_DONE=${NONCE}\n`);
    expect(seen).toEqual(["a"]); // once, even when repeated
    expect(hub.marks("a").buildDone).toBe(true);
    hub.begin("b"); // a stream with no nonce never says so
    hub.push("b", `TUGRA_BUILD_DONE=${NONCE}\n`);
    expect(seen).toEqual(["a"]);
  });

  it("tells its listeners which images a deploy used, signed lines only and not without end", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const hub = new DeployLogHub();
    const seen: string[] = [];
    hub.onUsedImage(() => {
      throw new Error("a listener never breaks the stream");
    });
    hub.onUsedImage((appId, used) => seen.push(`${appId} ${used.repo} ${used.isPrivate}`));
    hub.begin("a", NONCE);
    hub.push("a", `TUGRA_USED_IMAGE=${"f".repeat(32)}:private:acme/x\nTUGRA_USED_IMAGE=${NONCE}:priv`);
    hub.push("a", `ate:acme/base\nTUGRA_USED_IMAGE=${NONCE}:public:acme/open\n`);
    expect(seen).toEqual(["a acme/base true", "a acme/open false"]);
    for (let i = 0; i < 300; i += 1) hub.push("a", `TUGRA_USED_IMAGE=${NONCE}:private:acme/x${i}\n`);
    expect(seen).toHaveLength(100);
    hub.begin("b"); // a stream with no nonce never says so
    hub.push("b", `TUGRA_USED_IMAGE=${NONCE}:private:acme/base\n`);
    expect(seen).toHaveLength(100);
  });

  it("measures the stages of a deploy however long its log gets", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const clock = jest.spyOn(Date, "now");
    const hub = new DeployLogHub();
    const at = (s: number, chunk: string) => {
      clock.mockReturnValue(1_766_780_000_000 + s * 1000);
      hub.push("a", chunk);
    };
    hub.begin("a", NONCE);
    expect(hub.stages("a")).toBeNull();
    at(0, `TUGRA_STEP=source:${NONCE}\nTUGRA_STEP=bui`);
    at(3, `ld:${NONCE}:1766780003.5\n#4 [1/2] RUN npm ci\n`);
    at(4, "#4 0.1 noise\n".repeat(20000)); // far beyond the 64 KiB that are kept
    at(40, "#4 DONE 36.0s\n");
    at(41, `TUGRA_STEP=start:${NONCE}\n`);
    clock.mockReturnValue(1_766_780_050_000);
    expect(hub.stages("a")).toEqual({ v: 1, ms: { source: 3000, build: 38000, start: 9000 }, build: { steps: 1, cached: 0, installMs: 36000, exportMs: null } });
    expect(hub.stages("b")).toBeNull();
    clock.mockRestore();
  });

  describe("the end of the stream", () => {
    const N = "0123456789abcdef0123456789abcdef";
    it("keeps the last lines and the step they belong to, however the chunks are cut", () => {
      const hub = new DeployLogHub();
      hub.begin("a", N);
      hub.push("a", `TUGRA_STEP=sou`);
      hub.push("a", `rce:${N}\ncloned\nTUGRA_STEP=pull:${"f".repeat(32)}\nTUGRA_STEP=pull:${N}\nmanifest `);
      hub.push("a", "unknown");
      const t = hub.tail("a")!;
      expect(t.step).toBe("pull");
      expect(t.lines).toEqual([`TUGRA_STEP=pull:${N}`, "manifest unknown"]);
      expect(t.last).toContain("cloned");
      expect(hub.tail("b")).toBeNull();
    });

    it("is bounded, and a long line ends at a space, never inside a word", () => {
      const hub = new DeployLogHub();
      hub.begin("a", N);
      hub.push("a", "x\n".repeat(5000));
      hub.push("a", `start ${"s".repeat(3000)}\n`);
      const last = hub.tail("a")!.last;
      expect(last).toHaveLength(200);
      expect(last[last.length - 1]).toBe("start …");
      hub.push("a", `${"word ".repeat(300)}\n`.repeat(100));
      expect(hub.tail("a")!.last.join("\n").length).toBeLessThanOrEqual(16 * 1024);
    });

    it("the end of an overlong line is never read as a marker of its own", () => {
      const hub = new DeployLogHub();
      hub.begin("a", N);
      hub.push("a", "y".repeat(5000));
      hub.push("a", "TUGRA_BUILD_PEAK=5\n");
      expect(hub.marks("a").buildPeakBytes).toBeNull();
    });
  });
});
