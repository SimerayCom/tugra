/** The split and the report as such, then the runner on a small Jest project of its own. Runs a copy of the one built file, as an image would hold it. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseShard, readArguments, report, SHARD_WORD, split, timesOf } from "./shard";

const word = (v: object): string => SHARD_WORD + JSON.stringify({ i: 0, n: 1, k: "key", d: 1000, w: {}, ...v });
const times = (w: Record<string, number>): Map<string, number> => new Map(Object.entries(w));

describe("split", () => {
  const files = Array.from({ length: 41 }, (_, i) => `src/${i % 3 ? "a" : "Ö"}/${i}.spec.ts`);
  const some = times(Object.fromEntries(files.filter((_, i) => i % 2).map((f, i) => [f, 1000 + 137 * i])));

  it.each([
    ["without earlier times", new Map<string, number>()],
    ["with some", some],
  ])("puts every file into exactly one part, %s", (_, w) => {
    for (const n of [1, 2, 5, 16, 60]) {
      const parts = split(files, { n, d: 1000, w });
      expect(parts).toHaveLength(n);
      expect(parts.flat().sort()).toEqual([...files].sort());
    }
  });
  it("is the same whatever order the files were found in", () => {
    const o = { n: 4, d: 1000, w: some };
    expect(split([...files].reverse(), o)).toEqual(split(files, o));
    expect(split([...files, files[0]], o)).toEqual(split(files, o));
  });
  it("takes the heaviest first, the least loaded part, and the lower number in a tie", () => {
    expect(split(["a", "b", "c", "d", "e"], { n: 2, d: 10, w: times({ e: 50, d: 30 }) })).toEqual([["c", "e"], ["a", "b", "d"]]);
    expect(split(["a", "b", "c"], { n: 2, d: 10, w: new Map() })).toEqual([["a", "c"], ["b"]]);
  });
  it("leaves one giant file alone, and parts empty when there are more of them than files", () => {
    expect(split(["a", "b", "z"], { n: 2, d: 1, w: times({ z: 900 }) })).toEqual([["z"], ["a", "b"]]);
    expect(split(["a"], { n: 3, d: 1, w: new Map() })).toEqual([["a"], [], []]);
  });
  it("sorts by code units, not by the language of the machine", () => {
    expect(split(["b", "a", "B", "ä"], { n: 1, d: 1, w: new Map() })).toEqual([["B", "a", "b", "ä"]]);
  });
});

describe("the shard word", () => {
  it("is found anywhere, and the command is what is left", () => {
    expect(readArguments(["--", "npx", "jest", word({ i: 1, n: 4 })])).toMatchObject({ command: ["npx", "jest"], shard: { i: 1, n: 4, k: "key", d: 1000 } });
    expect(readArguments([word({}), "--", "npx", "jest", "--ci"]).command).toEqual(["npx", "jest", "--ci"]);
    expect(readArguments(["--", "npx", "jest", "--", "x"])).toEqual({ command: ["npx", "jest", "--", "x"], shard: null });
  });
  it("is there once at most, and a command has to be there", () => {
    expect(() => readArguments(["jest", word({}), word({ i: 0 })])).toThrow(/2 times/);
    expect(() => readArguments(["--", word({})])).toThrow(/command is missing/);
  });
  it.each([["i", 4], ["i", -1], ["i", 0.5], ["n", 0], ["n", "4"], ["k", ""], ["k", "a b"], ["k", "a\nb"], ["d", -1], ["d", null], ["w", []], ["w", { a: "1" }], ["w", null]])("with a wrong %s (%j) is refused", (key, value) => {
    expect(() => parseShard(JSON.stringify({ i: 1, n: 4, k: "key", d: 1, w: {}, [key]: value }))).toThrow(SHARD_WORD);
  });
  it.each(["", "null", "4", "{"])("that holds %j is refused", (json) => expect(() => parseShard(json)).toThrow(SHARD_WORD));
});

describe("the report", () => {
  it("names the part, all files by one digest, and each file that ran", () => {
    const set = createHash("sha256").update("a.js\nb c.js").digest("hex");
    expect(report({ i: 2, n: 3, k: "key" }, ["b c.js", "a.js"], [{ path: "b c.js", ms: 12 }])).toBe(`TUGRA_SHARD v=1 k=key i=2 n=3 total=2 ran=1 set=${set}\nTUGRA_SHARD_FILE 12 b c.js\n`);
  });
  it("needs a result for exactly the files of the part", () => {
    const result = (...names: string[]): string => JSON.stringify({ testResults: names.map((name) => ({ name, startTime: 100, endTime: 107.6 })) });
    expect(timesOf(result("/p/b", "/p/a"), "/p", ["a", "b"])).toEqual([{ path: "a", ms: 8 }, { path: "b", ms: 8 }]);
    expect(timesOf(result("/p/a", "/p/a"), "/p", ["a"])).toEqual([{ path: "a", ms: 16 }]);
    expect(timesOf(result("/p/a"), "/p", ["a", "b"])).toBeNull();
    expect(timesOf(result("/p/a", "/p/b"), "/p", ["a"])).toBeNull();
    expect(timesOf(result("/p/c"), "/p", ["a"])).toBeNull();
  });
});

describe("the runner", () => {
  const jest = [process.execPath, require.resolve("jest/bin/jest")];
  let root: string;
  let runner: string;
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [runner, "--", ...args], { cwd: root, encoding: "utf8" });
    return { status: r.status, out: r.stdout, all: r.stdout + r.stderr };
  };
  /** The report as the hub reads it: from the last header to the end. */
  const reported = (out: string) => {
    const lines = out.trimEnd().split("\n");
    const at = lines.map((l) => l.startsWith("TUGRA_SHARD ")).lastIndexOf(true);
    if (at < 0) return null;
    const head = Object.fromEntries(lines[at].split(" ").slice(1).map((p) => p.split("=")));
    const files = lines.slice(at + 1).map((l) => /^TUGRA_SHARD_FILE (\d+) (.+)$/.exec(l)?.[2]);
    return { head, files };
  };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "test-shard-spec-")));
    runner = join(root, "tools/shard.js");
    mkdirSync(join(root, "tools"));
    mkdirSync(join(root, "src"));
    copyFileSync(resolve(__dirname, "../dist/shard.js"), runner);
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "jest.config.js"), 'module.exports = { testEnvironment: "node", testRegex: "\\\\.spec\\\\.js$", cacheDirectory: __dirname + "/cache" };');
    for (const f of ["one", "two", "three"]) writeFileSync(join(root, `src/${f}.spec.js`), `it("${f}", () => { process.stdout.write("ran-${f};"); });`);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("runs each file in one part only, and the reports together name them all", () => {
    const parts = [0, 1].map((i) => run(...jest, word({ i, n: 2, k: `key${i}` })));
    expect(parts.map((p) => p.status)).toEqual([0, 0]);
    const reports = parts.map((p) => reported(p.out)!);
    expect(reports.map((r) => r.files)).toEqual([["src/one.spec.js", "src/two.spec.js"], ["src/three.spec.js"]]);
    const set = createHash("sha256").update("src/one.spec.js\nsrc/three.spec.js\nsrc/two.spec.js").digest("hex");
    expect(reports.map((r) => r.head)).toEqual([0, 1].map((i) => ({ v: "1", k: `key${i}`, i: String(i), n: "2", total: "3", ran: String(2 - i), set })));
    expect(parts[1].out).toContain("ran-three;");
    expect(parts[1].out).not.toContain("ran-one;");
  }, 60_000);

  it("an empty part runs nothing and says so", () => {
    const r = run(...jest, word({ i: 3, n: 4 }));
    expect(r.status).toBe(0);
    expect(reported(r.out)).toMatchObject({ head: { total: "3", ran: "0" }, files: [] });
    expect(r.all).not.toContain("ran-");
  }, 60_000);

  it("ends as Jest ends, with a report also for a red part", () => {
    writeFileSync(join(root, "src/one.spec.js"), 'it("one", () => { throw new Error("red"); });');
    try {
      const r = run(...jest, word({}));
      expect(r.status).toBe(1);
      expect(reported(r.out)).toMatchObject({ head: { total: "3", ran: "3" } });
    } finally {
      writeFileSync(join(root, "src/one.spec.js"), 'it("one", () => { process.stdout.write("ran-one;"); });');
    }
  }, 60_000);

  it("reports nothing when not every file of the part has a result", () => {
    // stands in for Jest: it lists two files and gives a result for one
    const fake = `const a = process.argv; const [x, y] = ["x", "y"].map((f) => process.cwd() + "/" + f);
      if (a.includes("--listTests")) console.log(JSON.stringify([x, y]));
      else require("node:fs").writeFileSync(a.find((w) => w.startsWith("--outputFile=")).slice(13), JSON.stringify({ testResults: [{ name: x, startTime: 1, endTime: 2 }] }));`;
    writeFileSync(join(root, "tools/fake.js"), fake);
    const r = run(process.execPath, "tools/fake.js", word({}));
    expect(r.status).toBe(0);
    expect(reported(r.out)).toBeNull();
    expect(r.all).toContain("nothing is reported");
  });

  it("without the word the command runs as it stands", () => {
    const r = run(process.execPath, "-e", 'console.log("as it stands", process.argv.slice(1).join()); process.exitCode = 7', "a", "b");
    expect(r).toMatchObject({ status: 7, out: "as it stands a,b\n" });
  });

  it.each([
    ["a command that is not Jest", [process.execPath, "-e", "console.log('hello')"], /did not list its tests/],
    ["an option it needs for itself", [...jest, "--outputFile=x"], /--outputFile=x cannot be used/],
    ["a program that is not there", ["./no-such-program"], /did not list its tests/],
  ])("%s ends red and without a report", (_, command, message) => {
    const r = run(...command, word({}));
    expect(r.status).toBe(2);
    expect(r.all).toMatch(message);
    expect(reported(r.out)).toBeNull();
  }, 60_000);
});
