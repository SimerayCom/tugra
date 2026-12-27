/** A project that says nothing about its tests, asked with one command. Uses the built package, as shadow.spec.ts does. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { render, type Answer, type SuiteAnswer } from "./affected";

const CLI = resolve(__dirname, "../dist/cli.js");
const FILES: Record<string, string> = {
  ".gitignore": "node_modules\ndist\n",
  "package.json": "{}",
  "pnpm-lock.yaml": "",
  "jest.shared.js": "module.exports = { testEnvironment: 'node' };\n",
  "packages/a/package.json": '{ "name": "a", "jest": { "testEnvironment": "node" } }',
  "packages/a/lib.js": "exports.mode = process.env.MODE;\n",
  "packages/a/one.test.js": 'test("mode", () => expect(require("./lib").mode).toBeUndefined());\n',
  "packages/a/two.test.js": 'test("b", () => expect(require("../b/dist/index").b).toBe(1));\n',
  "packages/a/three.test.js": 'test("built", () => expect(require("node:fs").readdirSync(require("node:path").join(__dirname, "../b/dist"))).toHaveLength(1));\n',
  "packages/b/package.json": '{ "name": "b" }',
  "packages/b/src/index.js": "exports.b = 1;\n",
  "packages/b/dist/index.js": "exports.b = 1;\n",
  "packages/c/package.json": '{ "name": "c" }',
  "packages/c/jest.db.config.js": 'module.exports = { ...require("../../jest.shared"), testRegex: "\\\\.db\\\\.js$" };\n',
  "packages/c/rows.db.js": 'test("rows", () => {});\n',
  "packages/d/package.json": '{ "name": "d" }',
  "packages/d/jest.database.config.js": 'module.exports = { testRegex: "\\\\.rows\\\\.js$" };\n',
  "packages/d/all.rows.js": 'test("rows", () => {});\n',
  "agent/go.mod": "module x\n",
  "agent/x_test.go": "package x\n",
  "odd/package.json": '{ "name": "odd", "jest": { "projects": ["x"] } }',
  "odd/z.test.js": "",
  "web/package.json": '{ "name": "web", "devDependencies": { "vitest": "4" } }',
  "web/a.test.ts": "",
  "web/b.test.ts": "",
};
let root: string;
const put = (f: string, text: string): void => {
  mkdirSync(dirname(join(root, f)), { recursive: true });
  writeFileSync(join(root, f), text);
};
const run = (args: string[], env: NodeJS.ProcessEnv = {}, cwd = root) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
const ask = (env: NodeJS.ProcessEnv = {}): Answer => {
  const r = run(["affected", "--json"], env);
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Answer;
};
/** What a change selects, by suite; the change is taken back. */
const after = (f: string, text: string | null): Record<string, string[]> => {
  if (text === null) rmSync(join(root, f));
  else put(f, text);
  try {
    return Object.fromEntries(ask().suites.map((s) => [s.suite, s.run.map((r) => r.why)]));
  } finally {
    put(f, FILES[f]);
  }
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "test-select-found-")));
  for (const [f, text] of Object.entries(FILES)) put(f, text);
  mkdirSync(join(root, "node_modules"));
  symlinkSync(realpathSync(join(__dirname, "../node_modules/jest")), join(root, "node_modules/jest"));
  execFileSync("git", ["init", "-q", root]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("affected", () => {
  it("finds the suites by itself, runs everything before the first recorded run, and names the tests it does not know", () => {
    const { suites, others, complete } = ask();
    expect(complete).toBe(false); // there are tests nobody looked at
    const never = "it has no recorded run yet";
    expect(suites.map((s) => [s.suite, s.tests, s.run.length, s.all, s.last])).toEqual([["packages-c-db", 1, 1, never, null], ["packages-d-database", 1, 1, never, null], ["packages-a", 3, 3, never, null]]);
    expect(others.map((o) => [o.dir, o.tests, o.why])).toEqual([
      ["agent", 1, "Go is not recorded yet"],
      ["odd", 1, 'odd/package.json uses "projects", which is not supported'],
      ["web", 2, "Vitest is not recorded yet"],
    ]);
  }, 60_000);

  it("after one recorded run says what a change can affect", () => {
    expect(run(["shadow"])).toMatchObject({ status: 0 });
    expect(after("web/a.test.ts", "x")).toEqual({ "packages-a": [], "packages-c-db": [], "packages-d-database": [] });
    expect(after("packages/a/lib.js", "exports.mode = undefined;\n")).toEqual({ "packages-a": ["packages/a/lib.js changed"], "packages-c-db": [], "packages-d-database": [] });
    // the settings of a suite rest on a file of another folder
    expect(after("jest.shared.js", FILES["jest.shared.js"] + "\n")).toEqual({ "packages-a": [], "packages-c-db": ["jest.shared.js changed, and every test depends on it"], "packages-d-database": [] });
  }, 120_000);

  it("says with one suite asked for as well that others are left and that types are checked elsewhere", () => {
    const { suites, others, complete, notes } = JSON.parse(run(["affected", "--json", "--suite", "packages-a"]).stdout) as Answer;
    expect(suites.map((s) => [s.suite, s.run])).toEqual([["packages-a", []]]);
    expect(others.map((o) => [o.dir, o.tests])).toEqual([["packages/c", 1], ["packages/d", 1], ["agent", 1], ["odd", 1], ["web", 2]]);
    expect(complete).toBe(false);
    expect(notes).toEqual([
      expect.stringMatching(/^These are not all tests: 3 of 3 test files are left out/),
      expect.stringMatching(/^No type check is described for packages-a/),
      expect.stringMatching(/^Other tests of the project .*packages\/c .*was not asked for.*web .*Vitest/),
    ]);
    const text = run(["affected", "--suite", "packages-a"]).stdout;
    expect(text).toContain("These are not all tests");
    expect(text).toContain("web: 2 test files");
  }, 60_000);

  it("a source that was changed and not built again selects the tests that used or only listed what was built from it", () => {
    expect(after("packages/b/src/index.js", "exports.b = 2;\n")).toEqual({ "packages-a": ["packages/b changed", "packages/b changed"], "packages-c-db": [], "packages-d-database": [] });
  }, 60_000);

  it("whatever cannot be told selects everything", () => {
    const why = "there is no lock file in Git, so a changed package would not be noticed";
    expect(after("pnpm-lock.yaml", null)).toEqual({ "packages-a": [why, why, why], "packages-c-db": [why], "packages-d-database": [why] });
    expect(ask({ MODE: "x" }).suites.map((s) => s.all)).toEqual(Array(3).fill("the variable MODE has another value"));
  }, 60_000);

  it("an error says what is wrong and that all tests have to run", () => {
    const outside = run(["affected"], {}, tmpdir());
    expect(outside).toMatchObject({ status: 2, stdout: "" });
    expect(outside.stderr).toMatch(/is not in a Git repository[^]*run all your tests/);
    put("test-select.json", '{ "suites": [{ "id": "a", "tests": ["x"], "everything": ["y"], "always": true }] }');
    try {
      expect(run(["affected"]).stderr).toBe('test-select: test-select.json: unknown key "always" in suite "a"\nNothing was compared, so run all your tests.\n');
    } finally {
      rmSync(join(root, "test-select.json"));
    }
    expect(run(["affected", "--trust"])).toMatchObject({ status: 2, stdout: "" });
    expect(run(["afected"]).stderr).toContain('there is no command "afected"');
  }, 60_000);
});

describe("render", () => {
  const suite = (more: Partial<SuiteAnswer>): SuiteAnswer => ({ suite: "api", dir: "apps/api", tests: 30, run: [], all: null, share: 0, last: { at: "2026-01-02T03:04:05.000Z", commit: "a".repeat(40) }, types: null, ...more });
  it("groups by reason, the widest first, and shortens a long list", () => {
    const run = [{ test: "z.spec.ts", why: "b.ts changed" }, ...Array.from({ length: 12 }, (_, i) => ({ test: `t${i}.spec.ts`, why: "a.ts changed in go" }))];
    const text = render({ suites: [suite({ run, share: 0.25, types: { run: "tsc", dir: "apps/api" } })], others: [] });
    expect(text.split("\n")).toEqual([
      "api (apps/api): 13 of 30 test files can be affected, 25.0% of the time of a full run",
      "  a.ts changed in go",
      ...Array.from({ length: 10 }, (_, i) => `    t${i}.spec.ts`),
      "    and 2 more (--full lists them)",
      "  b.ts changed",
      "    z.spec.ts",
      "  and always, in apps/api: tsc",
      "  compared with the full run of 2026-01-02 03:04 UTC at aaaaaaaaa",
      "",
      "These are not all tests: 17 of 30 test files are left out. When the others pass, the affected tests passed, not all tests.",
      "The type check of api is not one of the tests, and a type error does not show in them. Run it as well, in apps/api: tsc",
    ]);
    expect(render({ suites: [suite({ run })], others: [] }, { full: true })).toContain("t11.spec.ts");
  });
  it("one reason for all is said once, with the way out when nothing is recorded", () => {
    const text = render({ suites: [suite({ tests: 1, run: [{ test: "t.spec.ts", why: "it has no recorded run yet" }], all: "it has no recorded run yet", last: null })], others: [{ dir: "web", tests: 2, example: "web/a.test.ts", why: "Vitest is not recorded yet" }] });
    expect(text).toBe(
      'api (apps/api): run all 1 test file\n  because it has no recorded run yet\n  Run "test-select shadow" once: it runs every test and remembers, on this machine only, what each one used.\n\n' +
        "These tests are not looked at here, so run them as you always do:\n  web: 2 test files, such as web/a.test.ts (Vitest is not recorded yet)\n\n" +
        "No type check is described for api. If the project has one, such as tsc, run it as well.",
    );
  });
  it("says so when nothing is affected, and when there is nothing", () => {
    expect(render({ suites: [suite({})], others: [] })).toContain("none of 30 test files can be affected");
    expect(render({ suites: [], others: [] })).toBe("No test files were found in this project.");
  });
});
