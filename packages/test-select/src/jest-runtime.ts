/**
 * Loaded by Jest through its `runtime` option: for every test file it writes down what the file used and which functions ran.
 * A module that Jest loads is told apart from a file that a test reads here, at the source, not by looking at the list afterwards.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Recorder } from "./recorder";
import { sha } from "./util";

const ROOT = process.env.TEST_SELECT_ROOT!;
const OUT = process.env.TEST_SELECT_OUT!;

/** What one run of one test file leaves behind. */
export interface RawRecord {
  test: string;
  use: string[];
  opaque: string | null;
  /** Processor time in ms, of the test process and of the programs it started; null where the system does not say. */
  cpu: number | null;
  ms: number;
  /** For every version of a module: the hash of its compiled text and the places of the functions that ran. */
  modules: Record<string, { code: string; ran: [number, number][] }[]>;
}

type AnyFn = (...a: any[]) => any;
interface Resolver {
  _seen?: boolean;
  [k: string]: unknown;
}
interface Base {
  new (...args: any[]): {
    _testPath?: string;
    _resolver?: Resolver;
    transformFile(filename: string, options?: object): string;
    transformFileAsync(filename: string, options?: object): Promise<string>;
    readFile(filename: string): string;
    createScriptFromCode(code: string, filename: string): unknown;
    wrapCodeInModuleWrapper(code: string): string;
    teardown(): void;
  };
}
const loaded = require(process.env.TEST_SELECT_JEST_RUNTIME!) as { default?: Base } & Base;
const JestRuntime: Base = loaded.default ?? loaded;

const recorder = new Recorder(ROOT);
recorder.install();
const session = new Session();
session.connect();
const post = <T>(method: string, params?: object): T => {
  let result: T | undefined;
  session.post(method, params, (e, r) => {
    if (e) throw new Error(`${method}: ${e.message}`);
    result = r as T;
  });
  return result as T;
};
post("Profiler.enable");
post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
interface Coverage {
  result: { url: string; functions: { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[] }[];
}

const cpuNow = (): number | null => {
  try {
    const f = recorder.paused(() => readFileSync("/proc/self/stat", "utf8")).replace(/^.*\) /, "").split(" ");
    return (+f[11] + +f[12] + +f[13] + +f[14]) * 10;
  } catch {
    return null; // not Linux
  }
};
const inside = (f: unknown): f is string => typeof f === "string" && f.startsWith(ROOT + "/");
const isModules = (f: string): boolean => /[\\/]node_modules[\\/]/.test(f);

