import type { ProjectMoveConsistency, ProjectMoveConsistencyDb, ProjectMoveFailureCode } from "@tugra/shared";
import { scrubRunOutput } from "../backups/backup-script";
import type { DbSpec } from "../databases/database-script";
import { compareClusters, type DbFacts } from "./db-consistency";
import {
  CHECKSUM_FULL_BELOW_BYTES,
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
    if (e.template) continue;
    if (!e.allowConn) throw fail(`the database "${e.name}" does not accept connections, so its data cannot be verified`);
    const cat = catalogOf(await call(d, side, catalogLines(side.spec, e.name), `the catalogs of "${e.name}"`));
    const tables = await paged(d, side, `the tables of "${e.name}"`, (o) => tableListLines(side.spec, e.name, o), tableEntries);
    const seqs = await paged(d, side, `the sequences of "${e.name}"`, (o) => sequenceListLines(side.spec, e.name, o), seqEntries);
    detail.set(e.name, { schema: cat.hash, extensions: cat.extensions, tables, seqs });
  }
  return { dbs, detail };
}

async function checks(d: RunDeps, side: ClusterSide, dbName: string, items: CheckItem[]): Promise<ReturnType<typeof checkResults>> {
  const out: ReturnType<typeof checkResults> = [];
  for (let i = 0; i < items.length; i += PAGE) {
    const batch = items.slice(i, i + PAGE);
    out.push(...checkResults(await call(d, side, checkLines(side.spec, dbName, batch), `the rows of "${dbName}"`), batch));
  }
  return out;
}

export interface CheckOptions {
  /** Tables below this size are hashed completely, larger ones by sample (default {@link CHECKSUM_FULL_BELOW_BYTES}; tests lower it). */
  fullBelowBytes?: number;
}

/**
 * Read both clusters completely and compare them, database by database. The caller has fenced the writers. A cluster that cannot be read
 * completely (a failed call, cut-off or malformed output, a database that refuses connections) ends the move; a difference is returned for
 * the caller to act on. The source's table sizes decide, once, which tables are hashed completely and which by sample; the copy is asked
 * the same questions.
 */
export async function checkClusterConsistency(d: RunDeps, source: ClusterSide, copy: ClusterSide, opts: CheckOptions = {}): Promise<ProjectMoveConsistencyDb[]> {
  const limit = opts.fullBelowBytes ?? CHECKSUM_FULL_BELOW_BYTES;
  const [si, ci] = await Promise.all([inventory(d, source), inventory(d, copy)]);
  const sourceDbs = [...si.detail.keys()];
  if (sourceDbs.length === 0) throw fail("the source reported no database to compare");

  const factsOf = async (side: ClusterSide, inv: Inventory, dbName: string, plan: Map<string, CheckItem> | null): Promise<{ facts: DbFacts; items: Map<string, CheckItem> } | null> => {
    const det = inv.detail.get(dbName);
    if (!det) return null;
    const tables = new Map(det.tables.map((t) => [`${t.schema}\u0000${t.rel}`, t]));
    const seqs = new Map(det.seqs.map((q) => [`${q.schema}\u0000${q.rel}`, q]));
    const items = new Map<string, CheckItem>();
    for (const [k, t] of tables) {
      const asked = plan?.get(k);
      items.set(k, asked ?? { kind: "table", schema: t.schema, rel: t.rel, mode: t.bytes < limit ? "full" : "sampled", pk: t.pk });
    }
    for (const [k, q] of seqs) items.set(`S${k}`, { kind: "seq", schema: q.schema, rel: q.rel });
    // the copy is asked only about what it has, with the mode the source chose
    const wanted = [...items.entries()].filter(([k]) => (plan ? plan.has(k) : true));
    const list = wanted.map(([, it]) => it);
    const res = await checks(d, side, dbName, list);
    const tc = new Map<string, TableCheck>();
    const sq = new Map<string, SeqState>();
    wanted.forEach(([k, it], i) => (it.kind === "seq" ? sq.set(k.slice(1), res[i] as SeqState) : tc.set(k, res[i] as TableCheck))); // (by kind, never by the key: a schema may be named "S…")
    return { facts: { name: dbName, schema: det.schema, extensions: det.extensions, tables, seqs, checks: tc, seqStates: sq }, items };
  };

  const source$ = new Map<string, DbFacts>();
  const copy$ = new Map<string, DbFacts>();
  for (const name of sourceDbs) {
    const s = await factsOf(source, si, name, null);
    const c = await factsOf(copy, ci, name, s!.items);
    source$.set(name, s!.facts);
    if (c) copy$.set(name, c.facts);
  }
  return compareClusters(source$, copy$);
}

/** The extensions of every database of a cluster that accepts connections (a refusing one is the comparison's business, not this read's). */
export async function readClusterExtensions(d: RunDeps, side: ClusterSide): Promise<Map<string, ExtEntry[]>> {
  const dbs = await paged(d, side, "the database list", (o) => dbListLines(side.spec, o), dbEntries);
  const out = new Map<string, ExtEntry[]>();
  for (const e of dbs) {
    if (e.template || !e.allowConn) continue;
    out.set(e.name, catalogOf(await call(d, side, catalogLines(side.spec, e.name), `the catalogs of "${e.name}"`)).extensions);
  }
  return out;
}

/** Every database of a cluster (templates left out), so a caller can see which ones cannot be inspected. */
export async function listClusterDatabases(d: RunDeps, side: ClusterSide): Promise<DbEntry[]> {
  return (await paged(d, side, "the database list", (o) => dbListLines(side.spec, o), dbEntries)).filter((e) => !e.template);
}
