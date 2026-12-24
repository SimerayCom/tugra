"use client";

import { LayoutGrid, Rows3 } from "lucide-react";
import { useT } from "../i18n/provider";
import type { ListView } from "../lib/list-view";

/** Rows or cards: two toggle buttons for a list page. */
export function ViewSwitch({ view, onChange }: { view: ListView; onChange: (view: ListView) => void }) {
  const t = useT();
  return (
    <div role="group" aria-label={t("common.viewAs")} style={{ display: "inline-flex", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", overflow: "hidden" }}>
      {([["rows", Rows3, "common.viewRows"], ["cards", LayoutGrid, "common.viewCards"]] as const).map(([value, Icon, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={view === value}
          aria-label={t(label)}
          title={t(label)}
          onClick={() => onChange(value)}
          style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 40, height: 34, border: "none", outlineOffset: -2, cursor: "pointer", background: view === value ? "var(--c-el)" : "transparent", color: view === value ? "var(--c-tx)" : "var(--c-tx3)" }}
        >
          <Icon size={15} aria-hidden />
        </button>
      ))}
    </div>
  );
}
