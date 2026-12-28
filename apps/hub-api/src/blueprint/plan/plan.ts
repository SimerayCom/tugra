import { nodesOf, type ExportInput, type Nodes, type Obj } from "../export/blueprint";
import type { RefKind } from "../export/fields";
import { ENVIRONMENT_FIELDS } from "../export/fields";
import { APP_KIND, asUsed } from "./app-steps";
import { newApp, newDatabaseOf, type NewApp, type NewDatabase } from "./create";
import { DATABASE_KIND } from "./database-steps";
import { settleLists } from "./lists";
import type { BlueprintFile, FileResource } from "./read";
import { noteOf, PlanProblem, settle, shownText, type Change, type Kind, type PlanContext, type PlanNote, type Settled, type Work } from "./settle";
import { flatten, isObj, PROJECT_LEAVES, same, type Flat } from "./values";

/** What the team has under each name. */
export type TeamNames = Record<RefKind | "testProfile", ReadonlyArray<{ id: string; name: string }>>;

export const NEED_KINDS = ["variable", "buildArgument", "buildSecret", "user", "secret", "notIncluded"] as const;
/** Something the file only names: its value, or the whole thing, has to be entered by hand. */
export interface Need {
  kind: (typeof NEED_KINDS)[number];
  name: string;
}

export const ACTIONS = ["create", "change", "none", "blocked"] as const;
/** One resource of the file and what applying does with it. */
export interface PlanItem {
  kind: "project" | "environment" | "app" | "database";
  /** `app:<id>`; null while it does not exist. */
  ref: string | null;
  environment: string | null;
  name: string;
  /** `blocked`: it is new and cannot be made, the notes say why. */
  action: (typeof ACTIONS)[number];
  changes: Change[];
  notes: PlanNote[];
  /** Settings that are set here and that the file does not name. They stay. */
  kept: string[];
  needs: Need[];
}
export interface Planned extends PlanItem {
  id?: string;
  make?: { kind: "app"; input: NewApp } | { kind: "database"; input: NewDatabase; database: string };
  work: Work[];
}

/** Something that is only here. It stays, unless its `ref` is given back as one to delete. */
export interface OnlyHere {
  ref: string;
  kind: "app" | "database" | "task";
  environment: string;
  name: string;
  /** The app a task belongs to. */
  app: string | null;
}

export interface Plan {
  items: Planned[];
  onlyHere: OnlyHere[];
  /** The id of the app a task is deleted from, by the ref of the task. */
  taskApps: ReadonlyMap<string, string>;
  /** The databases there are now, by environment and name. */
  databaseIds: ReadonlyMap<string, string>;
}

export interface PlanOptions {
  /** The server for new resources whose own server is not known here. */
  serverId?: string;
  /** Images are not looked at on this instance. */
  imageScanOff?: boolean;
}

export const placeOf = (environment: string, name: string): string => JSON.stringify([environment, name]);
const MAX_NOTE_PATH = 200;

function contextOf(names: TeamNames, hide: readonly string[], options: PlanOptions): PlanContext {
  return {
    hide,
    imageScan: !options.imageScanOff,
    idOf: (kind, name) => {
      const found = names[kind].filter((x) => x.name === name);
      if (found.length !== 1) throw new PlanProblem(found.length ? "name_ambiguous" : "name_not_found");
      return found[0]!.id;
    },
  };
}

const namesIn = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? [x] : isObj(x) && typeof x.name === "string" ? [x.name] : [])) : []);
/** What is only named in the file and is not here yet. */
function needsOf(given: Flat, now: Flat | null): Need[] {
  const missing = (path: string, kind: Need["kind"], skip: readonly string[] = []): Need[] => {
    const has = new Set([...namesIn(now?.values.get(path)), ...skip]);
    return [...new Set(namesIn(given.values.get(path)))].filter((n) => !has.has(n)).map((name) => ({ kind, name }));
  };
  return [
    ...missing("variables", "variable"),
    ...missing("build.arguments", "buildArgument"),
    ...missing("build.secrets", "buildSecret"),
    ...missing("domains.passwordUsers", "user"),
    ...missing("secrets", "secret", ["password"]), // the password of a database is made with it
    ...(now ? [] : missing("notIncluded", "notIncluded")),
  ];
}

const done = (item: Omit<Planned, "action">, isNew: boolean): Planned => ({
  ...item,
  notes: item.notes.map((n) => ({ ...n, path: n.path.slice(0, MAX_NOTE_PATH) })),
  action: isNew ? (item.make || item.kind === "environment" ? "create" : "blocked") : item.work.length ? "change" : "none",
});

