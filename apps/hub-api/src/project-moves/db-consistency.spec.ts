import { compareClusters, consistencyOk, describeConsistency, type DbFacts } from "./db-consistency";
import type { TableCheck, TableEntry } from "./pg-inspect-script";

const key = (schema: string, rel: string): string => `${schema}\u0000${rel}`;
const entry = (rel: string, schema = "public"): TableEntry => ({ schema, rel, kind: "r", bytes: 10, pk: ["id"] });
const chk = (count: number, checksum = "c", mode: "full" | "sampled" = "full"): TableCheck => ({ count, mode, checksum });

/** A database with the given tables ({name: [rows, checksum]}) and nothing else, unless overridden. */
function db(tables: Record<string, [number, string?, ("full" | "sampled")?]> = { a: [10, "c1"] }, over: Partial<DbFacts> = {}): DbFacts {
  const entries = Object.keys(tables).map((t) => entry(t));
  return {
    name: "app",
    schema: "s1",
    extensions: [{ name: "plpgsql", version: "1.0", schema: "pg_catalog" }],
    tables: new Map(entries.map((t) => [key(t.schema, t.rel), t])),
    seqs: new Map(),
    checks: new Map(Object.entries(tables).map(([t, [n, c, m]]) => [key("public", t), chk(n, c ?? "c", m ?? "full")])),
    seqStates: new Map(),
    ...over,
  };
}
const one = (s: DbFacts, c?: DbFacts) => compareClusters(new Map([[s.name, s]]), new Map(c ? [[c.name, c]] : []))[0];

describe("compareClusters: the gate has no tolerance", () => {
  it("equal catalogs, counts and checksums are ok, with the totals the report shows", () => {
    expect(one(db({ a: [10, "x"], b: [5, "y", "sampled"] }), db({ a: [10, "x"], b: [5, "y", "sampled"] }))).toEqual({ database: "app", state: "ok", tablesFull: 1, tablesSampled: 1, rows: 15, tables: [] });
  });

  it("81 rows of 100 is a difference, however large the table: there is no estimate and no tolerance", () => {
    const r = one(db({ big: [100_000_000, "c"] }), db({ big: [81_000_000, "c"] }));
    expect(r.state).toBe("data_differs");
    expect(r.tables).toEqual([{ table: "public.big", kind: "count", source: "100000000", copy: "81000000", sampled: false }]);
  });

  it("one row more or fewer on a table that shares the others' counts is a difference", () => {
    expect(one(db({ a: [10, "c"] }), db({ a: [9, "c"] })).state).toBe("data_differs");
    expect(one(db({ a: [10, "c"] }), db({ a: [11, "c"] })).state).toBe("data_differs");
  });

  it("the same counts with another checksum (a changed value, or one row swapped for another) is a content difference", () => {
    const r = one(db({ a: [10, "c1"] }), db({ a: [10, "c2"] }));
    expect(r.state).toBe("data_differs");
    expect(r.tables).toEqual([{ table: "public.a", kind: "content", source: "10", copy: "10", sampled: false }]);
  });

  it("a sampled table says so when it differs", () => {
    expect(one(db({ a: [10, "c1", "sampled"] }), db({ a: [10, "c2", "sampled"] })).tables[0]).toMatchObject({ kind: "content", sampled: true });
  });

  it("a database the copy lacks is missing", () => {
    expect(one(db(), undefined).state).toBe("missing");
  });

  it("a table on one side only is named, never ignored", () => {
    const r = one(db({ a: [1, "c"], gone: [2, "c"] }), db({ a: [1, "c"] }));
    expect(r.tables).toEqual([{ table: "public.gone", kind: "missing", source: "2", copy: null, sampled: false }]);
    const extra = one(db({ a: [1, "c"] }), db({ a: [1, "c"], extra: [2, "c"] }));
    expect(extra.tables).toEqual([{ table: "public.extra", kind: "missing", source: null, copy: "2", sampled: false }]);
  });

  it("a table that was never read on the copy is not a pass", () => {
    const copy = db({ a: [1, "c"] });
    copy.checks.clear();
    expect(one(db({ a: [1, "c"] }), copy).state).toBe("data_differs");
  });

  it("a different catalog hash is a schema difference", () => {
    expect(one(db(), db(undefined, { schema: "s2" })).state).toBe("schema_differs");
  });

  it("an extension at another version, or in another schema, is a schema difference named with both values", () => {
    const a = db(undefined, { extensions: [{ name: "vector", version: "0.7.0", schema: "public" }] });
    const b = db(undefined, { extensions: [{ name: "vector", version: "0.8.0", schema: "public" }] });
    expect(one(a, b)).toMatchObject({ state: "schema_differs", tables: [{ table: "vector", kind: "extension", source: "0.7.0@public", copy: "0.8.0@public" }] });
    const c = db(undefined, { extensions: [{ name: "vector", version: "0.7.0", schema: "extensions" }] });
    expect(one(a, c).state).toBe("schema_differs");
    expect(one(a, db(undefined, { extensions: [] })).tables[0]).toMatchObject({ source: "0.7.0@public", copy: null });
  });

  it("a sequence at another position, or that is not called on one side only, is a difference", () => {
    const q = { schema: "public", rel: "s" };
    const withSeq = (last: string, called: boolean) => db(undefined, { seqs: new Map([[key("public", "s"), q]]), seqStates: new Map([[key("public", "s"), { last, called }]]) });
    expect(one(withSeq("5", true), withSeq("5", true)).state).toBe("ok");
    expect(one(withSeq("5", true), withSeq("4", true))).toMatchObject({ state: "data_differs", tables: [{ table: "public.s", kind: "sequence", source: "5", copy: "4" }] });
    expect(one(withSeq("1", false), withSeq("1", true)).tables[0]).toMatchObject({ kind: "sequence", source: "1 (not called)", copy: "1" });
  });

  it("names at most 20 differences", () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}`, [1, "c"] as [number, string]]));
    const other = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}`, [2, "c"] as [number, string]]));
    expect(one(db(many), db(other)).tables).toHaveLength(20);
  });

  it("every database of the cluster is compared, in name order; nothing compared is not a pass", () => {
    const res = compareClusters(new Map([["b", db(undefined, { name: "b" })], ["a", db(undefined, { name: "a" })]]), new Map([["a", db(undefined, { name: "a" })], ["b", db(undefined, { name: "b", schema: "x" })]]));
    expect(res.map((r) => [r.database, r.state])).toEqual([["a", "ok"], ["b", "schema_differs"]]);
    expect(consistencyOk(res)).toBe(false);
    expect(consistencyOk([])).toBe(false);
  });
});

describe("describeConsistency", () => {
  it("one line with the first differences, their counts and the sampled label; never a value", () => {
    const line = describeConsistency([
      { database: "app", state: "data_differs", tablesFull: 1, tablesSampled: 1, rows: 3, tables: [{ table: "public.orders", kind: "count", source: "120", copy: "119", sampled: false }, { table: "public.big", kind: "content", source: "9", copy: "9", sampled: true }] },
      { database: "x", state: "missing", tablesFull: 0, tablesSampled: 0, rows: 0, tables: [] },
    ]);
    expect(line).toBe("app: the data differs (public.orders rows 120 vs 119, public.big content 9 vs 9 (sampled)); x: not on the copy");
    expect(describeConsistency([])).toBe("");
  });
});
