import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { types } from "node:util";
import type { Config, Suite } from "./config";
import { compile, parse, Places, summarize, type Summary } from "./functions";
import { toInputs } from "./inputs";
import type { RawRecord } from "./jest-runtime";
import type { Tree } from "./tree";
import { matches } from "./util";

export interface Result {
  status: "passed" | "failed";
  tests: number;
  /** Names and first message of what failed. */
  failures: string[];
  ms: number;
  cpu: number | null;
  inputs: string[];
  /** Why this result cannot stand for a later one, even if every input stays the same; such a test is never left out. */
  opaque: string | null;
  /** Module -> functions this test ran. A module that is not here is only compared as a whole. */
  ran: Map<string, Set<string>>;
}

/** What every test process gets besides the variables the project names. */
const AMBIENT = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TZ"];
export function cleanEnv(suite: Suite, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries([...AMBIENT, ...suite.env].filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
}

/** Finds a package the way Jest itself would, also where the package manager does not link it into the project. */
function fromJest(dir: string, name: string): string {
  for (const chain of [["jest", "@jest/core", "jest-runner", name], ["jest", "jest-cli", "@jest/core", "jest-runner", name]]) {
    try {
      return chain.reduce((at, c) => createRequire(at).resolve(c), join(dir, "package.json"));
    } catch {
      /* the next way */
    }
  }
  throw new Error(`${name} was not found from ${dir}`);
}

/** A source file can be compared function by function; a test file, a script or a declaration is compared as a whole. */
export const hasFunctions = (path: string, suite: Suite): boolean => /\.tsx?$/.test(path) && !/\.d\.ts$/.test(path) && !matches(path, suite.tests);

/** Keeps the present version of every source file, taken apart once. */
export class Sources {
  private readonly memo = new Map<string, ReturnType<typeof parse> | null>();
  private readonly summaries = new Map<string, Summary | null>();
  constructor(private readonly tree: Tree) {}
  get(path: string): ReturnType<typeof parse> | null {
    let p = this.memo.get(path);
    if (p === undefined) this.memo.set(path, (p = this.tree.has(path) ? parse(compile(this.tree.text(path), path)) : null));
    return p;
  }
  summary(path: string): Summary | null {
    let s = this.summaries.get(path);
    if (s === undefined) {
      const p = this.get(path);
      this.summaries.set(path, (s = p && summarize(p)));
    }
    return s;
  }
}

/** Jest calls a file "focused" when some of its tests were skipped, and "skipped" when all of them were. */
const GREEN = new Set(["passed", "focused", "skipped"]);
interface JestOutput {
  testResults: { name: string; status: string; startTime: number; endTime: number; message: string; assertionResults: { status: string; fullName: string; failureMessages?: string[] }[] }[];
}

/** With the project's own transform the compiled code can follow types of files that are never loaded: all sources of the packages a test loaded from count. */
export function typeInputs(inputs: readonly string[], tree: Tree): string[] {
  const packages = new Set<string>();
  for (const k of inputs) {
    if (!/^[mf]:.*\.[cm]?tsx?$/.test(k)) continue;
    let d = dirname(k.slice(2));
    while (d !== "." && !tree.has(`${d}/package.json`)) d = dirname(d);
    packages.add(d === "." ? "" : d);
  }
  const files = new Set([...packages].flatMap((p) => tree.under(p)));
  return [...files].filter((f) => /\.[cm]?tsx?$/.test(f) && !/[.-](?:spec|test)\.[cm]?tsx?$/.test(f)).sort().map((f) => `y:${f}`);
}

interface RunOptions {
  root: string;
  config: Config;
  suite: Suite;
  tree: Tree;
  sources: Sources;
  tests: string[];
  workers?: number;
}

/** Runs test files and returns for each its result and what it used. */
export async function runJest(o: RunOptions): Promise<Map<string, Result>> {
  const own = o.tests.filter((t) => matches(t, o.suite.ownTransform));
  const rest = o.tests.filter((t) => !own.includes(t));
  const out = new Map<string, Result>();
  // the project's own transform checks types again in every file; the one type check of the suite makes that needless
  for (const [tests, once] of [[rest, !!o.suite.types], [own, false]] as const) if (tests.length) for (const [t, r] of await batch({ ...o, tests }, once)) out.set(t, r);
  return out;
}

const jestBin = (dir: string): string => {
  try {
    return join(dirname(createRequire(join(dir, "package.json")).resolve("jest/package.json")), "bin", "jest.js");
  } catch {
    throw new Error("Jest is not installed here; install the packages of the project first");
  }
};

/** The project's own settings with what the caller changes in them. `rootDir` stays what it is without us: the folder of the settings file. */
function writeSettings(file: string, root: string, suite: Suite, change: string): void {
  const at = join(root, suite.dir, suite.config);
  writeFileSync(
    file,
    `const path = require("node:path");
module.exports = async () => {
  let c = require(${JSON.stringify(at)});
  ${basename(at) === "package.json" ? "c = c.jest || {};" : "c = c.default || c;"}
  if (typeof c === "function") c = await c();
  if (c.projects || c.runtime) throw new Error("projects and runtime are not supported");
  c = { ...c, rootDir: path.resolve(${JSON.stringify(dirname(at))}, c.rootDir || ".") };
  ${change}
  return c;
};
`,
  );
}

/** The test files Jest itself finds with the settings of a suite. */
export function listTests(root: string, suite: Suite): string[] {
  const dir = join(root, suite.dir);
  const work = mkdtempSync(join(tmpdir(), "test-select-"));
  try {
    const file = join(work, "jest.config.js");
    writeSettings(file, root, suite, "");
    const r = spawnSync(process.execPath, [jestBin(dir), "--config", file, "--listTests", "--json"], { cwd: dir, env: cleanEnv(suite), encoding: "utf8", maxBuffer: 1 << 28 });
    const line = (r.stdout ?? "").split("\n").reverse().find((l) => l.startsWith("["));
    if (r.status !== 0 || line === undefined) throw new Error(`Jest could not list its tests: ${lastLine(r.stderr || r.error?.message || "")}`);
    return (JSON.parse(line) as string[]).map((t) => relative(root, t)).filter((t) => !t.startsWith("..")).sort();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
/** The one line of an error output that says what is wrong. */
const lastLine = (text: string): string => {
  const l = text.split("\n").map((x) => x.trim()).filter(Boolean);
  return l.find((x) => /error/i.test(x)) ?? l[0] ?? "it said nothing";
};

async function batch({ root, config, suite, tree, sources, tests, workers }: RunOptions, typesOnce: boolean): Promise<Map<string, Result>> {
  const dir = join(root, suite.dir);
  const work = mkdtempSync(join(tmpdir(), "test-select-"));
  try {
    for (const d of ["records", "code"]) mkdirSync(join(work, d));
    const file = join(work, "jest.config.js");
    const once = 'c = { ...c, preset: undefined, transform: { "^.+\\\\.tsx?$": ["ts-jest", { isolatedModules: true, diagnostics: false }] } };';
    writeSettings(file, root, suite, `${typesOnce ? once : ""} c.runtime = ${JSON.stringify(join(__dirname, "jest-runtime.js"))};`);
    const bin = jestBin(dir);
    const json = join(work, "result.json");
    const started = Date.now();
    let log = "";
    const exit = await new Promise<number>((done) => {
      const c = spawn(process.execPath, [bin, "--config", file, "--json", "--outputFile", json, "--silent", "--forceExit", ...(workers ? [`--maxWorkers=${workers}`] : []), "--runTestsByPath", ...tests.map((t) => join(root, t))], {
        cwd: dir,
        env: { ...cleanEnv(suite), TEST_SELECT_ROOT: root, TEST_SELECT_OUT: work, TEST_SELECT_JEST_RUNTIME: fromJest(dir, "jest-runtime") },
        stdio: ["ignore", "ignore", "pipe"],
      });
      c.stderr.on("data", (d: Buffer) => (log = (log + d.toString()).slice(-20_000)));
      c.on("error", (e) => {
        log += e.message;
        done(127);
      });
      c.on("close", (code) => done(code ?? 1));
    });
    if (!existsSync(json)) throw new Error(`Jest ended with ${exit} and no result:\n${log}`);
    const report = JSON.parse(readFileSync(json, "utf8")) as JestOutput;
    const records = readdirSync(join(work, "records")).map((f) => JSON.parse(readFileSync(join(work, "records", f), "utf8")) as RawRecord);
    const places = new Map<string, Places>();
    const placesIn = (code: string): Places => {
      let p = places.get(code);
      if (!p) places.set(code, (p = new Places(parse(readFileSync(join(work, "code", `${code}.js`), "utf8")).units)));
      return p;
    };
    const links = new Map<string, string | null>();
    const out = new Map<string, Result>();
    for (const t of tests) {
      const r = report.testResults.find((x) => relative(root, x.name) === t);
      const mine = records.filter((x) => x.test === t);
      const { inputs, opaque } = toInputs(new Set(mine.flatMap((x) => x.use)), tree, config, root, started, links);
      const ran: Result["ran"] = new Map();
      for (const m of new Set(mine.flatMap((x) => Object.keys(x.modules)))) {
        const now = hasFunctions(m, suite) ? sources.summary(m) : null;
        if (!now) continue;
        const keys = new Set<string>();
        for (const x of mine) for (const v of x.modules[m] ?? []) for (const [start, end] of v.ran) keys.add(placesIn(v.code).key(start, end) ?? "");
        keys.delete("");
        // the two compilers disagree about a function: the file is compared as a whole
        if ([...keys].every((k) => now.units[k] !== undefined)) ran.set(m, keys);
      }
      if (!typesOnce) inputs.push(...typeInputs(inputs, tree));
      const cpus = mine.map((x) => x.cpu);
      const green = r !== undefined && GREEN.has(r.status);
      out.set(t, {
        status: green ? "passed" : "failed",
        tests: r?.assertionResults.length ?? 0,
        failures: !r ? ["no result"] : green ? [] : r.assertionResults.filter((a) => a.status === "failed").map((a) => `${a.fullName}: ${(a.failureMessages?.[0] ?? "").split("\n")[0]}`).concat(r.assertionResults.some((a) => a.status === "failed") ? [] : [r.message.slice(0, 500)]),
        ms: r ? Math.max(0, r.endTime - r.startTime) : 0,
        cpu: cpus.length && !cpus.includes(null) ? cpus.reduce<number>((a, b) => a + b!, 0) : null,
        inputs,
        opaque: !mine.length ? "no record" : (mine.find((x) => x.opaque)?.opaque ?? opaque ?? (r?.assertionResults.length && r.assertionResults.every((a) => a.status !== "passed" && a.status !== "failed") ? "every test was skipped" : null)),
        ran,
      });
    }
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Project files the Jest config names besides the tests: they run outside every test, so a change to one concerns all of them. */
export function configFiles(root: string, suite: Suite, tree: Tree): string[] {
  const at = join(root, suite.dir, suite.config);
  const own = relative(root, at);
  if (!/\.(?:c?js|json)$/.test(at)) throw new Error(`${own} cannot be read; .js, .cjs and .json can`);
  const load = createRequire(at);
  const read = load(at) as Record<string, unknown>;
  if (types.isModuleNamespaceObject(read)) throw new Error(`${own} is an ES module, so the files it builds on are not known`);
  const c = (basename(at) === "package.json" ? (read.jest ?? {}) : (read.default ?? read)) as Record<string, unknown>;
  if (typeof c === "function") throw new Error(`${own} works its settings out while it runs, so what they rest on is not known`);
  for (const k of ["projects", "runtime"]) if (c[k]) throw new Error(`${own} uses "${k}", which is not supported`);
  const dir = dirname(at);
  const base = join(dir, (c.rootDir as string | undefined) ?? ".");
  const first = (x: unknown): unknown => (Array.isArray(x) ? x[0] : x);
  const named = [c.testEnvironment, c.globalSetup, c.globalTeardown, c.resolver, c.runner, c.testRunner, c.testSequencer, c.snapshotResolver, c.preset, ...Object.values((c.transform as object | undefined) ?? {}).map(first), ...((c.reporters as unknown[] | undefined) ?? []).map(first)];
  const keys = [`f:${own}`];
  // the project files it is put together from
  const from = new Set<string>();
  const follow = (m: NodeJS.Module | undefined): void => {
    for (const c of m?.children ?? []) {
      if (from.has(c.filename) || relative(root, c.filename).startsWith("..") || /[\\/]node_modules[\\/]/.test(c.filename)) continue;
      from.add(c.filename);
      keys.push(`f:${relative(root, c.filename)}`);
      follow(c);
    }
  };
  follow(load.cache[load.resolve(at)]);
  for (const n of named) {
    if (typeof n !== "string" || !/^(?:[./]|<rootDir>)/.test(n)) continue;
    const at = n.replace("<rootDir>", base);
    const p = relative(root, isAbsolute(at) ? at : join(base, at));
    const d = dirname(p);
    // what it loads in turn is not followed: the folder it lies in counts
    if (!p.startsWith("..")) keys.push(tree.isDir(p) ? `s:${p}` : d === "." ? `f:${p}` : `s:${d}`);
  }
  return keys;
}