/** An existing resource: the settings the file changes. */
function existing(kind: "app" | "database", k: Kind, r: FileResource, environment: string, id: string, now: Nodes, ctx: PlanContext, taskIds: ReadonlyMap<string, string[]>): Planned {
  const given = flatten(r.node, k.leaves);
  const source = isObj(now.stored.source) ? String(now.stored.source.type) : "";
  const out = settle(given, now, k, ctx, { source, isNew: false });
  if (kind === "app") settleLists(out, r.node, { ...now, taskIds }, environment, ctx.hide);
  return done({ kind, ref: `${kind}:${id}`, id, environment, name: r.name, ...out, needs: needsOf(given, flatten(now.stored, k.leaves)) }, false);
}

/** A resource that is only in the file. */
function fresh(kind: "app" | "database", k: Kind, r: FileResource, environment: string, ctx: PlanContext, options: PlanOptions): Planned {
  const given = flatten(r.node, k.leaves);
  const item = { kind, ref: null, environment, name: r.name, kept: [], needs: needsOf(given, null) };
  const blocked = (note: PlanNote): Planned => done({ ...item, changes: [], notes: [note], work: [] }, true);

  let serverId = options.serverId;
  const server = given.values.get("server");
  if (server !== undefined && server !== null) {
    try {
      serverId = ctx.idOf("server", String(server));
    } catch (e) {
      if (!(e instanceof PlanProblem)) throw e;
      // a file from another installation: the caller says where its resources go
      if (!serverId) return blocked({ code: "server_unknown", path: "server" });
    }
  }
  if (!serverId) return blocked({ code: "server_unknown", path: "server" });

  let make: NonNullable<Planned["make"]>;
  let has: Obj;
  try {
    if (kind === "app") {
      const made = newApp(r.name, given, serverId, ctx);
      make = { kind, input: made.input };
      has = made.has;
    } else {
      const made = newDatabaseOf(r.name, given, serverId);
      make = { kind, input: made.input, database: made.database };
      has = made.has;
    }
  } catch (e) {
    return blocked(noteOf(e, kind === "app" ? "source" : "engine"));
  }
  const source = isObj(has.source) ? String(has.source.type) : "";
  const out: Settled = settle(given, { stored: has, shown: has }, k, ctx, { source, isNew: true });
  if (kind === "app") settleLists(out, r.node, { stored: has, shown: has, taskIds: new Map() }, environment, ctx.hide);
  // what it is made with goes first
  const written = new Set(out.changes.map((c) => c.path));
  const made = [...flatten(has, k.leaves).values].filter(([path, v]) => v !== null && given.values.has(path) && !written.has(path) && k.notWritten[path] !== "follows" && same(v, given.values.get(path)));
  const first: Change[] = [...(k.madeWith.has("server") && server ? [{ path: "server", from: null, to: shownText(server, ctx.hide) }] : []), ...made.map(([path, v]) => ({ path, from: null, to: shownText(v, ctx.hide) }))];
  return done({ ...item, changes: [...first, ...out.changes], notes: out.notes, work: out.work, make }, true);
}

