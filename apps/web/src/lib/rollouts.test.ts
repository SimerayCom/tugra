import { describe, expect, it } from "vitest";
import { canCancel, canHalt, canResume, canRollback, isRolloutActive, parseSteps, rolloutProgress, rolloutProgressPct, rolloutRefetchInterval, targetsByWave } from "./rollouts";
import type { Rollout, RolloutTarget } from "./types";

describe("rollouts helpers", () => {
  it("active vs terminal + allowed transitions", () => {
    expect(isRolloutActive("RUNNING")).toBe(true);
    expect(isRolloutActive("HALTED")).toBe(true);
    expect(isRolloutActive("COMPLETED")).toBe(false);
    expect(isRolloutActive("CANCELLED")).toBe(false);
    expect(canHalt("RUNNING")).toBe(true);
    expect(canHalt("HALTED")).toBe(false);
    expect(canResume("HALTED")).toBe(true);
    expect(canResume("RUNNING")).toBe(false);
    expect(canCancel("RUNNING")).toBe(true);
    expect(canCancel("HALTED")).toBe(true);
    expect(canCancel("COMPLETED")).toBe(false);
  });
  it("canRollback: at rest (HALTED/COMPLETED), nothing deploying, and something this rollout moved", () => {
    const tg = (status: RolloutTarget["status"], outcome: string | null = null) => ({ status, outcome }) as RolloutTarget;
    const sum = (deploying = 0) => ({ total: 1, pending: 0, deploying, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 });
    const r = (status: Rollout["status"], targets: RolloutTarget[], deploying = 0) => ({ status, summary: sum(deploying), targets });
    expect(canRollback(r("HALTED", [tg("SUCCEEDED", "passed")]))).toBe(true);
    expect(canRollback(r("COMPLETED", [tg("SUCCEEDED", "passed")]))).toBe(true);
    expect(canRollback(r("HALTED", [tg("FAILED", "failed")]))).toBe(true);
    expect(canRollback(r("HALTED", [tg("FAILED", "rejected_safe")]))).toBe(false); // previous version already live
    expect(canRollback(r("HALTED", [tg("SUCCEEDED", "passed")], 1))).toBe(false); // a deploy still in flight
    expect(canRollback(r("HALTED", []))).toBe(false);
    for (const s of ["RUNNING", "CANCELLED", "ROLLING_BACK", "ROLLED_BACK"] as const) expect(canRollback(r(s, [tg("SUCCEEDED", "passed")]))).toBe(false);
  });

  it("progress counts every terminal target; empty = 0", () => {
    expect(rolloutProgressPct({ summary: { total: 4, pending: 1, deploying: 1, succeeded: 1, failed: 1, skipped: 0, cancelled: 0 } })).toBe(50);
    expect(rolloutProgressPct({ summary: { total: 0, pending: 0, deploying: 0, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 } })).toBe(0);
  });
  it("reads a rollout for the shared live view; what waits in a stopped one is not counted as still to come", () => {
    const tg = (id: string, status: RolloutTarget["status"], over: Partial<RolloutTarget> = {}) => ({ id, label: `app ${id}`, status, dispatchedAt: null, finishedAt: null, ...over }) as RolloutTarget;
    const targets = [
      tg("a", "SUCCEEDED", { dispatchedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z" }),
      tg("b", "FAILED"), tg("c", "DEPLOYING"), tg("d", "PENDING"), tg("e", "SKIPPED"),
    ];
    const running = rolloutProgress({ status: "RUNNING", createdAt: "2026-01-01T00:00:00.000Z", finishedAt: null, targets });
    expect(running).toMatchObject({ total: 5, done: 2, failed: 1, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: undefined });
    expect(running.items.map((i) => i.state)).toEqual(["done", "failed", "running", "pending", "halted"]);
    expect(running.items[0]).toMatchObject({ name: "app a", finishedAt: "2026-01-01T00:01:00.000Z" });
    expect(rolloutProgress({ status: "HALTED", createdAt: "2026-01-01T00:00:00.000Z", finishedAt: null, targets }).items[3].state).toBe("halted");
    const halted = (list: RolloutTarget[]) => rolloutProgress({ status: "HALTED", createdAt: "2026-01-01T00:00:00.000Z", finishedAt: null, targets: list }).pausedAt;
    expect(running.pausedAt).toBeUndefined();
    expect(halted(targets.filter((x) => x.status !== "DEPLOYING"))).toBe("2026-01-01T00:01:00.000Z");
    expect(halted(targets)).toBeUndefined(); // a deploy is still going
  });
  it("groups targets by wave, always waveCount long", () => {
    const g = targetsByWave([{ wave: 1 }, { wave: 0 }, { wave: 1 }], 3);
    expect(g.map((w) => w.length)).toEqual([1, 2, 0]);
  });
  it("parses the steps field strictly", () => {
    expect(parseSteps("25, 50, 100")).toEqual([25, 50, 100]);
    expect(parseSteps("100")).toEqual([100]);
    expect(parseSteps("50 25 100")).toBeNull();
    expect(parseSteps("25,50")).toBeNull();
    expect(parseSteps("0,100")).toBeNull();
    expect(parseSteps("")).toBeNull();
    expect(parseSteps("10,20,30,40,50,60,70,80,90,100")).toBeNull(); // > 9 steps
  });
  it("polls while active, stops once terminal", () => {
    expect(rolloutRefetchInterval(undefined)).toBe(3000);
    expect(rolloutRefetchInterval({ status: "RUNNING" })).toBe(3000);
    expect(rolloutRefetchInterval({ status: "COMPLETED" })).toBe(false);
  });
});
