/**
 * Loaded into a test process. Notes what the running test file loads, reads, probes and lists in the project, and the programs it starts.
 *
 * What a started program reads itself is not seen. The project files its command line, input and environment name count, each with the
 * whole folder around it and with what a script among them names in turn (see scripts.ts); a program that finds its files on its own
 * (git, a package manager) counts as using the whole project.
 */
// default imports: the notes go into the modules themselves, not into a copy of them
import cp from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import threads from "node:worker_threads";

/** m module, r read, e looked for, l listed, t read with everything below, v found by an import but not loaded, x missing import, c named to a program */
export type Kind = "m" | "r" | "e" | "l" | "t" | "v" | "x" | "c";

const raw = { existsSync: fs.existsSync, statSync: fs.statSync, realpathSync: fs.realpathSync };
const WHOLE = /^(?:git|npm|npx|pnpm|yarn|make|go|docker|turbo)$/;
/** The first words of a command line that are neither an option nor the value of one of `valued`. */
const verbs = (args: readonly string[], valued: RegExp): string[] => args.filter((a, i) => !a.startsWith("-") && !valued.test(args[i - 1] ?? ""));
const values = (args: readonly string[], option: RegExp): string[] => args.flatMap((a, i) => (option.test(a) && args[i + 1] !== undefined ? [args[i + 1]] : []));

/** The folder a program looks through on its own, without a file of it being named; null when it only touches what it is given. */
export function searched(program: string, args: readonly string[], cwd: string): string | null {
  if (program === "git") {
    const at = values(args, /^-C$/).reduce((d, a) => resolve(d, a), cwd);
    return /^(?:init|clone|version)$/.test(verbs(args, /^-[cC]$/)[0] ?? "version") ? null : at;
  }
  if (program === "docker") {
    const [verb, ...rest] = verbs(args, /^(?:-[fpHcl]|--(?:file|project-name|project-directory|env-file|profile|host|context|config|log-level|format|progress|ansi))$/);
    if (/^(?:build|buildx|builder|bake|image)$/.test(verb ?? "")) return verb === "image" && rest[0] !== "build" ? null : cwd;
    if (verb !== "compose") return null;
    // a compose file can lead to a folder to build from; the commands that only look at the file need no more than its own folder
    return rest[0] === "version" || (values(args, /^(?:-f|--file)$/).length && !/^(?:up|build|create|run|watch|publish)$/.test(rest[0] ?? "up")) ? null : cwd;
  }
  if (WHOLE.test(program)) return cwd;
  const dot = args.findIndex((a) => a === "." || a === "./");
  return dot < 0 ? null : values(args.slice(0, dot), /^(?:-C|--directory)$/).reduce((d, a) => resolve(d, a), cwd);
}
// add-ons that are known to open no file of the project; any other one could, without a trace
const QUIET = /bcrypt|argon2|query_engine|schema_engine|fsevents|swc|esbuild|resolver|cpufeatures|sshcrypto|bufferutil|validation|msgpackr|parcel/i;
/** The test tool's own reads (loading, printing a stack trace) say nothing about the test. Compiling happens while the notes are paused. */
const TOOL = /[\\/]node_modules[\\/](?:\.pnpm[\\/])?(?:jest-|@jest|ts-jest|babel-|@babel|source-map|graceful-fs)/;

export class Recorder {
  private current: Set<string> | null = null;
  private opaque: string | null = null;
  private held = 0;
  private busy = false;
  private readonly tmp: string;

  constructor(private readonly root: string) {
    this.tmp = raw.realpathSync(tmpdir());
  }

  start(): void {
    this.current = new Set();
    this.opaque = null;
  }
  /** `opaque` says why the list cannot be complete; a test with one is never left out. */
  finish(): { use: string[]; opaque: string | null } {
    const use = [...(this.current ?? [])];
    this.current = null;
    return { use, opaque: this.opaque };
  }
  /** Nothing that happens in `fn` counts. */
  paused<T>(fn: () => T): T {
    this.held++;
    try {
      return fn();
    } finally {
      this.held--;
    }
  }