/** Compares the file with the project. It writes nothing. */
export function planOf(file: BlueprintFile, input: ExportInput, names: TeamNames, options: PlanOptions = {}): Plan {
  const { hide, byId } = nodesOf(input);
  const ctx = contextOf(names, hide, options);
  const { project } = input;
  const items: Planned[] = [];
  const onlyHere: OnlyHere[] = [];
  const taskApps = new Map<string, string>();
  const databaseIds = new Map<string, string>();
  for (const env of project.environments) for (const d of env.databases) if (!d.temporary) databaseIds.set(placeOf(env.name, d.name), d.id);

  items.push(projectItem(file, input, byId.get(project.id)!, ctx));
  for (const env of project.environments) {
    if (file.environments.some((e) => e.name === env.name)) continue;
    for (const a of env.applications) if (!a.isPreview) onlyHere.push({ ref: `app:${a.id}`, kind: "app", environment: env.name, name: a.name, app: null });
    for (const d of env.databases) if (!d.temporary) onlyHere.push({ ref: `database:${d.id}`, kind: "database", environment: env.name, name: d.name, app: null });
  }

  for (const e of file.environments) {
    const here = project.environments.filter((x) => x.name === e.name);
    const env = here[0];
    const head = { kind: "environment" as const, environment: null, name: e.name, kept: [], changes: [], work: [] };
    // neither of two is taken: what the other one names would look as if it were only here
    if (file.environments.filter((x) => x.name === e.name).length > 1 || here.length > 1) {
      items.push({ ...done({ ...head, ref: null, notes: [{ code: "duplicate", path: "name" }], needs: [] }, false), action: "blocked" });
      continue;
    }
    const flat = flatten(Object.fromEntries(Object.entries(e.node).filter(([k]) => k !== "apps" && k !== "databases")), ENVIRONMENT_LEAVES);
    const isDefault = flat.values.get("default");
    const notes: PlanNote[] = [
      ...flat.unknown.map((path) => ({ code: "unknown" as const, path })),
      ...(isDefault !== undefined && !same(isDefault ?? false, env?.isDefault ?? false) ? [{ code: "by_hand" as const, path: "default" }] : []),
    ];
    const has = new Set((env?.variables ?? []).map((v) => v.key));
    const needs = namesIn(e.node.variables).filter((n) => !has.has(n)).map((name): Need => ({ kind: "variable", name }));
    items.push(done({ ...head, ref: env ? `environment:${env.id}` : null, ...(env ? { id: env.id } : {}), notes, needs }, !env));

    const each = (kind: "app" | "database", k: Kind, list: readonly FileResource[], rows: ReadonlyArray<{ id: string; name: string }>, taskIds: (id: string) => Map<string, string[]>) => {
      for (const r of list) {
        const found = rows.filter((x) => x.name === r.name);
        if (list.filter((x) => x.name === r.name).length > 1 || found.length > 1) {
          items.push({ ...done({ kind, ref: null, environment: e.name, name: r.name, changes: [], notes: [{ code: "duplicate", path: "name" }], kept: [], needs: [], work: [] }, false), action: "blocked" });
          continue;
        }
        const row = found[0];
        const node = kind === "app" ? { name: r.name, node: asUsed(r.node) } : r;
        if (!row) items.push(fresh(kind, k, node, e.name, ctx, options));
        else {
          const now = byId.get(row.id)!;
          items.push(existing(kind, k, node, e.name, row.id, kind === "app" ? { shown: asUsed(now.shown), stored: asUsed(now.stored) } : now, ctx, taskIds(row.id)));
        }
      }
      for (const row of rows) if (!list.some((r) => r.name === row.name)) onlyHere.push({ ref: `${kind}:${row.id}`, kind, environment: e.name, name: row.name, app: null });
    };
    const apps = (env?.applications ?? []).filter((a) => !a.isPreview);
    const tasksOf = (id: string) => {
      const out = new Map<string, string[]>();
      for (const t of apps.find((a) => a.id === id)?.scheduledTasks ?? []) out.set(t.name, [...(out.get(t.name) ?? []), t.id]);
      return out;
    };
    each("database", DATABASE_KIND, e.databases, (env?.databases ?? []).filter((d) => !d.temporary), () => new Map());
    each("app", APP_KIND, e.apps, apps, tasksOf);
    for (const a of apps) {
      const inFile = e.apps.find((r) => r.name === a.name);
      if (!inFile) continue;
      const named = new Set(namesIn(inFile.node.tasks));
      for (const t of a.scheduledTasks) {
        if (named.has(t.name)) continue;
        onlyHere.push({ ref: `task:${t.id}`, kind: "task", environment: e.name, name: t.name, app: a.name });
        taskApps.set(`task:${t.id}`, a.id);
      }
    }
  }
  return { items, onlyHere, taskApps, databaseIds };
}

const ENVIRONMENT_LEAVES: ReadonlySet<string> = new Set([...Object.values(ENVIRONMENT_FIELDS).flatMap((r) => ("to" in r ? [r.to] : [])), "variables"]);

/** The project itself: its variables by name, and the few settings it has. Its name stays: the file may come from a copy of it. */
function projectItem(file: BlueprintFile, input: ExportInput, now: Nodes, ctx: PlanContext): Planned {
  const given = flatten(file.project, PROJECT_LEAVES);
  const stored = flatten(now.stored, PROJECT_LEAVES);
  const shown = flatten(now.shown, PROJECT_LEAVES);
  const notes: PlanNote[] = [...file.unknown, ...given.unknown].map((path) => ({ code: "unknown", path }));
  for (const [path, v] of given.values) {
    if (path === "name" || path === "secrets" || path === "notIncluded" || same(v, stored.values.get(path) ?? null) || same(v, shown.values.get(path) ?? null)) continue;
    notes.push({ code: "by_hand", path });
  }
  const has = new Set(input.project.variables.map((v) => v.key));
  const needs = namesIn(file.variables).filter((n) => !has.has(n)).map((name): Need => ({ kind: "variable", name }));
  return done({ kind: "project", ref: `project:${input.project.id}`, id: input.project.id, environment: null, name: input.project.name, changes: [], notes, kept: [], needs, work: [] }, false);
}
