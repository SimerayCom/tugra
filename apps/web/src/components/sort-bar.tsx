"use client";

import { useT } from "../i18n/provider";
import type { SortDir } from "../lib/fleet";
import { SortButton } from "./data-table";

/**
 * Sort controls for card-style lists (rows that aren't a <table>): one toggle button per sortable column,
 * mirroring the server table's header buttons — aria-pressed + a visually hidden direction, caret icon.
 */
export function SortBar<K extends string>({
  options,
  sort,
  onSort,
}: {
  options: { key: K; label: string }[];
  sort: { key: K; dir: SortDir } | null;
  onSort: (key: K) => void;
}) {
  const t = useT();
  return (
    <div role="group" aria-label={t("common.sortBy")} style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
      <span style={{ fontSize: 12, color: "var(--c-tx3)", marginRight: 2 }}>{t("common.sortBy")}:</span>
      {options.map((o) => {
        const active = sort?.key === o.key;
        return (
          <SortButton key={o.key} label={o.label} sortKey={o.key} active={active} dir={sort?.dir ?? "asc"} onClick={() => onSort(o.key)} secondary sortedLabel={t(sort?.dir === "desc" ? "common.sortedDesc" : "common.sortedAsc")} />
        );
      })}
    </div>
  );
}
