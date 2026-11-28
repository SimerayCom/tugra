import type { CampaignRunPlan } from "@tugra/shared";
import { decideAdvance, reachedSafePoint, runOfPlan, standingRuns, type AdvanceRun } from "./campaign-advance";
import { swapInFlight } from "../migration-runs/core/swap-turn";

const plan = (...waves: Array<[string, CampaignRunPlan["kind"], number]>): CampaignRunPlan[] =>
  waves.map(([target, kind, wave]) => ({ sourceServerRef: `ref-${target}`, kind, targetServerId: target, topology: kind === "in-place" ? "swap-proxy" : "two-box", wave }));

let n = 0;
const run = (target: string, o: Partial<Omit<AdvanceRun, "steps">> & { steps?: Array<[string, string, boolean?]> } = {}): AdvanceRun => {
  const { steps, ...rest } = o;
  n += 1;
  return { id: `r-${target}-${n}`, status: "QUEUED", targetServerId: target, inPlace: true, dryRun: false, createdAt: new Date(2026, 10, 28, 8, 0, n), steps: (steps ?? []).map(([key, status, approved]) => ({ key, status, ...(approved ? { approved } : {}) })), ...rest };
};
const VERIFY_WAITING: Array<[string, string]> = [["DEPLOY_DARK", "PASSED"], ["VERIFY", "WAITING_APPROVAL"]];

describe("decideAdvance (Start all)", () => {
  const p3 = plan(["s1", "in-place", 0], ["s2", "in-place", 1], ["s3", "in-place", 2]);

  it("starts only the first wave while nothing has run", () => {
    const rs = [run("s1"), run("s2"), run("s3")];
    const d = decideAdvance(p3, rs);
    expect(d.start).toEqual([rs[0].id]);
    expect(d.hold).toBeNull();
    expect(d.finished).toBe(false);
  });

  it("starts the next wave once the earlier in-place run waits for the owner's approval (the pre-swap steps overlap)", () => {
    const rs = [run("s1", { status: "WAITING", steps: VERIFY_WAITING }), run("s2"), run("s3")];
    expect(decideAdvance(p3, rs).start).toEqual([rs[1].id]);
  });

  it("does not start the next wave while the earlier run is still testing", () => {
    const rs = [run("s1", { status: "RUNNING", steps: [["DEPLOY_DARK", "RUNNING"], ["VERIFY", "PENDING"]] }), run("s2"), run("s3")];
    expect(decideAdvance(p3, rs).start).toEqual([]);
  });

  it("keeps going through every wave once each earlier one is safe, never two ahead of a wave that is not", () => {
    const rs = [run("s1", { status: "WAITING", steps: VERIFY_WAITING }), run("s2"), run("s3")];
    // s2 is queued and s3 waits behind it: s2 has not reached its safe point yet
    expect(decideAdvance(p3, rs).start).toEqual([rs[1].id]);
    const later = [rs[0], { ...rs[1], status: "WAITING", steps: [{ key: "VERIFY", status: "WAITING_APPROVAL" }] }, rs[2]] as AdvanceRun[];
    // two servers wait for the owner's approval: the third is not tested yet (at most one ahead of the swap)
    expect(decideAdvance(p3, later).start).toEqual([]);
    const s1Approved = { ...rs[0], steps: [{ key: "DEPLOY_DARK", status: "PASSED" }, { key: "VERIFY", status: "PASSED" }, { key: "CUTOVER", status: "RUNNING" }] };
    expect(decideAdvance(p3, [s1Approved, later[1], rs[2]] as AdvanceRun[]).start).toEqual([rs[2].id]);
  });

  it("a copy (another server) wave must complete before the next one starts", () => {
    const pl = plan(["new1", "other-server", 0], ["s1", "in-place", 1]);
    const copy = run("new1", { inPlace: false, status: "WAITING", steps: VERIFY_WAITING });
    const inp = run("s1");
    expect(decideAdvance(pl, [copy, inp]).start).toEqual([]);
    expect(decideAdvance(pl, [{ ...copy, status: "COMPLETED" }, inp]).start).toEqual([inp.id]);
  });

  it("holds every later wave when a run failed, paused or ended, and says which", () => {
    const failed = decideAdvance(p3, [run("s1", { status: "FAILED" }), run("s2"), run("s3")]);
    expect(failed.start).toEqual([]);
    expect(failed.hold).toMatchObject({ code: "run-failed" });
    expect(decideAdvance(p3, [run("s1", { status: "PAUSED" }), run("s2"), run("s3")]).hold?.code).toBe("run-paused");
    expect(decideAdvance(p3, [run("s1", { status: "ABORTED" }), run("s2"), run("s3")]).hold?.code).toBe("run-ended");
  });

  it("a finished dry run is not started here: the owner promotes it", () => {
    const d = decideAdvance(p3, [run("s1", { status: "DRY_RUN_DONE", dryRun: true }), run("s2"), run("s3")]);
    expect(d.start).toEqual([]);
    expect(d.hold?.code).toBe("dry-run-pending");
  });

  it("waits while a planned run is not created yet, but still starts the waves before it", () => {
    const rs = [run("s1"), run("s2")];
    const d = decideAdvance(p3, rs);
    expect(d.start).toEqual([rs[0].id]);
    expect(d.hold).toEqual({ code: "runs-pending", runId: null });
  });

  it("the run of a plan item is the newest of its kind and target (a promoted dry run is replaced)", () => {
    const old = run("s1", { status: "DRY_RUN_DONE", dryRun: true });
    const real = run("s1", { status: "QUEUED" });
    expect(runOfPlan(p3[0], [old, real])?.id).toBe(real.id);
    expect(decideAdvance(plan(["s1", "in-place", 0]), [old, real]).start).toEqual([real.id]);
  });

  it("is finished once every planned run completed", () => {
    const rs = [run("s1", { status: "COMPLETED" }), run("s2", { status: "COMPLETED" }), run("s3", { status: "COMPLETED" })];
    expect(decideAdvance(p3, rs)).toEqual({ start: [], hold: null, finished: true });
  });

  it("starts the runs of one wave together", () => {
    const pl = plan(["s1", "in-place", 0], ["s2", "in-place", 0]);
    const rs = [run("s1"), run("s2")];
    expect(decideAdvance(pl, rs).start).toEqual([rs[0].id, rs[1].id]);
  });
});

