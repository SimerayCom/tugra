import { HttpException } from "@nestjs/common";
import { StepFailure } from "../../core/run-contract";
import type { RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { makeCtx, makeRun } from "../data/testing/fakes";
import { checkKey } from "../data/data-logic";
import { PostPonrRelease } from "../import/baseline/post-ponr";
import { InPlaceCutover, type InPlaceCutoverObs } from "./inplace-cutover";

const base: RunTakeoverState = {
  id: "tk1",
  status: "TESTING",
  failureCode: null,
  items: [{ itemRef: "app:s:web", name: "web", buildMode: "reuse-image", domains: [{ host: "web.example.com", tempCheck: "ok", finalCheck: "pending", cert: "pending" }] }],
  gate: { ok: true },
  pending: 0,
  certWorkLeft: true,
  verified: false,
  proxy: {} as never,
  bindBefore: "public",
};
const st = (over: Partial<RunTakeoverState>): RunTakeoverState => ({ ...base, ...over });
const swapped = st({ status: "SWAPPED", items: [{ ...base.items[0], domains: [{ host: "web.example.com", tempCheck: "ok", finalCheck: "ok", cert: "fallback" }] }] });

function build() {
  const port = {
    runPrepare: jest.fn(async (..._a: unknown[]) => base),
    runSwap: jest.fn(async (..._a: unknown[]) => swapped),
    runVerify: jest.fn(async (..._a: unknown[]) => swapped),
    runGiveBack: jest.fn(async (..._a: unknown[]) => st({ status: "GIVEN_BACK" })),
  };
  const world = { createSwap: jest.fn(async () => ({ state: "PLANNED" })), setSwapState: jest.fn(async () => undefined), hubPublicUrl: () => "https://hub.example.test" };
  const h = new InPlaceCutover(port as never, world as never);
  const run = { ...makeRun({ topology: "swap-proxy", mode: "takeover" }), inPlace: true };
  const approved = { VERIFY: { status: "PASSED" as const, approval: { byUserId: "u1", at: "2026-11-28T10:00:00.000Z", boundHash: "x", acks: [], confirmedName: "edge", acceptDataRisk: false, expiresAt: null } } };
  return { h, port, world, run, approved };
}
const obsOf = (s: RunTakeoverState): InPlaceCutoverObs => ({ opId: "op1", servers: [], swap: null, inPlace: s });
const httpError = (status: number, code: string) => new HttpException({ statusCode: status, message: code, code }, status);

describe("CUTOVER of an in-place run: an agent that is offline for a moment", () => {
  it("is a wait while the takeover is healthy (the swap was made and its own timer keeps working), not a failure for good", async () => {
    const t = build();
    t.port.runVerify.mockRejectedValueOnce(httpError(422, "takeover_server_offline"));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-19T10:00:00.000Z" } } }, now: new Date("2026-11-19T10:05:00.000Z") });
    await expect(t.h.act(ctx, obsOf(swapped))).resolves.toMatchObject({ outcome: "continue" });
  });
  it("after the certificate deadline it fails, and the failure can be retried", async () => {
    const t = build();
    t.port.runVerify.mockRejectedValueOnce(httpError(422, "takeover_server_offline"));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-19T10:00:00.000Z" } } }, now: new Date("2026-11-19T11:00:00.000Z") });
    await expect(t.h.act(ctx, obsOf(swapped))).rejects.toMatchObject({ retryable: true });
  });
  it("an offline agent at the swap refuses it with a retryable failure (nothing was taken)", async () => {
    const t = build();
    t.port.runSwap.mockRejectedValueOnce(httpError(422, "takeover_server_offline"));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(ctx, obsOf(base))).rejects.toMatchObject({ retryable: true });
  });
});

