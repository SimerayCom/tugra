import { compareReleases } from "./version";

/** `ignored`: still counted, never reopened and never announced. */
export const STATUSES = ["open", "resolved", "ignored"] as const;
export type Status = (typeof STATUSES)[number];

/** What a group remembers of the errors in it. Times in unix milliseconds. */
export interface GroupState {
  status: Status;
  count: number;
  firstAt: number;
  lastAt: number;
  /** The release of the first and of the last one; null when it did not say. */
  firstRelease: string | null;
  lastRelease: string | null;
  resolvedAt: number | null;
  /** The release that has the fix, when somebody said so. */
  resolvedIn: string | null;
  /** When it last came back after it was resolved. */
  returnedAt: number | null;
}

export interface Occurrence {
  at: number;
  release: string | null;
  /** How many there were, all of them at this time. */
  count?: number;
}

export const firstSeen = (o: Occurrence): GroupState => ({
  status: "open",
  count: o.count ?? 1,
  firstAt: o.at,
  lastAt: o.at,
  firstRelease: o.release,
  lastRelease: o.release,
  resolvedAt: null,
  resolvedIn: null,
  returnedAt: null,
});

/**
 * Does this error show that the fix did not work? Not when it happened before the fix and only arrived late, and not when it comes from a
 * release that is older than the one with the fix. When the two releases cannot be put in an order it counts: a missed return is worse.
 */
export function returns(g: Pick<GroupState, "status" | "resolvedAt" | "resolvedIn">, o: Occurrence): boolean {
  if (g.status !== "resolved" || g.resolvedAt === null || o.at <= g.resolvedAt) return false;
  if (g.resolvedIn === null || o.release === null) return true;
  const order = compareReleases(o.release, g.resolvedIn);
  return order === null || order >= 0;
}

/** The group after one more error. The order in which errors arrive does not change the first and the last one. */
export function occurred(g: GroupState, o: Occurrence): { state: GroupState; returned: boolean } {
  const returned = returns(g, o);
  const earlier = o.at < g.firstAt;
  const later = o.at >= g.lastAt;
  return {
    returned,
    state: {
      ...g,
      count: g.count + (o.count ?? 1),
      firstAt: earlier ? o.at : g.firstAt,
      firstRelease: earlier ? o.release : g.firstRelease,
      lastAt: later ? o.at : g.lastAt,
      lastRelease: later ? o.release : g.lastRelease,
      ...(returned ? { status: "open" as const, resolvedAt: null, resolvedIn: null, returnedAt: o.at } : {}),
    },
  };
}

/** Somebody decides about a group. `release`: the one that has the fix; it only means something for `resolved`. */
export function decide<T extends Pick<GroupState, "status" | "resolvedAt" | "resolvedIn">>(g: T, status: Status, now: number, release: string | null = null): T {
  if (status !== "resolved") return { ...g, status, resolvedAt: null, resolvedIn: null };
  return { ...g, status, resolvedAt: now, resolvedIn: release };
}
