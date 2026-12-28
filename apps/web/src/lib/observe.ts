import { formatFixed } from "./format";

/** What the hub keeps of an app's OpenTelemetry data (hub: observe/dto.ts). */
export type Attributes = Record<string, string | number | boolean>;

export interface ObserveSettings {
  enabled: boolean;
  configured: boolean;
  destinationId: string | null;
  destinationName: string | null;
  retentionDays: number;
  maxMb: number;
  endpoint: string | null;
  storedBytes: number;
  oldestAt: string | null;
  lastAt: string | null;
  error: string | null;
  /** What is stored is left alone until the settings are saved: they are missing, or their limits cannot be right. */
  onHold: "no_settings" | "bad_limits" | null;
  /** Data waits for its store: why, and when it is tried again. Absent on an older hub. */
  retry?: { why: "unavailable" | "refused" | "old_destination"; at: string } | null;
}
export interface ObserveInput {
  enabled: boolean;
  /** Left out, the one in use stays. */
  destinationId?: string;
  retentionDays: number;
  maxMb: number;
}

/** `partial`: the window held more than one answer reads; it goes back to `since`. */
interface Read {
  partial: boolean;
  since: number;
}
export interface TraceRow {
  id: string;
  name: string;
  service: string;
  at: number;
  ms: number;
  spans: number;
  errors: number;
}
export interface TraceList extends Read {
  traces: TraceRow[];
  count: number;
  failed: number;
  p50: number | null;
  p95: number | null;
}
export interface TraceSpan {
  id: string;
  parent: string | null;
  name: string;
  service: string;
  kind: number;
  at: number;
  ms: number;
  error: boolean;
  message: string;
  attributes: Attributes;
  events: { at: number; name: string; attributes: Attributes }[];
}
export interface TraceDetail extends Read {
  id: string;
  spans: TraceSpan[];
}
export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export interface ObserveLogs extends Read {
  lines: { at: number; service: string; level: LogLevel; message: string; trace: string | null; attributes: Attributes }[];
}
export interface ObserveMetrics extends Read {
  names: { name: string; unit: string; kind: "gauge" | "counter" | "total" | "distribution" }[];
  metric: { name: string; unit: string; shows: "average" | "perSecond" | "total"; times: number[]; series: { service: string; values: (number | null)[] }[] } | null;
}

const HOUR = 3_600_000;
export const OBSERVE_RANGES = { "15m": HOUR / 4, "1h": HOUR, "6h": 6 * HOUR, "24h": 24 * HOUR } as const;
export type ObserveRange = keyof typeof OBSERVE_RANGES;

/** A key per log line that stays when newer lines arrive; lines that are equal in all of it are counted from the oldest. */
export function lineKeys(lines: readonly { at: number; service: string; message: string }[]): string[] {
  const seen = new Map<string, number>();
  const keys: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    const same = `${l.at} ${l.service} ${l.message}`;
    const n = seen.get(same) ?? 0;
    seen.set(same, n + 1);
    keys[i] = `${same} ${n}`;
  }
  return keys;
}

export function formatMs(ms: number): string {
  if (ms >= 60_000) return `${formatFixed(ms / 60_000, 1)} min`;
  if (ms >= 1000) return `${formatFixed(ms / 1000, 2)} s`;
  return `${ms >= 10 ? Math.round(ms) : Math.round(ms * 100) / 100} ms`;
}

export interface PlacedSpan {
  span: TraceSpan;
  depth: number;
  /** Where the bar starts and how wide it is, in percent of the whole trace. */
  left: number;
  width: number;
}

/**
 * The spans in the order a reader follows them: each under the one that caused it, by time. A span whose parent is not here (it belongs to
 * another app, or has not arrived) stands at the top level; a loop of parents, which only a broken sender makes, cannot hide spans.
 */
export function placeSpans(spans: readonly TraceSpan[]): PlacedSpan[] {
  if (!spans.length) return [];
  const from = Math.min(...spans.map((s) => s.at));
  const total = Math.max(...spans.map((s) => s.at + s.ms)) - from || 1;
  const ids = new Set(spans.map((s) => s.id));
  const children = new Map<string | null, TraceSpan[]>();
  for (const s of [...spans].sort((a, b) => a.at - b.at || b.ms - a.ms)) {
    const under = s.parent && s.parent !== s.id && ids.has(s.parent) ? s.parent : null;
    const list = children.get(under);
    if (list) list.push(s);
    else children.set(under, [s]);
  }
  const out: PlacedSpan[] = [];
  const seen = new Set<TraceSpan>();
  const walk = (first: readonly TraceSpan[]) => {
    const todo = [...first].reverse().map((span) => ({ span, depth: 0 }));
    while (todo.length) {
      const { span, depth } = todo.pop()!;
      if (seen.has(span)) continue;
      seen.add(span);
      const left = Math.min(99.5, ((span.at - from) / total) * 100);
      out.push({ span, depth, left, width: Math.min(100 - left, Math.max(0.5, (span.ms / total) * 100)) });
      for (const c of [...(children.get(span.id) ?? [])].reverse()) todo.push({ span: c, depth: depth + 1 });
    }
  };
  walk(children.get(null) ?? []);
  for (const s of spans) if (!seen.has(s)) walk([s]);
  return out;
}
