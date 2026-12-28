"use client";

import Link from "next/link";
import { ChevronRight, type LucideIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import type { Crumb } from "../lib/breadcrumb";
import { StatusPill } from "./ui";
import { EntityDot } from "./entity-identity";

/** Detail-page header: breadcrumb + title + status + actions, with an optional meta row. */
export function PageHeader({
  breadcrumb,
  title,
  icon,
  status,
  badge,
  accent,
  actions,
  children,
}: {
  breadcrumb?: Crumb[];
  title: ReactNode;
  icon?: ReactNode;
  status?: { label: string; color: string };
  badge?: ReactNode;
  /** Team / project identity colour: marks the current crumb and the title with a dot. */
  accent?: string | null;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div style={{ marginBottom: 20 }}>
      {breadcrumb && breadcrumb.length > 0 && (
        <nav style={{ display: "flex", alignItems: "center", gap: 4, marginBottom: 10, flexWrap: "wrap" }}>
          {breadcrumb.map((b, i) => {
            const last = i === breadcrumb.length - 1;
            return (
              <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, overflowWrap: "anywhere" }}>
                {b.href && !last ? (
                  <Link href={b.href} className="tg-link" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <EntityDot color={b.color} size={7} />
                    {b.label}
                  </Link>
                ) : (
                  <span aria-current={last ? "page" : undefined} style={{ fontSize: 12, color: last ? "var(--c-tx2)" : "var(--c-tx3)", display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <EntityDot color={last ? accent ?? b.color : b.color} size={7} />
                    {b.label}
                  </span>
                )}
                {!last && <ChevronRight size={13} color="var(--c-tx3)" />}
              </span>
            );
          })}
        </nav>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        {icon && (
          <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-(--c-tile)">
            {icon}
          </span>
        )}
        <h1 className="m-0 inline-flex min-w-0 items-center gap-2 text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
          <EntityDot color={accent} size={11} />
          {title}
        </h1>
        {status && <StatusPill label={status.label} color={status.color} />}
        {badge}
        <div style={{ flex: 1, minWidth: 12 }} />
        {actions && <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{actions}</div>}
      </div>
      {children && <div style={{ marginTop: 8 }}>{children}</div>}
    </div>
  );
}

/**
 * List/index-page title block: h1 + optional subtitle on the left, an optional right-aligned actions
 * slot (primary "New X" button etc.). Sibling of PageHeader (the detail-page header) — same h1 weight,
 * so every top-level page opens the same way. Wraps on narrow screens instead of squeezing the title.
 */
export function PageTitle({
  icon: Icon,
  title,
  subtitle,
  actions,
  style,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap", marginBottom: 22, ...style }}>
      <div style={{ flex: 1, minWidth: 200 }}>
        <h1 className="m-0 flex flex-wrap items-center gap-2 text-xl font-semibold tracking-tight">
          {Icon && <Icon size={20} color="var(--c-a)" aria-hidden />}
          {title}
        </h1>
        {subtitle && <p className="m-0 mt-0.5 text-sm text-muted-foreground">{subtitle}</p>}
      </div>
      {actions && <div style={{ display: "flex", gap: 8, flexWrap: "wrap", flexShrink: 0 }}>{actions}</div>}
    </div>
  );
}
