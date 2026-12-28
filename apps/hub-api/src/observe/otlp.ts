import { OtlpTooMuchError } from "./otlp-proto";

/** What an app sent over OTLP, as the short records Tugra keeps: one JSON line each, times in milliseconds. */
export const SIGNALS = ["traces", "logs", "metrics"] as const;
export type Signal = (typeof SIGNALS)[number];

export type Attrs = Record<string, string | number | boolean>;

export interface SpanRecord {
  /** Start. */
  t: number;
  /** Duration in milliseconds, with fractions. */
  d: number;
  tr: string;
  sp: string;
  ps?: string;
  n: string;
  k: number;
  s: string;
  /** Set when the span says it failed. */
  e?: 1;
  m?: string;
  a?: Attrs;
  ev?: { t: number; n: string; a?: Attrs }[];
}

export interface LogRecord {
  t: number;
  s: string;
  l: LogLevel;
  m: string;
  tr?: string;
  sp?: string;
  a?: Attrs;
}

export type MetricKind = "gauge" | "counter" | "total" | "distribution";
export interface MetricRecord {
  t: number;
  s: string;
  n: string;
  u?: string;
  /** `counter` only goes up, `total` goes up and down, `distribution` has a count and a sum. */
  y: MetricKind;
  /** The value is what was added since the last point, not since the start. */
  dl?: 1;
  /** The value; for a distribution the sum. */
  v: number;
  c?: number;
  /** Tells the points of one instance and one set of attributes from those of another. */
  i: string;
}

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export const LOG_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

