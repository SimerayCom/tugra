import { AGENT_TRUNCATED, InspectProtocolError, catalogOf, checkResults, dbEntries, readPage, tableEntries, type CheckItem } from "./pg-inspect-script";

const h = (s: string): string => Buffer.from(s, "utf8").toString("hex");

describe("readPage rejects what cannot be trusted", () => {
  it("a reply cut off by the agent is rejected, even when the records before the cut are well formed", () => {
    const out = `TUGRA_DBTOTAL 2\nTUGRA_D ${h("app")} 1 0\n${AGENT_TRUNCATED}`;
    expect(() => readPage(out)).toThrow(/cut off/);
  });
  it("a reply without its end line is rejected", () => {
    expect(() => readPage(`TUGRA_DBTOTAL 1\nTUGRA_D ${h("app")} 1 0\n`)).toThrow(/no end line/);
  });
  it("an end line that names another number of records is rejected (a record was lost)", () => {
    expect(() => readPage(`TUGRA_DBTOTAL 2\nTUGRA_D ${h("app")} 1 0\nTUGRA_END 2\n`)).toThrow(/holds 1 records/);
  });
  it("a record that is not exactly its format is rejected", () => {
    for (const bad of [`TUGRA_D zz 1 0`, `TUGRA_D ${h("a")} 2 0`, `TUGRA_D ${h("a")} 1`, `TUGRA_D ${h("a")} 1 0 extra`, `TUGRA_NOPE 1`, `TUGRA_R ${h("a")} ${h("b")} x full 1`]) {
      expect(() => readPage(`${bad}\nTUGRA_END 1\n`)).toThrow(InspectProtocolError);
    }
  });
  it("records after the end line are rejected", () => {
    expect(() => readPage(`TUGRA_END 0\nTUGRA_D ${h("a")} 1 0\n`)).toThrow(/after the end/);
  });
  it("lines that are not the protocol's (psql notices) are ignored", () => {
    expect(dbEntries(readPage(`NOTICE: x\nTUGRA_D ${h("app")} 1 0\nTUGRA_END 1\n`))).toEqual([{ name: "app", allowConn: true, template: false }]);
  });
});

describe("names survive as hex", () => {
  const odd = ['my "db"', "two\nlines", "tab\there", "sp ace", "ünï", "a b\\c"];
  it("database names with quotes, newlines, tabs, spaces and non-ASCII come back exactly", () => {
    const out = [`TUGRA_DBTOTAL ${odd.length}`, ...odd.map((n) => `TUGRA_D ${h(n)} 1 0`), `TUGRA_END ${odd.length}`].join("\n");
    expect(dbEntries(readPage(out)).map((d) => d.name)).toEqual(odd);
  });
  it("table, schema and primary key column names too", () => {
    const out = [`TUGRA_TTOTAL 1`, `TUGRA_T ${h("Sch ema")} ${h("two\nlines")} r 123 ${h("id one")},${h("b")}`, `TUGRA_END 1`].join("\n");
    expect(tableEntries(readPage(out))).toEqual([{ schema: "Sch ema", rel: "two\nlines", kind: "r", bytes: 123, pk: ["id one", "b"] }]);
  });
  it("the catalog needs exactly one hash", () => {
    expect(() => catalogOf(readPage("TUGRA_END 0\n"))).toThrow(/catalog hash/);
    expect(catalogOf(readPage(`TUGRA_C ${"a".repeat(32)}\nTUGRA_X ${h("vector")} ${h("0.7.0")} ${h("public")}\nTUGRA_END 2\n`))).toEqual({ hash: "a".repeat(32), extensions: [{ name: "vector", version: "0.7.0", schema: "public" }] });
  });
});

describe("checkResults answers each item, in order", () => {
  const items: CheckItem[] = [
    { kind: "table", schema: "public", rel: "a" },
    { kind: "seq", schema: "public", rel: "s" },
  ];
  const ok = `TUGRA_R ${h("public")} ${h("a")} 5 full 123\nTUGRA_S ${h("public")} ${h("s")} 7 1\nTUGRA_END 2\n`;
  it("reads a good answer", () => {
    expect(checkResults(readPage(ok), items)).toEqual([{ count: 5, mode: "full", checksum: "123" }, { last: "7", called: true }]);
  });
  it("an answer for another item, another kind or another number of items is an error; one that says it was sampled is no answer at all", () => {
    expect(() => checkResults(readPage(`TUGRA_R ${h("public")} ${h("b")} 5 full 1\nTUGRA_S ${h("public")} ${h("s")} 7 1\nTUGRA_END 2\n`), items)).toThrow(/another item/);
    expect(() => readPage(`TUGRA_R ${h("public")} ${h("a")} 5 sampled ${"a".repeat(32)}\nTUGRA_S ${h("public")} ${h("s")} 7 1\nTUGRA_END 2\n`)).toThrow(/malformed TUGRA_R/);
    expect(() => checkResults(readPage(`TUGRA_S ${h("public")} ${h("a")} 5 1\nTUGRA_S ${h("public")} ${h("s")} 7 1\nTUGRA_END 2\n`), items)).toThrow(/another kind/);
    expect(() => checkResults(readPage(`TUGRA_R ${h("public")} ${h("a")} 5 full 1\nTUGRA_END 1\n`), items)).toThrow(/another number/);
  });
});
