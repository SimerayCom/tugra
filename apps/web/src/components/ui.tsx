"use client";

import Link from "next/link";
import { ArrowLeft, type LucideIcon } from "lucide-react";
import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Badge as ReuiBadge } from "@/components/reui/badge";
import { Button, buttonVariants } from "@/components/shadcn/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/shadcn/empty";
import { StatusBadge, toneOf } from "./status-badge";
import type { ServerStatus } from "../lib/types";
import { useT } from "../i18n/provider";

/** Back-to-list link for detail pages (sub-routes have no other way back). */
export function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      className="tg-link"
      style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, marginBottom: 14 }}
    >
      <ArrowLeft size={15} /> {label}
    </Link>
  );
}

type BtnVariant = "primary" | "ghost" | "danger" | "dangerGhost";

/** The panel's four buttons on the shadcn Button: one gold primary per view, an outline for the rest, a solid red for the
 *  confirmed destructive step, and a quiet red (label, faint wash, border) for destructive actions in rows and toolbars. */
const BTN_VARIANT = { primary: "default", ghost: "outline", danger: "default", dangerGhost: "destructive" } as const;
const BTN_EXTRA: Record<BtnVariant, string> = {
  primary: "",
  // The outline names no text colour of its own: without one the label would keep the dark ink of the gold default.
  ghost: "bg-(--c-el) text-foreground dark:bg-(--c-el) border-border dark:border-border",
  danger: "bg-(--c-danger-fill) text-(--c-on-danger) not-disabled:hover:bg-(--c-danger-fill)/85",
  dangerGhost: "",
};

/** The button look for anything that is not a Btn (a download link, for one). Long labels wrap instead of leaving the screen. */
export function btnClass(variant: BtnVariant, className?: string): string {
  return cn("tg-btn", buttonVariants({ variant: BTN_VARIANT[variant], size: "lg" }), "h-auto min-h-9 shrink cursor-pointer px-3 py-1.5 whitespace-normal no-underline", BTN_EXTRA[variant], className);
}