describe("CUTOVER of an in-place run: a swap that was put back by itself", () => {
  const putBack = st({ status: "FAILED", failureCode: "swap_start_failed" });
  it("fails with a failure the owner can retry, and one whose put-back failed is not retryable", async () => {
    const t = build();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toBeInstanceOf(StepFailure);
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toMatchObject({ retryable: true });
    await expect(t.h.act(ctx, obsOf(st({ status: "FAILED", failureCode: "give_back_failed" })))).rejects.toMatchObject({ retryable: false });
  });
  it("a retry plans and tests the takeover again, then takes the ports with the approval still standing", async () => {
    const t = build();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    const r = await t.h.act(ctx, obsOf(putBack));
    expect(t.port.runPrepare).toHaveBeenCalledTimes(1);
    expect(t.port.runSwap).toHaveBeenCalledTimes(1);
    expect(t.port.runPrepare.mock.invocationCallOrder[0]).toBeLessThan(t.port.runSwap.mock.invocationCallOrder[0]);
    expect(r.outcome).toBe("continue");
  });
  it("the fresh test must pass first: a domain that fails it stops the retry before any port is taken", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(st({ gate: { ok: false, code: "test_failed", host: "web.example.com" } }));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toMatchObject({ retryable: true });
    expect(t.port.runSwap).not.toHaveBeenCalled();
  });
  it("without the owner's VERIFY approval nothing is re-tested or swapped", async () => {
    const t = build();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: { VERIFY: { status: "PASSED", approval: null } }, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toBeInstanceOf(StepFailure);
    expect(t.port.runPrepare).not.toHaveBeenCalled();
    expect(t.port.runSwap).not.toHaveBeenCalled();
  });
});

describe("CUTOVER of an in-place run: a retry after the certificates were not issued", () => {
  it("asks for new attempts only when the owner retried the step, never on a plain poll", async () => {
    const t = build();
    const poll = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "tick" });
    await t.h.act(poll.ctx, obsOf(swapped));
    expect(t.port.runVerify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { retry: false });
    const retry = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    await t.h.act(retry.ctx, obsOf(swapped));
    expect(t.port.runVerify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { retry: true });
  });
});

describe("CUTOVER of an in-place run: a retry plans a new takeover that the owner never reviewed", () => {
  const putBack = st({ status: "FAILED", failureCode: "swap_start_failed" });
  const leftOut = { itemRef: "app:s:blog", name: "blog", buildMode: "reuse-image" as const, skipped: true, issues: ["adopt_failed" as never], domains: [{ host: "blog.example.com", tempCheck: "pending" as const, finalCheck: "pending" as const, cert: "pending" as const }] };
  const withLeftOut = st({ items: [...base.items, leftOut as never] });
  const ack = (...acks: string[]) => ({ VERIFY: { status: "PASSED" as const, approval: { ...build().approved.VERIFY.approval, acks } } });

  it("an app left out by a transient failure of the new plan (a domain that would lose its address) is refused, the new plan is given back and the ports stay with Coolify", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(withLeftOut);
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toMatchObject({ code: "cutover.inplace-plan-changed", params: { apps: "blog", hosts: "-" }, retryable: true });
    expect(t.port.runSwap).not.toHaveBeenCalled();
    expect(t.port.runGiveBack).toHaveBeenCalledTimes(1);
  });
  it("the same app is fine when the owner accepted it by name in VERIFY", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(withLeftOut);
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: ack(checkKey("inplace-app", "app:s:blog")), trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(putBack))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.port.runSwap).toHaveBeenCalledTimes(1);
  });
  it("a different set of domains than the reviewed takeover served is refused as well", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(st({ items: [{ ...base.items[0], domains: [{ host: "other.example.com", tempCheck: "ok", finalCheck: "pending", cert: "pending" }] }] }));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toMatchObject({ code: "cutover.inplace-plan-changed", params: { apps: "-", hosts: "other.example.com, web.example.com" } });
    expect(t.port.runSwap).not.toHaveBeenCalled();
  });
  it("a refusal that cannot give the new plan back says so and is not retryable", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(withLeftOut);
    t.port.runGiveBack.mockResolvedValueOnce(st({ status: "FAILED", failureCode: "give_back_failed" }));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(putBack))).rejects.toMatchObject({ code: "cutover.inplace-give-back-failed", retryable: false });
  });
  it("after a refusal the next retry plans again and compares with the reviewed hosts, not with the refused plan", async () => {
    const t = build();
    const given = st({ status: "GIVEN_BACK", items: withLeftOut.items });
    const steps = { ...t.approved, CUTOVER: { compensation: { inPlaceDriftRefused: true, inPlaceReviewedHosts: ["web.example.com"] } } };
    // the app's adoption works this time: the plan is the reviewed one again
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(given))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.port.runPrepare).toHaveBeenCalledTimes(1);
    expect(t.port.runSwap).toHaveBeenCalledTimes(1);
    // and still failing: refused again
    const t2 = build();
    t2.port.runPrepare.mockResolvedValueOnce(withLeftOut);
    const again = makeCtx({ key: "CUTOVER", run: t2.run, steps, trigger: "retry" });
    await expect(t2.h.act(again.ctx, obsOf(given))).rejects.toMatchObject({ code: "cutover.inplace-plan-changed" });
    expect(t2.port.runSwap).not.toHaveBeenCalled();
  });
  it("without a retry a given-back takeover stays given back (no new plan is made)", async () => {
    const t = build();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceDriftRefused: true } } }, trigger: "tick" });
    await expect(t.h.act(ctx, obsOf(st({ status: "GIVEN_BACK" })))).rejects.toMatchObject({ code: "cutover.inplace-reversed" });
    expect(t.port.runPrepare).not.toHaveBeenCalled();
  });
});

