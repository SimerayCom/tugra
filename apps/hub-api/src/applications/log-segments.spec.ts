import { deploymentAt, logSegments, type SegmentRow } from "./log-segments";

const NOW = new Date("2026-12-10T12:00:00Z");
const at = (hm: string) => new Date(`2026-12-10T${hm}:00Z`);
const row = (id: string, over: Partial<SegmentRow>): SegmentRow => ({ id, status: "SUCCESS", kind: "DEPLOY", createdAt: at("08:00"), startedAt: null, buildFinishedAt: null, liveAt: null, durationMs: null, failureReason: null, ...over });
const MIN = 60_000;
/** The deployment lines at these times belong to. */
const who = (rows: SegmentRow[], builds: boolean, times: string[]) => {
  const s = logSegments(rows, builds, NOW);
  return times.map((t) => deploymentAt(s, `2026-12-10T${t}:00.123456789Z`));
};

const first = row("first", { startedAt: at("08:00"), buildFinishedAt: at("08:05"), liveAt: at("08:06"), durationMs: 6 * MIN });

describe("which deployment a line belongs to", () => {
  it("the serving version's until the next one starts, not when the next one begins to build", () => {
    const second = row("second", { createdAt: at("09:00"), startedAt: at("09:00"), buildFinishedAt: at("09:10"), liveAt: at("09:12"), durationMs: 12 * MIN });
    expect(who([second, first], true, ["08:04", "08:05", "09:05", "09:10", "11:59"])).toEqual([null, "first", "first", "second", "second"]);
  });

  it("a try that failed after its start has its own lines, and the version before it has them again after", () => {
    const bad = row("bad", { status: "FAILED", createdAt: at("09:00"), startedAt: at("09:00"), buildFinishedAt: at("09:10"), durationMs: 15 * MIN, failureReason: "app_exited" });
    expect(who([bad, first], true, ["09:09", "09:12", "09:16"])).toEqual(["first", "bad", "first"]);
    expect(logSegments([bad, first], true, NOW).map((s) => s.deploymentId)).toEqual(["first", "bad", "first"]);
  });

  it("a build that failed never had a container: no line is its", () => {
    const git = row("bad", { status: "FAILED", createdAt: at("09:00"), startedAt: at("09:00"), durationMs: 5 * MIN, failureReason: null });
    expect(who([git, first], true, ["09:02"])).toEqual(["first"]);
    const pull = { ...git, failureReason: "registry_login" };
    expect(who([pull, first], false, ["09:02"])).toEqual(["first"]);
    // without a build step the same row may well have started its container
    expect(who([git, first], false, ["09:02"])).toEqual(["bad"]);
  });

  it("the first deployment that failed keeps the lines after it: nothing else can be running", () => {
    const bad = row("bad", { status: "FAILED", startedAt: at("08:00"), durationMs: 5 * MIN, failureReason: "health_check" });
    expect(who([bad], false, ["08:02", "10:00"])).toEqual(["bad", "bad"]);
  });

  it("a running deployment has the lines from its switch on, a waiting one none", () => {
    const running = row("running", { status: "RUNNING", createdAt: at("11:00"), startedAt: at("11:00"), buildFinishedAt: at("11:50") });
    const queued = row("queued", { status: "QUEUED", createdAt: at("11:55") });
    expect(who([queued, running, first], true, ["11:30", "11:58"])).toEqual(["first", "running"]);
  });

  it("a version that went live beats an older try that is still open", () => {
    const stuck = row("stuck", { status: "RUNNING", createdAt: at("09:00"), startedAt: at("09:00") });
    const live = row("live", { createdAt: at("10:00"), startedAt: at("10:00"), liveAt: at("10:01"), durationMs: MIN });
    expect(who([live, stuck, first], false, ["09:30", "10:30"])).toEqual(["stuck", "live"]);
  });

  it("no deployments, no owner", () => {
    expect(logSegments([], true, NOW)).toEqual([]);
    expect(deploymentAt([], "2026-12-10T10:00:00Z")).toBeNull();
  });
});
