import type { CheckResult } from "../checkers";
import type { PointResult } from "./target";

/**
 * One result from what the hub saw and what the servers saw. The target is down when more than half of the places that could look say so;
 * the hub is one of them. A place that is not known (its server is offline, say) has no vote, so with none left the hub decides alone.
 */
export function verdict(own: CheckResult, points: readonly PointResult[]): CheckResult {
  const known = points.filter((p) => p.state !== "unknown");
  if (!known.length) return own;
  const down = known.filter((p) => p.state === "down").length + (own.up ? 0 : 1);
  const all = known.length + 1;
  const up = down * 2 <= all;
  const agree = up ? all - down : down;
  // told in the words of a place that saw it: the hub, or the first server that did
  const seen: Pick<CheckResult, "ms" | "msg" | "cause"> = own.up === up ? own : known.find((p) => (p.state === "up") === up)!;
  const cause = own.up === up ? (own.cause ?? null) : null;
  return { up, ms: seen.ms, msg: agree === all ? seen.msg : `${seen.msg} (${up ? "up" : "down"} from ${agree} of ${all} places)`, ...(cause ? { cause } : {}) };
}

/** For a monitor that is up when its target is not. */
export const upsideDown = (p: PointResult): PointResult => (p.state === "unknown" ? p : { ...p, state: p.state === "up" ? "down" : "up", msg: `${p.msg} (inverted)` });
