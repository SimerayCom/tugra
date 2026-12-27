"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type FocusEvent } from "react";
import { ChevronDown, Ellipsis, type LucideIcon } from "lucide-react";
import { safeExternalUrl } from "../lib/external-link";
import { useDismiss } from "../lib/use-dismiss";
import { cn } from "@/lib/cn";
import { Button } from "@/components/shadcn/button";
import { btnClass } from "./ui";

export interface MenuItem {
  key: string;
  label: string;
  icon?: LucideIcon;
  /** Icon tint matching Btn.iconTone, so a lifecycle action reads at a glance. */
  tone?: "success" | "warn" | "danger";
  /** Red label for a destructive action. */
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  /** Render the item as a real link (opens in a new tab) so Ctrl/Cmd-click and "copy link" work. Only http(s)
   *  URLs are ever linked; anything else falls back to a plain button, and `onSelect` is optional with an href. */
  href?: string;
  onSelect?: () => void;
}

/**
 * Accessible overflow ("…") menu. A single hand-rolled copy of this lived in the app- and database-detail
 * headers with no keyboard support; this primitive implements the ARIA menu-button pattern:
 *  - trigger: aria-haspopup="menu" + aria-expanded + aria-controls; ArrowDown/Up open (first/last item)
 *  - open focuses the first item; ArrowUp/Down roam with wraparound, Home/End jump
 *  - disabled items are aria-disabled but stay FOCUSABLE (so their "why" title is reachable, and live
 *    disabled flags never drop focus to <body>); activating one is a no-op
 *  - Enter/Space select (native button click); Escape and Tab close and return focus to the trigger
 *  - outside pointer-down (useDismiss) and focus leaving the menu (onBlur) both close it
 * Items carry their own icon/tone/danger; the menu owns only open state and focus. An item with an `href` is a
 * real anchor (new tab); a `trigger` renders a labelled button instead of the bare "…" icon.
 */
