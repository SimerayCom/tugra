import { ordered, unset, type Obj } from "../export/blueprint";
import { APP_FIELDS, DATABASE_FIELDS, PROJECT_FIELDS, type Rule } from "../export/fields";
import { HIDDEN } from "../export/hide";

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every path a node of the file may have a setting at. */
const leavesOf = (rules: Record<string, Rule>, more: readonly string[]): ReadonlySet<string> =>
  new Set([...Object.values(rules).flatMap((r) => ("to" in r ? [r.to] : "by" in r ? [r.by] : [])), ...more, "secrets", "notIncluded"]);
export const PROJECT_LEAVES = leavesOf(PROJECT_FIELDS, []);
export const APP_LEAVES = leavesOf(APP_FIELDS, ["tasks", "domains.services", "volumeBackups.volumes", "externalSecrets", "databaseLinks"]);
export const DATABASE_LEAVES = leavesOf(DATABASE_FIELDS, []);

/** Where an empty list means something else than nothing. */
const EMPTY_IS_SET: ReadonlySet<string> = new Set(Object.values(APP_FIELDS as Record<string, Rule>).flatMap((r) => ("to" in r && "emptyIsSet" in r && r.emptyIsSet ? [r.to] : [])));

export interface Flat {
  /** What the node says, by path. `null`: it is there and empty, which takes the setting away. */
  values: Map<string, unknown>;
  /** Paths nobody knows here. */
  unknown: string[];
}

/** The settings of one node, by path. Only its own names count, whatever a file calls them. */
export function flatten(node: Obj, leaves: ReadonlySet<string>): Flat {
  const out: Flat = { values: new Map(), unknown: [] };
  const walk = (at: Obj, prefix: string) => {
    for (const [name, value] of Object.entries(at)) {
      const path = prefix + name;
      if (leaves.has(path)) out.values.set(path, unset(value) && !(EMPTY_IS_SET.has(path) && Array.isArray(value)) ? null : value);
      else if ([...leaves].some((l) => l.startsWith(`${path}.`)) && (isObj(value) || value === null)) {
        if (value !== null) walk(value, `${path}.`);
      } else out.unknown.push(path);
    }
  };
  walk(node, "");
  return out;
}

const scalar = (v: unknown): boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const text = (v: unknown): string => JSON.stringify(ordered(v ?? null));
/** Two settings that mean the same. YAML reads `18` as a number where the setting is the text "18". */
export const same = (a: unknown, b: unknown): boolean => text(a) === text(b) || (scalar(a) && scalar(b) && String(a) === String(b));

/** Is a secret still missing in it? The export writes this word where one was. */
export const hasHidden = (v: unknown): boolean => {
  if (typeof v === "string") return v.includes(HIDDEN);
  if (Array.isArray(v)) return v.some(hasHidden);
  return isObj(v) && Object.entries(v).some(([k, x]) => k.includes(HIDDEN) || hasHidden(x));
};

/** Lists whose entries have a name of their own. An entry the file does not name stays: these hold data, or say where data is. */
export const NAMED_LISTS: Record<string, (entry: Obj) => string> = {
  volumes: (e) => String(e.name),
  "run.volumes": (e) => String(e.name),
  "run.serverFolders": (e) => String(e.containerPath),
  "run.files": (e) => `${String(e.serviceName)}:${String(e.target)}`,
};

export interface Merged {
  value: unknown;
  /** The entries only this side has. */
  kept: string[];
}

/** The list as it is after the file: its entries over the stored ones, in the stored order, then the new ones. */
export function mergeNamed(path: string, given: unknown, stored: unknown, shown: unknown): Merged {
  const nameOf = NAMED_LISTS[path]!;
  const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
  const now = list(stored);
  if (given === null) return { value: stored, kept: now.map(nameOf) };
  // what is no list of entries is left as it is, for the check of the setting to refuse
  if (!Array.isArray(given) || !given.every(isObj)) return { value: given, kept: [] };
  const visible = new Map(list(shown).map((e) => [nameOf(e), e]));
  const wanted = new Map(given.map((e) => [nameOf(e), e]));
  if (wanted.size !== given.length) return { value: given, kept: [] };
  const names = new Set(now.map(nameOf));
  return {
    value: [
      ...now.map((e) => {
        const next = wanted.get(nameOf(e));
        return !next || same(next, visible.get(nameOf(e))) ? e : next;
      }),
      ...given.filter((e) => !names.has(nameOf(e))),
    ],
    kept: [...names].filter((n) => !wanted.has(n)),
  };
}
