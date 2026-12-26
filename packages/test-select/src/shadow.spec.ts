/** The whole way on a small project of its own: a real Jest run, real records, a real decision. Uses the built package, as Jest loads it from there. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Answer } from "./affected";
import type { ShadowReport } from "./shadow";

const CLI = resolve(__dirname, "../dist/cli.js");
let root: string;
const put = (files: Record<string, string>): void => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
};
const raw = (...a: string[]) => spawnSync(process.execPath, [CLI, ...a, "--memory", join(root, "node_modules/.memory")], { cwd: root, encoding: "utf8" });
const cli = <T = ShadowReport & { clean: number }>(...a: string[]) => {
  const r = raw(...a, "--json");
  if (r.status === 2 || !r.stdout) throw new Error(r.stderr);
  return { status: r.status, out: JSON.parse(r.stdout) as T };
};
const planned = (): string[] => cli<Answer>("affected").out.suites[0].run.map((r) => r.test.replace(/^src\/|\.spec\.ts$/g, "")).sort();
/** What a change selects besides the skipped test, which always runs; the change is taken back. */
const after = (files: Record<string, string>): string[] => {
  const old = Object.fromEntries(Object.keys(files).map((f) => [f, FILES[f]]));
  put(files);
  const l = planned().filter((t) => t !== "skipped");
  for (const [f, text] of Object.entries(old)) if (text === undefined) rmSync(join(root, f));
  put(Object.fromEntries(Object.entries(old).filter(([, t]) => t !== undefined)));
  return l;
};

