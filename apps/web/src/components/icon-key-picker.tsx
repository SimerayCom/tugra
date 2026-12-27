"use client";

import { useMemo, useState } from "react";
import { RESOURCE_ICON_KEYS } from "@tugra/shared/dist/resource-icons";
import { useT } from "../i18n/provider";
import { TemplateLogo } from "../lib/template-icons";
import { cn } from "@/lib/cn";
import { Button } from "@/components/shadcn/button";
import { Chip } from "./choice";
import { Btn } from "./ui";

/** The icon keys whose name contains every word of `query` (case-insensitive); all keys for an empty query. */
export function filterIconKeys(query: string, keys: readonly string[] = RESOURCE_ICON_KEYS): string[] {
  const words = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  if (words.length === 0) return [...keys];
  return keys.filter((k) => words.every((w) => k.includes(w)));
}

/**
 * Pick a brand icon from the shared set for one resource. "Automatic" is listed first and is the value when
 * nothing is picked (the icon then comes from the image or the site). The grid has a fixed height and scrolls;
 * logos load lazily, so opening it does not fetch the whole set at once.
 */
export function IconKeyPicker({
  value,
  onChange,
  disabled,
  hasUpload,
}: {
  value: string | null;
  onChange: (key: string | null) => void;
  disabled?: boolean;
  /** An uploaded icon exists: say that picking one replaces it. */
  hasUpload?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const keys = useMemo(() => filterIconKeys(query), [query]);
  const automaticActive = value === null && !hasUpload;
  // Closed by default: the 280-odd logos are only mounted (and fetched) once the user asks for them.
  if (!open) {
    return (
      <Btn variant="ghost" onClick={() => setOpen(true)} aria-expanded={false}>
        {t("pickers.icon.choose")}
      </Btn>
    );
  }
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <Chip on={automaticActive} onClick={() => onChange(null)} disabled={disabled || (value === null)} className="min-h-8 px-3 text-[13px]">
          {t("pickers.icon.automatic")}
        </Chip>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("pickers.icon.search")}
          aria-label={t("pickers.icon.search")}
          disabled={disabled}
          style={{ flex: 1, minWidth: 140, boxSizing: "border-box", padding: "6px 10px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx)", fontSize: 13, fontFamily: "inherit" }}
        />
        <Btn variant="ghost" onClick={() => setOpen(false)} aria-expanded>
          {t("pickers.icon.hide")}
        </Btn>
      </div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 8 }}>
        {t("pickers.icon.automaticHint")}
        {hasUpload ? ` ${t("pickers.icon.replacesUpload")}` : ""}
      </div>
      {/* Fixed height: the grid never pushes the page around as logos arrive or the filter narrows. */}
      <div role="group" aria-label={t("pickers.icon.title")} style={{ height: 184, overflowY: "auto", display: "flex", flexWrap: "wrap", gap: 6, alignContent: "flex-start", padding: 2 }}>
        {keys.length === 0 && <div style={{ fontSize: 13, color: "var(--c-tx3)", padding: 6 }}>{t("pickers.icon.empty")}</div>}
        {keys.map((k) => (
          <Button
            key={k}
            variant="ghost"
            size="icon-lg"
            onClick={() => onChange(k)}
            disabled={disabled}
            aria-pressed={value === k}
            aria-label={t("pickers.icon.use", { name: k })}
            title={k}
            className={cn("size-10 cursor-pointer border-border bg-(--c-el) p-0", value === k && "border-2 border-(--c-a)")}
          >
            <TemplateLogo slug={k} name={k} size={24} />
          </Button>
        ))}
      </div>
    </div>
  );
}
