import type { MetricRecord, SpanRecord } from "./otlp";
import { MetricTable, TraceTable } from "./tables";

const MIN = 60_000;
const span = (o: Partial<SpanRecord>): SpanRecord => ({ t: 0, d: 10, tr: "t1", sp: "s", n: "work", k: 1, s: "api", ...o });

describe("TraceTable", () => {
  it("names a trace after its root, whatever order the spans come in, and spans the whole of it", () => {
    const table = new TraceTable();
    table.add(span({ t: 105, d: 50, ps: "r", n: "query", e: 1 }));
    table.add(span({ t: 100, d: 30, n: "GET /" }));
    table.add(span({ t: 90, d: 1, ps: "x", n: "earlier but not the root" }));
    expect(table.result({}, 10)).toEqual({ rows: [{ id: "t1", name: "GET /", service: "api", at: 90, ms: 65, spans: 3, errors: 1 }], count: 1, failed: 1, p50: 65, p95: 65 });
  });

  it("filters, counts all matches and returns the newest", () => {
    const table = new TraceTable();
    for (let i = 1; i <= 100; i++) table.add(span({ tr: `t${i}`, t: i, d: i, n: i % 2 ? "odd" : "even", ...(i === 4 ? { e: 1 as const } : {}) }));
    const all = table.result({}, 2);
    expect([all.count, all.p50, all.p95, all.rows.map((r) => r.id)]).toEqual([100, 50, 95, ["t100", "t99"]]);
    expect(table.result({ q: "EVEN" }, 100).count).toBe(50);
    expect(table.result({ q: "t7" }, 100).rows.map((r) => r.id)).toEqual(["t7"]);
    expect(table.result({ errors: true }, 100).rows.map((r) => r.id)).toEqual(["t4"]);
    expect(table.result({ minMs: 99 }, 100).count).toBe(2);
    expect(table.result({ q: "nothing" }, 100)).toEqual({ rows: [], count: 0, failed: 0, p50: null, p95: null });
  });
});

describe("MetricTable", () => {
  const point = (o: Partial<MetricRecord>): MetricRecord => ({ t: 0, s: "api", n: "m", y: "gauge", v: 1, i: "a", ...o });
  const values = (points: MetricRecord[], minutes = 3) => {
    const table = new MetricTable(0, minutes * MIN, "m");
    points.forEach((p) => table.add(p));
    return table.series()!.series[0]!.values;
  };

  it("averages what is measured and leaves a gap where nothing was", () => {
    expect(values([point({ v: 1 }), point({ v: 3, t: 1 }), point({ v: 5, t: 2 * MIN })])).toEqual([2, null, 5]);
  });

  it("makes a rate of a running total, for each instance, and counts from zero after a restart", () => {
    const counter = (t: number, v: number, i = "a") => point({ y: "counter", t, v, i });
    expect(values([counter(0, 1000), counter(MIN, 1060), counter(2 * MIN, 30)])).toEqual([null, 1, 0.5]);
    expect(values([counter(0, 0), counter(0, 500, "b"), counter(MIN, 60), counter(MIN, 560, "b")], 2)).toEqual([null, 2]);
  });

  it("takes what was added as it is", () => {
    expect(values([point({ y: "counter", dl: 1, v: 120 }), point({ y: "counter", dl: 1, v: 60, t: MIN })], 2)).toEqual([2, 1]);
  });

  it("adds the last values of all instances for a total that goes both ways", () => {
    expect(values([point({ y: "total", v: 9 }), point({ y: "total", v: 4, t: 1 }), point({ y: "total", v: 2, i: "b" })], 1)).toEqual([6]);
  });

  it("shows the mean of a distribution", () => {
    const d = (t: number, v: number, c: number, more: Partial<MetricRecord> = {}) => point({ y: "distribution", t, v, c, ...more });
    expect(values([d(0, 100, 10), d(MIN, 300, 20), d(2 * MIN, 300, 20)])).toEqual([null, 20, null]);
    expect(values([d(0, 50, 5, { dl: 1 })], 1)).toEqual([10]);
  });

  it("lists every metric and answers nothing for one that is not there", () => {
    const table = new MetricTable(0, MIN, "missing");
    table.add(point({ n: "b", u: "ms" }));
    table.add(point({ n: "a", y: "counter" }));
    expect(table.list()).toEqual([{ name: "a", unit: "", kind: "counter" }, { name: "b", unit: "ms", kind: "gauge" }]);
    expect(table.series()).toBeNull();
  });

  it("keeps a day to 120 points", () => {
    const table = new MetricTable(0, 1440 * MIN, "m");
    table.add(point({ t: 1440 * MIN }));
    const got = table.series()!;
    expect(got.times).toHaveLength(120);
    expect(got.series[0]!.values[119]).toBe(1);
  });
});
