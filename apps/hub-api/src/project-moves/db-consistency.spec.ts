import { compareClusters, consistencyOk, databasesNeedingDetail, describeConsistency, estimatesAgree } from "./db-consistency";
import { parseInspect, type InspectedDb } from "./pg-inspect-script";

const db = (o: Partial<InspectedDb> = {}): InspectedDb => ({ name: "app", tables: 3, schema: "s1", exact: 2, exactSum: "e1", estCount: 1, est: { "public.big": 1_000_000 }, rows: {}, extensions: [], ...o });
const one = (s: InspectedDb, c?: InspectedDb, detail = false) => compareClusters({ [s.name]: s }, c ? { [c.name]: c } : {}, detail)[0];

describe("estimatesAgree", () => {
  it("a tiny table's estimate is noise; above the floor the tolerance counts", () => {
    expect(estimatesAgree(10, 900)).toBe(true);
    expect(estimatesAgree(1_000_000, 850_000)).toBe(true);
    expect(estimatesAgree(1_000_000, 700_000)).toBe(false);
    expect(estimatesAgree(5_000, 0)).toBe(false);
  });
});

describe("compareClusters", () => {
  it("equal catalogs, equal exact sums and agreeing estimates are ok", () => {
    expect(one(db(), db())).toEqual({ database: "app", state: "ok", tablesExact: 2, tablesEstimated: 1, tables: [] });
  });
  it("a database the copy lacks is missing", () => {
    expect(one(db(), undefined).state).toBe("missing");
  });
  it("a different catalog hash is a schema difference, whatever the rows", () => {
    expect(one(db(), db({ schema: "s2" })).state).toBe("schema_differs");
  });
  it("an estimated table off by more than the tolerance names the table and says estimated", () => {
    expect(one(db(), db({ est: { "public.big": 400_000 } }))).toMatchObject({ state: "rows_differ", tables: [{ table: "public.big", source: 1_000_000, copy: 400_000, estimated: true }] });
  });
  it("different exact sums without the detail pass: the difference stands, unnamed", () => {
    expect(one(db(), db({ exactSum: "e2" }))).toMatchObject({ state: "rows_differ", tables: [] });
  });
  it("with the detail pass the differing table is named with both counts", () => {
    const s = db({ rows: { "public.a": 10, "public.b": 5 } });
    const c = db({ exactSum: "e2", rows: { "public.a": 10, "public.b": 4 } });
    expect(one(s, c, true)).toMatchObject({ state: "rows_differ", tables: [{ table: "public.b", source: 5, copy: 4, estimated: false }] });
  });
  it("a table that is above the threshold on the source only (bloat) and agrees in rows is not a difference", () => {
    const s = db({ exact: 1, exactSum: "e1", estCount: 2, est: { "public.big": 1_000_000, "public.fat": 20_000 }, rows: { "public.a": 10 } });
    const c = db({ exact: 2, exactSum: "e2", estCount: 1, est: { "public.big": 1_000_000 }, rows: { "public.a": 10, "public.fat": 20_100 } });
    expect(one(s, c, true).state).toBe("ok");
  });
  it("…and one that lost rows is", () => {
    const s = db({ exact: 1, exactSum: "e1", estCount: 2, est: { "public.big": 1_000_000, "public.fat": 20_000 }, rows: { "public.a": 10 } });
    const c = db({ exact: 2, exactSum: "e2", estCount: 1, est: { "public.big": 1_000_000 }, rows: { "public.a": 10, "public.fat": 100 } });
    expect(one(s, c, true)).toMatchObject({ state: "rows_differ", tables: [{ table: "public.fat", source: 20_000, copy: 100, estimated: true }] });
  });
  it("a table on one side only is named", () => {
    const s = db({ rows: { "public.a": 1, "public.gone": 2 }, exact: 2 });
    const c = db({ exactSum: "e2", rows: { "public.a": 1 }, exact: 1 });
    expect(one(s, c, true).tables).toEqual([{ table: "public.gone", source: 2, copy: null, estimated: false }]);
  });
  it("names at most 20 tables", () => {
    const rows = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`public.t${i}`, i]));
    const c = db({ exactSum: "e2", exact: 30, rows: Object.fromEntries(Object.keys(rows).map((k) => [k, 999])) });
    expect(one(db({ exact: 30, rows }), c, true).tables).toHaveLength(20);
  });
  it("every database of the cluster is compared, in name order", () => {
    const res = compareClusters({ b: db({ name: "b" }), a: db({ name: "a" }) }, { a: db({ name: "a" }), b: db({ name: "b", schema: "x" }) }, false);
    expect(res.map((r) => [r.database, r.state])).toEqual([["a", "ok"], ["b", "schema_differs"]]);
    expect(consistencyOk(res)).toBe(false);
    expect(consistencyOk([])).toBe(false); // nothing compared is not a pass
  });
});

describe("databasesNeedingDetail", () => {
  it("lists only the databases whose exact counts differ", () => {
    const s = { a: db({ name: "a" }), b: db({ name: "b" }), c: db({ name: "c" }) };
    const c = { a: db({ name: "a" }), b: db({ name: "b", exactSum: "zz" }) };
    expect(databasesNeedingDetail(s, c)).toEqual(["b"]);
  });
});

describe("describeConsistency", () => {
  it("one line with the first tables and their counts; never a value", () => {
    const line = describeConsistency([
      { database: "app", state: "rows_differ", tablesExact: 1, tablesEstimated: 1, tables: [{ table: "public.orders", source: 120, copy: 119, estimated: false }, { table: "public.big", source: 9, copy: null, estimated: true }] },
      { database: "x", state: "missing", tablesExact: 0, tablesEstimated: 0, tables: [] },
    ]);
    expect(line).toBe("app: rows differ (public.orders 120 vs 119, public.big 9 vs - (estimated)); x: not on the copy");
    expect(describeConsistency([])).toBe("");
  });
});

describe("parseInspect", () => {
  it("reads the lines of one cluster and ignores noise", () => {
    const out = parseInspect(["WARN something", "TUGRA_DB app tables=3 schema=ab exact=2 exactsum=cd est=1", "TUGRA_EXT app plpgsql 1.0", "TUGRA_EST app public.big 40000", "TUGRA_ROW app public.small 50", ""].join("\n"));
    expect(out.app).toEqual({ name: "app", tables: 3, schema: "ab", exact: 2, exactSum: "cd", estCount: 1, est: { "public.big": 40000 }, rows: { "public.small": 50 }, extensions: [{ name: "plpgsql", version: "1.0" }] });
    expect(parseInspect("nothing here")).toEqual({});
  });
});
