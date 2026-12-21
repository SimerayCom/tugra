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

/**
 * After this long unreadable, a SWAPPED takeover no longer holds its server for an update: no port handover or certificate work can run on a box
 * the hub cannot read, and a box gone this long is not a short agent outage (21 Dec 2026: nine takeovers unreadable for 18 days held every update).
 */
export const STALE_UNREAD_MS = 24 * 60 * 60_000;

/** Has the box of this takeover been unreadable for at least {@link STALE_UNREAD_MS} at `nowMs`? */
export const isUnreadStale = (side: unknown, nowMs: number): boolean => {
  const s = side && typeof side === "object" && !Array.isArray(side) ? (side as { source?: SourceNote }).source : undefined;
  const t = typeof s?.unreadSince === "string" ? Date.parse(s.unreadSince) : NaN;
  return Number.isFinite(t) && nowMs - t >= STALE_UNREAD_MS;
};

/**
 * How long after its newest certificate order a takeover still counts as busy. An order takes Coolify's certificate away and waits for a new one
 * (a minute, then puts it back): a hub restart in that window leaves the domain on the proxy's default certificate until the next timer pass.
 */
export const CERT_ORDER_HOLD_MS = 5 * 60_000;

/** Did any domain of these takeover items start a certificate order within {@link CERT_ORDER_HOLD_MS} before `nowMs`? */
export const hasOpenCertOrder = (items: unknown, nowMs: number): boolean => {
  if (!Array.isArray(items)) return false;
  for (const it of items) {
    const orders = it && typeof it === "object" ? (it as { certOrders?: unknown }).certOrders : undefined;
    if (!orders || typeof orders !== "object") continue;
    for (const list of Object.values(orders as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      for (const at of list) {
        const t = typeof at === "string" ? Date.parse(at) : NaN;
        if (Number.isFinite(t) && t <= nowMs + 60_000 && nowMs - t < CERT_ORDER_HOLD_MS) return true;
      }
    }
  }
  return false;
};
