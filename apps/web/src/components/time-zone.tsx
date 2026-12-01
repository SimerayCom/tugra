"use client";

import { createContext, Fragment, useContext, type ReactNode } from "react";
import { useAuth } from "../lib/auth";
import { resolveTimeZone, setCurrentTimeZone, browserTimeZone } from "../lib/time-zone";

const Ctx = createContext<string>(browserTimeZone());

/**
 * Feeds the effective time zone to every formatter. The zone is the signed-in user's own choice, else the hub's
 * default (both folded into `effectiveTimezone` by GET /auth/me), else the browser's. It is set synchronously while
 * rendering, before any child formats a time, because most formatters are plain functions rather than hooks; the
 * subtree is re-keyed when the zone changes so those plain-function callers repaint in the new zone.
 */
export function TimeZoneProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const zone = resolveTimeZone(user?.timezone, user?.effectiveTimezone);
  setCurrentTimeZone(zone);
  return (
    <Ctx.Provider value={zone}>
      <Fragment key={zone}>{children}</Fragment>
    </Ctx.Provider>
  );
}

/** The zone times are shown in right now (for components that format with an explicit zone or show its name). */
export function useTimeZone(): string {
  return useContext(Ctx);
}