describe("safe point and swap turn", () => {
  it("a run past its approval or already switching is safe; a queued, testing or copy run is not", () => {
    expect(reachedSafePoint(run("a", { status: "WAITING", steps: VERIFY_WAITING }))).toBe(true);
    expect(reachedSafePoint(run("a", { status: "RUNNING", steps: [["VERIFY", "PASSED"], ["CUTOVER", "RUNNING"]] }))).toBe(true);
    expect(reachedSafePoint(run("a", { status: "RUNNING", steps: [["VERIFY", "RUNNING"]] }))).toBe(false);
    expect(reachedSafePoint(run("a"))).toBe(false);
    expect(reachedSafePoint(run("a", { inPlace: false, status: "WAITING", steps: VERIFY_WAITING }))).toBe(false);
  });

  it("swapInFlight: approved or switching counts, waiting for the approval or done does not", () => {
    const base = { inPlace: true };
    expect(swapInFlight({ ...base, status: "WAITING", steps: [{ key: "VERIFY", status: "WAITING_APPROVAL" }] })).toBe(false);
    expect(swapInFlight({ ...base, status: "WAITING", steps: [{ key: "VERIFY", status: "WAITING_APPROVAL", approved: true }] })).toBe(true);
    expect(swapInFlight({ ...base, status: "RUNNING", steps: [{ key: "VERIFY", status: "PASSED" }, { key: "CUTOVER", status: "RUNNING" }] })).toBe(true);
    expect(swapInFlight({ ...base, status: "WAITING", steps: [{ key: "VERIFY", status: "PASSED" }, { key: "CUTOVER", status: "WAITING_TIMER" }] })).toBe(true);
    expect(swapInFlight({ ...base, status: "RUNNING", steps: [{ key: "VERIFY", status: "PASSED" }, { key: "CUTOVER", status: "PASSED" }, { key: "OBSERVE", status: "WAITING_TIMER" }] })).toBe(false);
    expect(swapInFlight({ ...base, status: "FAILED", steps: [{ key: "VERIFY", status: "PASSED" }, { key: "CUTOVER", status: "FAILED" }] })).toBe(true);
    expect(swapInFlight({ ...base, status: "ABORTED", steps: [{ key: "VERIFY", status: "PASSED" }, { key: "CUTOVER", status: "FAILED" }] })).toBe(false);
    expect(swapInFlight({ inPlace: false, status: "RUNNING", steps: [{ key: "CUTOVER", status: "RUNNING" }] })).toBe(false);
  });
});

describe("decideAdvance: a 27-server campaign the owner presses through", () => {
  const p4 = plan(["s1", "in-place", 0], ["s2", "in-place", 1], ["s3", "in-place", 2], ["s4", "in-place", 3]);

  it("tests at most one server ahead of the swap: with two servers waiting for the owner's approval, the next one is not started", () => {
    const rs = [run("s1", { status: "WAITING", steps: VERIFY_WAITING }), run("s2", { status: "WAITING", steps: VERIFY_WAITING }), run("s3"), run("s4")];
    expect(decideAdvance(p4, rs).start).toEqual([]);
    // the owner approved s1 (it switches now): s3's dark test starts, still one ahead of the swap
    const approved = [{ ...rs[0], steps: [{ key: "DEPLOY_DARK", status: "PASSED" }, { key: "VERIFY", status: "WAITING_APPROVAL", approved: true }] }, rs[1], rs[2], rs[3]];
    expect(decideAdvance(p4, approved).start).toEqual([rs[2].id]);
  });

  it("a server the owner left on Coolify no longer holds the campaign; a run made again for a server stands for it", () => {
    const ended = run("s1", { status: "ABORTED" });
    const rs = [ended, run("s2"), run("s3"), run("s4")];
    expect(decideAdvance(p4, rs).hold).toMatchObject({ code: "run-ended", runId: ended.id });
    const left = p4.map((p, i) => (i === 0 ? { ...p, skipped: true as const } : p));
    expect(decideAdvance(left, rs)).toMatchObject({ start: [rs[1].id], hold: null });
    const again = run("s1");
    expect(decideAdvance(p4, [...rs, again]).start).toEqual([again.id]);
    expect(standingRuns(p4, [...rs, again]).map((r) => r.id)).toEqual([again.id, rs[1].id, rs[2].id, rs[3].id]);
    expect(standingRuns(left, rs)).toHaveLength(3);
  });

  it("a campaign whose last servers were left on Coolify is finished once the others completed", () => {
    const rs = [run("s1", { status: "COMPLETED" }), run("s2", { status: "ABORTED" }), run("s3", { status: "COMPLETED" }), run("s4", { status: "COMPLETED" })];
    expect(decideAdvance(p4, rs).finished).toBe(false);
    expect(decideAdvance(p4.map((p, i) => (i === 1 ? { ...p, skipped: true as const } : p)), rs).finished).toBe(true);
  });
});