describe("CUTOVER of an in-place run: waiting for the agent and retrying the certificates", () => {
  it("an offline agent is said once, as an event, while the step waits", async () => {
    const t = build();
    t.port.runVerify.mockRejectedValue(httpError(422, "takeover_server_offline"));
    const { ctx, events } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-19T10:00:00.000Z" } } }, now: new Date("2026-11-19T10:05:00.000Z") });
    await t.h.act(ctx, obsOf(swapped));
    expect(events.filter((e) => e.code === "cutover.inplace-agent-offline")).toHaveLength(1);
    // the next poll (the flag is stored with the step) does not repeat it
    const next = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-19T10:00:00.000Z", inPlaceOfflineNoted: true } } }, now: new Date("2026-11-19T10:06:00.000Z") });
    await t.h.act(next.ctx, obsOf(swapped));
    expect(next.events.filter((e) => e.code === "cutover.inplace-agent-offline")).toHaveLength(0);
  });
  it("a retry of a swap older than the certificate deadline gets its own time: it is not failed for age before the new attempts are looked at", async () => {
    const t = build();
    const pending = st({ ...swapped, certWorkLeft: true });
    t.port.runVerify.mockResolvedValue(pending);
    const old = { CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-19T10:00:00.000Z" } } };
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, ...old }, now: new Date("2026-11-19T12:00:00.000Z"), trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(swapped))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.port.runVerify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { retry: true });
  });
  it("a retry that met a busy takeover is not lost: the next plain poll still asks for the new attempts", async () => {
    const t = build();
    t.port.runVerify.mockRejectedValueOnce(httpError(409, "takeover_busy"));
    const first = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved, trigger: "retry" });
    await expect(t.h.act(first.ctx, obsOf(swapped))).resolves.toMatchObject({ outcome: "continue" });
    expect(first.comp.inPlaceRetryPending).toBe(true);
    // the next poll is a plain tick, with the step's stored compensation
    const next = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { ...first.comp } } }, trigger: "tick" });
    await t.h.act(next.ctx, obsOf(swapped));
    expect(t.port.runVerify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { retry: true });
    expect(next.comp.inPlaceRetryPending).toBe(false);
    // once the pass ran, a further plain poll does not ask again
    const last = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { ...next.comp } } }, trigger: "tick" });
    await t.h.act(last.ctx, obsOf(swapped));
    expect(t.port.runVerify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { retry: false });
  });
});

