import type { Config, Suite } from "./config";
import { compare, type Difference } from "./functions";
import { hasFunctions, type Sources } from "./jest";
import { Store, type TestRecord } from "./store";
import type { Tree } from "./tree";
import { matches, sha } from "./util";

export const RECORD_VERSION = "1";

/** Values every test of a suite depends on, whatever it loads. A difference in one of them runs the whole suite. */
export function sharedInputs({ suite, tree, salt, extra = [], env = process.env }: { suite: Suite; tree: Tree; salt: string; extra?: string[]; env?: NodeJS.ProcessEnv }): Record<string, string | null> {
  const out: Record<string, string | null> = { recorder: RECORD_VERSION, node: process.version, platform: `${process.platform}-${process.arch}`, transform: suite.types ? "types once" : "own" };
  for (const g of suite.everything) {
    const l = [...tree.files.keys()].filter((f) => matches(f, [g]));
    if (!l.length) throw new Error(`"${g}" in "everything" of suite "${suite.id}" matches no file`);
    for (const f of l) out[`file ${f}`] = tree.files.get(f)!;
  }
  for (const k of extra) out[`file ${k.slice(2)}`] = tree.value(k);
  // a value is never written down, only a salted hash that tells whether it is the same
  for (const n of suite.env) out[`env ${n}`] = env[n] === undefined ? null : sha(`${salt}\n${env[n]}`);
  return out;
}

export interface Decision {
  test: string;
  run: boolean;
  /** Why it runs, or what a pass that is used again rests on. */
  why: string;
}

export interface PlanInput {
  config: Pick<Config, "maxAgeDays">;
  suite: Suite;
  tree: Tree;
  sources: Sources;
  store: Pick<Store, "tests" | "sources" | "damaged">;
  shared: Record<string, string | null>;
  now?: number;
}

/** Decides for every test file whether a recorded pass still speaks for it. Doubt always means: run. */
export function plan({ config, suite, tree, sources, store, shared, now = Date.now() }: PlanInput): Decision[] {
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
      const ran = key.startsWith("m:") && !matches(test, suite.careful) ? r.ran.get(path) : undefined;
      const d = ran && differenceOf(path, was);
      if (!d) return key.startsWith("y:") ? `the types of ${path} changed` : `${path} changed`;
      if (d.load) return `${path} changed: ${d.load}`;
      const hit = [...d.functions].find((k) => ran!.has(k));
      if (hit) return `${path} changed in ${hit.slice(1)}`;
    }
    return null;
  };
  const fresh = (date: string): boolean => now - Date.parse(date) < config.maxAgeDays * 864e5;
  const decide = (test: string): [run: boolean, why: string] => {
    if (store.damaged) return [true, "the memory is damaged"];
    const r = store.tests.get(test);
    if (!r) return [true, "no record"];
    if (r.status !== "passed") return [true, `${r.status} last time`];
    if (r.unstable && fresh(r.unstable)) return [true, "it was unstable lately"];
    if (r.opaque) return [true, r.opaque];
    if (!fresh(r.at)) return [true, "the record is too old"];
    const other = [...new Set([...Object.keys(r.shared), ...Object.keys(shared)])].find((k) => (r.shared[k] ?? null) !== (shared[k] ?? null));
    if (other) return [true, `${other} changed`];
    const why = touches(test, r);
    return why ? [true, why] : [false, `passed at ${r.commit?.slice(0, 9) ?? r.at}`];
  };
  return [...tree.files.keys()]
    .filter((f) => matches(f, suite.tests))
    .sort()
    .map((test) => {
      const [run, why] = decide(test);
      return { test, run, why };
    });
}
