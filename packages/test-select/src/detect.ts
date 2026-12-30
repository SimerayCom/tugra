import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { CONFIG_FILE, loadConfig, type Config, type Suite } from "./config";
import { configFiles, listTests } from "./jest";
import { textOf } from "./packages";
import { firstLine } from "./shadow";
import type { Tree } from "./tree";
import { matches } from "./util";

/** Test files no suite answers for: they have to be run as always. */
export interface Others {
  dir: string;
  tests: number;
  example: string;
  why: string;
}
export interface Project {
  /** Whether the project describes its suites itself or they were found. */
  described: boolean;
  config: Config;
  others: Others[];
}

const SETTINGS = /(?:^|\/)(?:jest(?:[.-][\w-]+)*\.config\.(?:[cm]?[jt]s|json)|jest-e2e\.json)$/;
/** Settings by the name of a part others build on; only taken for one when others really name it. */
const PART = /(?:^|[.-])(?:base|preset|shared|common)(?=[.-])/i;
const TEST = /(?:[._-](?:spec|test)\.[cm]?[jt]sx?|_test\.(?:go|py|rb|dart|exs)|(?:^|\/)test_[^/]*\.py|(?:Test|Tests|Spec)\.(?:java|kt|swift|cs|php|scala))$/;
const CODE = /\.[cm]?[jt]sx?$/;

const parentOf = (p: string): string => (p.includes("/") ? posix.dirname(p) : ".");
const at = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);
/** The nearest folder at or above `dir` with a file of that name. */
function nearest(tree: Tree, dir: string, name: string): string | null {
  for (let d = dir; ; d = parentOf(d)) {
    if (tree.has(at(d, name))) return d;
    if (d === ".") return null;
  }
}
interface Manifest {
  jest?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}
const manifest = (tree: Tree, dir: string | null): Manifest => {
  try {
    return dir === null ? {} : ((JSON.parse(tree.text(at(dir, "package.json"))) as Manifest | null) ?? {});
  } catch {
    return {};
  }
};
const uses = (m: Manifest, name: string): boolean => !!(m.dependencies?.[name] ?? m.devDependencies?.[name]);

/** Every test process gets these whether or not a suite names them (see cleanEnv), and they tell two machines or users apart, not two results. */
const MACHINE = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"];
/**
 * What the shell, the terminal, the login and the container set for themselves: other values on every machine, often in every session. That a
 * file mentions such a name says nothing. One left out here is not passed on to the tests either, so its value cannot change a result unseen;
 * it counts as soon as code reads it by name. (No example here: a comment is searched like code, and this project selects its own tests.)
 */
const SESSION = new Set([
  "PWD", "OLDPWD", "SHLVL", "_", "HOSTNAME",
  "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "COLUMNS", "LINES",
  "SSH_AUTH_SOCK", "SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY",
]);
const SCRIPT = /(?:\.(?:[cm]?[jt]sx?|prisma|sh|bash|zsh|py|rb|go|ya?ml)|(?:^|\/)(?:Dockerfile|Makefile)[^/]*|(?:^|\/)\.env[^/]*)$/;
/**
 * Variables the project's code asks for by name, and those of `env` whose name it mentions in any way: read through a function, from a list,
 * or put together from a beginning or an ending. The tests are given these and no others, so none can matter without being compared.
 * MACHINE and SESSION are the exceptions; naming one of them in the `env` of a suite makes it count like any other.
 */