describe("CUTOVER of an in-place run: the approval window counts from the first swap attempt", () => {
  const T = (hhmm: string): string => `2026-11-28T${hhmm}:00.000Z`;
  const windowed = () => {
    const t = build();
    return { ...t, steps: { VERIFY: { status: "PASSED" as const, approval: { ...t.approved.VERIFY.approval, expiresAt: T("10:30") } } } };
  };
  const at = (t: ReturnType<typeof windowed>, hhmm: string, comp: Record<string, unknown> | null, trigger: "tick" | "retry" = "retry") =>
    makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.steps, ...(comp ? { CUTOVER: { compensation: comp } } : {}) }, now: new Date(T(hhmm)), trigger });

  it("a second put-back inside the window is not refused: the first attempt is stamped once and never overwritten", async () => {
    const t = windowed();
    t.port.runSwap.mockRejectedValueOnce(httpError(409, "takeover_server_busy")).mockRejectedValueOnce(httpError(409, "takeover_server_busy"));
    const first = at(t, "10:25", null, "tick");
    await expect(t.h.act(first.ctx, obsOf(base))).rejects.toMatchObject({ retryable: true });
    expect(first.comp).toMatchObject({ inPlaceSwapAt: T("10:25"), inPlaceFirstSwapAt: T("10:25"), inPlaceDriftPending: true });
    // the owner tries again after the window: the approval stood when the first attempt began, and the plan is compared again
    const second = at(t, "10:50", first.comp);
    await expect(t.h.act(second.ctx, obsOf(base))).rejects.toMatchObject({ retryable: true });
    expect(t.port.runPrepare).toHaveBeenCalledTimes(1);
    expect(second.comp).toMatchObject({ inPlaceSwapAt: T("10:50"), inPlaceFirstSwapAt: T("10:25") });
    // and once more, hours later
    const third = at(t, "14:00", second.comp);
    await expect(t.h.act(third.ctx, obsOf(base))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.port.runSwap).toHaveBeenCalledTimes(3);
  });
  it("an approval that was already over when the first attempt began is still refused, and so is a run that never tried", async () => {
    const t = windowed();
    const late = at(t, "14:00", { inPlaceSwapAt: T("10:40"), inPlaceFirstSwapAt: T("10:40"), inPlaceDriftPending: true });
    await expect(t.h.act(late.ctx, obsOf(base))).rejects.toMatchObject({ code: "cutover.approval-expired", retryable: false });
    expect(t.port.runSwap).not.toHaveBeenCalled();
  });
  it("an approval given after the first attempt began is judged by its own window, not by the old stamp", async () => {
    const t = windowed();
    const regranted = { ...t, steps: { VERIFY: { status: "PASSED" as const, approval: { ...t.steps.VERIFY.approval, at: T("12:00"), expiresAt: T("12:30") } } } };
    const c = at(regranted, "14:00", { inPlaceSwapAt: T("10:25"), inPlaceFirstSwapAt: T("10:25"), inPlaceDriftPending: true });
    await expect(t.h.act(c.ctx, obsOf(base))).rejects.toMatchObject({ code: "cutover.approval-expired", retryable: false });
    expect(t.port.runSwap).not.toHaveBeenCalled();
  });
  it("older runs only have the last stamp: it stands in for the first", async () => {
    const t = windowed();
    const c = at(t, "14:00", { inPlaceSwapAt: T("10:25"), inPlaceDriftPending: true });
    await expect(t.h.act(c.ctx, obsOf(base))).resolves.toMatchObject({ outcome: "continue" });
    expect(c.comp.inPlaceFirstSwapAt).toBe(T("10:25"));
  });
  it("the gate lets a refused swap's retry through on that approval, only while the same plan is being compared again", () => {
    const t = windowed();
    const status = (comp: Record<string, unknown> | null) => t.h.preGate(at(t, "14:00", comp).ctx, obsOf(base)).checks.find((x) => x.id === "cutover.approval")?.status;
    expect(status(null)).toBe("fail");
    expect(status({ inPlaceFirstSwapAt: T("10:25") })).toBe("fail");
    expect(status({ inPlaceFirstSwapAt: T("10:25"), inPlaceDriftPending: true })).toBe("pass");
    expect(status({ inPlaceSwapAt: T("10:25"), inPlaceDriftPending: true })).toBe("pass");
    expect(status({ inPlaceFirstSwapAt: T("10:45"), inPlaceDriftPending: true })).toBe("fail");
  });
});

