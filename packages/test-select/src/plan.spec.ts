import { isCareful, parseConfig } from "./config";
import { Sources, typeInputs } from "./jest";
import { basics, doubt, plan, sharedInputs, type PlanInput } from "./plan";
import { Store, type TestRecord } from "./store";
import { streakOf } from "./shadow";
import { Tree } from "./tree";
import { sha } from "./util";

const suite = parseConfig(JSON.stringify({ suites: [{ id: "s", tests: ["src/**/*.spec.ts"], careful: ["**/*auth*.spec.ts"], everything: ["package.json"], types: { run: "tsc", dir: "." }, env: ["DB"] }] })).suites[0];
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
function decide(files: Record<string, string>, edit: Partial<TestRecord> = {}, env: NodeJS.ProcessEnv = { DB: "x" }, more: Partial<PlanInput> = {}): Record<string, string> {
  const before = tree(BASE);
  const store = new Store("unused");
  const shared = sharedInputs({ suite, tree: before, salt: "s", env: { DB: "x" } });
  store.sources.set(Store.sourceKey("src/a.ts", before.value("m:src/a.ts")!), new Sources(before).summary("src/a.ts")!);
  for (const t of ["src/a.spec.ts", "src/auth.spec.ts"])
    store.tests.set(t, { shared, at: new Date(NOW - DAY).toISOString(), commit: null, status: "passed", tests: 1, ms: 1, cpu: 1, opaque: null, inputs: [`m:${t}`, "m:src/a.ts", "b:src/a", "s:sql", "e:src/none.json"].map((k) => [k, before.value(k)]), ran: new Map([["src/a.ts", new Set(["/used"])]]), ...edit });
  const now = tree(files);
  const l = plan({ config: { maxAgeDays: 14 }, suite, tree: now, sources: new Sources(now), store, shared: sharedInputs({ suite, tree: now, salt: "s", env }), now: NOW, ...more });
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
    ["a result from a clock that was ahead", { at: new Date(NOW + 40 * DAY).toISOString() }],
    ["an unstable test whose date cannot be read", { unstable: "?" }],
    ["an unstable test, although it passed since", { unstable: new Date(NOW - 5 * DAY).toISOString() }],
    ["a test whose files are not all known", { opaque: "why" }],
  ])("%s is never used again", (_, edit) => expect(Object.keys(decide(BASE, edit))).toHaveLength(2));
  it("another value of a named variable runs everything, and the value itself is not kept", () => {
    expect(Object.values(decide(BASE, {}, { DB: "y" }))).toEqual(Array(2).fill("the variable DB has another value"));
    expect(JSON.stringify(sharedInputs({ suite, tree: tree(BASE), salt: "s", env: { DB: "secret-value" } }))).not.toContain("secret-value");
  });
  it("a new test and a damaged memory run", () => {
    expect(decide({ ...BASE, "src/new.spec.ts": "" })).toEqual({ "src/new.spec.ts": "it has no recorded run yet" });
    const t = tree(BASE);
    const d = plan({ config: { maxAgeDays: 14 }, suite, tree: t, sources: new Sources(t), store: { tests: new Map(), sources: new Map(), damaged: true }, shared: {} });
    expect(d.every((x) => x.run)).toBe(true);
  });
  it("a pattern for shared files that matches nothing is an error", () => {
    expect(() => sharedInputs({ suite: { ...suite, everything: ["pakage.json"] }, tree: tree(BASE), salt: "" })).toThrow(/matches no file/);
  });
});

describe("doubt", () => {
  const lock = { "pnpm-lock.yaml": "" };
  it("runs every test, although every record still holds", () => {
    expect(decide(BASE, {}, { DB: "x" }, { doubt: "nobody knows" })).toEqual({ "src/a.spec.ts": "nobody knows", "src/auth.spec.ts": "nobody knows" });
  });
  it("is there without a lock file, and with a repository inside this one", () => {
    expect(doubt({ dir: "." }, tree(BASE))).toMatch(/no lock file/);
    const t = tree({ ...BASE, ...lock });
    expect(doubt({ dir: "." }, t)).toBeNull();
    expect(doubt({ dir: "apps/web" }, t)).toBeNull(); // the lock file of the whole project counts
    t.unseen.push("vendor/x");
    expect(doubt({ dir: "." }, t)).toMatch(/^vendor\/x /);
  });
  it("without one type check for the suite, a change to a function no test ran selects both", () => {
    const files = { ...BASE, "src/a.ts": BASE["src/a.ts"].replace("return 2", "return 3") };
    expect(Object.keys(decide(files, {}, { DB: "x" }, { suite: { ...suite, types: undefined } }))).toHaveLength(2);
  });
  it("manifests, lock files and compiler settings count without being named, wherever they build on one another", () => {
    const files = {
      "package.json": "{}",
      "pnpm-lock.yaml": "",
      "README.md": "",
      "apps/a/package.json": "{}",
      "apps/a/tsconfig.json": '{ "extends": ["../../shared/ts/base", "@x/settings/strict.json"] } // a note',
      "apps/b/package.json": "{}",
      "shared/ts/base.json": '{ "extends": "./deep.json" }',
      "shared/ts/deep.json": "{}",
      "shared/settings/package.json": '{ "name": "@x/settings" }',
      "shared/settings/strict.json": "{}",
    };
    expect(basics({ dir: "apps/a" }, tree(files))).toEqual(["apps/a/package.json", "apps/a/tsconfig.json", "package.json", "pnpm-lock.yaml", "shared/settings/strict.json", "shared/ts/base.json", "shared/ts/deep.json"]);
    const input = (f: Record<string, string>) => sharedInputs({ suite: { ...suite, dir: "apps/a", everything: [] }, tree: tree(f), salt: "s", env: {} });
    expect(input({ ...files, "shared/ts/deep.json": "{ }" })).not.toEqual(input(files));
    expect(input({ ...files, "README.md": "x" })).toEqual(input(files));
  });
  it("a test about security or data loss is careful by its name, whatever the settings say", () => {
    expect(["src/login-guard.spec.ts", "src/guard/list.spec.ts", "src/list.spec.ts"].map((t) => isCareful(t, { careful: [] }))).toEqual([true, false, false]);
    expect(isCareful("src/list.spec.ts", { careful: ["src/list*"] })).toBe(true);
  });
});

describe("typeInputs", () => {
  const t = tree({ "packages/a/package.json": "{}", "packages/a/src/a.ts": "", "packages/a/src/a.spec.ts": "", "packages/b/package.json": "{}", "packages/b/src/x.ts": "", "db/schema.prisma": "" });
  it("a test whose types are checked while it runs depends on the types of packages it never loads", () => {
    expect(typeInputs(["m:packages/a/src/a.ts"], t)).toEqual(["y:packages/a/src/a.ts", "y:packages/b/src/x.ts", "f:db/schema.prisma"]);
  });
  it("a test without TypeScript has no types to depend on", () => expect(typeInputs(["m:packages/a/lib.js"], t)).toEqual([]));
});

describe("settings", () => {
  it.each([
    ["{}", /suites is missing/],
    ['{"suites":[{"id":"a","tests":["x"],"everything":["y"],"carefull":[]}]}', /unknown key "carefull"/],
    ['{"suites":[{"id":"a","tests":["x"]}]}', /everything/],
    ['{"suites":[{"id":"a","tests":["x"],"everything":["y"]}],"maxAgeDays":31}', /at most 30/],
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
