/** Write-only variables in the env editor: the hub names them and keeps their values to itself. */
import type { EnvRow } from "./dotenv";

export interface WriteOnlyRow extends EnvRow {
  /** Nobody gets the value back after the next save. */
  writeOnly?: boolean;
  /** The hub holds a value for this row that it did not send. */
  held?: boolean;
}

/** The row stands for a stored value that was neither seen nor replaced here. */
export const isUntouched = (r: WriteOnlyRow): boolean => r.held === true && r.value === "";

/** What is sent as `env`: a held value nobody replaced is left out, and the hub keeps it. */
export const sendable = <R extends WriteOnlyRow>(rows: R[]): R[] => rows.filter((r) => !isUntouched(r));

export interface WriteOnlyChange {
  /** Only when the marks differ from the stored ones: left out, the hub keeps them. */
  writeOnly?: string[];
  /** Held variables whose row was deleted here. */
  remove?: string[];
}

/** What a save has to say about write-only variables, or undefined when nothing changed. `stored`: the names the hub answered with. */
export function writeOnlyChange(rows: WriteOnlyRow[], stored: readonly string[] | undefined): WriteOnlyChange | undefined {
  if (!stored) return undefined; // an older hub knows no such variables
  const keyed = rows.filter((r) => r.key.trim());
  const present = new Set(keyed.map((r) => r.key.trim()));
  const marked = [...new Set(keyed.filter((r) => r.writeOnly).map((r) => r.key.trim()))].sort();
  const remove = stored.filter((k) => !present.has(k));
  const same = marked.join("\n") === stored.filter((k) => present.has(k)).sort().join("\n");
  if (same && !remove.length) return undefined;
  return { ...(same ? {} : { writeOnly: marked }), ...(remove.length ? { remove } : {}) };
}