describe("CUTOVER of an in-place run: a takeover planned before apps with no domain took part", () => {
  const legacyWorker = { itemRef: "app:s:worker", name: "queue-worker", buildMode: "reuse-image" as const, skipped: true, issues: ["no_domain" as never], domains: [] };
  const stale = st({ items: [...base.items, legacyWorker as never] });
  const withWorker = st({ items: [...base.items, { itemRef: "app:s:worker", name: "queue-worker", buildMode: "reuse-image", afterSwitch: true, ready: "pending", domains: [] } as never] });

  it("is planned again before anything is switched, and the app the reviewed plan did not have is told by name (the new plan is given back)", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(withWorker);
    const { ctx, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(ctx, obsOf(stale))).rejects.toMatchObject({ code: "cutover.inplace-plan-changed", params: { apps: "-", hosts: "-", added: "queue-worker" }, retryable: true });
    expect(t.port.runSwap).not.toHaveBeenCalled();
    expect(t.port.runGiveBack).toHaveBeenCalledTimes(1);
    expect(comp).toMatchObject({ inPlaceReviewedApps: ["app:s:worker", "app:s:web"].sort(), inPlaceDriftRefused: true });
  });
  it("Try again after reading it takes the ports with the app in (the reviewed list now has it)", async () => {
    const t = build();
    const given = st({ status: "GIVEN_BACK", items: withWorker.items });
    t.port.runPrepare.mockResolvedValueOnce(withWorker);
    const steps = { ...t.approved, CUTOVER: { compensation: { inPlaceDriftRefused: true, inPlaceReviewedHosts: ["web.example.com"], inPlaceReviewedApps: ["app:s:web", "app:s:worker"] } } };
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps, trigger: "retry" });
    await expect(t.h.act(ctx, obsOf(given))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.port.runSwap).toHaveBeenCalledTimes(1);
  });
  it("a plan that could not be compared yet (not tested) is compared the next time too: the swap never rests on an unchecked plan", async () => {
    const t = build();
    t.port.runPrepare.mockResolvedValueOnce(st({ pending: 1 }));
    const first = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(first.ctx, obsOf(stale))).rejects.toMatchObject({ code: "cutover.inplace-not-tested", retryable: true });
    expect(first.comp.inPlaceDriftPending).toBe(true);
    // the next call: the takeover is TESTING and tested, but it was never compared with the reviewed one
    t.port.runPrepare.mockResolvedValueOnce(withWorker);
    const next = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: first.comp } }, trigger: "retry" });
    await expect(t.h.act(next.ctx, obsOf(withWorker))).rejects.toMatchObject({ code: "cutover.inplace-plan-changed", params: { added: "queue-worker" } });
    expect(t.port.runSwap).not.toHaveBeenCalled();
  });
});

