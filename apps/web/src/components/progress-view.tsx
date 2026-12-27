"use client";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { CheckCircle2, CircleDashed, Loader2, XCircle } from "lucide-react";
import { useT } from "../i18n/provider";
import { formatUnit } from "../lib/format";

/** One line's result as the caller words it: text and a tone. */
export interface RunResult {
  text: string;
  tone?: "ok" | "warn" | "bad" | "muted";
  detail?: string;
}

export type ProgressState = "pending" | "running" | "done" | "failed" | "halted";

/** One line of a long run, as plain data: any flow can fill this in. */
export interface ProgressItem {
  id: string;
  name: string;
  state: ProgressState;
  result?: RunResult | null;
  startedAt?: string;
  finishedAt?: string;
  /** Staged runs: 0 is the canary. */
  stage?: number;
  /** Live log text of this line; shown collapsed. */
  log?: string;
}

export interface ProgressData {
  items: ProgressItem[];
  total: number;
  done: number;
  failed: number;
  skipped?: number;
  startedAt?: string;
  finishedAt?: string;
  /** Paused, not ended: the clock stands here until it goes on. */
  pausedAt?: string;
  /** Ended, for a run that keeps no time of its end: reads as finished, with no duration. */
  over?: boolean;
  haltedReason?: string;
  /** A person stopped it: said as such, not as a problem. */
  stopped?: boolean;
  staged?: boolean;
}

const TONE: Record<NonNullable<RunResult["tone"]>, string> = { ok: "var(--c-g)", warn: "var(--c-am)", bad: "var(--c-r)", muted: "var(--c-tx3)" };
const ORDER: Record<ProgressState, number> = { running: 0, failed: 1, pending: 2, halted: 3, done: 4 };

export function seconds(from: string | undefined, to: string | undefined): number | null {
  if (!from) return null;
  const s = Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000);
  return Number.isFinite(s) ? Math.max(0, s) : null;
}

export function fmtDur(s: number | null): string {
  if (s == null) return "";
  return s < 60 ? formatUnit(s, "second") : `${formatUnit(Math.floor(s / 60), "minute")} ${formatUnit(s % 60, "second")}`;
}

/**
 * Seconds left, from the mean duration of the finished lines and how many run side by side. Null until two lines have
 * finished, for a finished run and for a run that stopped early.
 */
export function estimateLeft(data: ProgressData, now: number = Date.now()): number | null {
  if (data.finishedAt || data.over || data.pausedAt || data.haltedReason || data.items.some((i) => i.state === "halted")) return null;
  const spans = data.items
    .filter((i) => (i.state === "done" || i.state === "failed") && i.startedAt && i.finishedAt)
    .map((i) => Math.max(0, Date.parse(i.finishedAt!) - Date.parse(i.startedAt!)) / 1000);
  if (spans.length < 2) return null;
  const mean = spans.reduce((a, b) => a + b, 0) / spans.length;
  const running = data.items.filter((i) => i.state === "running");
  const rest = running.map((i) => Math.max(0, mean - (i.startedAt ? (now - Date.parse(i.startedAt)) / 1000 : 0)));
  const work = data.items.filter((i) => i.state === "pending").length * mean + rest.reduce((a, b) => a + b, 0);
  const left = Math.round(Math.max(work / Math.max(1, running.length), ...rest));
  return left > 0 ? left : null;
}