/** A module can matter without being loaded: a mocked one must still exist, a missing one may appear. */
function watch(r: Resolver | undefined): void {
  if (!r || r._seen) return;
  r._seen = true;
  const found = (p: unknown): void => {
    if (typeof p !== "string" || !isAbsolute(p)) return;
    if (p.endsWith(".node")) recorder.addOn(p);
    recorder.note("v", p);
  };
  const missing = (from: string, name: unknown): void => {
    if (typeof name === "string" && /^\.{0,2}\//.test(name)) recorder.note("x", resolve(dirname(from), name));
  };
  for (const n of ["resolveModule", "resolveModuleFromDirIfExists", "getMockModule", "getModulePath", "resolveStubModuleName", "getModule"]) {
    const fn = r[n] as AnyFn | undefined;
    if (typeof fn !== "function") continue;
    r[n] = function (this: unknown, from: string, name: unknown, ...rest: unknown[]): unknown {
      try {
        const p: unknown = recorder.paused(() => fn.call(this, from, name, ...rest));
        found(p);
        return p;
      } catch (e) {
        missing(from, name);
        throw e;
      }
    };
  }
  for (const n of ["resolveModuleAsync", "getMockModuleAsync"]) {
    const fn = r[n] as AnyFn | undefined;
    if (typeof fn !== "function") continue;
    r[n] = async function (this: unknown, from: string, name: unknown, ...rest: unknown[]): Promise<unknown> {
      try {
        const p: unknown = await fn.call(this, from, name, ...rest);
        found(p);
        return p;
      } catch (e) {
        missing(from, name);
        throw e;
      }
    };
  }
}

let written = 0;
class RecordingRuntime extends JestRuntime {
  private readonly test: string;
  /** Module file -> compiled texts, each with the place it starts at in the script Jest makes of it. */
  private readonly texts = new Map<string, { code: string; at: number }[]>();
  private readonly cpu0 = cpuNow();
  private readonly t0 = Date.now();
  private blind: string | null = null;

  constructor(...args: any[]) {
    super(...args);
    watch(this._resolver);
    // names answered for an earlier test file are not asked for again, and this one would not be known to use them
    const r = this._resolver as { _moduleIDCache?: Map<unknown, unknown> } | undefined;
    if (r?._moduleIDCache instanceof Map) r._moduleIDCache = new Map();
    this.test = this._testPath ?? args.find((a) => typeof a === "string" && isAbsolute(a));
    post("Profiler.takePreciseCoverage");
    recorder.start();
    // Jest reads a stored snapshot itself
    recorder.note("r", join(dirname(this.test), "__snapshots__", `${this.test.slice(dirname(this.test).length + 1)}.snap`));
  }

  transformFile(filename: string, options?: { isInternalModule?: boolean }): string {
    if (!options?.isInternalModule) recorder.note("m", filename);
    return recorder.paused(() => super.transformFile(filename, options));
  }
  async transformFileAsync(filename: string, options?: { isInternalModule?: boolean }): Promise<string> {
    if (!options?.isInternalModule) recorder.note("m", filename);
    if (inside(filename) && !isModules(filename)) this.blind = "ES modules are not told apart by function"; // compiled another way
    return super.transformFileAsync(filename, options);
  }
  readFile(filename: string): string {
    recorder.note("m", filename);
    return recorder.paused(() => super.readFile(filename));
  }
  createScriptFromCode(code: string, filename: string): unknown {
    if (inside(filename) && !isModules(filename)) {
      const l = this.texts.get(filename) ?? [];
      if (!l.some((t) => t.code === code)) l.push({ code, at: this.wrapCodeInModuleWrapper(code).indexOf(code) });
      this.texts.set(filename, l);
    }
    return super.createScriptFromCode(code, filename);
  }

  teardown(): void {
    const { use, opaque } = recorder.finish();
    const modules: RawRecord["modules"] = {};
    const { result } = post<Coverage>("Profiler.takePreciseCoverage");
    for (const s of result) {
      const file = s.url.startsWith("file://") ? decodeURIComponent(s.url.slice(7)) : s.url;
      const texts = this.texts.get(file);
      if (!texts) continue;
      // two versions of one file in one test (a mocked and a real import, say) cannot be told apart by place
      if (texts.length > 1 || texts[0].at < 0) continue;
      const { code, at } = texts[0];
      const id = sha(code);
      const to = join(OUT, "code", `${id}.js`);
      if (!existsSync(to)) writeFileSync(to, code);
      const ran = s.functions.filter((f) => f.ranges[0].count > 0 && f.ranges[0].startOffset >= at).map((f): [number, number] => [f.ranges[0].startOffset - at, f.ranges[0].endOffset - at]);
      (modules[relative(ROOT, file)] ??= []).push({ code: id, ran });
    }
    const cpu1 = cpuNow();
    const seen = use.includes(`m${relative(ROOT, this.test)}`); // a Jest whose loader we do not see would leave a short list that looks complete
    const record: RawRecord = {
      test: relative(ROOT, this.test),
      use,
      opaque: opaque ?? (seen ? null : "Jest did not say what it loaded"),
      cpu: cpu1 === null || this.cpu0 === null ? null : cpu1 - this.cpu0,
      ms: Date.now() - this.t0,
      modules: this.blind ? {} : modules,
    };
    writeFileSync(join(OUT, "records", `${sha(record.test)}-${process.pid}-${++written}.json`), JSON.stringify(record));
    super.teardown();
  }
}
export default RecordingRuntime;