describe("CUTOVER of an in-place run: the carried jobs start once the swap is verified", () => {
  const withSettings = () => {
    const t = build();
    const importPort = { releaseHeldSettings: jest.fn(async () => ({ tasks: 2, backups: 1, failed: 0 })), reholdSettings: jest.fn(async () => ({ tasks: 2, backups: 1, failed: 0 })) };
    const h = new InPlaceCutover(t.port as never, t.world as never, importPort);
    return { ...t, h, importPort };
  };

  const verified = st({ status: "VERIFIED", verified: true, items: [{ ...base.items[0], domains: [{ host: "web.example.com", tempCheck: "ok", finalCheck: "ok", cert: "issued" }] }] });

  it("not at the bare swap: the domain, certificate and database checks have not passed yet", async () => {
    const t = withSettings();
    const { ctx, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(ctx, obsOf(base))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.port.runSwap).toHaveBeenCalledTimes(1);
    expect(t.importPort.releaseHeldSettings).not.toHaveBeenCalled();
    expect(comp.inPlaceSettingsReleased).toBeUndefined();
  });

  it("switches the held tasks and backups on once the swap is verified, once", async () => {
    const t = withSettings();
    t.port.runVerify.mockResolvedValueOnce(verified);
    const { ctx, events, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-28T10:00:00.000Z" } } } });
    await expect(t.h.act(ctx, obsOf(swapped))).resolves.toMatchObject({ outcome: "done" });
    expect(t.importPort.releaseHeldSettings).toHaveBeenCalledWith("user1", "op1");
    expect(events.find((e) => e.code === "release.settings-on")?.params).toEqual({ tasks: 2, backups: 1 });
    expect(comp.inPlaceSettingsReleased).toBe(true);
    // the next drive does not switch again
    const again = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { ...comp } } } });
    await t.h.act(again.ctx, obsOf(verified));
    expect(t.importPort.releaseHeldSettings).toHaveBeenCalledTimes(1);
  });

  it("a verify that put the swap back by itself switches released jobs off again", async () => {
    const t = withSettings();
    t.port.runVerify.mockResolvedValueOnce(st({ status: "FAILED", failureCode: "swap_start_failed" }));
    const { ctx, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSwapAt: "2026-11-28T10:00:00.000Z", inPlaceSettingsReleased: true } } } });
    await expect(t.h.act(ctx, obsOf(swapped))).rejects.toBeInstanceOf(StepFailure);
    expect(t.importPort.reholdSettings).toHaveBeenCalledWith("user1", "op1");
    expect(comp.inPlaceSettingsReleased).toBe(false);
  });

  it("a put-back seen on the next drive (given back, or failed) switches released jobs off again", async () => {
    for (const back of [st({ status: "GIVEN_BACK" }), st({ status: "FAILED", failureCode: "swap_start_failed" })]) {
      const t = withSettings();
      const { ctx, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: { ...t.approved, CUTOVER: { compensation: { inPlaceSettingsReleased: true } } } });
      await expect(t.h.act(ctx, obsOf(back))).rejects.toBeInstanceOf(StepFailure);
      expect(t.importPort.reholdSettings).toHaveBeenCalledTimes(1);
      expect(comp.inPlaceSettingsReleased).toBe(false);
    }
  });

  it("never before the swap: a swap that failed and was put back releases nothing", async () => {
    const t = withSettings();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(ctx, obsOf(st({ status: "FAILED", failureCode: "swap_start_failed" })))).rejects.toBeInstanceOf(StepFailure);
    expect(t.importPort.releaseHeldSettings).not.toHaveBeenCalled();
  });

  it("the give-back switches them off again (Coolify runs them)", async () => {
    const t = withSettings();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.compensate(ctx, "reverse")).resolves.toMatchObject({ outcome: "done" });
    expect(t.importPort.reholdSettings).toHaveBeenCalledWith("user1", "op1");
  });
});

