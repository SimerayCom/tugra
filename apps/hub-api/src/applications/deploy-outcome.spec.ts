import { DEPLOY_LOG_MAX, KEPT_UNHEALTHY_NOTE, appendHookOutput, decideDeployOutcome, isDispatchPlan, isSwarmDispatch, withKeptUnhealthyNote, withStreamEnd } from "./deploy-outcome";

describe("decideDeployOutcome — the one exit-code contract (live path + adoption)", () => {
  const base = { rolling: false, recreate: false, isCompose: false, hadPrev: false };
  it("0 = ok", () => {
    expect(decideDeployOutcome(0, base)).toEqual({ ok: true, rolledBack: false, keptUnhealthy: false });
    expect(decideDeployOutcome(0, { ...base, isCompose: true })).toEqual({ ok: true, rolledBack: false, keptUnhealthy: false });
  });
  it("3 = pre-cutover auto-rollback ONLY for rolling/recreate WITH a previous image; otherwise a hard failure", () => {
    expect(decideDeployOutcome(3, { ...base, recreate: true, hadPrev: true })).toEqual({ ok: false, rolledBack: true, keptUnhealthy: false });
    expect(decideDeployOutcome(3, { ...base, rolling: true, hadPrev: true })).toEqual({ ok: false, rolledBack: true, keptUnhealthy: false });
    expect(decideDeployOutcome(3, { ...base, recreate: true, hadPrev: false })).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false }); // first deploy
    expect(decideDeployOutcome(3, { ...base, rolling: true, hadPrev: false })).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false });
    expect(decideDeployOutcome(3, base)).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false }); // hard cutover that happens to exit 3
    expect(decideDeployOutcome(3, { ...base, rolling: true, hadPrev: true, isCompose: true })).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false }); // compose never
  });
  it("4 = post-cutover revert, rolling only (the script already restarted __prev)", () => {
    expect(decideDeployOutcome(4, { ...base, rolling: true })).toEqual({ ok: false, rolledBack: true, keptUnhealthy: false });
    expect(decideDeployOutcome(4, { ...base, recreate: true, hadPrev: true })).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false });
    expect(decideDeployOutcome(4, base)).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false });
  });
  it("anything else = hard failure", () => {
    for (const code of [1, 2, 5, 127, 137, -1]) expect(decideDeployOutcome(code, { ...base, rolling: true, hadPrev: true })).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false });
  });
  it("isDispatchPlan accepts only the v1 shape", () => {
    expect(isDispatchPlan({ v: 1, rolling: true, recreate: false, isCompose: false, hadPrev: true, isGitCompose: false, gitSourced: true, runTag: "t", registryRef: null, wasRunning: true })).toBe(true);
    expect(isDispatchPlan(null)).toBe(false);
    expect(isDispatchPlan({ v: 2, rolling: true })).toBe(false);
    expect(isDispatchPlan("x")).toBe(false);
  });
});

describe("swarm deploys (plan.swarm) — the live swarm contract, shared with adoption", () => {
  const swarm = { rolling: false, recreate: false, isCompose: false, hadPrev: false, swarm: true };
  it("0 converged; 3 = Swarm's native auto-rollback (no hadPrev/rolling/recreate needed — the previous spec is serving); anything else failed", () => {
    expect(decideDeployOutcome(0, swarm)).toEqual({ ok: true, rolledBack: false, keptUnhealthy: false });
    expect(decideDeployOutcome(3, swarm)).toEqual({ ok: false, rolledBack: true, keptUnhealthy: false });
    for (const code of [1, 2, 4, 137, -1]) expect(decideDeployOutcome(code, swarm)).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false });
  });
  it("a non-swarm plan with the same flags keeps the classic meaning (exit 3 is a hard failure without a previous image)", () => {
    expect(decideDeployOutcome(3, { ...swarm, swarm: false })).toEqual({ ok: false, rolledBack: false, keptUnhealthy: false });
  });
  it("isSwarmDispatch is true only for a valid plan flagged swarm", () => {
    const plan = { v: 1, rolling: false, recreate: false, isCompose: false, hadPrev: false };
    expect(isSwarmDispatch({ dispatchPlan: { ...plan, swarm: true } })).toBe(true);
    expect(isSwarmDispatch({ dispatchPlan: plan })).toBe(false);
    expect(isSwarmDispatch({ dispatchPlan: null })).toBe(false);
    expect(isSwarmDispatch({ dispatchPlan: { swarm: true } })).toBe(false); // not a valid plan
    expect(isSwarmDispatch({})).toBe(false);
  });
});

