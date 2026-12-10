import { targetPublishesWeb, type SourceProxy } from "../migration-runs/steps/cutover/swap-runtime";
import type { SwapHostState } from "../migration-runs/steps/cutover/proxy-swap";

/**
 * What a look at Coolify's side of a swapped server proves. Only a positive reading counts:
 *  - `gone`: no container is named `coolify-proxy` AND the recorded container id no longer exists. Coolify's proxy cannot be started again from
 *    what the takeover recorded (the box is the proof: Coolify's own removal, a retire or a cleanup).
 *  - `present`: a container named `coolify-proxy` exists, or the recorded id does (running or stopped): a give-back could still start it.
 *  - `unread`: the box could not be read, or answered in a way that proves neither: never taken as "gone".
 */
export type SourceProof = "gone" | "present" | "unread";

export function sourceProof(inspect: SourceProxy, held: SwapHostState | null): SourceProof {
  if (!held) return "unread";
  // a container is there by name (whatever its image, ports or state): not gone
  if (inspect.ok) return "present";
  if (inspect.code === "unreadable") return "unread";
  if (inspect.code !== "absent") return "present";
  // nothing is named so, and the recorded id: a container that still exists (running or stopped) can be started by a give-back
  return held.sourceRunning === "absent" ? "gone" : "present";
}

/** Tugra's own proxy is seen running and publishing :80 and :443. */
export const tugraServes = (held: SwapHostState | null): boolean => !!held && held.target === "running" && targetPublishesWeb(held);

export { UNREADABLE_SURFACE_MS, isSourceGone, type SourceNote } from "./source-note";
