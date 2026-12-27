"use client";

import { useState, type CSSProperties, type KeyboardEvent } from "react";
import { useT } from "../i18n/provider";
import { Btn, SectionCard } from "./ui";
import { useUnsavedChanges } from "../hooks/useUnsavedChanges";

/** Client-side preview of the server-side normalizeTags (lowercase + hyphenate). */
function clean(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const chip: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontSize: 12,
  padding: "3px 9px",
  borderRadius: 999,
  border: "1px solid var(--c-bd)",
  background: "var(--c-el)",
  color: "var(--c-tx2)",
};

/** What an import marks the things it creates with (hub: apply-map.ts). */
const IMPORT_TAGS: ReadonlySet<string> = new Set(["imported", "coolify", "dokploy", "caprover", "portainer", "coolify-service"]);

/** The tags people gave a resource: the importer's own marks are left out, but only on what it imported. */
export const userTags = (tags: string[]): string[] => (tags.includes("imported") ? tags.filter((x) => !IMPORT_TAGS.has(x)) : tags);

/**
 * Inline tag chips, e.g. on a list row. Read-only by default; pass `onSelect` to make each chip a real button
 * that toggles that tag as a list filter (`selected` marks the active ones). Only use the interactive form
 * where the chips are NOT nested inside a link.
 */
export function TagChips({ tags: all, onSelect, selected = [] }: { tags: string[]; onSelect?: (tag: string) => void; selected?: readonly string[] }) {
  const t = useT();
  const tags = userTags(all);
  if (!tags.length) return null;
  return (
    <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
      {tags.map((tag) => {
        const small = { ...chip, fontSize: 12, padding: "1px 7px" };
        if (!onSelect) {
          return (
            <span key={tag} style={small}>
              {tag}
            </span>
          );
        }
        const on = selected.includes(tag);
        return (
          <button
            key={tag}
            type="button"
            className="tg-row"
            onClick={() => onSelect(tag)}
            aria-pressed={on}
            aria-label={t("tags.filterBy", { tag })}
            style={{ ...small, cursor: "pointer", fontFamily: "inherit", ...(on ? { background: "var(--c-a)", color: "var(--c-on-a)", borderColor: "var(--c-a)", fontWeight: 700 } : {}) }}
          >
            {tag}
          </button>
        );
      })}
    </span>
  );
}

/** Toggle-chip bar for filtering a list by tag (AND semantics). */
export function TagFilter({
  all,
  selected,
  onChange,
}: {
  all: string[];
  selected: string[];
  onChange: (tags: string[]) => void;
}) {
  const t = useT();
  if (!all.length) return null;
  const toggle = (tag: string) =>
    onChange(selected.includes(tag) ? selected.filter((x) => x !== tag) : [...selected, tag]);
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 16 }}>
      <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("tags.filter")}:</span>
      {all.map((tag) => {
        const on = selected.includes(tag);
        return (
          <button
            key={tag}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(tag)}
            style={{
              ...chip,
              cursor: "pointer",
              fontFamily: "inherit",
              background: on ? "var(--c-a)" : "var(--c-el)",
              color: on ? "var(--c-on-a)" : "var(--c-tx2)",
              borderColor: on ? "var(--c-a)" : "var(--c-bd)",
              fontWeight: on ? 700 : 400,
            }}
          >
            {tag}
          </button>
        );
      })}
      {selected.length > 0 && (
        <button
          type="button"
          onClick={() => onChange([])}
          style={{ background: "transparent", border: "none", color: "var(--c-lapis)", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}
        >
          {t("tags.clear")}
        </button>
      )}
    </div>
  );
}

/** Editable tag list inside a detail-page card: add via Enter/comma, remove via ×, Save. */
export function TagsCard({
  tags,
  canWrite,
  onSave,
  saving = false,
}: {
  tags: string[];
  canWrite: boolean;
  onSave: (tags: string[]) => void;
  /** The save call is running: Save shows progress and the editor is locked so a second click can't double submit. */
  saving?: boolean;
}) {
  const t = useT();
  const [value, setValue] = useState<string[]>(tags);
  const [input, setInput] = useState("");
  const dirty = value.join(",") !== tags.join(",");
  useUnsavedChanges(canWrite && dirty);

  const add = () => {
    const c = clean(input);
    // "imported" is the importer's own mark: typed by hand it would hide itself and the tags next to it
    if (c && c !== "imported" && !value.includes(c)) setValue([...value, c].slice(0, 20));
    setInput("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      add();
    }
  };

  return (
    <SectionCard title={t("tags.title")} desc={t("tags.desc")}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
        {userTags(value).length === 0 && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("tags.none")}</span>}
        {/* the hidden import marks stay in `value`, so saving keeps them */}
        {userTags(value).map((tag) => (
          <span key={tag} style={chip}>
            {tag}
            {canWrite && (
              <button
                onClick={() => setValue(value.filter((x) => x !== tag))}
                disabled={saving}
                style={{ background: "transparent", border: "none", color: "var(--c-tx3)", cursor: "pointer", padding: 0, fontFamily: "inherit", fontSize: 13 }}
                aria-label={t("tags.remove", { tag })}
              >
                ×
              </button>
            )}
          </span>
        ))}
      </div>
      {canWrite && (
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKey}
            placeholder={t("tags.placeholder")}
            style={{
              flex: 1,
              minWidth: 160,
              fontFamily: "inherit",
              fontSize: 13,
              padding: "8px 10px",
              borderRadius: "var(--r1)",
              border: "1px solid var(--c-bd)",
              background: "var(--c-bg)",
              color: "var(--c-tx)",
            }}
          />
          <Btn variant="ghost" onClick={add} disabled={!clean(input) || saving}>{t("tags.add")}</Btn>
          <Btn onClick={() => onSave(value)} disabled={!dirty} loading={saving}>{saving ? t("common.saving") : t("tags.save")}</Btn>
        </div>
      )}
    </SectionCard>
  );
}