  private inside(p: string): boolean {
    return p === this.root || p.startsWith(this.root + "/");
  }
  private toPath(p: unknown): string | null {
    if (Buffer.isBuffer(p)) p = p.toString();
    if (p instanceof URL) p = p.protocol === "file:" ? fileURLToPath(p) : null;
    return typeof p === "string" && p ? resolve(p) : null;
  }
  note(kind: Kind, p: unknown): void {
    if (!this.current || this.held) return;
    let abs = this.toPath(p);
    if (abs && !this.inside(abs) && kind !== "e" && kind !== "v" && kind !== "x" && abs.startsWith(this.tmp + "/")) abs = this.real(abs); // a project folder linked into a temporary one
    if (abs && this.inside(abs)) this.current.add(kind + relative(this.root, abs));
    else if (abs && kind === "m" && this.foreign(abs)) this.opaque ??= `the module ${basename(abs)} lies outside the project`;
  }
  /** Neither of the project, nor installed, nor made by the test itself in a temporary folder. */
  private foreign(p: string): boolean {
    return !/[\\/]node_modules[\\/]/.test(p) && !p.startsWith(this.tmp + "/") && !p.startsWith(resolve(tmpdir()) + "/");
  }
  private real(p: string): string | null {
    try {
      return raw.realpathSync(p);
    } catch {
      return null;
    }
  }
  /** Compiled code opens files without node:fs. */
  addOn(file: string): void {
    if (this.current && !QUIET.test(file.slice(file.lastIndexOf("node_modules/") + 1))) this.opaque ??= `the add-on ${basename(file)} opens files unseen`;
  }
  /** Asks for the bare places of the calls: Jest would look every line up in a source map first, for every file a test touches. */
  private byTool(): boolean {
    const { prepareStackTrace, stackTraceLimit } = Error;
    let calls: NodeJS.CallSite[] | string;
    try {
      Error.stackTraceLimit = 12;
      Error.prepareStackTrace = (_, sites) => sites;
      calls = new Error().stack as unknown as NodeJS.CallSite[];
    } finally {
      Error.prepareStackTrace = prepareStackTrace;
      Error.stackTraceLimit = stackTraceLimit;
    }
    // a text means that a stack trace is being written right now, and this read belongs to it
    if (!Array.isArray(calls)) return true;
    const caller = calls.map((c) => c.getFileName() ?? "").find((f) => f && f !== __filename && !/^node:|[\\/]graceful-fs[\\/]/.test(f));
    return !!caller && TOOL.test(caller);
  }

