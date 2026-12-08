/**
 * What the consistency check of a restored copy (MySQL / MariaDB, MongoDB, Redis / KeyDB) shares between engines. Counts and names only:
 * no row value, no password, no hash ever leaves the server it was read on (a hash is compared as a digest).
 */
import type { DbConsistencySummary } from "@tugra/shared";

/** A table, collection or keyspace with fewer rows than this is counted one by one; a larger one by the engine's own estimate, labelled so. */
export const EXACT_ROWS_BELOW = 1_000_000;
/** A mismatch list is cut here: the owner needs the first ones, not a thousand. */
export const MAX_MISMATCHES = 20;

export interface ConsistencyOutcome {
  /** No count, schema or account mismatch. */
  ok: boolean;
  countsOk: boolean;
  schemaOk: boolean;
  usersOk: boolean;
  summary: DbConsistencySummary;
  /** One short line each, names and numbers only. */
  mismatches: string[];
}

/** The lines a check script prints for the hub: `TUGRA_FP<TAB>kind<TAB>...`, split on tabs. Anything else the script said is ignored. */
export function fingerprintLines(output: string): string[][] {
  return output
    .split(/\r?\n/)
    .filter((l) => l.startsWith("TUGRA_FP\t"))
    .map((l) => l.split("\t").slice(1));
}

/** A run that exits 0 but printed no `TUGRA_FP_DONE` line was cut short: its answer is not trusted. */
export const FP_DONE = "TUGRA_FP_DONE";

/** The name of an object the line format can carry: a tab or a newline in it would break the line, so it is replaced. */
export const plainName = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, "?");

export function emptySummary(): DbConsistencySummary {
  return { objects: 0, exactObjects: 0, estimatedObjects: 0, rows: 0, schemaChecked: false, usersChecked: false, users: 0, definersRewritten: 0 };
}

/** Two estimates of the same table agree when neither is under half or over one and a half times the other (the engines sample). */
export const estimatesAgree = (a: number, b: number): boolean => b * 2 >= a && b <= a * 1.5 + 1000;
