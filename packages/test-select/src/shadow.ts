import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, Suite } from "./config";
import { cleanEnv, configFiles, hasFunctions, runJest, Sources, type Result } from "./jest";
import { doubt, plan, sharedInputs, type Decision } from "./plan";
import { Store } from "./store";
import { Tree } from "./tree";

/** One full run, with what the selection would have made of it. */
export interface ShadowReport {
  at: string;
  suite: string;
  commit: string | null;
  tests: number;
  /** Test files the selection would have run. */
  selected: number;
  leftOut: number;
  /** Part of the full run's processor time the selected tests and the type check take; of the elapsed time where the system tells no processor time. */
  share: number;
  measure: "cpu" | "time";
  types: { ok: boolean; ms: number } | null;
  red: string[];
  /** Red, confirmed by a second run, and left out by the selection. */
  missed: { test: string; why: string; failures: string[] }[];
  /** Red once and green when run again. */
  unstable: string[];
  /** Tests that always run: their files are not all known, or every test in them was skipped. */
  neverLeftOut: number;
}

const git = (root: string, ...a: string[]): string | null => {
  try {
    return execFileSync("git", ["-C", root, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

export const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split("\n")[0] || "an error without a message";

export interface Prepared {
  tree: Tree;
  sources: Sources;
  store: Store;
  shared: Record<string, string | null>;
  decisions: Decision[];
}
/** Decides for every test of a suite. Whatever keeps it from deciding is a reason to run them all, not an error. */
export function prepare(root: string, config: Config, suite: Suite, memory: string, tree = Tree.read(root)): Prepared {
  const sources = new Sources(tree);
  const store = Store.open(memory, suite.id);
  let shared: Prepared["shared"] = {};
  let why = doubt(suite, tree);
  try {
    shared = sharedInputs({ suite, tree, salt: store.salt, extra: configFiles(root, suite, tree) });
  } catch (e) {
    why ??= firstLine(e);
  }
  const all = (reason: string): Decision[] => plan({ config, suite, tree, sources, store, shared, doubt: reason });
  try {
    return { tree, sources, store, shared, decisions: why === null ? plan({ config, suite, tree, sources, store, shared }) : all(why) };
  } catch (e) {
    return { tree, sources, store, shared, decisions: all(`the comparison failed: ${firstLine(e)}`) };
  }
}

/** Processor time of the tests, or their elapsed time when not every one of them has it. */
export function costs(results: ReadonlyMap<string, Pick<Result, "cpu" | "ms">>): { measure: "cpu" | "time"; of: (tests: Iterable<string>) => number } {
  const cpu = [...results.values()].every((r) => r.cpu !== null);
  return { measure: cpu ? "cpu" : "time", of: (tests) => [...tests].reduce((a, t) => a + ((cpu ? results.get(t)?.cpu : results.get(t)?.ms) ?? 0), 0) };
}

export const historyFile = (memory: string, suite: string): string => join(memory, `${suite}.shadow.jsonl`);

/** Runs every test, whatever the selection says, and holds the result against it. */
export async function shadow({ root, config, suite, memory, workers, log = () => {} }: { root: string; config: Config; suite: Suite; memory: string; workers?: number; log?: (line: string) => void }): Promise<ShadowReport> {
  const at = new Date().toISOString();
  const { tree, sources, store, shared, decisions } = prepare(root, config, suite, memory);
  const run = new Set(decisions.filter((d) => d.run).map((d) => d.test));
  log(`${suite.id}: ${decisions.length} test files, the selection would run ${run.size}; running all of them`);

  let types: ShadowReport["types"] = null;
  if (suite.types) {
    const t = Date.now();
    const cpu0 = childCpu();
    const r = spawnSync("sh", ["-c", suite.types.run], { cwd: join(root, suite.types.dir), env: cleanEnv(suite), stdio: ["ignore", "inherit", "inherit"] });
    const cpu1 = childCpu();
    types = { ok: r.status === 0, ms: cpu0 !== null && cpu1 !== null ? cpu1 - cpu0 : Date.now() - t };
  }
  const started = Date.now();
  const results = await runJest({ root, config, suite, tree, sources, tests: decisions.map((d) => d.test), workers });
  log(`${suite.id}: all tests ran in ${Math.round((Date.now() - started) / 1000)} s`);
  const red = [...results].filter(([, r]) => r.status === "failed").map(([t]) => t);
  const unstable: string[] = [];
  if (red.length) {
    log(`${suite.id}: ${red.length} red, running them again`);
    for (const [t, r] of await runJest({ root, config, suite, tree, sources, tests: red, workers: red.length > 20 ? workers : 1 })) if (r.status === "passed") unstable.push(t);
  }

  const { measure, of } = costs(results);
  const check = types?.ms ?? 0;
  const full = of(results.keys()) + check;
  const report: ShadowReport = {
    at,
    suite: suite.id,
    commit: git(root, "rev-parse", "HEAD"),
    tests: decisions.length,
    selected: run.size,
    leftOut: decisions.length - run.size,
    share: full ? (of(run) + check) / full : 1,
    measure,
    types,
    red,
    missed: red.filter((t) => !run.has(t) && !unstable.includes(t)).map((test) => ({ test, why: decisions.find((d) => d.test === test)!.why, failures: results.get(test)!.failures.slice(0, 5) })),
    unstable,
    neverLeftOut: [...results.values()].filter((r) => r.opaque).length,
  };

  // files edited while the tests ran make the notes about them worthless
  const later = Tree.read(root);
  const commit = report.commit;
  const before = new Map(store.tests);
  store.tests.clear();
  for (const [test, r] of results) {
    const moved = r.inputs.find((k) => tree.value(k) !== later.value(k));
    for (const path of r.ran.keys()) {
      const s = sources.summary(path);
      if (s && hasFunctions(path, suite)) store.sources.set(Store.sourceKey(path, tree.files.get(path)!), s);
    }
    store.tests.set(test, {
      shared,
      at,
      commit,
      status: r.status,
      unstable: unstable.includes(test) ? at : before.get(test)?.unstable,
      tests: r.tests,
      ms: r.ms,
      cpu: r.cpu,
      opaque: r.opaque ?? (moved ? `${moved.slice(2)} changed during the run` : null),
      inputs: r.inputs.map((k) => [k, tree.value(k)]),
      ran: r.ran,
    });
  }
  store.damaged = false;
  store.save();
  mkdirSync(memory, { recursive: true });
  appendFileSync(historyFile(memory, suite.id), JSON.stringify(report) + "\n");
  return report;
}

/** Processor time in ms of the programs this process started and that have ended. */
function childCpu(): number | null {
  try {
    const f = readFileSync("/proc/self/stat", "utf8").replace(/^.*\) /, "").split(" ");
    return (+f[13] + +f[14]) * 10;
  } catch {
    return null;
  }
}

export interface Streak {
  /** Full runs in a row, newest first, in which something was left out and nothing was missed. */
  clean: number;
  leftOut: number;
  runs: number;
  missed: number;
}
/** A run in which the selection left nothing out proves nothing about it, so it neither counts nor breaks the row. */
export function streakOf(history: readonly Pick<ShadowReport, "leftOut" | "missed">[]): Streak {
  const s: Streak = { clean: 0, leftOut: 0, runs: history.length, missed: history.reduce((a, r) => a + r.missed.length, 0) };
  for (const r of [...history].reverse()) {
    if (r.missed.length) break;
    if (!r.leftOut) continue;
    s.clean++;
    s.leftOut += r.leftOut;
  }
  return s;
}
export function readHistory(memory: string, suite: string): ShadowReport[] {
  const f = historyFile(memory, suite);
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ShadowReport) : [];
}
