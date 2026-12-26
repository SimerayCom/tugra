"use client";

import Link from "next/link";
import { ArrowLeft, type LucideIcon } from "lucide-react";
import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from "react";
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

/** Button chrome shared by Btn and LinkBtn so a link styled as a button never drifts from a real one. */
export function btnChrome(variant: BtnVariant, disabled: boolean): CSSProperties {
  const base: CSSProperties = {
    fontFamily: "inherit",
    fontSize: 13,
    fontWeight: 600,
    padding: "8px 14px",
    borderRadius: "var(--r1)",
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.5 : 1,
    border: "1px solid transparent",
    transition: "filter .15s, transform .05s",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  };
  const variants: Record<string, CSSProperties> = {
    primary: { background: "var(--c-a)", color: "var(--c-on-a)" },
    ghost: {
      background: "var(--c-el)",
      color: "var(--c-tx)",
      border: "1px solid var(--c-bd)",
    },
    danger: { background: "var(--c-danger-fill)", color: "var(--c-on-danger)" },
    // Quiet destructive: red label + icon (via currentColor) on the normal ghost chrome. For
    // destructive actions in dense rows/toolbars where a solid-red fill would shout and sit
    // dangerously next to a primary button. The real guard stays the confirm step.
    dangerGhost: {
      // Faint red wash + red border so destructive actions read as "danger" at a glance (not just on
      // hover) without the shout of a solid-red fill. The real guard stays the confirm step.
      background: "color-mix(in srgb, var(--c-r) 8%, var(--c-el))",
      color: "var(--c-r)",
      border: "1px solid color-mix(in srgb, var(--c-r) 35%, var(--c-bd))",
    },
  };
  return { ...base, ...variants[variant] };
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
  const chrome = btnChrome(variant, isDisabled);
  return (
    <button type={type} className={["tg-btn", className].filter(Boolean).join(" ")} aria-busy={loading || undefined} style={{ ...chrome, ...style }} {...rest} disabled={isDisabled}>
      {loading ? (
        <span aria-hidden style={{ width: 14, height: 14, flexShrink: 0, border: "2px solid currentColor", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.7s linear infinite", opacity: 0.85 }} />
      ) : (
        Icon && <Icon size={14} aria-hidden style={{ flexShrink: 0, ...(toneColor ? { color: toneColor } : {}) }} />
      )}
      {children}
    </button>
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
  children,
  style,
  onClick,
}: {
  href: string;
  variant?: Exclude<BtnVariant, "danger" | "dangerGhost">;
  children: ReactNode;
  style?: CSSProperties;
  onClick?: () => void;
}) {
  return (
    <Link href={href} className="tg-btn" onClick={onClick} style={{ ...btnChrome(variant, false), textDecoration: "none", ...style }}>
      {children}
    </Link>
  );
}

export function Card({
  children,
  style,
  id,
}: {
  children: ReactNode;
  style?: CSSProperties;
  id?: string; // optional anchor target (e.g. deep-link #wildcard)
}) {
  return (
    <div
      id={id}
      className="tg-card"
      style={{
        background: "var(--c-sb)",
        border: "1px solid var(--c-bd)",
        borderRadius: "var(--r2)",
        ...style,
      }}
    >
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

/** Coloured status dot + label (RUNNING / OFFLINE / SUCCESS …). */
export function StatusPill({ label, color }: { label: string; color: string }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color }}>
      <span style={{ width: 8, height: 8, borderRadius: "50%", background: color, boxShadow: `0 0 0 3px color-mix(in srgb, ${color} 14%, transparent)` }} />
      {label}
    </span>
  );
}

/** Card with a consistent uppercase title + optional description and right slot. */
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
    <Card id={id} style={{ padding: 16, marginBottom: 16, ...style }}>
      {(title || right) && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: desc ? 4 : 12 }}>
          {title && (
            // A real heading (was a styled <div>) so the card is a landmark for assistive tech.
            <h3 style={{ margin: 0, fontSize: 11, fontWeight: 700, color: "var(--c-tx3)", textTransform: "uppercase", letterSpacing: "0.05em", flex: 1 }}>
              {title}
            </h3>
          )}
          {right}
        </div>
      )}
      {desc && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{desc}</p>}
      {children}
      {footer && <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--c-bd)" }}>{footer}</div>}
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
    <div style={{ padding: "44px 28px", textAlign: "center" }}>
      {Icon && (
        <div style={{ width: 44, height: 44, borderRadius: 12, background: "var(--c-el)", border: "1px solid var(--c-bd)", display: "inline-flex", alignItems: "center", justifyContent: "center", marginBottom: 14 }}>
          <Icon size={20} color="var(--c-tx3)" />
        </div>
      )}
      {title && <div style={{ fontSize: 15, fontWeight: 600, color: "var(--c-tx)", marginBottom: 4 }}>{title}</div>}
      {children && <div style={{ fontSize: 13, color: "var(--c-tx3)", maxWidth: 380, margin: "0 auto", lineHeight: 1.5 }}>{children}</div>}
      {action && <div style={{ marginTop: 16 }}>{action}</div>}
    </div>
  );
}

export function Badge({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  /** `run` = in progress (queued, building, checking): never the warning tone */
  tone?: "muted" | "gold" | "lapis" | "danger" | "warn" | "ok" | "run";
}) {
  const tones: Record<string, CSSProperties> = {
    muted: { background: "var(--c-el)", color: "var(--c-tx3)" },
    gold: { background: "var(--c-ad)", color: "var(--c-a)" },
    lapis: { background: "color-mix(in srgb, var(--c-lapis) 10%, transparent)", color: "var(--c-lapis)" },
    danger: { background: "color-mix(in srgb, var(--c-r) 10%, transparent)", color: "var(--c-r)" },
    warn: { background: "color-mix(in srgb, var(--c-am) 10%, transparent)", color: "var(--c-am)" },
    ok: { background: "color-mix(in srgb, var(--c-g) 10%, transparent)", color: "var(--c-g)" },
    run: { background: "color-mix(in srgb, var(--c-run) 10%, transparent)", color: "var(--c-run)" },
  };
  return (
    <span
      style={{
        fontSize: "var(--fs-xs)",
        fontWeight: 700,
        letterSpacing: "0.04em",
        padding: "2px 7px",
        borderRadius: 6,
        textTransform: "uppercase",
        ...tones[tone],
      }}
    >
      {children}
    </span>
  );
}