describe("CUTOVER of an in-place run: the push-to-deploy the import held", () => {
  // the earlier run's import was reused: it held a and b, the current run's own import held nothing (they come back through the inherited ids)
  const IMPORT = { status: "PASSED" as const, compensation: { autoDeployHeld: [], reuse: { state: "done", run: "runA", opId: "op1", count: 2 } } };
  const verified = st({ status: "VERIFIED", verified: true, items: [{ ...base.items[0], domains: [{ host: "web.example.com", tempCheck: "ok", finalCheck: "ok", cert: "issued" }] }] });
  const withPush = (held: string[] = ["a", "b"]) => {
    const t = build();
    const switches = new Map<string, boolean>(held.map((id) => [id, false]));
    const calls: string[] = [];
    const releasePort = {
      opSnapshot: async () => ({ id: "op1", rolledBack: false, cancelRequested: false, tasks: [], planItems: [] }),
      autoDeployState: async (_u: string, id: string) => switches.get(id) ?? null,
      setAutoDeploy: async (_u: string, id: string, v: boolean) => {
        calls.push(`${id}:${v ? "on" : "off"}`);
        switches.set(id, v);
      },
      priorAutoDeployHeld: async () => held,
    };
    const importPort = { releaseHeldSettings: jest.fn(async () => ({ tasks: 0, backups: 0, failed: 0 })), reholdSettings: jest.fn(async () => ({ tasks: 0, backups: 0, failed: 0 })) };
    const h = new InPlaceCutover(t.port as never, t.world as never, importPort, new PostPonrRelease(releasePort as never));
    return { ...t, h, calls, switches };
  };
  const steps = (t: ReturnType<typeof withPush>, comp: Record<string, unknown> = {}) => ({ ...t.approved, IMPORT, CUTOVER: { compensation: comp } });

  it("switches the held apps' push-to-deploy on once the takeover is verified (there is no point of no return to wait for), once", async () => {
    const t = withPush();
    const { ctx, events, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t, { inPlaceSwapAt: "2026-11-28T10:00:00.000Z" }) });
    await expect(t.h.act(ctx, obsOf(verified))).resolves.toMatchObject({ outcome: "done" });
    expect(t.calls).toEqual(["a:on", "b:on"]);
    expect(events.find((e) => e.code === "release.auto-deploy-restored")?.params).toEqual({ count: 2 });
    expect(comp.inPlaceAutoDeployReleased).toBe(true);
    const again = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t, { ...comp }) });
    await expect(t.h.act(again.ctx, obsOf(verified))).resolves.toMatchObject({ outcome: "done" });
    expect(t.calls).toEqual(["a:on", "b:on"]);
    // the flag is what keeps it to once: with both off again (the owner's own choice) a later tick must not switch them back on
    t.switches.set("a", false).set("b", false);
    const third = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t, { ...comp }) });
    await expect(t.h.act(third.ctx, obsOf(verified))).resolves.toMatchObject({ outcome: "done" });
    expect(t.calls).toEqual(["a:on", "b:on"]);
  });

  it("a put-back of a takeover that never released them leaves the apps' switches alone", async () => {
    const t = withPush();
    t.switches.set("a", true).set("b", true); // the owner's own switches
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t) });
    await expect(t.h.act(ctx, obsOf(st({ status: "GIVEN_BACK" })))).rejects.toBeInstanceOf(StepFailure);
    expect(t.calls).toEqual([]);
  });

  it("a switch that throws while going off again is said, and the give-back goes on", async () => {
    const t = withPush();
    const spy = jest.spyOn(PostPonrRelease.prototype, "reholdAutoDeploy").mockRejectedValueOnce(new Error("hub busy"));
    const { ctx, events } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t) });
    await expect(t.h.compensate(ctx, "reverse")).resolves.toMatchObject({ outcome: "done" });
    spy.mockRestore();
    expect(events.find((e) => e.code === "release.auto-deploy-rehold-failed")?.params).toEqual({ count: 1 });
  });

  it("not before the takeover is verified: the bare swap leaves Coolify's copies the only ones a push could reach", async () => {
    const t = withPush();
    const { ctx, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t) });
    await expect(t.h.act(ctx, obsOf(base))).resolves.toMatchObject({ outcome: "continue" });
    expect(t.calls).toEqual([]);
    expect(comp.inPlaceAutoDeployReleased).toBeUndefined();
  });

  it("a put-back after the release (seen on the next drive, or by the verify itself) switches exactly those apps off again", async () => {
    for (const back of [st({ status: "GIVEN_BACK" }), st({ status: "FAILED", failureCode: "swap_start_failed" })]) {
      const t = withPush();
      t.switches.set("a", true).set("b", true);
      const { ctx, comp } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t, { inPlaceSettingsReleased: true, inPlaceAutoDeployReleased: true }) });
      await expect(t.h.act(ctx, obsOf(back))).rejects.toBeInstanceOf(StepFailure);
      expect(t.calls).toEqual(["a:off", "b:off"]);
      expect(comp.inPlaceAutoDeployReleased).toBe(false);
    }
    const t = withPush();
    t.switches.set("a", true).set("b", true);
    t.port.runVerify.mockResolvedValueOnce(st({ status: "FAILED", failureCode: "swap_start_failed" }));
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t, { inPlaceSwapAt: "2026-11-28T10:00:00.000Z", inPlaceAutoDeployReleased: true }) });
    await expect(t.h.act(ctx, obsOf(swapped))).rejects.toBeInstanceOf(StepFailure);
    expect(t.calls).toEqual(["a:off", "b:off"]);
  });

  it("the give-back (abort, reverse, an owner's put-back) switches them off again, so Coolify and Tugra never both deploy a push", async () => {
    const t = withPush();
    t.switches.set("a", true).set("b", true);
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t) });
    await expect(t.h.compensate(ctx, "reverse")).resolves.toMatchObject({ outcome: "done" });
    expect(t.calls).toEqual(["a:off", "b:off"]);
  });

  it("a push-to-deploy that could not be switched off is said, never silent", async () => {
    const t = withPush();
    t.switches.set("a", true).set("b", true);
    const spy = jest.spyOn(PostPonrRelease.prototype, "reholdAutoDeploy").mockResolvedValueOnce({ changed: 1, failed: 1 });
    const { ctx, events } = makeCtx({ key: "CUTOVER", run: t.run, steps: steps(t) });
    await t.h.compensate(ctx, "reverse");
    spy.mockRestore();
    expect(events.find((e) => e.code === "release.auto-deploy-rehold-failed")?.params).toEqual({ count: 1 });
  });
});

