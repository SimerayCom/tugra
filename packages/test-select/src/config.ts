import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { matches } from "./util";

export const CONFIG_FILE = "test-select.json";

export interface Suite {
  id: string;
  /** Folder of the package, relative to the project root. */
  dir: string;
  /** Jest config, relative to `dir`. */
  config: string;
  tests: string[];
  /** More tests about security, access and data loss than their names tell (see isCareful). */
  careful: string[];
  /** A change to one of these files runs the whole suite. Lock files, manifests and compiler settings count without being named. */
  everything: string[];
  /** The one type check that replaces the check ts-jest makes again for every test file. Without it no test is narrowed down to functions. */
  types?: { run: string; dir: string };
  /** Tests that need the compiler's type information, run with the project's own transform. */
  ownTransform: string[];
  /** Environment variables the tests are given; a new value of one of them runs everything. */
  env: string[];
}

export interface Config {
  suites: Suite[];
  /** Generated files and the sources they are made from. */
  derived: { output: RegExp; source: string }[];
  /** A recorded pass is not trusted for longer than this. */
  maxAgeDays: number;
}

/** The longest a recorded pass may be trusted. The project can ask for less, never for more. */
export const MAX_AGE_DAYS = 30;
const CAREFUL = /safety|tenant|isolation|permission|authz|auth|rbac|scope|secret|fence|security|escape|session|token|guard|access|policy|backup|restore|snapshot|volume|retention|purge|trash|cleanup|prune|freeze|rollback|migrat|data-seed|dump|pitr/i;
/** Tests about security, access and data loss are never narrowed below "a file it used has changed". The project can add to them, not take away. */
export const isCareful = (test: string, suite: Pick<Suite, "careful">): boolean => CAREFUL.test(test.slice(test.lastIndexOf("/") + 1)) || matches(test, suite.careful);

const SUITE_KEYS = ["id", "dir", "config", "tests", "careful", "everything", "types", "ownTransform", "env"];

/** Reads the project's description. An unknown key is an error: a typing mistake must never quietly narrow what runs. */
export function parseConfig(text: string): Config {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const bad = (why: string): never => {
    throw new Error(`${CONFIG_FILE}: ${why}`);
  };
  for (const k of Object.keys(raw)) if (!["suites", "derived", "maxAgeDays"].includes(k)) bad(`unknown key "${k}"`);
  const suites = raw.suites as Partial<Suite>[];
  if (!Array.isArray(suites) || !suites.length) bad("suites is missing");
  const ids = new Set<string>();
  const list = suites.map((s): Suite => {
    for (const k of Object.keys(s)) if (!SUITE_KEYS.includes(k)) bad(`unknown key "${k}" in suite "${s.id}"`);
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(s.id ?? "") || ids.has(s.id!)) bad(`suite id "${s.id}"`);
    ids.add(s.id!);
    if (!s.tests?.length) bad(`tests of suite "${s.id}"`);
    if (!s.everything?.length) bad(`everything of suite "${s.id}"`);
    return { id: s.id!, dir: posix.normalize(s.dir ?? "."), config: s.config ?? "jest.config.js", tests: s.tests!, careful: s.careful ?? [], everything: s.everything!, types: s.types, ownTransform: s.ownTransform ?? [], env: s.env ?? [] };
  });
  const derived = ((raw.derived as { output: string; source: string }[] | undefined) ?? []).map((d) => ({ output: new RegExp(d.output), source: d.source }));
  const maxAgeDays = (raw.maxAgeDays as number | undefined) ?? 14;
  if (!(maxAgeDays > 0 && maxAgeDays <= MAX_AGE_DAYS)) bad(`maxAgeDays must be above 0 and at most ${MAX_AGE_DAYS}`);
  return { suites: list, derived, maxAgeDays };
}
export const loadConfig = (root: string): Config => parseConfig(readFileSync(join(root, CONFIG_FILE), "utf8"));

/** The source of a generated file, or null for a file nothing is known about. */
export function sourceOf(config: Pick<Config, "derived">, path: string): string | null {
  for (const d of config.derived) {
    const m = d.output.exec(path);
    if (m) return d.source.replace(/\$(\d)/g, (_, n: string) => m[+n] ?? "");
  }
  return null;
}
