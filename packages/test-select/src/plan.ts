import { dirname, posix } from "node:path";
import * as ts from "typescript";
import { CONFIG_FILE, isCareful, type Config, type Suite } from "./config";
import { compare, type Difference } from "./functions";
import { hasFunctions, type Sources } from "./jest";
import { packages } from "./packages";
import { standing } from "./standing";
import { Store, type TestRecord } from "./store";
import type { Tree } from "./tree";
import { matches, sha } from "./util";
import { toolVersion } from "./version";

const LOCKS = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"];
const SETTINGS = /^(?:package\.json|tsconfig[^/]*\.json|pnpm-workspace\.yaml|\.npmrc|\.yarnrc(?:\.yml)?|\.pnp\.c?js|\.nvmrc|\.node-version|\.tool-versions|\.swcrc|\.babelrc[^/]*|babel\.config\.[^/]+)$/;
const foldersOf = (dir: string): string[] => (dir === "." ? [""] : [dir, ...foldersOf(dirname(dir))]);
const inFolder = (tree: Tree, dir: string): string[] => tree.names(dir).filter((f) => tree.has(f));

/** Files every test of a suite depends on in any project, whether its settings name them or not. */
export function basics(suite: Pick<Suite, "dir">, tree: Tree): string[] {
  const out = new Set<string>();
  const follow = (f: string, compiler = /(?:^|\/)tsconfig[^/]*\.json$/.test(f)): void => {
    if (out.has(f) || !tree.has(f)) return;
    out.add(f);
    if (!compiler) return;
    // the settings it builds on can lie in any other folder of the project, or in one of its packages; the lock file speaks for installed ones
    const base = (ts.parseConfigFileTextToJson(f, tree.text(f)).config as { extends?: string | string[] } | undefined)?.extends;
    for (const b of [base ?? []].flat()) {
      const [, name, rest] = /^((?:@[^/]+\/)?[^/]+)\/?(.*)$/.exec(b) ?? [];
      const own = name ? packages(tree).get(name) : undefined;
      const dir = /^\./.test(b) ? posix.join(posix.dirname(f), b) : own !== undefined ? posix.join(own, rest || "tsconfig.json") : null;
      if (dir !== null) for (const end of ["", ".json"]) follow(dir + end, true);
    }
  };
  for (const d of foldersOf(suite.dir)) for (const f of inFolder(tree, d)) if (SETTINGS.test(posix.basename(f)) || LOCKS.includes(posix.basename(f)) || f === CONFIG_FILE) follow(f);
  return [...out].sort();
}

/** Why nothing recorded can speak for any test of the suite; null when there is no such reason. No setting turns this off. */
export function doubt(suite: Pick<Suite, "dir">, tree: Tree): string | null {
  if (tree.unseen.length) return `${tree.unseen[0]} is a Git repository of its own, and changes in it are not seen`;
  if (!foldersOf(suite.dir).some((d) => LOCKS.some((l) => tree.has(d ? `${d}/${l}` : l)))) return "there is no lock file in Git, so a changed package would not be noticed";
  return null;
}

/** Values every test of a suite depends on, whatever it loads. A difference in one of them runs the whole suite. */
export function sharedInputs({ suite, tree, salt, extra = [], env = process.env }: { suite: Suite; tree: Tree; salt: string; extra?: string[]; env?: NodeJS.ProcessEnv }): Record<string, string | null> {
  const out: Record<string, string | null> = { recorder: toolVersion(), node: process.version, platform: `${process.platform}-${process.arch}`, transform: suite.types ? "types once" : "own" };
  for (const g of suite.everything) {
    const l = [...tree.files.keys()].filter((f) => matches(f, [g]));
    if (!l.length) throw new Error(`"${g}" in "everything" of suite "${suite.id}" matches no file`);
    for (const f of l) out[`file ${f}`] = tree.files.get(f)!;
  }
  for (const f of basics(suite, tree)) out[`file ${f}`] = tree.files.get(f)!;
  Object.assign(out, standing(tree, foldersOf(suite.dir), (f) => matches(f, suite.tests)));
  for (const k of extra) out[`file ${k.slice(2)}`] = tree.value(k);
  // a value is never written down, only a salted hash that tells whether it is the same
  for (const n of [...suite.env, "TZ", "LANG", "LC_ALL"]) if (env[n] !== undefined) out[`env ${n}`] = sha(`${salt}\n${env[n]}`);
  return out;
}

