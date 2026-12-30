/** What a test rests on without opening it itself: a prepared database, automatic mocks, installed packages, what a started program reads, variables, and this tool. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseConfig } from "./config";
import { describeProject, variables } from "./detect";
import { toInputs } from "./inputs";
import { cleanEnv, Sources } from "./jest";
import { builtFrom } from "./packages";
import { plan, sharedInputs } from "./plan";
import { Recorder } from "./recorder";
import { scriptInputs } from "./scripts";
import { Store, type TestRecord } from "./store";
import { Tree } from "./tree";
import { sha } from "./util";
import { versionOf } from "./version";

const tree = (files: Record<string, string>, disk?: string): Tree => new Tree(new Map(Object.entries(files).map(([f, t]) => [f, sha(t)])), (p) => files[p], disk);
const suite = parseConfig(JSON.stringify({ suites: [{ id: "s", tests: ["src/**/*.spec.ts"], everything: ["package.json"] }] })).suites[0];
const BASE = { "package.json": "{}", "src/a.ts": "", "src/a.spec.ts": "", "db/migrations/001_first/migration.sql": "create table a ()", "db/schema.prisma": "model A {}", "app/migrations/page.tsx": "", "docs/x.md": "" };

let dir: string;
const put = (files: Record<string, string>): void => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
};
beforeEach(() => (dir = realpathSync(mkdtempSync(join(tmpdir(), "test-select-unseen-")))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Why the one test runs after the project went from BASE to `files`; null when it is left out. It used nothing but its own file. */
function why(files: Record<string, string>, edit: TestRecord["shared"] = {}): string | null {
  const before = tree(BASE);
  const store = new Store("unused");
  const shared = { ...sharedInputs({ suite, tree: before, salt: "s", env: {} }), ...edit };
  store.tests.set("src/a.spec.ts", { shared, at: new Date().toISOString(), commit: null, status: "passed", tests: 1, ms: 1, cpu: 1, opaque: null, inputs: [["m:src/a.spec.ts", before.value("m:src/a.spec.ts")]], ran: new Map() });
  const now = tree(files);
  const [d] = plan({ config: { maxAgeDays: 14 }, suite, tree: now, sources: new Sources(now), store, shared: sharedInputs({ suite, tree: now, salt: "s", env: {} }) });
  return d.run ? d.why : null;
}

describe("a database made up beforehand", () => {
  it.each([
    ["a new migration", { ...BASE, "db/migrations/002_second/migration.sql": "" }, "db/migrations"],
    ["a changed migration", { ...BASE, "db/migrations/001_first/migration.sql": "x" }, "db/migrations"],
    ["a migration that is gone", Object.fromEntries(Object.entries(BASE).filter(([f]) => !f.endsWith(".sql"))), "db/migrations"],
    ["a changed schema", { ...BASE, "db/schema.prisma": "model B {}" }, "db/schema.prisma"],
  ])("%s runs a test that opens none of it", (_, files, name) => expect(why(files)).toBe(`${name} changed, and a test can depend on the database without opening it`));
  it("a page of that name is no migration, and an unrelated file is nothing", () => {
    expect(why({ ...BASE, "app/migrations/page.tsx": "x", "docs/x.md": "x" })).toBeNull();
  });
});

describe("mocks, packages and the tool", () => {
  it("a new file that Jest puts in the place of a package runs everything, a change in one does not", () => {
    expect(why({ ...BASE, "__mocks__/axios.js": "" })).toMatch(/__mocks__/);
    const with1 = sharedInputs({ suite, tree: tree({ ...BASE, "__mocks__/axios.js": "" }), salt: "s", env: {} });
    expect(sharedInputs({ suite, tree: tree({ ...BASE, "__mocks__/axios.js": "x" }), salt: "s", env: {} })).toEqual(with1);
  });
  it("other installed packages under the same lock file count", () => {
    const now = () => sharedInputs({ suite, tree: tree(BASE, dir), salt: "s", env: {} });
    put({ "node_modules/.pnpm/lock.yaml": "one" });
    const was = now();
    put({ "node_modules/.pnpm/lock.yaml": "two" });
    expect(now()).not.toEqual(was);
  });
  it("a record of another version of the tool is not used", () => {
    expect(why(BASE)).toBeNull();
    expect(why(BASE, { recorder: "1" })).toBe("the records were made by another version of this tool");
  });
  it("the version follows the code, not its tests", () => {
    put({ "plan.js": "a", "plan.d.ts": "a", "plan.spec.ts": "a" });
    const was = versionOf(dir);
    put({ "plan.d.ts": "b", "plan.spec.ts": "b" });
    expect(versionOf(dir)).toBe(was);
    put({ "plan.js": "b" });
    expect(versionOf(dir)).not.toBe(was);
  });
});

describe("what a started script reads", () => {
  const FILES = { "deploy/run.sh": "", "deploy/part.sh": "echo", "lib/common.sh": "echo", "lib/deep/x.sh": "", "tools/a.js": "", "conf/x.yml": "" };
  const of = (text: string, more: Record<string, string> = {}): string[] => scriptInputs(tree({ ...FILES, "deploy/run.sh": text, ...more }), "deploy/run.sh");
  it.each([
    ['. "$(dirname "$0")/part.sh"', ["f:deploy/part.sh"]],
    ['. "$(dirname "$0")/../lib/common.sh"', ["f:lib/common.sh"]],
    ['cat "$ROOT/conf/x.yml"', ["f:conf/x.yml"]],
    ['ls "$ROOT"/lib', ["s:lib"]],
    ['const a = require("../tools/a");', ["f:tools/a.js"]],
    ['cd "$(dirname "$0")/.."', ["s:"]],
    ['cat "$HERE/../$NAME"', ["s:"]],
    ['cat "$HERE/../gone.txt"', ["s:"]],
    ['cd "$(git rev-parse --show-toplevel)"', ["s:"]],
    ['path.join(__dirname, "..", "..", "x")', ["s:"]],
    ["cat /etc/hosts; echo done", []],
  ])("%s", (text, inputs) => expect(of(text)).toEqual(inputs));
  it("goes on from script to script, and not in circles", () => {
    expect(of('. "$D/../lib/common.sh"', { "lib/common.sh": '. "$D/deep/x.sh"', "lib/deep/x.sh": '. "$D/../../deploy/run.sh"' })).toEqual(["f:deploy/run.sh", "f:lib/common.sh", "f:lib/deep/x.sh"]);
  });
  it("counts for the test that started it, with what Git ignores beside it", () => {
    const files = { ...FILES, "deploy/run.sh": '. "$D/../lib/common.sh"' };
    put({ ...files, "deploy/local.conf": "1" });
    const { inputs, opaque } = toInputs(["cdeploy/run.sh"], tree(files, dir), { derived: [] }, dir, Date.now() + 1e6);
    expect(opaque).toBeNull();
    expect(inputs).toEqual(["f:lib/common.sh", "i:deploy", "s:deploy"]);
    const was = tree(files, dir).value("i:deploy");
    put({ "deploy/local.conf": "2" });
    expect(tree(files, dir).value("i:deploy")).not.toBe(was);
  });
  it("a file named to a program and not there yet is remembered", () => {
    put({ "deploy/run.sh": "" });
    expect(new Recorder(dir)["named"]("sh deploy/run.sh conf/later.yml", dir)).toEqual([
      { path: join(dir, "deploy/run.sh"), there: true },
      { path: join(dir, "conf/later.yml"), there: false },
    ]);
  });
});

describe("variables", () => {
  const names = (text: string, env: NodeJS.ProcessEnv, f = "src/a.ts"): string[] => variables(tree({ [f]: text }), env);
  it.each([
    ["read through a function", 'const n = (k: string) => process.env[k]; n("LIMIT_MAX");', "LIMIT_MAX"],
    ["put together from a beginning", "process.env[`LIMIT_${kind}`]", "LIMIT_MAX"],
    ["put together from an ending", 'process.env[kind + "_MAX"]', "LIMIT_MAX"],
  ])("%s", (_, text, name) => {
    expect(names(text, { [name]: "1", UNRELATED: "1" })).toEqual([name]);
    expect(names(text, {})).toEqual([]);
  });
  it("one that only a script names counts, and what a shell keeps for itself does not", () => {
    expect(names('test -n "$LAB" && cd "$PWD"', { LAB: "1", PWD: "/x" }, "run.sh")).toEqual(["LAB"]);
  });
  it("what differs from machine to machine does not count for being mentioned, only for being read by name", () => {
    const here = { PATH: "/a", HOME: "/a", USER: "a", SHELL: "/a", TMPDIR: "/a", PWD: "/a", HOSTNAME: "a", TERM: "a", SSH_AUTH_SOCK: "/a", LAB: "1" };
    const all = Object.keys(here).map((n) => `"${n}"`).join(", ");
    expect(names(`const known = [${all}]; const dir = "SSH_" + "_SOCK"; process.env[known[0]];`, here)).toEqual(["LAB"]);
    const read = (n: string) => `process.${"env"}.${n}`; // put together, or the search would find it in this very file
    expect(names(["HOSTNAME", "HOME", "PWD"].map(read).join("; "), here)).toEqual(["HOSTNAME", "PWD"]);
  });
  it("this project reads none that is another one in every container, not even in a comment", () => {
    const own = variables(Tree.read(join(__dirname, "../../..")), {});
    expect(own).toContain("DATABASE_URL"); // the project itself was searched
    expect(own.filter((n) => ["HOSTNAME", "PWD", "OLDPWD", "SHLVL", "TERM"].includes(n))).toEqual([]);
  });
  it("one that does not count is not given to the tests, or is given to all of them", () => {
    const env = { PATH: "/a", HOME: "/a", HOSTNAME: "a", TERM: "a", LAB: "1" };
    expect(cleanEnv({ ...suite, env: names('["HOSTNAME", "TERM", "LAB"]', env) }, env)).toEqual({ PATH: "/a", HOME: "/a", LAB: "1" });
  });
  it("one the description names counts, whatever it is", () => {
    put({ "test-select.json": JSON.stringify({ suites: [{ id: "s", tests: ["src/*.spec.ts"], everything: ["package.json"], env: ["HOME", "HOSTNAME"] }] }) });
    const t = tree({ "package.json": "{}", "src/a.spec.ts": "" });
    const [s] = describeProject(dir, t).config.suites;
    expect(s.env).toEqual(["HOME", "HOSTNAME"]);
    const on = (host: string, home: string) => sharedInputs({ suite: s, tree: t, salt: "s", env: { HOSTNAME: host, HOME: home } });
    expect(on("a", "/a")).not.toEqual(on("b", "/a"));
    expect(on("a", "/a")).not.toEqual(on("a", "/b"));
  });
  it("a described suite is given those its description forgets", () => {
    put({ "test-select.json": JSON.stringify({ suites: [{ id: "s", tests: ["src/*.spec.ts"], everything: ["package.json"], env: ["DB"] }] }) });
    expect(describeProject(dir, tree({ "src/a.spec.ts": "process.env.LAB" })).config.suites[0].env).toEqual(["DB", "LAB"]);
  });
});

describe("something built by a rule nobody told", () => {
  it("rests on the packages its own depends on and on what it names outside, one after the other", () => {
    const t = tree({
      "package.json": "{}",
      "shared.js": "",
      "packages/a/package.json": '{ "name": "a", "dependencies": { "b": "workspace:*", "left": "1" } }',
      "packages/a/src/x.ts": 'import "../../../shared";',
      "packages/b/package.json": '{ "name": "b" }',
      "packages/b/tsconfig.json": '{ "compilerOptions": { "paths": { "@c/*": ["../c/src/*"] } } }',
      "packages/c/package.json": '{ "name": "c" }',
      "packages/c/src/y.ts": "",
      "packages/d/package.json": '{ "name": "d" }',
    });
    expect(builtFrom(t, "packages/a")).toEqual(["f:shared.js", "s:packages/a", "s:packages/b", "s:packages/c"]);
  });
  it("a package linked in from outside the project is never taken as known", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "test-select-outside-")));
    try {
      put({ "node_modules/.keep": "" });
      symlinkSync(outside, join(dir, "node_modules/far"));
      const use = ["mnode_modules/far"];
      const links = new Map<string, string | null>();
      for (let i = 0; i < 2; i++) expect(toInputs(use, tree({ "package.json": "{}" }, dir), { derived: [] }, dir, Date.now() + 1e6, links).opaque).toBe("node_modules/far leads out of the project");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
