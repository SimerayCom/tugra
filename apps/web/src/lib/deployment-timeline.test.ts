import { describe, it, expect } from "vitest";
import { buildTimeline, imageSizeOf, stageRows } from "./deployment-timeline";

describe("imageSizeOf", () => {
  const now = { imageBytes: 1040e6, imageContentBytes: 206e6, imageEngine: "29.1.3/containerd" };
  it("keeps the unpacked, the packed and the disk size apart", () => {
    expect(imageSizeOf(now)).toEqual({ unpacked: 1040e6, packed: 206e6, onDisk: 1246e6, note: null });
    expect(imageSizeOf({ imageBytes: 1040e6, imageContentBytes: null, imageEngine: "28.5.2/classic" })).toEqual({ unpacked: 1040e6, packed: null, onDisk: 1040e6, note: null });
  });
  it("says when the deployment before was measured by another Docker, or in the older way", () => {
    expect(imageSizeOf({ ...now, imageBefore: { imageBytes: 1040e6, imageEngine: now.imageEngine } })?.note).toBeNull();
    expect(imageSizeOf({ ...now, imageBefore: { imageBytes: 1040e6, imageEngine: "28.5.2/classic" } })?.note).toEqual({ key: "dockerChanged", from: "28.5.2 (classic)", to: "29.1.3 (containerd)" });
    expect(imageSizeOf({ ...now, imageBefore: { imageBytes: 206e6, imageEngine: null } })?.note).toEqual({ key: "olderMeasure" });
  });
  it("shows nothing for a size of the older way: nobody knows afterwards which one it was", () => {
    expect(imageSizeOf({ imageBytes: 206e6, imageContentBytes: null, imageEngine: null })).toBeNull();
    expect(imageSizeOf({})).toBeNull();
  });
});

describe("stageRows", () => {
  it("keeps the order the stages run in, with each one's share of the longest", () => {
    expect(stageRows({ v: 1, ms: { soak: 30000, build: 60000, source: 100 }, build: null })).toEqual([
      { stage: "source", ms: 100, percent: 1 },
      { stage: "build", ms: 60000, percent: 100 },
      { stage: "soak", ms: 30000, percent: 50 },
    ]);
    expect(stageRows({ v: 1, ms: { pull: 0 }, build: null })).toEqual([{ stage: "pull", ms: 0, percent: 1 }]);
    expect(stageRows(null)).toEqual([]);
  });
});

describe("buildTimeline", () => {
  const base = { status: "SUCCESS" as const, createdAt: "2026-11-14T10:00:00.000Z", startedAt: "2026-11-14T10:00:02.000Z", durationMs: 8000, finishedAt: "2026-11-14T10:00:10.000Z" };

  it("a finished deploy: three done steps, queue wait and run time", () => {
    const t = buildTimeline(base);
    expect(t.steps.map((s) => [s.key, s.state])).toEqual([["queued", "done"], ["started", "done"], ["finished", "done"]]);
    expect(t.steps[2].at).toBe(base.finishedAt);
    expect(t.queueWaitMs).toBe(2000);
    expect(t.runMs).toBe(8000);
  });

  it("queued: start is the active step, nothing finished, no durations yet", () => {
    const t = buildTimeline({ ...base, status: "QUEUED", startedAt: null, durationMs: null, finishedAt: null });
    expect(t.steps.map((s) => s.state)).toEqual(["done", "active", "pending"]);
    expect(t.queueWaitMs).toBeNull();
    expect(t.runMs).toBeNull();
  });

  it("running: started done, finish active, run time unknown", () => {
    const t = buildTimeline({ ...base, status: "RUNNING", durationMs: null, finishedAt: null });
    expect(t.steps.map((s) => s.state)).toEqual(["done", "done", "active"]);
    expect(t.runMs).toBeNull();
    expect(t.queueWaitMs).toBe(2000);
  });

  it("cancelled while queued / legacy without startedAt: the start step is skipped (unknown), never faked", () => {
    const t = buildTimeline({ ...base, status: "CANCELLED", startedAt: null, durationMs: null, finishedAt: null });
    expect(t.steps.map((s) => s.state)).toEqual(["done", "skipped", "skipped"]); // no finish time either → unknown, not "done"
    expect(t.steps[1].at).toBeNull();
    const legacy = buildTimeline({ ...base, startedAt: null, finishedAt: null });
    expect(legacy.steps[1].state).toBe("skipped");
    expect(legacy.steps[2].state).toBe("skipped");
    const reaped = buildTimeline({ ...base, status: "FAILED", durationMs: null, finishedAt: null }); // hub-restart reap writes no duration
    expect(reaped.steps[2].state).toBe("skipped");
    expect(legacy.queueWaitMs).toBeNull();
    expect(legacy.runMs).toBe(8000);
  });

  it("never reports a negative queue wait on clock skew", () => {
    expect(buildTimeline({ ...base, startedAt: "2026-11-14T09:59:59.000Z" }).queueWaitMs).toBe(0);
  });

  it("splits the total into the queue wait and the run (a deploy that waited 8:42 and ran 5:12 took 13:54)", () => {
    const t = buildTimeline({ status: "SUCCESS", createdAt: "2026-12-11T08:48:35.000Z", startedAt: "2026-12-11T08:57:17.000Z", durationMs: 312_000 });
    expect(t.queueWaitMs).toBe(522_000);
    expect(t.runMs).toBe(312_000);
    expect(t.totalMs).toBe(834_000);
  });

  it("has no total while the run is not over", () => {
    expect(buildTimeline({ ...base, status: "RUNNING", durationMs: null, finishedAt: null }).totalMs).toBeNull();
  });

  it("splits the run into the image build and the rest, with the build's end as a step", () => {
    const t = buildTimeline({ ...base, buildFinishedAt: "2026-11-14T10:00:07.000Z" });
    expect(t.steps.map((s) => s.key)).toEqual(["queued", "started", "built", "finished"]);
    expect([t.buildMs, t.rolloutMs, t.runMs]).toEqual([5000, 3000, 8000]);
    const live = buildTimeline({ ...base, status: "RUNNING", durationMs: null, finishedAt: null, buildFinishedAt: "2026-11-14T10:00:07.000Z" });
    expect(live.steps.map((s) => s.state)).toEqual(["done", "done", "done", "active"]);
    expect([live.buildMs, live.rolloutMs]).toEqual([5000, null]);
  });

  it("no build time when nothing was built, or when it is not from this run", () => {
    for (const buildFinishedAt of [undefined, null, "2026-11-14T09:59:00.000Z", "2026-11-14T10:05:00.000Z"]) {
      const t = buildTimeline({ ...base, buildFinishedAt });
      expect(t.steps).toHaveLength(3);
      expect([t.buildMs, t.rolloutMs]).toEqual([null, null]);
    }
    expect(buildTimeline({ ...base, startedAt: null, buildFinishedAt: "2026-11-14T10:00:07.000Z" }).buildMs).toBeNull();
  });
});
