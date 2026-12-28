import { z } from "zod";
import type { ApplicationsService } from "../../applications/applications.service";
import type { BackupsService } from "../../backups/backups.service";
import type { DatabasesService } from "../../databases/databases.service";
import type { DeployGatesService } from "../../deploy-gates/deploy-gates.service";
import type { CommitStatusService } from "../../git-sources/commit-status/commit-status.service";
import type { ScheduledTasksService } from "../../scheduled-tasks/scheduled-tasks.service";
import type { AppDatabaseLinksService } from "../../applications/app-database-links.service";
import type { VolumeBackupsService } from "../../volume-backups/volume-backups.service";
import type { DeployChecksService } from "../../webhooks/deploy-checks.service";
import type { Nodes } from "../export/blueprint";
import type { RefKind } from "../export/fields";
import { hideInJson } from "../export/hide";
import { flatten, hasHidden, mergeNamed, NAMED_LISTS, same, type Flat } from "./values";

/** Why a difference is not a change this file makes. */
export const NOTE_CODES = [
  "unknown", // no setting of this name
  "invalid", // the value is refused
  "hidden", // a secret is missing in the text
  "name_not_found", // no server, registry, … of this name
  "name_ambiguous", // two of them have the name
  "fixed", // decided when the resource is made
  "by_hand", // changed on its own page only
  "not_for_this", // another kind of app has this setting
  "duplicate", // two resources have the same name
  "server_unknown", // a new resource, and its server is not here
  "scan_off", // images are not looked at on this instance: that part is left out
] as const;
export type NoteCode = (typeof NOTE_CODES)[number];
export interface PlanNote {
  code: NoteCode;
  path: string;
  message?: string;
}

/** What is shown of a difference: texts, with every known secret hidden. `null` = not set. */
export interface Change {
  path: string;
  from: string | null;
  to: string | null;
}

/** The services that own the settings. Each write goes through them, with their permissions, checks and audit entries. */
export interface Services {
  apps: ApplicationsService;
  databases: DatabasesService;
  backups: BackupsService;
  volumeBackups: VolumeBackupsService;
  gates: DeployGatesService;
  checks: DeployChecksService;
  reports: CommitStatusService;
  tasks: ScheduledTasksService;
  links: AppDatabaseLinksService;
}
/** The ids of what the file made before this write. */
export interface Made {
  databaseId: (environment: string, name: string) => string | undefined;
}
export interface Work {
  paths: string[];
  run: (services: Services, userId: string, id: string, made: Made) => Promise<unknown>;
}

/** A setting that cannot be written the way the file says it. */
export class PlanProblem extends Error {
  constructor(
    readonly code: NoteCode,
    readonly path?: string,
  ) {
    super(code);
  }
}

export interface PlanContext {
  /** The id behind a name; throws a PlanProblem when there is not exactly one. */
  idOf: (kind: RefKind | "testProfile", name: string) => string;
  /** Values no answer may contain. */
  hide: readonly string[];
  /** Looking into images is turned on here. */
  imageScan: boolean;
}

/** The settings as they will be: what the file changes, over what is stored. */
export interface Next {
  (path: string): unknown;
  /** Only what the file changes: `null` takes the setting away, `undefined` means it stays. */
  changed: (path: string) => unknown;
}

export interface Step {
  paths: readonly string[];
  /** The kinds of app (its `source.type`) that have the setting; all when it is left out. */
  only?: readonly string[];
  /** Possible only while the resource is new. */
  whileNew?: boolean;
  /** Checks what would be written and returns the write. */
  prepare: (next: Next, ctx: PlanContext) => Work["run"];
}

/** One setter and the settings it writes. The input passes the same schema as the request that sets it on the page. */
export function step<T>(paths: readonly string[], schema: z.ZodType<T>, input: (next: Next, ctx: PlanContext) => unknown, run: (services: Services, userId: string, id: string, input: T) => Promise<unknown>, more: Pick<Step, "only" | "whileNew"> = {}): Step {
  return {
    paths,
    ...more,
    prepare: (next, ctx) => {
      const parsed = schema.parse(input(next, ctx));
      return (services, userId, id) => run(services, userId, id, parsed);
    },
  };
}

/** `follows`: worked out from other settings, so a difference says nothing of its own. */
export type NotWritten = Record<string, "fixed" | "by_hand" | "follows">;

export interface Kind {
  leaves: ReadonlySet<string>;
  steps: readonly Step[];
  notWritten: NotWritten;
  /** What a resource is made with. It is not compared again while the resource is new. */
  madeWith: ReadonlySet<string>;
  /** One spelling for settings that can be written in several ways. */
  spelling: Record<string, (value: unknown) => unknown>;
  /** Leaves out a part of a setting that cannot be set here, so that the rest of it still can. The note says what stays out. */
  fit?: Record<string, (value: unknown, is: unknown, ctx: PlanContext, app: { source: string; clustered: boolean }) => { value: unknown; note: PlanNote } | null>;
}

