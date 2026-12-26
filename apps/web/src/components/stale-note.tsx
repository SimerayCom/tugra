"use client";

import { useT } from "../i18n/provider";
import { hubNow } from "../lib/clock-skew";
import { relativeTime } from "../lib/fleet";
import { NoteBox } from "./status-parts";

/** Over content whose last refresh failed: it is still shown, but as what was known then and not as how things are. */
export function StaleNote({ query }: { query: { data: unknown; isError: boolean; dataUpdatedAt: number } }) {
  const t = useT();
  if (!query.isError || query.data === undefined) return null;
  return (
    <div role="status">
      <NoteBox tone="warn" style={{ marginBottom: 16 }}>{t("screenStates.stale", { when: relativeTime(new Date(hubNow(query.dataUpdatedAt)).toISOString(), t) })}</NoteBox>
    </div>
  );
}