export function Menu({
  items,
  label,
  align = "end",
  size = 16,
  trigger,
}: {
  items: MenuItem[];
  /** Accessible name for the trigger and the menu. */
  label: string;
  /** Which edge the popover aligns to (default: right/end). */
  align?: "start" | "end";
  size?: number;
  /** Labelled button trigger (icon + text + chevron) instead of the bare "…" icon button. */
  trigger?: { label: string; icon?: LucideIcon };
}) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  // Latest items/length read without making the open-effect depend on the (new-every-render) array.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // ArrowUp on the trigger opens onto the LAST item; everything else opens onto the first.
  const openToLast = useRef(false);
  const menuId = useId();

  useDismiss(open, wrapRef, () => setOpen(false));

  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  // A trigger can wrap to the other side of a phone, so the list is moved back into the page area when it would leave it.
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!open || !pop) return;
    const page = wrapRef.current?.closest(".tg-main") ?? document.documentElement;
    const left = page.getBoundingClientRect().left + 8;
    const right = left + page.clientWidth - 16; // without the scrollbar
    const box = pop.getBoundingClientRect();
    const dx = Math.max(left - box.left, Math.min(0, right - box.right)); // too wide for the page: the start stays visible
    if (dx) pop.style.translate = `${dx}px 0`;
  }, [open]);

  // On open, move focus to the first (or last, for ArrowUp) item.
  useEffect(() => {
    if (!open) return;
    const n = itemsRef.current.length;
    if (n === 0) return;
    const idx = openToLast.current ? n - 1 : 0;
    openToLast.current = false;
    setActiveIdx(idx);
    itemRefs.current[idx]?.focus();
  }, [open]);

  const move = (dir: 1 | -1 | "home" | "end") => {
    const n = items.length;
    if (n === 0) return;
    const next = dir === "home" ? 0 : dir === "end" ? n - 1 : (activeIdx + dir + n) % n;
    setActiveIdx(next);
    itemRefs.current[next]?.focus();
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); move(1); break;
      case "ArrowUp": e.preventDefault(); move(-1); break;
      case "Home": e.preventDefault(); move("home"); break;
      case "End": e.preventDefault(); move("end"); break;
      // Keep Escape from also closing a parent modal, then hand focus back to the trigger.
      case "Escape": e.preventDefault(); e.stopPropagation(); close(true); break;
      // Close and return focus to the trigger, but let the browser's own Tab then move on from there.
      case "Tab": close(true); break;
      // A focused anchor only activates natively on Enter; give it Space like a button.
      case " ":
        if (e.target instanceof HTMLAnchorElement) { e.preventDefault(); e.target.click(); }
        break;
      default: break;
    }
  };

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (open) return;
    if (e.key === "ArrowDown") { e.preventDefault(); openToLast.current = false; setOpen(true); }
    else if (e.key === "ArrowUp") { e.preventDefault(); openToLast.current = true; setOpen(true); }
  };

  // Close when focus leaves the menu entirely (programmatic focus move, SR virtual cursor, etc.), without
  // stealing focus. Selecting / Esc / Tab already move focus to the trigger (inside the wrapper), so this
  // never fights them.
  const onWrapBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (open && !wrapRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
  };

  const select = (it: MenuItem) => {
    if (it.disabled) return;
    close(true);
    it.onSelect?.();
  };

  const toneColor = (tone?: string) =>
    tone === "success" ? "var(--c-g)" : tone === "warn" ? "var(--c-am)" : tone === "danger" ? "var(--c-r)" : undefined;

  // An empty menu would be invalid ARIA (role=menu with no menuitems); render nothing.
  if (items.length === 0) return null;

  return (
    <div ref={wrapRef} onBlur={onWrapBlur} style={{ position: "relative", display: "inline-flex" }}>
      <Button
        ref={triggerRef}
        variant={trigger ? "outline" : "ghost"}
        size={trigger ? "lg" : "icon"}
        className={trigger ? btnClass("ghost") : "tg-iconbtn cursor-pointer p-1.5"}
        aria-label={trigger ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? close(true) : setOpen(true))}
        onKeyDown={onTriggerKeyDown}
      >
        {trigger ? (
          <>
            {trigger.icon && <trigger.icon size={14} aria-hidden />}
            {trigger.label}
            <ChevronDown size={13} aria-hidden />
          </>
        ) : (
          <Ellipsis size={size} aria-hidden />
        )}
      </Button>
      {open && (
        <div
          ref={popRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
          className={cn("absolute top-[calc(100%+4px)] z-20 flex w-max max-w-[calc(100vw-16px)] min-w-45 flex-col gap-0.5 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md", align === "end" ? "right-0" : "left-0")}
        >
          {items.map((it, i) => {
            const href = safeExternalUrl(it.href);
            const common = {
              ref: (el: HTMLElement | null) => {
                itemRefs.current[i] = el;
              },
              role: "menuitem" as const,
              tabIndex: i === activeIdx ? 0 : -1,
              "aria-disabled": it.disabled || undefined,
              title: it.title,
              onFocus: () => setActiveIdx(i),
              className: cn(
                "tg-menuitem inline-flex h-auto min-h-8 w-full items-center justify-start gap-2 rounded-md border border-transparent px-2.5 py-1.5 text-left text-[13px] font-medium whitespace-normal no-underline pointer-coarse:min-h-11",
                it.danger ? "text-(--c-r) not-disabled:hover:text-(--c-r)" : "text-foreground",
                it.disabled ? "cursor-default opacity-50" : "cursor-pointer",
              ),
            };
            const content = (
              <>
                {it.icon && <it.icon size={14} aria-hidden style={{ flexShrink: 0, color: it.danger ? "var(--c-r)" : toneColor(it.tone) }} />}
                {it.label}
              </>
            );
            // A link item navigates natively (so Ctrl/Cmd-click and copy-link work); clicking just closes the menu.
            return href && !it.disabled ? (
              <a key={it.key} {...common} href={href} target="_blank" rel="noopener noreferrer" onClick={() => { close(true); it.onSelect?.(); }}>
                {content}
              </a>
            ) : (
              <Button key={it.key} variant="ghost" {...common} onClick={() => select(it)}>
                {content}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
