"use client";

import { useId, type CSSProperties, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, HelpCircle, Info, XCircle, type LucideIcon } from "lucide-react";
import { useT } from "../i18n/provider";
import { CopyBtn } from "./copy-row";
import { ActivitySpinner } from "./ui";

/** How bad it is. `unknown` = could not be checked: never drawn or worded as fine. */
export type Severity = "danger" | "warn" | "info" | "unknown" | "run" | "ok";

const COLOR: Record<Severity, string> = {
  danger: "var(--c-r)",
  warn: "var(--c-am)",
  info: "var(--c-lapis)",
  unknown: "var(--c-tx2)",
  run: "var(--c-run)",
  ok: "var(--c-g)",
};
const ICON: Record<Exclude<Severity, "run">, LucideIcon> = { danger: XCircle, warn: AlertTriangle, info: Info, unknown: HelpCircle, ok: CheckCircle2 };

/** Icon + word of a severity: the state is never told by colour alone. `label` replaces the default word. */
export function SeverityMark({ severity, label }: { severity: Severity; label?: string }) {
  const t = useT();
  const Icon = severity === "run" ? null : ICON[severity];
  return (
    <span data-severity={severity} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: COLOR[severity], flexShrink: 0 }}>
      {Icon ? <Icon size={14} aria-hidden /> : <ActivitySpinner />}
      {label ?? t(`common.severity.${severity}`)}
    </span>
  );
}

/** One problem in a list: how bad, what it is about, one sentence, one action. Stacks on a phone. */
export function ProblemRow({
  severity,
  label,
  name,
  children,
  action,
}: {
  severity: Severity;
  label?: string;
  name: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <li style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 12px", padding: "12px 0", borderTop: "1px solid var(--c-bd)", listStyle: "none" }}>
      <div style={{ flex: "1 1 240px", minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 10px" }}>
          <SeverityMark severity={severity} label={label} />
          <span style={{ fontSize: 13, fontWeight: 600, color: "var(--c-tx)", overflowWrap: "anywhere", minWidth: 0 }}>{name}</span>
        </div>
        <span style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5, overflowWrap: "anywhere" }}>{children}</span>
      </div>
      {action && <div className="tg-row-action" style={{ flexShrink: 0 }}>{action}</div>}
    </li>
  );
}

/** A short explanation next to a setting or a result. The words stay in the text colour; only the edge and the icon carry the tone. */
export function NoteBox({ tone = "info", title, children, style }: { tone?: "info" | "warn" | "danger"; title?: string; children: ReactNode; style?: CSSProperties }) {
  const t = useT();
  const color = tone === "info" ? "var(--c-tx3)" : COLOR[tone];
  const Icon = tone === "info" ? Info : ICON[tone];
  return (
    <div role="note" aria-label={tone === "info" ? undefined : t(`common.severity.${tone}`)} data-tone={tone} style={{ display: "flex", gap: 10, padding: "10px 12px", border: "1px solid var(--c-bd)", borderLeft: `3px solid ${color}`, borderRadius: "var(--r1)", background: "var(--c-el)", fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)", ...style }}>
      <Icon size={16} color={color} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
      <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        {title && <strong style={{ display: "block", color: "var(--c-tx)", marginBottom: 2 }}>{title}</strong>}
        {children}
      </div>
    </div>
  );
}

/** A command or a path to copy. The whole value is on screen: it wraps instead of being cut off. */
export function CopyBox({ label, value, copyLabel }: { label: string; value: string; copyLabel?: string }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span id={id} style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)" }}>{label}</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-start" }}>
        <code className="mono" style={{ flex: "1 1 220px", minWidth: 0, fontSize: 12, lineHeight: 1.6, padding: "8px 10px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {value}
        </code>
        <CopyBtn text={value} label={copyLabel} />
      </div>
    </div>
  );
}
