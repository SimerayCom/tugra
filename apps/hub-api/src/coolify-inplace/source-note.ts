/** Dependency-free on purpose: the in-flight read (which must stay light) uses it too. */

/** What the hold of a SWAPPED takeover rests on, kept in the takeover's Coolify-side record (names and timestamps only). */
export interface SourceNote {
  /** When Coolify's side was first seen gone while Tugra's proxy held the ports: from then on no port handover can happen, so the takeover does not hold its server. */
  goneSince?: string;
  /** When the box was first found unreadable (consecutive looks): a takeover stuck this way says so instead of waiting silently. */
  unreadSince?: string;
}

/** After this long unreadable, a SWAPPED takeover says `source_unreadable`. Several timer ticks, so a restart of the agent never shows it. */
export const UNREADABLE_SURFACE_MS = 30 * 60_000;

export const isSourceGone = (side: unknown): boolean => {
  const s = side && typeof side === "object" && !Array.isArray(side) ? (side as { source?: SourceNote }).source : undefined;
  return typeof s?.goneSince === "string" && s.goneSince.length > 0;
};
