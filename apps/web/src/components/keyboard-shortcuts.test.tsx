import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "../i18n/provider";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }), usePathname: () => "/apps" }));
import { GO_KEYS, GO_WINDOW_MS } from "../lib/shortcuts";
import { KeyboardShortcuts } from "./keyboard-shortcuts";
import { NAV } from "./shell";
import { useUnsavedChanges } from "../hooks/useUnsavedChanges";
import { ConfirmProvider } from "./confirm";

const search = vi.fn();
function Panel({ allowed = () => true }: { allowed?: (href: string) => boolean }) {
  const [help, setHelp] = useState(false);
  return (
    <I18nProvider>
      <input aria-label="field" />
      <textarea aria-label="area" />
      <select aria-label="pick" />
      <div aria-label="edit" contentEditable suppressContentEditableWarning />
      <button aria-label="menu button" />
      <div className="xterm" data-testid="term" tabIndex={0} />
      <KeyboardShortcuts allowed={allowed} onSearch={search} help={help} onHelp={setHelp} />
    </I18nProvider>
  );
}
const press = (key: string, target: Element = document.body, more: object = {}) => fireEvent.keyDown(target, { key, ...more });

beforeEach(() => { push.mockReset(); search.mockReset(); localStorage.clear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("KeyboardShortcuts", () => {
  it("g then a letter opens the page, only straight after", () => {
    vi.useFakeTimers();
    render(<Panel />);
    press("g"); press("s");
    expect(push).toHaveBeenLastCalledWith("/servers");
    press("s"); // no g before it
    press("g"); press("x"); press("s"); // another key ends it
    press("g"); vi.advanceTimersByTime(GO_WINDOW_MS + 1); press("s");
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("c starts a new resource, / searches, ? lists the keys", () => {
    render(<Panel />);
    press("c");
    expect(push).toHaveBeenCalledWith("/resources/new");
    press("/");
    expect(search).toHaveBeenCalledTimes(1);
    press("?", document.body, { shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    press("c"); // not behind a dialog
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("leaves typing, a terminal, a browser shortcut and a held key alone", () => {
    render(<Panel />);
    for (const label of ["field", "area", "pick", "edit"]) press("c", screen.getByLabelText(label));
    press("c", screen.getByTestId("term"));
    for (const more of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { repeat: true }, { isComposing: true }]) press("c", document.body, more);
    press("g"); press("s", screen.getByLabelText("field")); press("s");
    expect(push).not.toHaveBeenCalled();
  });

  it("is quiet while a menu is open, although the focus is on its button", () => {
    render(<><Panel /><div role="menu" data-testid="menu" /></>);
    press("c", screen.getByLabelText("menu button"));
    press("g"); press("s");
    expect(push).not.toHaveBeenCalled();
  });

  it("asks before it leaves unsaved changes", async () => {
    const Dirty = () => { useUnsavedChanges(true); return null; };
    render(<I18nProvider><ConfirmProvider><Dirty /><Panel /></ConfirmProvider></I18nProvider>);
    press("c");
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it("opens no page the mode does not have, and does not list it", () => {
    render(<Panel allowed={(href) => href === "/home" || href === "/settings"} />);
    press("g"); press("s"); press("c");
    expect(push).not.toHaveBeenCalled();
    press("g"); press("h");
    expect(push).toHaveBeenCalledWith("/home");
    press("?");
    expect(screen.queryByText("Servers")).toBeNull();
    expect(screen.getByText("Settings")).toBeTruthy();
  });

  it("can be switched off, and stays off", () => {
    const { unmount } = render(<Panel />);
    press("?");
    fireEvent.click(screen.getByRole("checkbox", { name: "Use single-key shortcuts in this browser" }));
    unmount();
    render(<Panel />);
    press("c"); press("?"); press("g"); press("s");
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("every page key is a sidebar page and used once", () => {
    const pages = NAV.flatMap((g) => g.items.map((i) => [`nav.${i.key}`, i.href].join()));
    for (const g of GO_KEYS) expect(pages).toContain([g.labelKey, g.href].join());
    expect(new Set(GO_KEYS.map((g) => g.key)).size).toBe(GO_KEYS.length);
  });
});