  /** Every project path that a text names: a command line, a script, a variable. One where nothing lies yet matters as soon as something does. */
  private named(text: string, cwd: string): { path: string; there: boolean }[] {
    const out: { path: string; there: boolean }[] = [];
    for (const word of new Set(text.split(/[\s"'`;|&<>()=,:]+/))) {
      if (!word || word.length > 1024 || word === "." || word === ".." || word === "/") continue;
      const abs = isAbsolute(word) ? normalize(word) : this.inside(cwd) ? resolve(cwd, word) : null;
      // `./` in a script means the folder it has gone to, which is hardly ever the one it was started in
      if (!abs || abs === this.root || abs === cwd || !this.inside(abs)) continue;
      let st: fs.Stats | undefined;
      try {
        st = raw.statSync(abs, { throwIfNoEntry: false });
      } catch {
        continue; // too long or with a zero byte in it: data, not a name
      }
      if (st ? /[./]/.test(word) || st.isFile() : /^[\w@.+~/-]+$/.test(word) && /\/|\w\.\w+$/.test(word)) out.push({ path: abs, there: !!st });
    }
    return out;
  }
  private noteCommand(args: readonly unknown[]): void {
    if (!this.current || this.held || this.byTool()) return;
    const opt = (args.find((a, i) => i > 0 && !!a && typeof a === "object" && !Array.isArray(a)) ?? {}) as cp.SpawnSyncOptions;
    const cwd = this.toPath(opt.cwd) ?? process.cwd();
    const list = Array.isArray(args[1]) ? args[1].map(String) : [];
    const texts = [String(args[0]), ...list];
    if (typeof opt.input === "string" || Buffer.isBuffer(opt.input)) texts.push(opt.input.toString());
    for (const v of Object.values(opt.env ?? {})) if (v?.includes(this.root)) texts.push(v);
    const [first, ...more] = Array.isArray(args[1]) ? [String(args[0])] : String(args[0]).trim().split(/\s+/);
    const program = basename(first);
    const folder = searched(program, [...more, ...list], cwd);
    if (folder && this.inside(folder)) this.current.add("t" + relative(this.root, WHOLE.test(program) ? this.root : folder));
    if (opt.cwd && this.inside(cwd) && cwd !== this.root) this.current.add("t" + relative(this.root, cwd));
    for (const t of texts) for (const { path, there } of this.named(t, cwd)) if (!path.includes("/node_modules/")) this.current.add((there ? "c" : "e") + relative(this.root, path));
  }

  private wrap(target: object, name: string, before: (a: readonly unknown[]) => void): void {
    const o = target as Record<string, unknown>;
    const fn = o[name];
    if (typeof fn !== "function") return;
    const self = this;
    const around = (f: Function): Function =>
      function (this: unknown, ...a: unknown[]): unknown {
        if (self.current && !self.held && !self.busy) {
          self.busy = true;
          try {
            before(a);
          } catch (e) {
            self.opaque ??= `the recorder failed: ${(e as Error).message}`;
          } finally {
            self.busy = false;
          }
        }
        return f.apply(this, a);
      };
    const w = around(fn);
    for (const k of Reflect.ownKeys(fn)) {
      const own = Object.getOwnPropertyDescriptor(w, k);
      if (!own || own.configurable) Object.defineProperty(w, k, k === promisify.custom ? { value: around((fn as unknown as Record<symbol, Function>)[k as symbol]), configurable: true } : Object.getOwnPropertyDescriptor(fn, k)!);
    }
    o[name] = w;
  }

  /** Puts the notes into node:fs, node:child_process and what else can open a file. */
  install(): void {
    const read = (kind: Kind) => (a: readonly unknown[]): void => {
      if (!this.byTool()) this.note(kind, a[0]);
    };
    const all = (names: string[], before: (a: readonly unknown[]) => void): void => {
      for (const n of names) for (const [o, k] of [[fs, n], [fs, n + "Sync"], [fs.promises, n]] as const) this.wrap(o, k, before);
    };
    all(["readFile", "copyFile", "link"], read("r"));
    all(["cp"], (a) => read((a[2] as { recursive?: boolean } | undefined)?.recursive ? "t" : "r")(a));
    all(["readdir", "opendir"], (a) => read((a[1] as { recursive?: boolean } | undefined)?.recursive ? "t" : "l")(a));
    all(["glob"], (a) => this.note("t", (a[1] as { cwd?: string } | undefined)?.cwd ?? process.cwd()));
    all(["stat", "lstat", "access", "realpath", "readlink", "exists"], read("e"));
    for (const k of ["realpath", "realpathSync"] as const) this.wrap(fs[k], "native", read("e"));
    const writes = (f: unknown): boolean => (typeof f === "string" ? /[wa]/.test(f) : typeof f === "number" && (f & 3) !== 0);
    all(["open"], (a) => {
      if (!writes(a[1])) read("r")(a);
    });
    for (const n of ["createReadStream", "openAsBlob", "watch", "watchFile"]) this.wrap(fs, n, read("r"));
    this.wrap(process, "loadEnvFile", (a) => this.note("r", a[0] ?? ".env"));
    for (const n of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) this.wrap(cp, n, (a) => this.noteCommand(a));
    this.wrap(process, "dlopen", (a) => this.addOn(String(a[1])));
    const note = (file: unknown, options?: { eval?: boolean }): void => {
      if (!this.current || this.held) return;
      if (options?.eval) this.opaque ??= "a thread was started from a text";
      else this.note("c", file);
    };
    const Thread = threads.Worker;
    (threads as { Worker: unknown }).Worker = class extends Thread {
      constructor(file: string | URL, options?: threads.WorkerOptions) {
        note(file, options);
        super(file, options);
      }
    };
  }
}

/** The folder a named file lies in: a started script can read its neighbours without telling anybody. */
export const around = (path: string): string => {
  const d = dirname(path);
  return d === "." ? "" : d;
};