export interface Settled {
  changes: Change[];
  notes: PlanNote[];
  /** Settings that are set here and that the file does not name. They stay. */
  kept: string[];
  work: Work[];
}

const MAX_SHOWN = 10_000;
/** A value for the answer. */
export function shownText(value: unknown, hide: readonly string[]): string | null {
  if (value === null || value === undefined) return null;
  const v = hideInJson(value, hide);
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text;
}

/** What a setting is refused for, in words that do not repeat the value. */
export function noteOf(e: unknown, path: string): PlanNote {
  if (e instanceof PlanProblem) return { code: e.code, path: e.path ?? path };
  if (e instanceof z.ZodError) return { code: "invalid", path, message: (e.issues[0]?.message ?? "invalid value").slice(0, 200) };
  throw e;
}

/** Whether a new app gets onto the cluster that the file names: one that is not here leaves it on a server. */
function joins(cluster: unknown, ctx: PlanContext): boolean {
  if (cluster === undefined || cluster === null) return false;
  try {
    return ctx.idOf("cluster", String(cluster)) !== "";
  } catch {
    return false;
  }
}

/** Compares one node of the file with what is stored and prepares the writes. `now` null: the resource is new and has the values of a new one. */
export function settle(given: Flat, now: Nodes, kind: Kind, ctx: PlanContext, state: { source: string; isNew: boolean }): Settled {
  const out: Settled = { changes: [], notes: [], kept: [], work: [] };
  const spell = (path: string, v: unknown) => (v === undefined || v === null || !kind.spelling[path] ? v : (kind.spelling[path](v) ?? null));
  const stored = flatten(now.stored, kind.leaves).values;
  const shown = flatten(now.shown, kind.leaves).values;
  for (const path of given.unknown) out.notes.push({ code: "unknown", path });

  const differs = new Map<string, unknown>();
  const clustered = state.isNew ? joins(given.values.get("cluster"), ctx) : (stored.get("cluster") ?? null) !== null;
  for (const [path, raw] of given.values) {
    if (path === "secrets" || path === "notIncluded" || path === "name") continue;
    let value = spell(path, raw);
    const is = spell(path, stored.get(path) ?? null);
    if (NAMED_LISTS[path]) {
      const merged = mergeNamed(path, value, stored.get(path), shown.get(path));
      value = merged.value ?? null;
      out.kept.push(...merged.kept.map((n) => `${path}: ${n}`));
    }
    if (same(value, is) || same(raw, shown.get(path) ?? null)) continue;
    const fitted = kind.fit?.[path]?.(value, is, ctx, { source: state.source, clustered });
    if (fitted) {
      out.notes.push(fitted.note);
      value = fitted.value;
      if (same(value, is)) continue;
    }
    const why = kind.notWritten[path];
    if (why === "follows" || (state.isNew && kind.madeWith.has(path) && why)) continue;
    if (hasHidden(value)) out.notes.push({ code: "hidden", path });
    else if (why) out.notes.push({ code: why, path });
    else differs.set(path, value);
  }
  out.kept.push(...[...stored.keys()].filter((p) => !given.values.has(p) && p !== "secrets" && p !== "notIncluded" && p !== "name" && kind.notWritten[p] !== "follows"));

  const next: Next = Object.assign((path: string) => (differs.has(path) ? (differs.get(path) ?? undefined) : (stored.get(path) ?? undefined)), { changed: (path: string) => differs.get(path) });
  const open = new Set(differs.keys());
  for (const s of kind.steps) {
    if (s.only && !s.only.includes(state.source)) continue;
    const paths = s.paths.filter((p) => open.has(p));
    if (!paths.length) continue;
    for (const p of paths) open.delete(p);
    if (s.whileNew && !state.isNew) {
      out.notes.push(...paths.map((path) => ({ code: "fixed" as const, path })));
      continue;
    }
    try {
      out.work.push({ paths, run: s.prepare(next, ctx) });
      out.changes.push(...paths.map((path) => ({ path, from: shownText(shown.get(path), ctx.hide), to: shownText(differs.get(path), ctx.hide) })));
    } catch (e) {
      for (const note of paths.map((path) => noteOf(e, path))) if (!out.notes.some((n) => n.path === note.path && n.code === note.code)) out.notes.push(note);
    }
  }
  out.notes.push(...[...open].map((path) => ({ code: "not_for_this" as const, path })));
  return out;
}
