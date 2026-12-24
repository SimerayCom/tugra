import type { TakeoverView } from "@tugra/shared";

/** "coolify": Coolify still runs it. "moving": a move from Coolify to Tugra is running. */
export type ManagedSign = "coolify" | "moving";

/** From the start of the test until the move is verified. A plan alone moves nothing, a give-back goes the other way. */
export const isMovingStatus = (status: string): boolean => status === "TESTING" || status === "SWAPPING" || status === "SWAPPED";

/**
 * Who manages each app of one server's takeovers (newest first, as the hub lists them). A verified takeover says nothing: the app is Tugra's.
 * An app left out of the takeover stays with Coolify, unless nothing of it runs on the server. A failed one says so only when everything was put back.
 */
export function appSigns(takeovers: readonly TakeoverView[]): Map<string, ManagedSign> {
  const signs = new Map<string, ManagedSign>();
  const last = takeovers[0];
  if (!last || last.status === "VERIFIED" || (last.status === "FAILED" && !last.reversed)) return signs;
  for (const item of last.items) {
    if (item.appId && !item.issues?.includes("container_absent")) signs.set(item.appId, !item.skipped && isMovingStatus(last.status) ? "moving" : "coolify");
  }
  return signs;
}
