"use client";

import { LayoutGrid, Rows3 } from "lucide-react";
import { useT } from "../i18n/provider";
import type { ListView } from "../lib/list-view";
import { cn } from "@/lib/cn";
import { Button } from "@/components/shadcn/button";

/** Rows or cards: two toggle buttons for a list page. */
export function ViewSwitch({ view, onChange }: { view: ListView; onChange: (view: ListView) => void }) {
  const t = useT();
  return (
    <div role="group" aria-label={t("common.viewAs")} style={{ display: "inline-flex", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", overflow: "hidden" }}>
      {([["rows", Rows3, "common.viewRows"], ["cards", LayoutGrid, "common.viewCards"]] as const).map(([value, Icon, label]) => (
        <Button
          key={value}
          variant="ghost"
          size="icon"
          aria-pressed={view === value}
          aria-label={t(label)}
          title={t(label)}
          onClick={() => onChange(value)}
          className={cn("h-[34px] w-10 cursor-pointer rounded-none focus-visible:ring-inset", view === value ? "bg-(--c-el) text-foreground" : "text-(--c-tx3)")}
        >
          <Icon size={15} aria-hidden />
        </Button>
      ))}
    </div>
  );
}
