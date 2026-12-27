"use client";

import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Badge } from "@/components/reui/badge";
import { formatPercent } from "../lib/format";
import { metricTone } from "../lib/fleet-view";

/** What a status can mean. Colour is never the only signal: the label always says it in words. */
export type StatusTone = "success" | "run" | "warning" | "danger" | "accent" | "neutral";

const TONE_VARIANT = {
  success: "success-light",
  run: "info-light",
  warning: "warning-light",
  danger: "destructive-light",
  accent: "primary-light",
  neutral: "outline",
} as const;

/** The status helpers of the panel (appColor, deploymentColor, serverColor …) answer with a theme token: this is its tone. */
const TONE_OF: Record<string, StatusTone> = {
  "var(--c-g)": "success",
  "var(--c-run)": "run",
  "var(--c-lapis)": "run",
  "var(--c-am)": "warning",
  "var(--c-r)": "danger",
  "var(--c-a)": "accent",
  "var(--c-tx)": "neutral",
  "var(--c-tx2)": "neutral",
  "var(--c-tx3)": "neutral",
};

/** The tone of a status colour, or null for a colour that is not a theme token. */
export function toneOf(color: string): StatusTone | null {
  return TONE_OF[color] ?? null;
}

/**
 * One status pill for the whole panel: the ReUI Badge in the light variant of its tone, a dot and the label. `busy` swaps
 * the dot for a spinner (work that runs or waits its turn), `icon` replaces the dot. Sizes: sm for dense rows, md default.
 */
export function StatusBadge({
  tone,
  children,
  busy = false,
  icon,
  size = "md",
  title,
  className,
  style,
}: {
  tone: StatusTone;
  children: ReactNode;
  busy?: boolean;
  icon?: ReactNode;
  size?: "sm" | "md";
  title?: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <Badge
      variant={TONE_VARIANT[tone]}
      radius="full"
      size={size === "sm" ? "default" : "lg"}
      data-tone={tone}
      title={title}
      className={cn("gap-1.5 px-2", tone === "neutral" && "text-muted-foreground", className)}
      style={style}
    >
      {icon ??
        (busy ? (
          <span
            aria-hidden
            data-testid="activity-spinner"
            className="tg-activity-spin size-2.5 shrink-0 rounded-full border-2 border-current border-t-transparent"
            style={{ animation: "spin 0.8s linear infinite" }}
          />
        ) : (
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
        ))}
      {children}
    </Badge>
  );
}

/**
 * A usage percentage in the same badge language: neutral below 80, amber from 80, red from 90 (metricTone). The number is
 * always printed, `label` names the metric, also for screen readers.
 */
export function UsageBadge({ value, label }: { value: number | null; label: string }) {
  const known = value !== null && Number.isFinite(value);
  const v = known ? Math.max(0, Math.min(100, Math.round(value))) : null;
  const text = v === null ? "—" : formatPercent(v);
  const m = metricTone(v);
  return (
    <StatusBadge
      tone={m === "crit" ? "danger" : m === "warn" ? "warning" : "neutral"}
      size="sm"
      className="tabular-nums"
      icon={<span className="font-normal">{label}</span>}
    >
      <span className={m === "ok" && v !== null ? "text-foreground" : undefined}>{text}</span>
    </StatusBadge>
  );
}
