"use client";

import { useEffect, useRef, useState } from "react";
import { useGuardedPush } from "../hooks/useUnsavedChanges";
import { useT } from "../i18n/provider";
import { GO_KEYS, GO_WINDOW_MS, NEW_RESOURCE_HREF, setShortcutsOn, shortcutKey, shortcutsOn } from "../lib/shortcuts";
import { Modal } from "./modal";
import { Btn } from "./ui";
import { CheckInput } from "@/components/native-controls";

/**
 * Single-key shortcuts for the whole panel: `/` search, `c` new resource, `g` then a letter to open a page, `?` this list. They never act while
 * somebody types, and can be switched off in the list (speech input and stray key presses). `allowed` says which pages the current mode has.
 */
export function KeyboardShortcuts({ allowed, onSearch, help, onHelp }: { allowed: (href: string) => boolean; onSearch: () => void; help: boolean; onHelp: (open: boolean) => void }) {
  const push = useGuardedPush();
  const now = useRef({ allowed, onSearch, onHelp, push });
  now.current = { allowed, onSearch, onHelp, push };

  useEffect(() => {
    let goUntil = 0;
    const h = (e: KeyboardEvent) => {
      const key = shortcutKey(e);
      const going = Date.now() < goUntil;
      goUntil = 0;
      if (!key || !shortcutsOn()) return;
      const { allowed: may, onSearch: search, onHelp: show, push: open } = now.current;
      if (going) {
        const to = GO_KEYS.find((g) => g.key === key && may(g.href));
        if (to) { e.preventDefault(); open(to.href); }
        return;
      }
      if (key === "g") goUntil = Date.now() + GO_WINDOW_MS;
      else if (key === "/") { e.preventDefault(); search(); }
      else if (key === "?") { e.preventDefault(); show(true); }
      else if (key === "c" && may(NEW_RESOURCE_HREF)) { e.preventDefault(); open(NEW_RESOURCE_HREF); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  return help ? <ShortcutHelp allowed={allowed} onClose={() => onHelp(false)} /> : null;
}

function ShortcutHelp({ allowed, onClose }: { allowed: (href: string) => boolean; onClose: () => void }) {
  const t = useT();
  const [on, setOn] = useState(shortcutsOn);
  const rows: { keys: string[]; label: string }[] = [
    { keys: ["/"], label: t("nav.search") },
    ...(allowed(NEW_RESOURCE_HREF) ? [{ keys: ["c"], label: t("nav.newResource") }] : []),
    ...GO_KEYS.filter((g) => allowed(g.href)).map((g) => ({ keys: ["g", g.key], label: t(g.labelKey) })),
    { keys: ["?"], label: t("nav.shortcuts") },
  ];
  return (
    <Modal onClose={onClose} width={420} labelledBy="shortcuts-title">
      <h3 id="shortcuts-title" style={{ margin: "0 0 12px", fontSize: 16 }}>{t("nav.shortcuts")}</h3>
      <dl style={{ margin: 0, opacity: on ? 1 : 0.5 }}>
        {rows.map((r) => (
          <div key={r.keys.join()} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "7px 0", borderBottom: "1px solid var(--c-bd)", fontSize: 13 }}>
            <dt style={{ color: "var(--c-tx2)" }}>{r.label}</dt>
            <dd style={{ margin: 0, display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
              {r.keys.map((k, i) => (
                <span key={k} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  {i > 0 && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("nav.shortcutsThen")}</span>}
                  <kbd className="mono" style={{ minWidth: 22, textAlign: "center", padding: "2px 6px", fontSize: 12, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", background: "var(--c-el)", color: "var(--c-tx)" }}>{k}</kbd>
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      <label style={{ display: "flex", alignItems: "center", gap: 8, margin: "14px 0", fontSize: 13, minHeight: 32, cursor: "pointer" }}>
        <CheckInput checked={on} onChange={(e) => { setOn(e.target.checked); setShortcutsOn(e.target.checked); }} />
        {t("nav.shortcutsUse")}
      </label>
      <div style={{ display: "flex", justifyContent: "flex-end" }}><Btn variant="ghost" onClick={onClose}>{t("nav.shortcutsClose")}</Btn></div>
    </Modal>
  );
}
