import type { TestRunAttempt, TestRunView } from "./types";

export const testRunActive = (r: Pick<TestRunView, "state">): boolean => r.state !== "FINISHED";

/** The verdict as soon as there is one, else where the run is. */
export function testRunStatus(r: Pick<TestRunView, "state" | "result">): { key: string; color: string } {
  if (r.result) return { key: `testRuns.result.${r.result}`, color: r.result === "PASSED" ? "var(--c-g)" : r.result === "CANCELLED" ? "var(--c-tx3)" : r.result === "ERROR" ? "var(--c-am)" : "var(--c-r)" };
  return { key: `testRuns.state.${r.state}`, color: r.state === "QUEUED" ? "var(--c-tx3)" : "var(--c-lapis)" };
}

/** How long the test itself ran, in whole seconds; null before it started. */
export function testRunSeconds(r: Pick<TestRunView, "startedAt" | "endedAt">, now: number = Date.now()): number | null {
  if (!r.startedAt) return null;
  return Math.max(0, Math.round(((r.endedAt ? Date.parse(r.endedAt) : now) - Date.parse(r.startedAt)) / 1000));
}

type T = (key: string, vars?: Record<string, string | number>) => string;
export function formatSeconds(t: T, s: number | null): string {
  if (s === null) return "—";
  return s < 60 ? t("testRuns.seconds", { n: s }) : t("testRuns.minutes", { m: Math.floor(s / 60), s: s % 60 });
}

/** Where a part of a split run is, as told by the room it was given. */
export interface PartPlace {
  part: number;
  state: "waiting" | "on" | "left" | "never";
  /** Its latest attempt; null: it was never given room. */
  last: TestRunAttempt | null;
}
export function partPlaces(count: number, attempts: readonly TestRunAttempt[], over: boolean): PartPlace[] {
  return Array.from({ length: count }, (_, i) => {
    const last = attempts.filter((a) => a.shard === i + 1).reduce<TestRunAttempt | null>((a, b) => (a && a.attempt > b.attempt ? a : b), null);
    return { part: i + 1, state: last ? (last.releasedAt ? "left" : "on") : over ? "never" : "waiting", last };
  });
}
