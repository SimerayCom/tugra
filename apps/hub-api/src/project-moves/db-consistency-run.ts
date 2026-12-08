import type { ProjectMoveConsistency, ProjectMoveConsistencyDb, ProjectMoveFailureCode } from "@tugra/shared";
import { scrubRunOutput } from "../backups/backup-script";
import type { DbSpec } from "../databases/database-script";
import { compareClusters, type DbFacts } from "./db-consistency";
import {
  BIG_TABLE_BYTES,
  PAGE,
  catalogLines,
  catalogOf,
  checkLines,
  checkResults,
  dbEntries,
  dbListLines,
  readPage,
  seqEntries,
  sequenceListLines,
  tableEntries,
  tableListLines,
  InspectProtocolError,
  type CheckItem,
  type DbEntry,
  type ExtEntry,
  type Page,
  type SeqEntry,
  type SeqState,
  type TableCheck,
  type TableEntry,
} from "./pg-inspect-script";

/** A step of a database copy that ended the move, with the words that say why (scrubbed, one line). */
export class DbMoveFailure extends Error {
  constructor(
    readonly code: ProjectMoveFailureCode,
    readonly detail: string,
    /** The comparison made so far, shown in the report of the move that stopped. */
    readonly consistency?: ProjectMoveConsistency,
  ) {
    super(code);
  }
}

/** One call reads a page or checks up to {@link PAGE} tables; this only stops a call that never answers (a table hash is a pass over the table). */
const CALL_TIMEOUT_MS = 6 * 3_600_000;