describe("appendHookOutput (P24): the post-deploy hook's verdict survives a full deploy log", () => {
  const hook = "TUGRA_POSTDEPLOY: running\nmigration error\nTUGRA_POSTDEPLOY: failed (ignored)";
  it("a short log and hook are simply joined", () => {
    expect(appendHookOutput("built ok", hook)).toBe(`built ok\n${hook}`);
  });
  it("with the deploy output already at the cap, the deploy output is cut (with a note) and the hook's result is kept", () => {
    const out = appendHookOutput("x".repeat(DEPLOY_LOG_MAX), hook);
    expect(out.length).toBeLessThanOrEqual(DEPLOY_LOG_MAX);
    expect(out.endsWith("TUGRA_POSTDEPLOY: failed (ignored)")).toBe(true);
    expect(out).toContain("deploy output truncated");
  });
  it("a huge hook output keeps its tail (where the verdict is)", () => {
    const big = "y".repeat(100_000) + "\nTUGRA_POSTDEPLOY: ok";
    const out = appendHookOutput("x".repeat(60_000), big);
    expect(out.length).toBeLessThanOrEqual(DEPLOY_LOG_MAX);
    expect(out.endsWith("TUGRA_POSTDEPLOY: ok")).toBe(true);
  });
});

describe("soak_failed_no_prev (R25/P27): kept running, but not a success", () => {
  const rolling = { rolling: true, recreate: false, isCompose: false, hadPrev: false };
  it("exit 0 with the marker is a failure that kept the new version running; without it exit 0 is a success", () => {
    expect(decideDeployOutcome(0, rolling, "soak_failed_no_prev")).toEqual({ ok: false, rolledBack: false, keptUnhealthy: true });
    expect(decideDeployOutcome(0, rolling, "healthy")).toEqual({ ok: true, rolledBack: false, keptUnhealthy: false });
    expect(decideDeployOutcome(0, rolling)).toEqual({ ok: true, rolledBack: false, keptUnhealthy: false });
  });
  it("only the rolling classic script means it (compose / recreate / swarm keep their own contracts)", () => {
    expect(decideDeployOutcome(0, { ...rolling, rolling: false, recreate: true }, "soak_failed_no_prev").ok).toBe(true);
    expect(decideDeployOutcome(0, { ...rolling, isCompose: true }, "soak_failed_no_prev").ok).toBe(true);
    expect(decideDeployOutcome(0, { ...rolling, swarm: true }, "soak_failed_no_prev").ok).toBe(true);
  });
  it("the record says why, within the log cap", () => {
    expect(withKeptUnhealthyNote("log", true).endsWith(KEPT_UNHEALTHY_NOTE)).toBe(true);
    expect(withKeptUnhealthyNote("x".repeat(DEPLOY_LOG_MAX), true).length).toBeLessThanOrEqual(DEPLOY_LOG_MAX);
    expect(withKeptUnhealthyNote("log", false)).toBe("log");
  });
});

describe("withStreamEnd (the log of a failed deploy)", () => {
  it("an output that fits is stored as it is", () => {
    expect(withStreamEnd("a\nb\n", ["z"])).toBe("a\nb\n");
  });
  it("an output the agent cut gets the end the live stream saw, whole lines only, within the limit", () => {
    const head = "head line\n".repeat(20);
    const out = withStreamEnd(`${head}half a li\n…(truncated)`, ["#9 last step", "ERROR: failed to solve: x"], 120);
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out.endsWith("head line\n…(truncated)\n#9 last step\nERROR: failed to solve: x")).toBe(true);
    expect(out).not.toContain("half a li");
  });
  it("without a live stream the cut output stays as it was", () => {
    const cut = "a\n…(truncated)";
    expect(withStreamEnd(cut, null)).toBe(cut);
  });
  it("a whole output that is too long keeps its own end", () => {
    const out = withStreamEnd(`${"noise\n".repeat(200)}the error`, null, 300);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out.endsWith("the error")).toBe(true);
    expect(out.startsWith("noise\n")).toBe(true);
  });
});
