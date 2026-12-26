import type { MetricKind, MetricRecord, SpanRecord } from "./otlp";

const MAX_TRACES = 20_000;
const MAX_METRICS = 2_000;
const MAX_POINTS = 200_000;
const MAX_SERVICES = 8;
const BUCKETS = 120;
const MIN_STEP_MS = 60_000;

export interface TraceRow {
  id: string;
  name: string;
  service: string;
  at: number;
  ms: number;
  spans: number;
  errors: number;
}
export interface TraceFilter {
  q?: string;
  errors?: boolean;
  minMs?: number;
}

interface Trace {
  first: SpanRecord;
  root: boolean;
  from: number;
  to: number;
  spans: number;
  errors: number;
}

/** One row per trace from its spans, in whatever order they come. */
export class TraceTable {
  private readonly traces = new Map<string, Trace>();
  /** More traces than one answer counts. */
  full = false;

  add(s: SpanRecord): void {
    const root = !s.ps;
    const t = this.traces.get(s.tr);
    if (!t) {
      if (this.traces.size >= MAX_TRACES) return void (this.full = true);
      this.traces.set(s.tr, { first: s, root, from: s.t, to: s.t + s.d, spans: 1, errors: s.e ? 1 : 0 });
      return;
    }
    // named after its first span: the one without a parent, else (another app started the trace) the earliest
    if ((root && !t.root) || (root === t.root && s.t < t.first.t)) {
      t.first = s;
      t.root = root;
    }
    t.from = Math.min(t.from, s.t);
    t.to = Math.max(t.to, s.t + s.d);
    t.spans++;
    if (s.e) t.errors++;
  }

  result(f: TraceFilter, limit: number): { rows: TraceRow[]; count: number; failed: number; p50: number | null; p95: number | null } {
    const q = f.q?.trim().toLowerCase();
    const rows: TraceRow[] = [];
    for (const [id, t] of this.traces) {
      const ms = Math.round((t.to - t.from) * 1000) / 1000;
      if (f.errors && !t.errors) continue;
      if (f.minMs && ms < f.minMs) continue;
      if (q && id !== q && !t.first.n.toLowerCase().includes(q) && !t.first.s.toLowerCase().includes(q)) continue;
      rows.push({ id, name: t.first.n, service: t.first.s, at: t.from, ms, spans: t.spans, errors: t.errors });
    }
    const times = rows.map((r) => r.ms).sort((a, b) => a - b);
    const at = (p: number): number | null => (times.length ? times[Math.min(times.length - 1, Math.ceil(p * times.length) - 1)]! : null);
    rows.sort((a, b) => b.at - a.at);
    return { rows: rows.slice(0, limit), count: rows.length, failed: rows.filter((r) => r.errors > 0).length, p50: at(0.5), p95: at(0.95) };
  }
}

export interface MetricName {
  name: string;
  unit: string;
  kind: MetricKind;
}
/** What the numbers of a series are: the mean of what was measured, how much was added per second, or the last value summed up. */
export type Shows = "average" | "perSecond" | "total";
export interface MetricSeries {
  name: string;
  unit: string;
  shows: Shows;
  times: number[];
  series: { service: string; values: (number | null)[] }[];
}

/** The metrics that were sent in a window, and the points of one of them. */
export class MetricTable {
  private readonly names = new Map<string, MetricName>();
  private readonly points: MetricRecord[] = [];
  full = false;

  constructor(
    private readonly from: number,
    private readonly to: number,
    private readonly wanted?: string,
  ) {}

  add(p: MetricRecord): void {
    if (!this.names.has(p.n)) {
      if (this.names.size < MAX_METRICS) this.names.set(p.n, { name: p.n, unit: p.u ?? "", kind: p.y });
      else this.full = true;
    }
    if (p.n !== this.wanted) return;
    if (this.points.length < MAX_POINTS) this.points.push(p);
    else this.full = true;
  }

  list(): MetricName[] {
    return [...this.names.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  series(): MetricSeries | null {
    const about = this.wanted === undefined ? undefined : this.names.get(this.wanted);
    if (!about) return null;
    const step = Math.max(MIN_STEP_MS, Math.ceil((this.to - this.from) / BUCKETS));
    const n = Math.max(1, Math.ceil((this.to - this.from) / step));
    const byService = new Map<string, MetricRecord[]>();
    for (const p of this.points) {
      if (p.y !== about.kind) continue;
      let of = byService.get(p.s);
      if (!of) {
        if (byService.size >= MAX_SERVICES) {
          this.full = true;
          continue;
        }
        byService.set(p.s, (of = []));
      }
      of.push(p);
    }
    const bucket = (t: number): number => Math.min(n - 1, Math.max(0, Math.floor((t - this.from) / step)));
    return {
      name: about.name,
      unit: about.unit,
      shows: about.kind === "counter" ? "perSecond" : about.kind === "total" ? "total" : "average",
      times: Array.from({ length: n }, (_, i) => this.from + i * step),
      series: [...byService].sort(([a], [b]) => (a < b ? -1 : 1)).map(([service, points]) => ({ service, values: valuesOf(points, about.kind, n, step, bucket) })),
    };
  }
}

function valuesOf(points: MetricRecord[], kind: MetricKind, n: number, step: number, bucket: (t: number) => number): (number | null)[] {
  points.sort((a, b) => a.t - b.t);
  const sum = new Array<number>(n).fill(0);
  const count = new Array<number>(n).fill(0);
  if (kind === "gauge") {
    for (const p of points) {
      sum[bucket(p.t)] += p.v;
      count[bucket(p.t)]++;
    }
    return sum.map((v, i) => (count[i] ? v / count[i] : null));
  }
  if (kind === "total") {
    const last = new Map<string, MetricRecord>();
    for (const p of points) last.set(`${bucket(p.t)} ${p.i}`, p);
    for (const p of last.values()) {
      sum[bucket(p.t)] += p.v;
      count[bucket(p.t)]++;
    }
    return sum.map((v, i) => (count[i] ? v : null));
  }
  const before = new Map<string, MetricRecord>();
  const seen = new Array<boolean>(n).fill(false);
  for (const p of points) {
    const prev = before.get(p.i);
    before.set(p.i, p);
    // a running total says nothing until the second point; when it fell, the app started again and counts from zero
    if (!p.dl && !prev) continue;
    const again = !p.dl && (kind === "distribution" ? p.c! < prev!.c! : p.v < prev!.v);
    const base = p.dl || again ? { v: 0, c: 0 } : { v: prev!.v, c: prev!.c ?? 0 };
    const i = bucket(p.t);
    seen[i] = true;
    sum[i] += p.v - base.v;
    count[i] += (p.c ?? 0) - base.c;
  }
  if (kind === "distribution") return sum.map((v, i) => (count[i] > 0 ? v / count[i] : null));
  return sum.map((v, i) => (seen[i] ? v / (step / 1000) : null));
}