describe("CUTOVER of an in-place run: which push path is live, per git app", () => {
  it("the post gate warns per taken-over git app that its pushes still reach Coolify, with the shared Tugra webhook when there is one", () => {
    const t = build();
    const verified = st({ status: "VERIFIED", verified: true, items: [{ ...base.items[0], domains: [{ host: "web.example.com", tempCheck: "ok", finalCheck: "ok", cert: "issued" }] }] });
    const webhooks = [
      { appId: "a1", name: "web", kind: "github-app" as const, repo: "example.test/org/web", sourceId: "src1", autoDeploy: true },
      { appId: "a2", name: "api", kind: "deploy-token" as const, repo: "example.test/org/api", sourceId: null, autoDeploy: false },
    ];
    const g = t.h.postGate({ ...obsOf(verified), webhooks });
    expect(g.passed).toBe(true);
    expect(g.checks.filter((c) => c.id === "cutover.webhook").map((c) => [c.subject, c.status, c.code, c.params])).toEqual([
      ["web", "warn", "cutover.webhook-repoint-inplace", { repo: "example.test/org/web", autoDeploy: true, url: "https://hub.example.test/webhooks/github/src1" }],
      ["api", "warn", "cutover.webhook-repoint-app-inplace", { repo: "example.test/org/api", autoDeploy: false }],
    ]);
  });
});

describe("CUTOVER of an in-place run: a takeover whose gate says a baseline is missing or the passes expired", () => {
  const gateOf = (code: "not_tested" | "no_baseline") => st({ gate: { ok: false, code, itemRef: "app:s:web", host: "web.example.com" } });
  for (const code of ["not_tested", "no_baseline"] as const) {
    it(`${code}: with the owner's VERIFY approval the takeover is tested again (that collects the missing reading) and the swap then goes on`, async () => {
      const t = build();
      const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
      const r = await t.h.act(ctx, obsOf(gateOf(code)));
      expect(t.port.runPrepare).toHaveBeenCalledTimes(1);
      expect(t.port.runSwap).toHaveBeenCalledTimes(1);
      expect(t.port.runPrepare.mock.invocationCallOrder[0]).toBeLessThan(t.port.runSwap.mock.invocationCallOrder[0]);
      expect(r.outcome).toBe("continue");
    });
    it(`${code}: without the approval nothing is re-tested or swapped`, async () => {
      const t = build();
      const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: { VERIFY: { status: "PASSED", approval: null } } });
      await expect(t.h.act(ctx, obsOf(gateOf(code)))).rejects.toMatchObject({ code: "cutover.approval-missing" });
      expect(t.port.runPrepare).not.toHaveBeenCalled();
      expect(t.port.runSwap).not.toHaveBeenCalled();
    });
  }
  it("a gate that is not one of those two (a failed test) is still refused outright, without a re-test", async () => {
    const t = build();
    const { ctx } = makeCtx({ key: "CUTOVER", run: t.run, steps: t.approved });
    await expect(t.h.act(ctx, obsOf(st({ gate: { ok: false, code: "test_failed", host: "web.example.com" } })))).rejects.toMatchObject({ retryable: false });
    expect(t.port.runPrepare).not.toHaveBeenCalled();
  });
});