const TS = '{ "^.+\\\\.ts$": ["ts-jest", { "diagnostics": false, "tsconfig": { "experimentalDecorators": true, "emitDecoratorMetadata": true } }] }';
const FILES: Record<string, string> = {
  ".gitignore": "node_modules\n",
  "package.json": "{}",
  "pnpm-lock.yaml": "",
  "jest.config.js": `module.exports = { testEnvironment: "node", testRegex: "\\\\.spec\\\\.ts$", transform: ${TS} };`,
  "test-select.json": JSON.stringify({ suites: [{ id: "s", tests: ["src/*.spec.ts"], careful: ["**/*safety*"], everything: ["package.json"], types: { run: "true", dir: "." }, ownTransform: ["src/schema.spec.ts"] }] }),
  "src/math.ts": "export function add(a: number, b: number): number { return a + b; }\nexport function sub(a: number, b: number): number { return a - b; }\n",
  "src/add.spec.ts": 'import { add } from "./math";\nit("adds", () => expect(add(1, 2)).toBe(3));\n',
  "src/sub.spec.ts": 'import { sub } from "./math";\nit("subtracts", () => expect(sub(3, 2)).toBe(1));\n',
  "src/safety.spec.ts": 'import { add } from "./math";\nit("adds", () => expect(add(1, 2)).toBe(3));\n',
  "src/text.spec.ts": 'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nit("reads the source", () => expect(readFileSync(join(__dirname, "math.ts"), "utf8")).toContain("export"));\n',
  "src/shell.spec.ts": 'import { execFileSync } from "node:child_process";\nimport { join } from "node:path";\nit("runs a script", () => expect(execFileSync("sh", [join(__dirname, "../scripts/run.sh")], { encoding: "utf8" })).toBe("hi\\n"));\n',
  "src/list.spec.ts": 'import { readdirSync } from "node:fs";\nimport { join } from "node:path";\nit("lists", () => expect(readdirSync(join(__dirname, "../data")).length).toBeGreaterThan(0));\n',
  "src/alone.spec.ts": 'it("stands alone", () => expect(1).toBe(1));\n',
  // half of it skipped, a stack trace written while the notes are on, and a program that is given data as long as no name can be
  "src/odd.spec.ts": 'import { execFileSync } from "node:child_process";\nit("reads a stack", () => expect(new Error("x").stack).toContain("odd.spec"));\nit("hands data over", () => expect(execFileSync("echo", ["A/".repeat(3) + "b".repeat(3000)]).length).toBeGreaterThan(3000));\nit("hands a zero byte over", () => expect(execFileSync("cat", [], { input: "a/\\0b" }).length).toBe(4));\nit.skip("later", () => {});\n',
  "src/skipped.spec.ts": 'it.skip("needs something that is not here", () => {});\n',
  // needs the compiler to know a type of a file that is never loaded
  "src/kinds.ts": 'export type Kind = "a" | "b";\n',
  "src/item.ts": 'import { Kind } from "./kinds";\nconst field = (): PropertyDecorator => () => undefined;\nexport class Item { @field() kind?: Kind; }\n',
  "src/schema.spec.ts": 'const seen: unknown[] = [];\n(Reflect as any).metadata = (_: string, v: unknown) => (seen.push(v), () => undefined);\nrequire("./item");\nit("knows the type of a field", () => expect(seen).toEqual([String]));\n',
  "scripts/run.sh": '. "$(dirname "$0")/part.sh"\n',
  "scripts/part.sh": "echo hi\n",
  "data/one.json": "{}",
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "test-select-spec-")));
  put(FILES);
  mkdirSync(join(root, "node_modules"));
  for (const p of ["jest", "ts-jest", "typescript"]) symlinkSync(realpathSync(join(__dirname, "../node_modules", p)), join(root, "node_modules", p));
  execFileSync("git", ["init", "-q", root]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("shadow", () => {
  it("runs everything the first time and remembers it", () => {
    expect(planned()).toHaveLength(10);
    const { status, out } = cli("shadow");
    expect({ status, red: out.red, selected: out.selected, tests: out.tests, neverLeftOut: out.neverLeftOut }).toEqual({ status: 0, red: [], selected: 10, tests: 10, neverLeftOut: 1 });
    expect(planned()).toEqual(["skipped"]); // a green run that checked nothing is no pass
  }, 120_000);

  it("selects by function, by text, by script folder and by listing", () => {
    const math = FILES["src/math.ts"];
    // a module that was only loaded is not taken for one that was read: add.spec stays out when sub changes, text.spec does not
    expect(after({ "src/math.ts": math.replace("a - b", "a - b - 0") })).toEqual(["safety", "sub", "text"]);
    expect(after({ "src/math.ts": math.replace("a + b", "b + a") })).toEqual(["add", "safety", "text"]);
    expect(after({ "src/math.ts": math + "console.log(1);\n" })).toEqual(["add", "safety", "schema", "sub", "text"]);
    expect(after({ "scripts/part.sh": "echo ho\n" })).toEqual(["shell"]);
    expect(after({ "data/two.json": "{}" })).toEqual(["list"]);
    expect(after({ "src/alone.spec.ts": FILES["src/alone.spec.ts"] + "\n" })).toEqual(["alone"]);
    expect(after({ "package.json": '{ "name": "x" }' })).toHaveLength(9);
    expect(after({ "src/kinds.ts": "export type Kind = 1 | 2;\n" })).toEqual(["schema"]);
    expect(after({ "docs/readme.md": "x" })).toEqual([]);
    expect(planned()).toEqual(["skipped"]);
  }, 120_000);

  it("runs the tests it would leave out as well, and reports a red among them as missed", () => {
    // nothing in the project says that this test depends on the clock file outside of it
    const clock = join(tmpdir(), `test-select-clock-${process.pid}`);
    writeFileSync(clock, "1");
    try {
      put({ "src/clock.spec.ts": `import { readFileSync } from "node:fs";\nit("reads the clock", () => expect(readFileSync(${JSON.stringify(clock)}, "utf8")).toBe("1"));\n` });
      expect(cli("shadow").out).toMatchObject({ selected: 2, leftOut: 9, missed: [] });
      expect(cli("report").out.clean).toBe(1);
      writeFileSync(clock, "2");
      const { status, out } = cli("shadow");
      expect(status).toBe(1);
      expect(out).toMatchObject({ selected: 1, red: ["src/clock.spec.ts"], unstable: [] });
      expect(out.missed.map((m) => m.test)).toEqual(["src/clock.spec.ts"]);
      expect(cli("report").out.clean).toBe(0);
      expect(planned()).toEqual(["clock", "skipped"]); // red is never used again
    } finally {
      rmSync(clock);
      rmSync(join(root, "src/clock.spec.ts"));
    }
  }, 180_000);

  it("a damaged memory runs everything", () => {
    const f = join(root, "node_modules/.memory/s.json.gz");
    const was = readFileSync(f);
    writeFileSync(f, was.subarray(0, was.length / 2));
    expect(planned()).toHaveLength(10);
    writeFileSync(f, was);
  }, 60_000);
});
