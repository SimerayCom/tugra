/** Single-key shortcuts: what they are, when a key press counts as one, and whether this browser wants them. */

/** `g`, then this key, opens the page. The label is the page's own name in the sidebar. */
export const GO_KEYS: readonly { key: string; labelKey: string; href: string }[] = [
  { key: "d", labelKey: "nav.dashboard", href: "/dashboard" },
  { key: "h", labelKey: "nav.home", href: "/home" },
  { key: "p", labelKey: "nav.projects", href: "/projects" },
  { key: "a", labelKey: "nav.apps", href: "/apps" },
  { key: "b", labelKey: "nav.databases", href: "/databases" },
  { key: "s", labelKey: "nav.servers", href: "/servers" },
  { key: "m", labelKey: "nav.uptime", href: "/monitors" },
  { key: "t", labelKey: "nav.traffic", href: "/traffic" },
  { key: ",", labelKey: "nav.settings", href: "/settings" },
];
export const NEW_RESOURCE_HREF = "/resources/new";
/** How long after `g` the second key may come. */
export const GO_WINDOW_MS = 1500;

/** The key of a press that may be a shortcut; null while the person types, holds a modifier, works in a dialog, a menu or a terminal, or keeps a key down. */
export function shortcutKey(e: KeyboardEvent): string | null {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing || e.key.length !== 1) return null;
  const el = e.target instanceof Element ? e.target : null;
  if (el?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='combobox'], [role='listbox'], .xterm")) return null;
  // An open menu keeps the focus on its button, so ask the page, not the target.
  if (document.querySelector("[aria-modal='true'], [role='menu']")) return null;
  return e.key.toLowerCase();
}

const OFF_KEY = "tugra.shortcuts.off";
export function shortcutsOn(): boolean {
  try { return localStorage.getItem(OFF_KEY) !== "1"; } catch { return true; }
}
export function setShortcutsOn(on: boolean): void {
  try { if (on) localStorage.removeItem(OFF_KEY); else localStorage.setItem(OFF_KEY, "1"); } catch { /* storage is blocked: the default stays */ }
}
