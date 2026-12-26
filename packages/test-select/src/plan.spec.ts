import { parseConfig } from "./config";
import { Sources } from "./jest";
import { plan, sharedInputs } from "./plan";
import { Store, type TestRecord } from "./store";
import { streakOf } from "./shadow";
import { Tree } from "./tree";
import { sha } from "./util";

const suite = parseConfig(JSON.stringify({ suites: [{ id: "s", tests: ["src/**/*.spec.ts"], careful: ["**/*auth*.spec.ts"], everything: ["package.json"], env: ["DB"] }] })).suites[0];
const tree = (files: Record<string, string>): Tree => new Tree(new Map(Object.entries(files).map(([f, t]) => [f, sha(t)])), (p) => files[p]);
const BASE = {
  "package.json": "{}",
  "src/a.ts": "export function used() { return 1; } export function other() { return 2; }",
  "src/a.spec.ts": "",
  "src/auth.spec.ts": "",
  "sql/one.sql": "select 1",
};
const DAY = 864e5;
const NOW = Date.parse("2026-01-20T00:00:00Z");

/** Both tests load a.ts and ran `used`; they passed yesterday. */
function decide(files: Record<string, string>, edit: Partial<TestRecord> = {}, env: NodeJS.ProcessEnv = { DB: "x" }): Record<string, string> {
  const before = tree(BASE);
  const store = new Store("unused");
  const shared = sharedInputs({ suite, tree: before, salt: "s", env: { DB: "x" } });
  store.sources.set(Store.sourceKey("src/a.ts", before.value("m:src/a.ts")!), new Sources(before).summary("src/a.ts")!);
  for (const t of ["src/a.spec.ts", "src/auth.spec.ts"])
    store.tests.set(t, { shared, at: new Date(NOW - DAY).toISOString(), commit: null, status: "passed", tests: 1, ms: 1, cpu: 1, opaque: null, inputs: [`m:${t}`, "m:src/a.ts", "b:src/a", "s:sql", "e:src/none.json"].map((k) => [k, before.value(k)]), ran: new Map([["src/a.ts", new Set(["/used"])]]), ...edit });
  const now = tree(files);
  const l = plan({ config: { maxAgeDays: 14 }, suite, tree: now, sources: new Sources(now), store, shared: sharedInputs({ suite, tree: now, salt: "s", env }), now: NOW });
  return Object.fromEntries(l.filter((d) => d.run).map((d) => [d.test, d.why]));
}

describe("plan", () => {
  it("leaves out what passed on the same files", () => expect(decide(BASE)).toEqual({}));
  it("a function no test ran selects only the careful test", () => {
    expect(Object.keys(decide({ ...BASE, "src/a.ts": BASE["src/a.ts"].replace("return 2", "return 3") }))).toEqual(["src/auth.spec.ts"]);
  });
  it("a function a test ran selects it", () => {
    expect(decide({ ...BASE, "src/a.ts": BASE["src/a.ts"].replace("return 1", "return 3") })["src/a.spec.ts"]).toBe("src/a.ts changed in used");
  });
  it.each([
    ["a file in a folder that a program was given", { ...BASE, "sql/two.sql": "" }],
    ["a file that was looked for and not there", { ...BASE, "src/none.json": "{}" }],
    ["a file an import could find instead", { ...BASE, "src/a.js": "" }],
    ["a shared file", { ...BASE, "package.json": "{ }" }],
    ["a module that is gone", Object.fromEntries(Object.entries(BASE).filter(([f]) => f !== "src/a.ts"))],
  ])("%s selects both", (_, files) => expect(Object.keys(decide(files))).toHaveLength(2));
  it.each<[string, Partial<TestRecord>]>([
    ["a red result", { status: "failed" }],
    ["a result that is too old", { at: new Date(NOW - 15 * DAY).toISOString() }],
    ["a result without a date", { at: "" }],
    ["an unstable test, although it passed since", { unstable: new Date(NOW - 5 * DAY).toISOString() }],
    ["a test whose files are not all known", { opaque: "why" }],
  ])("%s is never used again", (_, edit) => expect(Object.keys(decide(BASE, edit))).toHaveLength(2));
  it("another value of a named variable runs everything, and the value itself is not kept", () => {
    expect(Object.values(decide(BASE, {}, { DB: "y" }))).toEqual(["env DB changed", "env DB changed"]);
    expect(JSON.stringify(sharedInputs({ suite, tree: tree(BASE), salt: "s", env: { DB: "secret-value" } }))).not.toContain("secret-value");
  });
  it("a new test and a damaged memory run", () => {
    expect(decide({ ...BASE, "src/new.spec.ts": "" })).toEqual({ "src/new.spec.ts": "no record" });
    const t = tree(BASE);
    const d = plan({ config: { maxAgeDays: 14 }, suite, tree: t, sources: new Sources(t), store: { tests: new Map(), sources: new Map(), damaged: true }, shared: {} });
    expect(d.every((x) => x.run)).toBe(true);
  });
  it("a pattern for shared files that matches nothing is an error", () => {
    expect(() => sharedInputs({ suite: { ...suite, everything: ["pakage.json"] }, tree: tree(BASE), salt: "" })).toThrow(/matches no file/);
  });
});

describe("settings", () => {
  it.each([
    ["{}", /suites is missing/],
    ['{"suites":[{"id":"a","tests":["x"],"everything":["y"],"carefull":[]}]}', /unknown key "carefull"/],
    ['{"suites":[{"id":"a","tests":["x"]}]}', /everything/],
    ['{"sweets":[]}', /unknown key "sweets"/],
  ])("%s is refused", (text, why) => expect(() => parseConfig(text)).toThrow(why));
});

describe("streakOf", () => {
  const run = (leftOut: number, missed = 0) => ({ leftOut, missed: Array.from({ length: missed }, () => ({ test: "t", why: "", failures: [] })) });
  it("counts full runs that left something out, up to the last miss", () => {
    expect(streakOf([run(5), run(5, 1), run(3), run(0), run(4)])).toEqual({ clean: 2, leftOut: 7, runs: 5, missed: 1 });
  });
  it("a miss ends the row at once", () => expect(streakOf([run(5), run(5, 2)]).clean).toBe(0));
});
