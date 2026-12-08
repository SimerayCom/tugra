import type { ProjectMoveConsistency, ProjectMoveConsistencyDb, ProjectMoveTableDiff } from "@tugra/shared";
import { ESTIMATE_FLOOR_ROWS, ESTIMATE_TOLERANCE, type InspectedDb } from "./pg-inspect-script";

/**
 * Does a Postgres copy hold what its source held? (pure; the facts come from {@link parseInspect}, read on both clusters after the restore
 * while the writers are stopped.) Every database of the cluster is compared, not only the main one: the catalog hash must be equal, the
 * exactly counted tables must hold the same rows, and a table above the size threshold, which is only estimated, may differ by the
 * planner's tolerance. A difference fails the move before anything is cut over.
 */

/** At most this many tables are named in one database's result. */
export const MAX_DIFF_TABLES = 20;

/** Do two planner estimates agree? Tiny tables are noise; above the floor the tolerance counts. */
export function estimatesAgree(a: number, b: number): boolean {
  const big = Math.max(a, b);
  return big < ESTIMATE_FLOOR_ROWS || Math.abs(a - b) <= big * ESTIMATE_TOLERANCE;
}

/** Databases whose exact counts differ in sum: the ones a table-by-table look is worth (the detail pass reads only these). */
export function databasesNeedingDetail(source: Record<string, InspectedDb>, copy: Record<string, InspectedDb>): string[] {
  return Object.values(source)
    .filter((s) => copy[s.name] && s.exact + Object.keys(s.est).length > 0 && (s.exactSum !== copy[s.name].exactSum || s.exact !== copy[s.name].exact))
    .map((s) => s.name);
}

function compareDb(s: InspectedDb, c: InspectedDb | undefined, hasDetail: boolean): ProjectMoveConsistencyDb {
  const base = { database: s.name, tablesExact: s.exact, tablesEstimated: s.estCount };
  if (!c) return { ...base, state: "missing", tables: [] };
  if (s.schema !== c.schema) return { ...base, state: "schema_differs", tables: [] };
  const tables: ProjectMoveTableDiff[] = [];
  let unnamed = false;
  const diff = (table: string, source: number | undefined, copy: number | undefined, estimated: boolean) => tables.push({ table, source: source ?? null, copy: copy ?? null, estimated });

  if (s.exactSum === c.exactSum && s.exact === c.exact) {
    // the exactly counted tables are the same set with the same rows: what is left to compare is the estimated ones
    for (const t of new Set([...Object.keys(s.est), ...Object.keys(c.est)])) {
      const sv = s.est[t];
      const cv = c.est[t];
      if (sv === undefined || cv === undefined || !estimatesAgree(sv, cv)) diff(t, sv, cv, true);
    }
  } else if (hasDetail && Object.keys(s.rows).length === s.exact && Object.keys(c.rows).length === c.exact) {
    // the detail pass named every exactly counted table on both sides: a table above the threshold on one side only is a tolerance case
    for (const t of new Set([...Object.keys(s.rows), ...Object.keys(c.rows), ...Object.keys(s.est), ...Object.keys(c.est)])) {
      const sv = s.rows[t] ?? s.est[t];
      const cv = c.rows[t] ?? c.est[t];
      const estimated = t in s.est || t in c.est;
      if (sv === undefined || cv === undefined || (estimated ? !estimatesAgree(sv, cv) : sv !== cv)) diff(t, sv, cv, estimated);
    }
  } else {
    unnamed = true; // more tables than the detail pass lists: the difference stands, without names
  }
  const differs = tables.length > 0 || unnamed || s.tables !== c.tables;
  return { ...base, state: differs ? "rows_differ" : "ok", tables: tables.slice(0, MAX_DIFF_TABLES) };
}

/** The result for every database of the source cluster (a database that only the copy has is not part of the source's data). */
export function compareClusters(source: Record<string, InspectedDb>, copy: Record<string, InspectedDb>, hasDetail: boolean): ProjectMoveConsistencyDb[] {
  return Object.values(source)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => compareDb(s, copy[s.name], hasDetail));
}

export const consistencyOk = (dbs: ProjectMoveConsistencyDb[]): boolean => dbs.length > 0 && dbs.every((d) => d.state === "ok");

/** One line for a failed move: which databases, and the first tables (names and counts only; never a value). */
export function describeConsistency(dbs: ProjectMoveConsistencyDb[]): string {
  const bad = dbs.filter((d) => d.state !== "ok");
  if (bad.length === 0) return "";
  return bad
    .slice(0, 3)
    .map((d) => {
      if (d.state === "missing") return `${d.database}: not on the copy`;
      if (d.state === "schema_differs") return `${d.database}: the schema differs`;
      const t = d.tables.slice(0, 3).map((x) => `${x.table} ${x.source ?? "-"} vs ${x.copy ?? "-"}${x.estimated ? " (estimated)" : ""}`).join(", ");
      return `${d.database}: rows differ${t ? ` (${t})` : ""}`;
    })
    .join("; ");
}

export const toConsistency = (itemRef: string, name: string, databases: ProjectMoveConsistencyDb[]): ProjectMoveConsistency => ({ itemRef, name, databases });