/** The shared bar. Without a countable total it slides and announces no value. */
export function ProgressBar({ value, max, label, indeterminate, color = "var(--c-g)", height = 6, track = "var(--c-el)", fillTestId, style }: {
  value: number;
  max: number;
  label: string;
  indeterminate?: boolean;
  color?: string;
  height?: number;
  track?: string;
  fillTestId?: string;
  style?: CSSProperties;
}) {
  const pct = max ? Math.round((value / max) * 100) : 100;
  return (
    <div
      role="progressbar"
      aria-valuemin={indeterminate ? undefined : 0}
      aria-valuemax={indeterminate ? undefined : max}
      aria-valuenow={indeterminate ? undefined : value}
      aria-label={label}
      style={{ position: "relative", height, borderRadius: height / 2, background: track, overflow: "hidden", ...style }}
    >
      {indeterminate ? (
        <>
          <style>{`@keyframes tg-progress-slide { 0% { left: -40%; } 100% { left: 100%; } } @media (prefers-reduced-motion: reduce) { .tg-progress-slide { animation-duration: 4s !important; } }`}</style>
          <div className="tg-progress-slide" style={{ position: "absolute", top: 0, bottom: 0, width: "40%", background: color, animation: "tg-progress-slide 1.4s ease-in-out infinite" }} />
        </>
      ) : (
        <div data-testid={fillTestId} style={{ width: `${pct}%`, height: "100%", background: color, transition: "width 0.3s" }} />
      )}
    </div>
  );
}

/** Re-render once a second while something is moving, so the elapsed times count. */
function useTick(active: boolean): void {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const h = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(h);
  }, [active]);
}

/**
 * Live progress of a long run from plain data: counts (or a title), a bar, the time so far and left, and one line per item with
 * its own duration, short result and log. When the run ends the same view is the summary. Only the counts are announced to
 * screen readers, never the ticking times.
 */