export function Btn({
  variant = "primary",
  // Default to "button" so a <Btn onClick> inside a <form> doesn't ALSO submit
  // the form (that double-fired mutations). Submit buttons pass type="submit".
  type = "button",
  icon: Icon,
  iconTone,
  loading = false,
  children,
  style,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant;
  // Optional leading lucide icon, rendered before the label (decorative, aria-hidden).
  icon?: LucideIcon;
  // Tint ONLY the leading icon with a semantic hue so a lifecycle action reads at a glance, while
  // the button chrome stays quiet (Coolify-style coloured icons without a shouting fill).
  iconTone?: "success" | "warn" | "danger";
  // Show a spinner in place of the icon and mark the button aria-busy + disabled (keeps the label).
  loading?: boolean;
}) {
  const isDisabled = rest.disabled || loading;
  // A tone only makes sense on the quiet (ghost) chromes. On a solid fill the icon must stay the fill's
  // contrast colour: amber on the gold primary fill, or red on the danger fill, is invisible (the Restart
  // icon vanished on the app header's gold primary button).
  const solid = variant === "primary" || variant === "danger";
  const toneColor = solid ? undefined : iconTone === "success" ? "var(--c-g)" : iconTone === "warn" ? "var(--c-am)" : iconTone === "danger" ? "var(--c-r)" : undefined;
  return (
    <Button type={type} data-variant={variant} className={btnClass(variant, className)} aria-busy={loading || undefined} style={style} {...rest} disabled={isDisabled}>
      {loading ? (
        <span aria-hidden style={{ width: 14, height: 14, flexShrink: 0, border: "2px solid currentColor", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.7s linear infinite", opacity: 0.85 }} />
      ) : (
        Icon && <Icon size={14} aria-hidden style={{ flexShrink: 0, ...(toneColor ? { color: toneColor } : {}) }} />
      )}
      {children}
    </Button>
  );
}

/** A one-line "working on it" status with a small spinner, announced to screen readers. */
export function Working({ text }: { text: string }) {
  return (
    <p role="status" aria-live="polite" style={{ margin: 0, display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.5 }}>
      <span aria-hidden style={{ width: 12, height: 12, flexShrink: 0, border: "2px solid currentColor", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.7s linear infinite", opacity: 0.8 }} />
      {text}
    </p>
  );
}

/** A real <a> (next/link) with Btn chrome — for "New X" calls to action that navigate. */
export function LinkBtn({
  href,
  variant = "primary",
  icon: Icon,
  children,
  style,
  onClick,
}: {
  href: string;
  variant?: Exclude<BtnVariant, "danger" | "dangerGhost">;
  icon?: LucideIcon;
  children: ReactNode;
  style?: CSSProperties;
  onClick?: () => void;
}) {
  return (
    <Link href={href} data-slot="button" data-variant={variant} className={btnClass(variant)} onClick={onClick} style={style}>
      {Icon && <Icon size={14} aria-hidden className="shrink-0" />}
      {children}
    </Link>
  );
}

/** The panel surface: a hairline border on the card colour. Padding stays with the caller. */
export function Card({
  children,
  style,
  id,
  className,
}: {
  children: ReactNode;
  style?: CSSProperties;
  id?: string; // optional anchor target (e.g. deep-link #wildcard)
  className?: string;
}) {
  return (
    <div id={id} data-slot="card" className={cn("tg-card rounded-xl border bg-card text-card-foreground", className)} style={style}>
      {children}
    </div>
  );
}

export function Spinner() {
  const t = useT();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      style={{
        width: 18,
        height: 18,
        border: "2px solid var(--c-bd)",
        borderTopColor: "var(--c-run)",
        borderRadius: "50%",
        animation: "spin 0.7s linear infinite",
      }}
    >
      <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}

/** Small decorative spinner for in-progress rows (RUNNING / QUEUED); the row's text label carries the meaning. */
export function ActivitySpinner({ size = 12 }: { size?: number }) {
  return (
    <span
      aria-hidden
      data-testid="activity-spinner"
      className="tg-activity-spin"
      style={{
        display: "inline-block",
        width: size,
        height: size,
        flexShrink: 0,
        border: "2px solid currentColor",
        borderTopColor: "transparent",
        borderRadius: "50%",
        animation: "spin 0.8s linear infinite",
      }}
    />
  );
}

/**
 * Liveness dot. online = green with a soft pulse, stale = amber (the server is marked online but its newest signal
 * is old), pending = amber ring (enrolled but never connected), offline = red. The pulse is CSS-only and switched
 * off by `prefers-reduced-motion` (see .tg-dot in globals.css). The state is also announced as text, never colour alone.
 */
export function StatusDot({ status, stale = false }: { status: ServerStatus; stale?: boolean }) {
  const t = useT();
  const state = status === "ONLINE" && stale ? "stale" : (status.toLowerCase() as "online" | "pending" | "offline");
  const label = t(`common.liveness.${state}`);
  return <span role="img" aria-label={label} title={label} className={`tg-dot tg-dot-${state}`} data-liveness={state} />;
}

/** The status pill (RUNNING / OFFLINE / SUCCESS …). `color` is what the status helpers answer with, a theme token; `busy` shows a spinner. */
export function StatusPill({ label, color, busy, size = "sm" }: { label: string; color: string; busy?: boolean; size?: "sm" | "md" }) {
  const tone = toneOf(color);
  return (
    <StatusBadge tone={tone ?? "neutral"} busy={busy} size={size} style={tone ? undefined : { color }}>
      {label}
    </StatusBadge>
  );
}

/** Card with a title + optional description and right slot. */
export function SectionCard({
  title,
  desc,
  right,
  footer,
  children,
  style,
  id,
}: {
  title?: string;
  desc?: string;
  right?: ReactNode;
  // Optional action bar (e.g. FormActions) rendered under the body, separated by a hairline.
  footer?: ReactNode;
  children: ReactNode;
  style?: CSSProperties;
  // Optional anchor target for a deep link (e.g. #wildcard), forwarded to the card's root element.
  id?: string;
}) {
  return (
    <Card id={id} className="mb-4 p-4" style={style}>
      {(title || right) && (
        <div className={cn("flex items-center gap-2.5", desc ? "mb-1" : "mb-3")}>
          {/* A real heading, so the card is a landmark for assistive tech. */}
          {title && <h3 className="m-0 min-w-0 flex-1 text-sm font-semibold tracking-tight">{title}</h3>}
          {right}
        </div>
      )}
      {desc && <p className="m-0 mb-3 text-xs text-muted-foreground">{desc}</p>}
      {children}
      {footer && <div className="mt-3.5 border-t pt-3.5">{footer}</div>}
    </Card>
  );
}

/**
 * Centred placeholder for empty lists/sections. Backward compatible: passing
 * only children renders them as the description (the old behaviour). Add an
 * icon + title + action (CTA) for a friendlier first-run state.
 */
export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon?: LucideIcon;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Empty className="px-6 py-10">
      <EmptyHeader>
        {Icon && (
          <EmptyMedia variant="icon">
            <Icon aria-hidden />
          </EmptyMedia>
        )}
        {title && <EmptyTitle>{title}</EmptyTitle>}
        {children && <EmptyDescription>{children}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

const BADGE_TONE = {
  muted: "outline",
  gold: "primary-light",
  lapis: "info-light",
  danger: "destructive-light",
  warn: "warning-light",
  ok: "success-light",
  run: "info-light",
} as const;

/** Small state or label badge (the ReUI Badge: light variants for states, outline for neutral). */
export function Badge({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  /** `run` = in progress (queued, building, checking): never the warning tone */
  tone?: "muted" | "gold" | "lapis" | "danger" | "warn" | "ok" | "run";
}) {
  return (
    <ReuiBadge variant={BADGE_TONE[tone]} data-tone={tone} className={cn("h-auto min-h-5 whitespace-normal", tone === "muted" && "text-muted-foreground")}>
      {children}
    </ReuiBadge>
  );
}