export interface RunDeps {
  agentWs: { sendCommand(serverId: string, command: string, capability: "database", timeoutMs: number): Promise<{ exitCode: number; output: string }> };
}
export interface ClusterSide {
  serverId: string;
  spec: DbSpec;
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(-300);
const fail = (detail: string): DbMoveFailure => new DbMoveFailure("db_consistency_failed", detail);

/** One validated call: a failing script, a cut-off reply or a malformed record all end the move. */
async function call(d: RunDeps, side: ClusterSide, lines: string[], what: string): Promise<Page> {
  const r = await d.agentWs.sendCommand(side.serverId, lines.join("\n"), "database", CALL_TIMEOUT_MS);
  if (r.exitCode !== 0) throw fail(`${what} could not be read: ${oneLine(scrubRunOutput(r.output, [side.spec.credentials.password]))}`);
  try {
    return readPage(r.output);
  } catch (e) {
    if (e instanceof InspectProtocolError) throw fail(`${what} could not be read: ${e.message}`);
    throw e;
  }
}

/** Every page of a listing, until the total the cluster named is reached; fewer or more records than that is an error. */
async function paged<T>(d: RunDeps, side: ClusterSide, what: string, lines: (offset: number) => string[], pick: (p: Page) => T[]): Promise<T[]> {
  const all: T[] = [];
  let total = -1;
  for (let offset = 0; total < 0 || offset < total; offset += PAGE) {
    const page = await call(d, side, lines(offset), what);
    if (page.total === null) throw fail(`${what} could not be read: the reply names no total`);
    if (total >= 0 && page.total !== total) throw fail(`${what} changed while it was read`);
    total = page.total;
    const got = pick(page);
    if (got.length === 0 && offset < total) throw fail(`${what} could not be read: a page came back empty before the end`);
    all.push(...got);
    if (offset > 1_000_000) throw fail(`${what} could not be read: too many pages`);
  }
  if (all.length !== total) throw fail(`${what} could not be read: ${all.length} records for a total of ${total}`);
  return all;
}

/** The two databases every cluster makes itself (and `template0` cannot be connected to). */
const BUILT_IN_TEMPLATES = new Set(["template0", "template1"]);
/** Is this one of the cluster's own template databases? */
export const isBuiltInTemplate = (name: string): boolean => BUILT_IN_TEMPLATES.has(name);

interface Inventory {
  dbs: DbEntry[];
  /** Per database name: its catalog, tables and sequences (the databases that can be inspected). */
  detail: Map<string, { schema: string; extensions: DbFacts["extensions"]; tables: TableEntry[]; seqs: SeqEntry[] }>;
}

/** The complete inventory of one cluster. A database that cannot be inspected ends the move: the move never cuts over data it did not check. */
async function inventory(d: RunDeps, side: ClusterSide): Promise<Inventory> {
  const dbs = await paged(d, side, "the database list", (o) => dbListLines(side.spec, o), dbEntries);
  const names = new Set<string>();
  for (const e of dbs) {
    if (names.has(e.name)) throw fail("the database list holds a name twice");
    names.add(e.name);
  }
  const detail: Inventory["detail"] = new Map();
  for (const e of dbs) {
    // only the two the server itself makes may be left out: a template database somebody created holds data like any other (a backup does not
    // carry it, so it would never reach the copy, and a gate that skipped it would pass without it)
    if (e.template && BUILT_IN_TEMPLATES.has(e.name)) continue;
    if (e.template) throw fail(`the database "${e.name}" is a template database: a backup does not carry it, so it would not reach the new server (turn it into a plain database or drop it first)`);
    if (!e.allowConn) throw fail(`the database "${e.name}" does not accept connections, so its data cannot be verified`);
    const cat = catalogOf(await call(d, side, catalogLines(side.spec, e.name), `the catalogs of "${e.name}"`));
    const tables = await paged(d, side, `the tables of "${e.name}"`, (o) => tableListLines(side.spec, e.name, o), tableEntries);
    const seqs = await paged(d, side, `the sequences of "${e.name}"`, (o) => sequenceListLines(side.spec, e.name, o), seqEntries);
    detail.set(e.name, { schema: cat.hash, extensions: cat.extensions, tables, seqs });
  }
  return { dbs, detail };
}

/** Items grouped into calls: at most {@link PAGE} each, and a table of {@link BIG_TABLE_BYTES} or more alone (one long pass is one call). */
function batchesOf(items: Array<{ item: CheckItem; bytes: number }>): CheckItem[][] {
  const out: CheckItem[][] = [];
  let cur: CheckItem[] = [];
  for (const { item, bytes } of items) {
    if (bytes >= BIG_TABLE_BYTES) {
      if (cur.length > 0) out.push(cur);
      out.push([item]);
      cur = [];
      continue;
    }
    cur.push(item);
    if (cur.length >= PAGE) {
      out.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

async function checks(d: RunDeps, side: ClusterSide, dbName: string, items: Array<{ item: CheckItem; bytes: number }>): Promise<ReturnType<typeof checkResults>> {
  const out: ReturnType<typeof checkResults> = [];
  for (const batch of batchesOf(items)) out.push(...checkResults(await call(d, side, checkLines(side.spec, dbName, batch), `the rows of "${dbName}"`), batch));
  return out;
}

/**
 * Read both clusters completely and compare them, database by database. The caller has fenced the writers. A cluster that cannot be read
 * completely (a failed call, cut-off or malformed output, a database that refuses connections, a template database of the user's) ends the
 * move; a difference is returned for the caller to act on. Every row of every table is hashed on both sides (the two clusters at the same
 * time): nothing is sampled, so a pass means every row matched.
 */
export async function checkClusterConsistency(d: RunDeps, source: ClusterSide, copy: ClusterSide): Promise<ProjectMoveConsistencyDb[]> {
  const [si, ci] = await Promise.all([inventory(d, source), inventory(d, copy)]);
  const sourceDbs = [...si.detail.keys()];
  if (sourceDbs.length === 0) throw fail("the source reported no database to compare");

  /** The copy is asked only about what it has AND the source has: a table only one side has is a "missing" the comparison names. */
  const factsOf = async (side: ClusterSide, inv: Inventory, dbName: string, only: Set<string> | null): Promise<DbFacts | null> => {
    const det = inv.detail.get(dbName);
    if (!det) return null;
    const tables = new Map(det.tables.map((t) => [`${t.schema}\u0000${t.rel}`, t]));
    const seqs = new Map(det.seqs.map((q) => [`${q.schema}\u0000${q.rel}`, q]));
    const wanted: Array<{ key: string; item: CheckItem; bytes: number }> = [];
    for (const [k, t] of tables) if (!only || only.has(k)) wanted.push({ key: k, item: { kind: "table", schema: t.schema, rel: t.rel }, bytes: t.bytes });
    for (const [k, q] of seqs) if (!only || only.has(`S${k}`)) wanted.push({ key: `S${k}`, item: { kind: "seq", schema: q.schema, rel: q.rel }, bytes: 0 });
    const res = await checks(d, side, dbName, wanted);
    const tc = new Map<string, TableCheck>();
    const sq = new Map<string, SeqState>();
    wanted.forEach((w, i) => (w.item.kind === "seq" ? sq.set(w.key.slice(1), res[i] as SeqState) : tc.set(w.key, res[i] as TableCheck))); // (by kind, never by the key: a schema may be named "S…")
    return { name: dbName, schema: det.schema, extensions: det.extensions, tables, seqs, checks: tc, seqStates: sq };
  };

  const source$ = new Map<string, DbFacts>();
  const copy$ = new Map<string, DbFacts>();
  for (const name of sourceDbs) {
    // what the source has is known from its inventory: both sides are hashed at once
    const sdet = si.detail.get(name)!;
    const known = new Set<string>([...sdet.tables.map((t) => `${t.schema}\u0000${t.rel}`), ...sdet.seqs.map((q) => `S${q.schema}\u0000${q.rel}`)]);
    const [s, c] = await Promise.all([factsOf(source, si, name, null), factsOf(copy, ci, name, known)]);
    source$.set(name, s!);
    if (c) copy$.set(name, c);
  }
  return compareClusters(source$, copy$);
}

/** The extensions of every database of a cluster that accepts connections (a refusing one is the comparison's business, not this read's). */
export async function readClusterExtensions(d: RunDeps, side: ClusterSide): Promise<Map<string, ExtEntry[]>> {
  const dbs = await paged(d, side, "the database list", (o) => dbListLines(side.spec, o), dbEntries);
  const out = new Map<string, ExtEntry[]>();
  for (const e of dbs) {
    if (BUILT_IN_TEMPLATES.has(e.name) || !e.allowConn) continue;
    out.set(e.name, catalogOf(await call(d, side, catalogLines(side.spec, e.name), `the catalogs of "${e.name}"`)).extensions);
  }
  return out;
}

/** Every database of a cluster except the two the server makes itself, so a caller can see which ones cannot be inspected or are templates of the user's. */
export async function listClusterDatabases(d: RunDeps, side: ClusterSide): Promise<DbEntry[]> {
  return (await paged(d, side, "the database list", (o) => dbListLines(side.spec, o), dbEntries)).filter((e) => !BUILT_IN_TEMPLATES.has(e.name));
}
