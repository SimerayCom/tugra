import { METRIC_FRESH_MS } from "../applications/build-slots";

/**
 * The optional build on the new server after a move. The build cache stays behind (it is not moved), so the first deploy there would build
 * everything from nothing. With `warmBuild` the hub builds the commit the app runs once more, after the move is over and next to the running
 * app, and throws the image away: what stays is the server's build cache.
 */
export const WARM_BUILD_STATES = ["asked", "running", "done", "failed", "skipped"] as const;
export type WarmBuildState = (typeof WARM_BUILD_STATES)[number];

export const WARM_BUILD_REASONS = ["app_elsewhere", "not_built_here", "cache_off", "commit_unknown", "deploy_active", "agent_offline", "build_failed", "interrupted", "server_busy", "disk_short", "move_unfinished"] as const;
export type WarmBuildReason = (typeof WARM_BUILD_REASONS)[number];

export interface WarmBuild {
  state: WarmBuildState;
  /** ISO time of the last change. */
  at: string;
  reason?: WarmBuildReason;
}

/** The longest build an app can have (3600 s), the wait for a free server, several of them on one server, and some slack: nothing is still at work after it. */
export const WARM_BUILD_STALE_MS = 6 * 3600_000;

export function parseWarmBuild(v: unknown): WarmBuild | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Partial<WarmBuild>;
  if (!WARM_BUILD_STATES.includes(o.state as WarmBuildState) || typeof o.at !== "string") return null;
  return { state: o.state as WarmBuildState, at: o.at, ...(WARM_BUILD_REASONS.includes(o.reason as WarmBuildReason) ? { reason: o.reason } : {}) };
}

/** The agent command of the build that runs (kept with the state, never shown): a build the hub lost sight of is stopped by it. */
export function warmBuildRequest(v: unknown): string | null {
  const id = v && typeof v === "object" ? (v as { reqId?: unknown }).reqId : null;
  return typeof id === "string" ? id : null;
}

/** What the owner sees. `finishedAt` is null while an asked one still waits for its move (or its project) to end; an open one that is too old reads as interrupted. */
export function warmBuildView(v: unknown, finishedAt: Date | null, now = Date.now()): WarmBuild | null {
  const w = parseWarmBuild(v);
  if (!w || (w.state !== "asked" && w.state !== "running")) return w;
  const since = w.state === "asked" ? finishedAt?.getTime() : Date.parse(w.at);
  return since !== undefined && now - since > WARM_BUILD_STALE_MS ? { ...w, state: "failed", reason: "interrupted" } : w;
}

/** The newest disk reading of a server, when it is fresh enough to say that a build of `need` bytes does not fit. A build that finds the disk short clears
 *  the whole server's build cache first, which is worse for the other apps there than this app going without. */
export function warmBuildDiskShort(sample: { ts: Date; diskUsed: bigint | number; diskTotal: bigint | number } | null, need: number, now = Date.now()): boolean {
  if (!sample || now - sample.ts.getTime() > METRIC_FRESH_MS) return false;
  return Number(sample.diskTotal) - Number(sample.diskUsed) < need;
}

/** The tag of the image the build leaves; it is removed right after (the cache is what counts). */
export const warmBuildVersion = (moveId: string): string => `warm${moveId}`;
