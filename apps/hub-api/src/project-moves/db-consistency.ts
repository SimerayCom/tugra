import type { ProjectMoveConsistency, ProjectMoveConsistencyDb, ProjectMoveTableDiff } from "@tugra/shared";
import type { ExtEntry, SeqEntry, SeqState, TableCheck, TableEntry } from "./pg-inspect-script";

/**
 * Does a Postgres copy hold what its source held? (pure; the facts come from the strict readers of pg-inspect-script.ts, read on both
 * clusters while the writers are fenced.) Every database of the cluster is compared, and for each: the catalogs' hash, every extension's
 * version and schema, the same set of tables with the exact row count of each and a content checksum of each (complete below the size
 * threshold, by sample above it), and every sequence's position. There is no tolerance and no estimate: any difference fails the move
 * before anything is cut over.
 */

/** At most this many differences are named in one database's result. */
export const MAX_DIFFS = 20;

export interface DbFacts {
  name: string;
  schema: string;
  extensions: ExtEntry[];
  tables: Map<string, TableEntry>;
  seqs: Map<string, SeqEntry>;
  checks: Map<string, TableCheck>;
  seqStates: Map<string, SeqState>;
}

const label = (schema: string, rel: string): string => `${schema}.${rel}`;
const extText = (e: ExtEntry | undefined): string | null => (e ? `${e.version}@${e.schema}` : null);

function compareDb(s: DbFacts, c: DbFacts | undefined): ProjectMoveConsistencyDb {
  const mode = (t: TableEntry): "full" | "sampled" | undefined => s.checks.get(keyOf(t))?.mode;
  const keyOf = (t: { schema: string; rel: string }): string => `${t.schema}\u0000${t.rel}`;
  const tables = [...s.tables.values()];
  const base = {
    database: s.name,
    tablesFull: tables.filter((t) => mode(t) === "full").length,
    tablesSampled: tables.filter((t) => mode(t) === "sampled").length,
    rows: tables.reduce((n, t) => n + (s.checks.get(keyOf(t))?.count ?? 0), 0),
  };
  if (!c) return { ...base, state: "missing", tables: [] };

  const diffs: ProjectMoveTableDiff[] = [];
  const add = (d: ProjectMoveTableDiff) => diffs.push(d);

  // extensions: name, version and schema each, not the catalog hash's names alone
  const sx = new Map(s.extensions.map((e) => [e.name, e]));
  const cx = new Map(c.extensions.map((e) => [e.name, e]));
  let extDiffers = false;
  for (const name of [...new Set([...sx.keys(), ...cx.keys()])].sort()) {
    const a = sx.get(name);
    const b = cx.get(name);
    if (!a || !b || a.version !== b.version || a.schema !== b.schema) {
      extDiffers = true;
      add({ table: name, kind: "extension", source: extText(a), copy: extText(b), sampled: false });
    }
  }

  // tables: the same set, the same exact count, the same checksum
  const names = new Map<string, TableEntry>();
  for (const t of [...s.tables.values(), ...c.tables.values()]) names.set(keyOf(t), t);
  for (const k of [...names.keys()].sort()) {
    const t = names.get(k)!;
    const a = s.tables.has(k) ? s.checks.get(k) : undefined;
    const b = c.tables.has(k) ? c.checks.get(k) : undefined;
    if (!s.tables.has(k) || !c.tables.has(k)) {
      add({ table: label(t.schema, t.rel), kind: "missing", source: a ? String(a.count) : null, copy: b ? String(b.count) : null, sampled: false });
    } else if (!a || !b) {
      add({ table: label(t.schema, t.rel), kind: "missing", source: a ? String(a.count) : null, copy: b ? String(b.count) : null, sampled: false }); // never read: not a pass
    } else if (a.count !== b.count) {
      add({ table: label(t.schema, t.rel), kind: "count", source: String(a.count), copy: String(b.count), sampled: a.mode === "sampled" });
    } else if (a.checksum !== b.checksum) {
      add({ table: label(t.schema, t.rel), kind: "content", source: String(a.count), copy: String(b.count), sampled: a.mode === "sampled" });
    }
  }

  // sequences: the same set, each at the same position
  const qn = new Map<string, SeqEntry>();
  for (const q of [...s.seqs.values(), ...c.seqs.values()]) qn.set(keyOf(q), q);
  for (const k of [...qn.keys()].sort()) {
    const q = qn.get(k)!;
    const a = s.seqs.has(k) ? s.seqStates.get(k) : undefined;
    const b = c.seqs.has(k) ? c.seqStates.get(k) : undefined;
    const show = (x: { last: string; called: boolean } | undefined): string | null => (x ? `${x.last}${x.called ? "" : " (not called)"}` : null);
    if (!a || !b || a.last !== b.last || a.called !== b.called) add({ table: label(q.schema, q.rel), kind: "sequence", source: show(a), copy: show(b), sampled: false });
  }

  const shown = diffs.slice(0, MAX_DIFFS);
  if (s.schema !== c.schema || extDiffers) return { ...base, state: "schema_differs", tables: shown };
  return { ...base, state: diffs.length > 0 ? "data_differs" : "ok", tables: shown };
}

/** The result for every database of the source cluster (a database that only the copy has is not part of the source's data), in name order. */
export function compareClusters(source: Map<string, DbFacts>, copy: Map<string, DbFacts>): ProjectMoveConsistencyDb[] {
  return [...source.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((s) => compareDb(s, copy.get(s.name)));
}

export const consistencyOk = (dbs: ProjectMoveConsistencyDb[]): boolean => dbs.length > 0 && dbs.every((d) => d.state === "ok");

const KIND_WORD: Record<ProjectMoveTableDiff["kind"], string> = { count: "rows", content: "content", missing: "missing", sequence: "sequence", extension: "extension" };

/** One line for a failed move: which databases, and the first differences (names and counts only; never a value). */
export function describeConsistency(dbs: ProjectMoveConsistencyDb[]): string {
  const bad = dbs.filter((d) => d.state !== "ok");
  if (bad.length === 0) return "";
  return bad
    .slice(0, 3)
    .map((d) => {
      if (d.state === "missing") return `${d.database}: not on the copy`;
      const t = d.tables.slice(0, 3).map((x) => `${x.table} ${KIND_WORD[x.kind]} ${x.source ?? "-"} vs ${x.copy ?? "-"}${x.sampled ? " (sampled)" : ""}`).join(", ");
      return `${d.database}: ${d.state === "schema_differs" ? "the schema differs" : "the data differs"}${t ? ` (${t})` : ""}`;
    })
    .join("; ");
}

export const toConsistency = (itemRef: string, name: string, databases: ProjectMoveConsistencyDb[]): ProjectMoveConsistency => ({ itemRef, name, databases });