export function ProgressView({ data, title, indeterminate, steps, bar, keepOrder, summaryOnly, footer }: {
  data: ProgressData;
  /** Replaces the "X of N" line, for a run with nothing to count. */
  title?: string;
  indeterminate?: boolean;
  /** The lines are the steps of one operation, done in order: the header says which step it is on. */
  steps?: boolean;
  /** A finer measure than the lines done (bytes, per cent) for the bar. */
  bar?: { value: number; max: number };
  keepOrder?: boolean;
  /** The counts, the bar and the times without the lines, for a page that shows the items in a layout of its own. */
  summaryOnly?: boolean;
  footer?: ReactNode;
}) {
  const t = useT();
  const stoodAt = data.finishedAt ?? data.pausedAt;
  const ended = !!data.finishedAt || !!data.over;
  useTick(!stoodAt && !ended);
  const running = data.items.filter((i) => i.state === "running").length;
  const staged = !!data.staged;
  // a staged run reads in its own order (canary, groups, hub last); a flat run puts what is moving on top
  const items = staged
    ? [...data.items].sort((a, b) => (a.stage ?? 0) - (b.stage ?? 0))
    : keepOrder || steps ? data.items : [...data.items].sort((a, b) => ORDER[a.state] - ORDER[b.state]);
  const stageLabel = (n: number) => (n === 0 ? t("progressRun.canary") : t("progressRun.stage", { n }));
  const count = { done: data.done, total: data.total };
  // steps differ too much from each other for one to tell how long the next one takes
  const left = steps ? null : estimateLeft(data);
  const stepWord = steps && !ended
    ? data.done === 0 && data.failed === 0 && running === 0 ? t("progressRun.state_pending") : t("progressRun.step", { n: Math.min(data.done + 1, data.total), total: data.total })
    : undefined;
  const headline = title ?? stepWord;
  const stopped = data.failed > 0 || !!data.haltedReason || data.items.some((i) => i.state === "halted");
  return (
    <div data-testid="progress-run">
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", fontSize: 13, marginBottom: 6 }}>
        <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", minWidth: 0 }}>
          <strong>{headline ?? (ended ? t("progressRun.finished", count) : t("progressRun.progress", count))}</strong>
          {!headline && running > 0 && <span style={{ color: "var(--c-tx3)" }}>{t("progressRun.running", { n: running })}</span>}
          {data.failed > 0 && <span style={{ color: "var(--c-r)", fontWeight: 600 }}>{t("progressRun.failed", { n: data.failed })}</span>}
          {!!data.skipped && <span style={{ color: "var(--c-tx3)" }}>{t("progressRun.skipped", { n: data.skipped })}</span>}
        </div>
        <span style={{ marginLeft: "auto", color: "var(--c-tx3)", fontVariantNumeric: "tabular-nums" }}>
          {left != null && <span data-testid="progress-left">{t("progressRun.timeLeft", { time: fmtDur(left) })} · </span>}
          {ended && !stoodAt ? "" : fmtDur(seconds(data.startedAt, stoodAt))}
        </span>
      </div>
      <ProgressBar value={bar ? bar.value : data.done} max={bar ? bar.max : data.total} indeterminate={indeterminate} label={headline ?? t("progressRun.progress", count)} color={stopped ? "var(--c-am-mark)" : ended ? "var(--c-g-mark)" : "var(--c-run)"} style={{ marginBottom: 10 }} />
      {data.stopped && (
        <div role="status" data-testid="progress-stopped" style={{ fontSize: 12, color: "var(--c-tx2)", marginBottom: 8 }}>{t("progressRun.stoppedByYou")}</div>
      )}
      {data.haltedReason && (
        <div role="alert" data-testid="progress-halted" style={{ fontSize: 12, color: "var(--c-r)", marginBottom: 8 }}>{t("progressRun.halted", { reason: data.haltedReason })}</div>
      )}
      {!summaryOnly && items.length > 0 && (
        <div style={{ maxHeight: 280, overflowY: "auto" }}>
          {items.map((it) => {
            const r = it.result;
            const Icon = it.state === "running" ? Loader2 : it.state === "done" ? CheckCircle2 : it.state === "failed" ? XCircle : CircleDashed;
            const color = it.state === "done" ? "var(--c-g)" : it.state === "failed" ? "var(--c-r)" : it.state === "running" ? "var(--c-run)" : "var(--c-tx3)";
            const first = staged && it.stage !== undefined && items.find((x) => x.stage === it.stage) === it;
            return (
              <div key={it.id}>
                {first && <div style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: "var(--c-tx3)", padding: "8px 0 2px" }}>{stageLabel(it.stage ?? 0)}</div>}
                <div data-state={it.state} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12, padding: "6px 0", borderTop: "1px solid var(--c-bd)" }}>
                  <Icon size={14} aria-hidden style={{ color, flex: "none", animation: it.state === "running" ? "spin 1s linear infinite" : undefined }} />
                  <span style={{ fontWeight: 600, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "45%" }}>{it.name}</span>
                  <span style={{ color: r?.tone ? TONE[r.tone] : "var(--c-tx3)" }}>{r ? r.text : t(`progressRun.state_${it.state}`)}</span>
                  <span style={{ marginLeft: "auto", color: "var(--c-tx3)", fontVariantNumeric: "tabular-nums" }}>{fmtDur(seconds(it.startedAt, it.finishedAt))}</span>
                  {r?.detail && <span style={{ flexBasis: "100%", fontSize: 11, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>{r.detail}</span>}
                  {it.log && (
                    <details style={{ flexBasis: "100%", minWidth: 0 }}>
                      <summary style={{ cursor: "pointer", color: "var(--c-tx2)" }}>{t("progressRun.log", { name: it.name })}</summary>
                      <pre className="mono" tabIndex={0} style={{ margin: "6px 0 0", maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 11, color: "var(--c-tx3)" }}>{it.log}</pre>
                    </details>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {footer}
    </div>
  );
}

/**
 * One operation the hub reports nothing countable about (a single backup, restore, cleanup or scan): the same header, a moving
 * bar and the time so far. `since` null: nobody knows when it began, so no time is shown.
 */
export function OpProgress({ title, since }: { title: string; since?: string | number | null }) {
  const [mounted] = useState(() => new Date().toISOString());
  const startedAt = since === null ? undefined : since ? new Date(since).toISOString() : mounted;
  return (
    <div style={{ margin: "8px 0" }}>
      <ProgressView title={title} indeterminate data={{ items: [], total: 1, done: 0, failed: 0, startedAt }} />
    </div>
  );
}