export interface Decision {
  test: string;
  run: boolean;
  /** Why it runs, or what a pass that is used again rests on. */
  why: string;
}

/** The name of a shared input as a person would say it. */
const said = (k: string): string => {
  const [kind, ...name] = k.split(" ");
  if (kind === "file") return `${name.join(" ")} changed, and every test depends on it`;
  if (kind === "env") return `the variable ${name.join(" ")} has another value`;
  if (kind === "database") return `${name.join(" ")} changed, and a test can depend on the database without opening it`;
  if (kind === "installed") return "other packages are installed now";
  return { node: "another version of Node.js", platform: "another kind of machine", recorder: "the records were made by another version of this tool", mocks: "a file in a __mocks__ folder was added or removed, and Jest uses those without being asked" }[kind] ?? "the tests are compiled another way";
};

export interface PlanInput {
  config: Pick<Config, "maxAgeDays">;
  suite: Suite;
  tree: Tree;
  sources: Sources;
  store: Pick<Store, "tests" | "sources" | "damaged">;
  shared: Record<string, string | null>;
  /** A reason to run every test, whatever is recorded. */
  doubt?: string | null;
  now?: number;
}

/** Decides for every test file whether a recorded pass still speaks for it. Doubt always means: run. */
export function plan({ config, suite, tree, sources, store, shared, doubt: why = null, now = Date.now() }: PlanInput): Decision[] {
  const differences = new Map<string, Difference | null>();
  /** How a module differs from its recorded version; null when that can only be said of the whole file. */
  const differenceOf = (path: string, was: string | null): Difference | null => {
    const key = Store.sourceKey(path, was ?? "");
    let d = differences.get(key);
    if (d === undefined) {
      const old = store.sources.get(key);
      const present = old && hasFunctions(path, suite) ? sources.get(path) : null;
      differences.set(key, (d = old && present ? compare(old, present) : null));
    }
    return d;
  };
  const touches = (test: string, r: TestRecord): string | null => {
    for (const [key, was] of r.inputs) {
      if (tree.value(key) === was) continue;
      const path = key.slice(2);
      // without the one type check, ts-jest turns a test red for a type error in a function the test never runs
      const ran = key.startsWith("m:") && suite.types && !isCareful(test, suite) ? r.ran.get(path) : undefined;
      const d = ran && differenceOf(path, was);
      if (!d) return key.startsWith("y:") ? `the types of ${path} changed` : key.startsWith("i:") ? `a file in ${path} that Git ignores changed` : `${path || "something in the project"} changed`;
      if (d.load) return `${path} changed: ${d.load}`;
      const hit = [...d.functions].find((k) => ran!.has(k));
      if (hit) return `${path} changed in ${hit.slice(1)}`;
    }
    return null;
  };
  // a date that cannot be read or lies ahead (a clock that was wrong) is doubt as well: a pass is then too old, a failure recent
  const age = (date: string): number => (now - Date.parse(date)) / 864e5;
  const fresh = (date: string): boolean => age(date) > -1 && age(date) < config.maxAgeDays;
  const longAgo = (date: string): boolean => age(date) >= config.maxAgeDays;
  const decide = (test: string): [run: boolean, why: string] => {
    if (why) return [true, why];
    if (store.damaged) return [true, "the memory of earlier runs is damaged"];
    const r = store.tests.get(test);
    if (!r) return [true, "it has no recorded run yet"];
    if (r.status !== "passed") return [true, "it failed last time"];
    if (r.unstable && !longAgo(r.unstable)) return [true, "it failed and passed on the same files lately"];
    if (r.opaque) return [true, r.opaque];
    if (!fresh(r.at)) return [true, `its last run is more than ${config.maxAgeDays} days old`];
    const other = [...new Set([...Object.keys(r.shared), ...Object.keys(shared)])].find((k) => (r.shared[k] ?? null) !== (shared[k] ?? null));
    if (other) return [true, said(other)];
    const touched = touches(test, r);
    return touched ? [true, touched] : [false, `passed at ${r.commit?.slice(0, 9) ?? r.at}`];
  };
  return [...tree.files.keys()]
    .filter((f) => matches(f, suite.tests))
    .sort()
    .map((test) => {
      const [run, reason] = decide(test);
      return { test, run, why: reason };
    });
}