export function variables(tree: Tree, env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  const open = new Set(Object.keys(env).filter((n) => /^[A-Za-z_]\w+$/.test(n) && env[n] !== undefined && !SESSION.has(n)));
  for (const f of tree.files.keys()) {
    if (!SCRIPT.test(f) || f.startsWith(".github/")) continue; // what runs on a build server is told by the variables of that server
    const text = textOf(tree, f);
    for (const n of open) if (text.includes(n) && new RegExp(`(?<!\\w)${n}(?!\\w)`).test(text)) open.delete(n), out.add(n);
    if (!CODE.test(f) || !open.size || !text.includes("env")) continue;
    for (const [, start, end] of text.matchAll(/["'`]([A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*)(?:["'`]|\$\{)|(?:["'`]|\})((?:_[A-Z0-9]+)+)["'`]/g))
      for (const n of open) if (start ? n.startsWith(start) : n.endsWith(end)) open.delete(n), out.add(n);
  }
  for (const f of tree.files.keys()) {
    const text = CODE.test(f) || f.endsWith(".prisma") ? textOf(tree, f) : "";
    if (!text.includes("env")) continue;
    for (const m of text.matchAll(/process\.env(?:\?\.|\.)([A-Za-z_]\w*)|process\.env\[\s*["'`]([^"'`$]+)["'`]\s*\]|\benv\(\s*["']([A-Za-z_]\w*)["']/g)) out.add(m[1] ?? m[2] ?? m[3]);
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*process\.env\b/g)) for (const n of m[1].split(",")) if (/^\s*[A-Za-z_]\w*/.test(n)) out.add(/[A-Za-z_]\w*/.exec(n)![0]);
  }
  for (const n of MACHINE) out.delete(n);
  return [...out].sort();
}

/** The Jest suites of a project that does not describe itself. What cannot be understood is said, not guessed at. */
function find(root: string, tree: Tree): { suites: Suite[]; problems: Map<string, string>; loose: Others[] } {
  const files = [...tree.files.keys()].sort();
  const places: { dir: string; config: string }[] = [];
  const settings = files.filter((f) => SETTINGS.test(f));
  const part = (f: string): boolean => PART.test(posix.basename(f)) && settings.some((o) => o !== f && tree.text(o).includes(posix.basename(f).replace(/\.[^.]+$/, "")));
  for (const f of settings.filter((f) => !part(f))) {
    const dir = nearest(tree, parentOf(f), "package.json") ?? parentOf(f);
    places.push({ dir, config: dir === "." ? f : f.slice(dir.length + 1) });
  }
  for (const f of files.filter((f) => posix.basename(f) === "package.json")) {
    const dir = parentOf(f);
    const m = manifest(tree, dir);
    if (m.jest || (uses(m, "jest") && !places.some((p) => p.dir === dir))) places.push({ dir, config: "package.json" });
  }
  const env = places.length ? variables(tree) : [];
  const suites: Suite[] = [];
  const problems = new Map<string, string>();
  const loose: Others[] = [];
  for (const { dir, config } of places) {
    const kind = posix.basename(config).replace(/\.[^.]+$/, "").replace(/\b(?:jest|config|package)\b/g, "");
    const name = `${dir === "." ? "root" : dir}-${kind}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-36).replace(/^-+/, "");
    let id = name;
    for (let n = 2; suites.some((s) => s.id === id); n++) id = `${name}-${n}`;
    const suite: Suite = { id, dir, config, tests: [], careful: [], everything: [], ownTransform: [], env };
    try {
      configFiles(root, suite, tree); // says why when the settings cannot be followed
      // a name is not a pattern: a sign with a meaning there stands for any one character
      const listed = listTests(root, suite);
      suite.tests = listed.filter((t) => tree.has(t)).map((t) => t.replace(/[*?{}]/g, "?"));
      const hidden = listed.filter((t) => !tree.has(t));
      if (hidden.length) loose.push({ dir, tests: hidden.length, example: hidden[0], why: "Git ignores them" });
      if (suite.tests.length) suites.push(suite);
    } catch (e) {
      problems.set(dir, firstLine(e));
    }
  }
  return { suites, problems, loose };
}

/** The one generated thing that lies among the installed packages, where the lock file would be taken to speak for it. */
function prismaClient(tree: Tree): Config["derived"] {
  const schemas = [...tree.files.keys()].filter((f) => f.endsWith(".prisma"));
  if (!schemas.length) return [];
  let source = schemas.length === 1 ? schemas[0] : posix.dirname(schemas[0]);
  while (source !== "." && !schemas.every((f) => f === source || f.startsWith(source + "/"))) source = posix.dirname(source);
  return [{ output: /\.prisma\/client(?:\/|$)/, source: source === "." ? "" : source }];
}

function othersOf(tree: Tree, suites: readonly Suite[], described: boolean, problems: ReadonlyMap<string, string>): Others[] {
  const out = new Map<string, Others>();
  for (const f of tree.files.keys()) {
    if (!TEST.test(f) || suites.some((s) => matches(f, s.tests))) continue;
    const pack = CODE.test(f) ? nearest(tree, parentOf(f), "package.json") : null;
    const dir = pack ?? (f.endsWith("_test.go") ? nearest(tree, parentOf(f), "go.mod") : null) ?? (f.includes("/") ? f.split("/")[0] : ".");
    const m = manifest(tree, pack);
    const why = problems.get(dir) ?? (uses(m, "vitest") ? "Vitest is not recorded yet" : f.endsWith("_test.go") ? "Go is not recorded yet" : described ? `not described in ${CONFIG_FILE}` : "only Jest is recorded");
    const key = `${dir}\n${why}`;
    const o = out.get(key);
    if (o) o.tests++;
    else out.set(key, { dir, tests: 1, example: f, why });
  }
  // settings that could not be read count even where no file name gives a test away
  for (const [dir, why] of problems) if (![...out.values()].some((o) => o.dir === dir)) out.set(dir, { dir, tests: 0, example: "", why });
  return [...out.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1));
}

/** What there is to select from: as test-select.json says, or, without that file, as the project shows by itself. */
export function describeProject(root: string, tree: Tree): Project {
  if (existsSync(join(root, CONFIG_FILE))) {
    const config = loadConfig(root);
    // a variable the description forgets would be kept from the recorded runs and nobody would notice it was set later
    const named = variables(tree);
    for (const s of config.suites) s.env = [...new Set([...s.env, ...named])].sort();
    return { described: true, config, others: othersOf(tree, config.suites, true, new Map()) };
  }
  const { suites, problems, loose } = find(root, tree);
  return { described: false, config: { suites, derived: prismaClient(tree), maxAgeDays: 14 }, others: [...othersOf(tree, suites, false, problems), ...loose] };
}
