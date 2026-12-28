import { LinkDatabaseSchema } from "../../applications/dto";
import { CreateTaskSchema, UpdateTaskSchema } from "../../scheduled-tasks/dto";
import { VolumePolicySchema } from "../../volume-backups/dto";
import type { Obj } from "../export/blueprint";
import { DATABASE_LINK_FIELDS, TASK_FIELDS, VOLUME_POLICY_FIELDS, type Rule } from "../export/fields";
import { noteOf, PlanProblem, shownText, type Settled } from "./settle";
import { flatten, hasHidden, isObj, same } from "./values";

const leavesOf = (rules: Record<string, Rule>): ReadonlySet<string> => new Set(Object.values(rules).flatMap((r) => ("to" in r ? [r.to] : "by" in r ? [r.by] : [])));
const TASK_LEAVES = leavesOf(TASK_FIELDS);
const POLICY_LEAVES = leavesOf(VOLUME_POLICY_FIELDS);
const LINK_LEAVES = leavesOf(DATABASE_LINK_FIELDS);

/** The lists of one app as they are now. `taskIds` goes with `stored.tasks` by name. */
export interface AppLists {
  stored: Obj;
  shown: Obj;
  taskIds: ReadonlyMap<string, readonly string[]>;
}

const entries = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const at = (node: Obj, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), node);

interface Entry {
  name: string;
  /** What the entry has in this file: `null` takes a field away. */
  given: Map<string, unknown>;
  /** The fields that are another value than now. */
  changed: Map<string, unknown>;
  stored?: Obj;
  shown?: Obj;
}

/** Compares one list by the name of its entries; hands the ones that differ to `write`. */
function compareList(out: Settled, path: string, given: unknown, now: { stored: unknown; shown: unknown }, key: string, leaves: ReadonlySet<string>, write: (e: Entry, label: string) => void): void {
  if (given === undefined) return;
  const stored = entries(now.stored);
  const shown = entries(now.shown);
  if (given !== null && !Array.isArray(given)) {
    out.notes.push({ code: "invalid", path, message: "a list is expected" });
    return;
  }
  const list = (given ?? []) as unknown[];
  const nameOf = (e: unknown): string | null => (isObj(e) && (typeof e[key] === "string" || typeof e[key] === "number") && String(e[key]) ? String(e[key]) : null);
  const names = list.map(nameOf);
  list.forEach((e, i) => {
    const name = names[i];
    if (!name) return void out.notes.push({ code: "invalid", path, message: `every entry needs "${key}"` });
    const label = `${path}: ${name}`;
    const matches = stored.filter((s) => nameOf(s) === name);
    if (names.indexOf(name) !== i || matches.length > 1) return void out.notes.push({ code: "duplicate", path: label });
    const flat = flatten(e as Obj, leaves);
    out.notes.push(...flat.unknown.map((p) => ({ code: "unknown" as const, path: `${label}.${p}` })));
    const before = matches[0];
    const visible = shown.find((s) => nameOf(s) === name);
    const changed = new Map([...flat.values].filter(([p, v]) => p !== key && !same(v, before?.[p] ?? null) && !same(v, visible?.[p] ?? null)));
    if (before && !changed.size) return;
    if ([...changed.values()].some(hasHidden)) return void out.notes.push({ code: "hidden", path: label });
    try {
      write({ name, given: flat.values, changed, ...(before ? { stored: before } : {}), ...(visible ? { shown: visible } : {}) }, label);
    } catch (err) {
      out.notes.push(noteOf(err, label));
    }
  });
  out.kept.push(...stored.map(nameOf).filter((n): n is string => !!n && !names.includes(n)).map((n) => `${path}: ${n}`));
}

const fields = (values: Map<string, unknown>): Obj => Object.fromEntries(values);
/** Without the fields that are taken away or were never there. */
const present = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const defined = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const taskInput = (o: Obj): Obj => defined({ name: o.name, schedule: o.schedule, timezone: o.timezone, command: o.command, container: o.service, enabled: o.enabled, timeoutSec: o.timeoutSeconds });

/** The lists of an app that have rows of their own: scheduled tasks, links to databases and the backup plans of single volumes. */
export function settleLists(out: Settled, given: Obj, now: AppLists, environment: string, hide: readonly string[]): void {
  const show = (v: unknown) => shownText(v, hide);
  const lists = (path: string) => ({ stored: at(now.stored, path), shown: at(now.shown, path) });

  compareList(out, "tasks", at(given, "tasks"), lists("tasks"), "name", TASK_LEAVES, (e, label) => {
    if (e.stored) {
      const input = UpdateTaskSchema.parse(taskInput(fields(e.changed)));
      const id = now.taskIds.get(e.name)?.[0];
      if (!id) throw new PlanProblem("duplicate", label);
      out.work.push({ paths: [label], run: (s, u, appId) => s.tasks.update(u, appId, id, input) });
      out.changes.push(...[...e.changed].map(([field, v]) => ({ path: `${label}.${field}`, from: show(e.shown?.[field]), to: show(v) })));
      return;
    }
    const input = CreateTaskSchema.parse(taskInput(present({ ...fields(e.given), name: e.name })));
    out.work.push({ paths: [label], run: (s, u, appId) => s.tasks.create(u, appId, input) });
    out.changes.push({ path: label, from: null, to: show(present(fields(e.given))) });
  });

  compareList(out, "volumeBackups.volumes", at(given, "volumeBackups.volumes"), lists("volumeBackups.volumes"), "volume", POLICY_LEAVES, (e, label) => {
    // the whole plan is written, so what the file does not name goes along as it is
    const next = present({ ...e.stored, ...fields(e.given) });
    const input = VolumePolicySchema.parse(defined({ enabled: next.enabled, intervalHours: next.everyHours, cron: next.schedule, retention: next.keep, retentionDays: next.keepDays, maxSizeGb: next.maxSizeGb }));
    out.work.push({ paths: [label], run: (s, u, appId) => s.volumeBackups.putPolicy(u, appId, e.name, input) });
    if (!e.stored) out.changes.push({ path: label, from: null, to: show(next) });
    else out.changes.push(...[...e.changed].map(([field, v]) => ({ path: `${label}.${field}`, from: show(e.shown?.[field]), to: show(v) })));
  });

  compareList(out, "databaseLinks", at(given, "databaseLinks"), lists("databaseLinks"), "variable", LINK_LEAVES, (e, label) => {
    // another database behind the same variable means other data: that is decided on the page of the app
    if (e.stored) throw new PlanProblem("by_hand", label);
    const database = e.given.get("database");
    const home = isObj(database) ? database.environment : environment;
    const name = isObj(database) ? database.name : database;
    if ((isObj(database) && database.anotherProject) || typeof home !== "string" || (typeof name !== "string" && typeof name !== "number")) throw new PlanProblem("by_hand", label);
    const input = LinkDatabaseSchema.parse(defined({ databaseId: "-", envVar: e.name, dbIndex: e.given.get("index") ?? undefined }));
    out.work.push({
      paths: [label],
      run: async (s, u, appId, made) => {
        const databaseId = made.databaseId(home, String(name));
        if (!databaseId) throw new PlanProblem("name_not_found", label);
        // a database that is linked already stays behind the variable it has
        if ((await s.links.create(u, appId, { ...input, databaseId })).envVar !== e.name) throw new PlanProblem("by_hand", label);
      },
    });
    out.changes.push({ path: label, from: null, to: show(home === environment ? String(name) : `${home} / ${String(name)}`) });
  });
}