const MAX_ATTRS = 64;
const MAX_KEY = 128;
const MAX_VALUE = 1024;
const MAX_LONG = 8192;
const MAX_NAME = 256;
const MAX_EVENTS = 16;
/** Records taken from one request; an SDK sends a few hundred at a time. More is refused as a whole, never cut. */
export const MAX_ITEMS = 50_000;
/** The same for the points of metrics: smaller, and an SDK sends all it has at once. */
export const MAX_POINTS = 150_000;
/** A record whose own time is further off than this comes from a wrong clock (or is a replay): it is filed under the time it arrived. */
const MAX_OLD_MS = 24 * 3_600_000;
const MAX_AHEAD_MS = 10 * 60_000;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown, max: number): string => (typeof v === "string" ? cut(v, max) : "");
/** Cut without leaving half of a character that takes two units. */
const cut = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max).replace(/[\ud800-\udbff]$/, "")}…`);

/** A line that says where a program was, in Node, Java, Python, Dart and Swift. */
const PLACE = /^(?:[ \t]+at |[ \t]*File "|[ \t]*#?\d{1,4}[ \t]+\S[^\n]{0,400}(?:\)$|0x))/;
/** `... 12 more` ends the places of one error in Java. */
const MORE = /^\s*\.\.\. \d+ /;
const CAUSE = "Caused by: ";
/**
 * Of a long stack trace both ends are kept, because Python writes last where it was thrown; and in Java the last cause with the places next
 * to it. It is cut only between two places of the program: a message of several lines is there as a whole or not at all, so no half of a
 * secret is left that nobody recognises.
 */
function cutStack(s: string): string {
  if (s.length <= MAX_LONG) return s;
  const half = MAX_LONG / 2;
  let head = 0; // where the last place ends that fits in the first half
  let tail = -1; // where the first place starts that fits in the second
  let last: [number, number] | null = null;
  let cause: { from: number; to: number } | null = null; // the last cause, and the end of the last place of it that fits
  let after = false; // the line before is a place, or says how many more there are
  for (let from = 0; from < s.length; ) {
    const end = s.indexOf("\n", from);
    const next = end < 0 ? s.length : end + 1;
    const line = s.slice(from, Math.min(end < 0 ? s.length : end, from + 1_000));
    const place = PLACE.test(line);
    if (after && line.startsWith(CAUSE)) cause = { from, to: 0 };
    if (place) {
      if (next <= half) head = next;
      if (tail < 0 && from >= s.length - half) tail = from;
      if (cause && next - cause.from <= half) cause.to = next;
      last = [from, Math.min(next, from + 1_000)];
    }
    after = place || MORE.test(line);
    from = next;
  }
  const dots = "    …\n"; // indented like a line that belongs to the trace
  if (!head) return cut(s, MAX_LONG);
  // more of the last cause than fits: what is next to where it was thrown says more than how the program got there
  if (cause && cause.to && cause.from >= head && (tail < 0 || cause.from < tail)) return `${s.slice(0, head)}${dots}${s.slice(cause.from, cause.to)}${dots}`;
  if (tail > 0) return `${s.slice(0, head)}${dots}${s.slice(tail)}`;
  // the message at the end is longer than all that fits; the error says it once more by itself
  return last && last[0] >= head ? `${s.slice(0, head)}${dots}${s.slice(last[0], last[1])}` : cut(s, MAX_LONG);
}

/** Nanoseconds as a string, a number or a bigint; NaN when there is none. */
function nanos(v: unknown): number {
  if (typeof v === "bigint") return v > 0n ? Number(v / 1000n) / 1000 : NaN;
  if (typeof v === "string" && /^\d{1,20}$/.test(v)) return nanos(BigInt(v));
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v / 1e6;
  return NaN;
}
function number(v: unknown): number {
  const n = typeof v === "bigint" ? Number(v) : typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : NaN;
}
const when = (ms: number, now: number): number => (ms >= now - MAX_OLD_MS && ms <= now + MAX_AHEAD_MS ? Math.round(ms) : now);
const id = (v: unknown, length: number): string | undefined => {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  return s.length === length && /^[0-9a-f]+$/.test(s) && !/^0+$/.test(s) ? s : undefined;
};

/** An OTLP value as a plain one: lists and maps become their JSON text. */
function plain(v: unknown, depth = 0): unknown {
  const o = obj(v);
  if (typeof o.stringValue === "string") return o.stringValue;
  if (typeof o.boolValue === "boolean") return o.boolValue;
  if (o.intValue !== undefined) return number(o.intValue);
  if (o.doubleValue !== undefined) return number(o.doubleValue);
  if (depth > 4) return "…";
  if (o.arrayValue !== undefined) return list(obj(o.arrayValue).values).slice(0, MAX_ATTRS).map((x) => plain(x, depth + 1));
  if (o.kvlistValue !== undefined) return Object.fromEntries(list(obj(o.kvlistValue).values).slice(0, MAX_ATTRS).map((x) => [text(obj(x).key, MAX_KEY), plain(obj(x).value, depth + 1)]));
  return "";
}
function scalar(v: unknown, max: number): string | number | boolean {
  const p = plain(v);
  if (typeof p === "number") return Number.isFinite(p) ? p : "NaN";
  if (typeof p === "boolean") return p;
  return cut(typeof p === "string" ? p : JSON.stringify(p), max);
}

export function attrs(v: unknown): Attrs | undefined {
  const out: Attrs = Object.create(null) as Attrs;
  let n = 0;
  for (const kv of list(v)) {
    const key = text(obj(kv).key, MAX_KEY);
    if (!key) continue;
    if (n++ >= MAX_ATTRS) break;
    const value = scalar(obj(kv).value, key === "exception.stacktrace" ? Infinity : MAX_VALUE);
    out[key] = key === "exception.stacktrace" && typeof value === "string" ? cutStack(value) : value;
  }
  return n ? { ...out } : undefined;
}

function serviceOf(resource: Attrs, fallback: string): string {
  const name = String(resource["service.name"] ?? "").trim();
  // what an SDK says when nobody named the service
  return !name || name.startsWith("unknown_service") ? fallback : cut(name, MAX_NAME);
}

const POINTS = ["gauge", "sum", "histogram", "exponentialHistogram", "summary"] as const;
const pointsOf = (metric: Obj): number => POINTS.reduce((n, kind) => n + list(obj(metric[kind]).dataPoints).length, 0);

function* items(body: unknown, outer: string, inner: string, last: string): Generator<{ resource: Attrs; item: Obj }> {
  // counted first: nothing is made of a request that is refused
  const most = last === "metrics" ? MAX_POINTS : MAX_ITEMS;
  let left = most;
  for (const r of list(obj(body)[outer])) for (const s of list(obj(r)[inner])) for (const item of list(obj(s)[last])) {
    left -= last === "metrics" ? Math.max(1, pointsOf(obj(item))) : 1;
    if (left < 0) throw new OtlpTooMuchError(`more than ${most} records in one request`);
  }
  for (const r of list(obj(body)[outer])) {
    const resource = attrs(obj(obj(r).resource).attributes) ?? {};
    for (const s of list(obj(r)[inner])) for (const item of list(obj(s)[last])) yield { resource, item: obj(item) };
  }
}

/** `each` also sees what is not kept with a record: its resource, and the record as it came. */
export function readSpans(body: unknown, app: string, now: number, each?: (r: SpanRecord, resource: Attrs) => void): SpanRecord[] {
  const out: SpanRecord[] = [];
  for (const { resource, item } of items(body, "resourceSpans", "scopeSpans", "spans")) {
    const tr = id(item.traceId, 32);
    const sp = id(item.spanId, 16);
    if (!tr || !sp) continue;
    const start = nanos(item.startTimeUnixNano);
    const end = nanos(item.endTimeUnixNano);
    const t = when(start, now);
    const status = obj(item.status);
    const failed = number(status.code) === 2 || status.code === "STATUS_CODE_ERROR";
    const parent = id(item.parentSpanId, 16);
    const a = attrs(item.attributes);
    const said = text(status.message, MAX_VALUE);
    const events = list(item.events)
      .slice(0, MAX_EVENTS)
      .map((e) => ({ t: Math.round(nanos(obj(e).timeUnixNano)) || t, n: text(obj(e).name, MAX_NAME), a: attrs(obj(e).attributes) }));
    out.push({
      t,
      d: end >= start ? Math.round((end - start) * 1000) / 1000 : 0,
      tr,
      sp,
      ...(parent ? { ps: parent } : {}),
      n: text(item.name, MAX_NAME) || "?",
      k: spanKind(item.kind),
      s: serviceOf(resource, app),
      ...(failed ? { e: 1 as const } : {}),
      ...(said ? { m: said } : {}),
      ...(a ? { a } : {}),
      ...(events.length ? { ev: events } : {}),
    });
    each?.(out[out.length - 1]!, resource);
  }
  return out;
}

const SPAN_KINDS = ["SPAN_KIND_UNSPECIFIED", "SPAN_KIND_INTERNAL", "SPAN_KIND_SERVER", "SPAN_KIND_CLIENT", "SPAN_KIND_PRODUCER", "SPAN_KIND_CONSUMER"];
function spanKind(v: unknown): number {
  const n = typeof v === "string" && SPAN_KINDS.includes(v) ? SPAN_KINDS.indexOf(v) : number(v);
  return Number.isInteger(n) && n >= 0 && n < SPAN_KINDS.length ? n : 0;
}

/** The level from the number (1-24, four per level), else from its name. */
export function levelOf(severity: unknown, name: unknown): LogLevel {
  const n = number(severity);
  if (n >= 1 && n <= 24) return LOG_LEVELS[Math.floor((n - 1) / 4)]!;
  const s = String(name ?? "").toLowerCase();
  if (/^(fatal|crit|emerg|alert|panic)/.test(s)) return "fatal";
  if (/^err/.test(s)) return "error";
  if (/^warn/.test(s)) return "warn";
  if (/^debug/.test(s)) return "debug";
  if (/^trace/.test(s)) return "trace";
  return "info";
}

export function readLogs(body: unknown, app: string, now: number, each?: (r: LogRecord, resource: Attrs, item: Record<string, unknown>) => void): LogRecord[] {
  const out: LogRecord[] = [];
  for (const { resource, item } of items(body, "resourceLogs", "scopeLogs", "logRecords")) {
    const said = scalar(item.body, MAX_LONG);
    const a = attrs(item.attributes);
    if (said === "" && !a) continue;
    const own = nanos(item.timeUnixNano);
    const tr = id(item.traceId, 32);
    const sp = id(item.spanId, 16);
    out.push({
      t: when(Number.isNaN(own) ? nanos(item.observedTimeUnixNano) : own, now),
      s: serviceOf(resource, app),
      l: levelOf(item.severityNumber, item.severityText),
      m: String(said),
      ...(tr ? { tr } : {}),
      ...(sp ? { sp } : {}),
      ...(a ? { a } : {}),
    });
    each?.(out[out.length - 1]!, resource, item);
  }
  return out;
}

const isDelta = (v: unknown): boolean => number(v) === 1 || v === "AGGREGATION_TEMPORALITY_DELTA";

export function readMetrics(body: unknown, app: string, now: number, digest: (s: string) => string): MetricRecord[] {
  const out: MetricRecord[] = [];
  for (const { resource, item } of items(body, "resourceMetrics", "scopeMetrics", "metrics")) {
    const n = text(item.name, MAX_NAME);
    if (!n) continue;
    const u = text(item.unit, 32);
    const s = serviceOf(resource, app);
    const instance = JSON.stringify([resource["service.instance.id"], resource["host.name"], resource["process.pid"], resource["container.id"]]);
    const add = (y: MetricKind, delta: boolean, point: Obj, v: number, c?: number) => {
      if (Number.isNaN(v)) return;
      const i = digest(`${instance}${JSON.stringify(attrs(point.attributes) ?? {})}`);
      out.push({ t: when(nanos(point.timeUnixNano), now), s, n, ...(u ? { u } : {}), y, ...(delta ? { dl: 1 as const } : {}), v, ...(c !== undefined ? { c } : {}), i });
    };
    const value = (p: Obj): number => number(p.asDouble ?? p.asInt);
    for (const p of list(obj(item.gauge).dataPoints)) add("gauge", false, obj(p), value(obj(p)));
    const sum = obj(item.sum);
    for (const p of list(sum.dataPoints)) add(sum.isMonotonic === true ? "counter" : "total", isDelta(sum.aggregationTemporality), obj(p), value(obj(p)));
    for (const [kind, delta] of [[item.histogram, null], [item.exponentialHistogram, null], [item.summary, false]] as const) {
      const h = obj(kind);
      for (const p of list(h.dataPoints)) {
        const count = number(obj(p).count);
        const total = number(obj(p).sum);
        if (!Number.isNaN(count)) add("distribution", delta ?? isDelta(h.aggregationTemporality), obj(p), Number.isNaN(total) ? 0 : total, count);
      }
    }
  }
  return out;
}
