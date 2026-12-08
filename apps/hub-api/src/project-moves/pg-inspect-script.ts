import { dbContainerName, type DbSpec } from "../databases/database-script";

/**
 * What a project move reads out of a Postgres cluster to prove a copy holds what its source held (pure: shell lines and strict parsers).
 *
 * The cluster is read in small calls, because the agent returns at most 64 KiB of a command's output and cuts the rest: a list is paged,
 * every call ends with `TUGRA_END <records>`, and a reply without that line, with another count, or with a line that is not exactly
 * one of the formats below is rejected as a whole. Free text (database, schema, table, column and extension names) is carried as hex, so
 * a name with spaces, quotes or newlines survives; nothing is ever split on whitespace inside a name.
 *
 *   TUGRA_DBTOTAL <n>                           all databases of the cluster, templates included
 *   TUGRA_D <hex name> <allowconn 0|1> <template 0|1>
 *   TUGRA_C <catalog hash>                      one database's catalogs (see SCHEMA_HASH_SQL); the extensions follow:
 *   TUGRA_X <hex name> <hex version> <hex schema>
 *   TUGRA_TTOTAL <n> / TUGRA_T <hex schema> <hex table> <r|m> <bytes> <hex pk columns, comma-joined | ->
 *   TUGRA_QTOTAL <n> / TUGRA_Q <hex schema> <hex sequence>
 *   TUGRA_R <hex schema> <hex table> <exact rows> <full|sampled> <checksum>      one per table asked for
 *   TUGRA_S <hex schema> <hex sequence> <last_value> <is_called 0|1>             one per sequence asked for
 *
 * Planner estimates are never read: the gate uses exact counts and content checksums only.
 */

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const qi = (v: string): string => `"${v.replaceAll('"', '""')}"`;
const hex = (v: string): string => Buffer.from(v, "utf8").toString("hex");
const unhex = (h: string): string => Buffer.from(h, "hex").toString("utf8");

/**
 * Tables whose data (heap and TOAST) is below this size are hashed row by row, completely. Hashing every row costs about one pass of
 * the table through the CPU (a few hundred MiB per second on one core), and the databases are write-fenced while it runs, so every
 * second of it is downtime: 1 GiB bounds a table's share at tens of seconds. Larger tables get their exact row count, a checksum of a
 * hash-selected 1/{@link SAMPLE_BUCKETS} of all rows, and the checksum of the first and last {@link SAMPLE_PK_ROWS} rows by primary key; the
 * report labels them "sampled".
 */
export const CHECKSUM_FULL_BELOW_BYTES = 1024 ** 3;
export const SAMPLE_BUCKETS = 64;
export const SAMPLE_PK_ROWS = 5000;
/** Records per call: a list line is at most about 330 bytes, so a page stays far below the agent's 64 KiB. */
export const PAGE = 100;
/** The agent's marker for output it cut. */
export const AGENT_TRUNCATED = "…(truncated)";

/** How row text is written must not depend on the cluster's own settings. */
const SESSION = `set datestyle = 'ISO, MDY'; set timezone = 'UTC'; set extra_float_digits = 3; set bytea_output = 'hex'; set intervalstyle = 'postgres'; set lc_monetary = 'C'; set statement_timeout = 0; set default_transaction_read_only = off;`;

const USER_REL = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%'`;

/** The catalog hash: one md5 per fact, then one md5 over the sorted list (hex digests sort the same under every collation). */
const SCHEMA_HASH_SQL = `
select md5(coalesce(string_agg(md5(l), '' order by md5(l)), '')) from (
  select concat_ws(' ', 'col', n.nspname || '.' || c.relname || '.' || a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attgenerated::text, a.attidentity::text) as l
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p', 'v', 'm', 'f') and ${USER_REL}
  union all
  select 'con ' || n.nspname || '.' || cl.relname || '.' || co.conname || ' ' || pg_get_constraintdef(co.oid)
    from pg_constraint co join pg_class cl on cl.oid = co.conrelid join pg_namespace n on n.oid = cl.relnamespace where ${USER_REL}
  union all
  select 'idx ' || schemaname || '.' || tablename || '.' || indexname || ' ' || indexdef from pg_indexes where schemaname not in ('pg_catalog', 'information_schema') and schemaname not like 'pg_toast%'
  union all
  select 'view ' || schemaname || '.' || viewname || ' ' || definition from pg_views where schemaname not in ('pg_catalog', 'information_schema')
  union all
  select 'mview ' || schemaname || '.' || matviewname || ' ' || definition from pg_matviews where schemaname not in ('pg_catalog', 'information_schema')
  union all
  select 'fn ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || md5(pg_get_functiondef(p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.prokind in ('f', 'p') and ${USER_REL} and not exists (select 1 from pg_depend dep where dep.objid = p.oid and dep.deptype = 'e')
  union all
  select 'trg ' || n.nspname || '.' || cl.relname || '.' || t.tgname || ' ' || pg_get_triggerdef(t.oid)
    from pg_trigger t join pg_class cl on cl.oid = t.tgrelid join pg_namespace n on n.oid = cl.relnamespace where not t.tgisinternal and ${USER_REL}
  union all
  select 'enum ' || n.nspname || '.' || t.typname || ' ' || string_agg(e.enumlabel, ',' order by e.enumsortorder)
    from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace where ${USER_REL} group by n.nspname, t.typname
  union all
  select concat_ws(' ', 'seq', schemaname || '.' || sequencename, data_type::text, increment_by, min_value, max_value, cycle) from pg_sequences where schemaname not in ('pg_catalog', 'information_schema')
  union all
  select 'pol ' || schemaname || '.' || tablename || '.' || policyname || ' ' || cmd || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') from pg_policies
  union all
  select 'ext ' || extname from pg_extension
) x`;

const HEX = `encode(convert_to(%s::text, 'UTF8'), 'hex')`;
const hx = (expr: string): string => HEX.replace("%s", expr);

/** `<sql>` run in one psql session on database `dbName` of the cluster, through the container. */
function runSql(db: DbSpec, dbName: string, sql: string): string[] {
  const cmd = `docker exec -i -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} psql -X -q -At -v ON_ERROR_STOP=1 -U ${shq(db.credentials.username)} -d ${shq(dbName)} -f -`;
  return ["set -o pipefail", `printf '%s\n' ${shq(`${SESSION}\n${sql}`)} | ${cmd}`];
}

const END = (countSql: string): string => `select 'TUGRA_END ' || (${countSql});`;

/** One page of the cluster's databases (all of them, templates and those that refuse connections included). */
export function dbListLines(db: DbSpec, offset: number, limit = PAGE): string[] {
  return runSql(
    db,
    db.credentials.database,
    [
      `select 'TUGRA_DBTOTAL ' || count(*) from pg_database;`,
      `select 'TUGRA_D ' || ${hx("datname")} || ' ' || datallowconn::int || ' ' || datistemplate::int from (select * from pg_database order by datname offset ${offset} limit ${limit}) d;`,
      END(`select count(*) from (select 1 from pg_database order by datname offset ${offset} limit ${limit}) x`),
    ].join("\n"),
  );
}

/** One database's catalog hash and its extensions with version and schema. */
export function catalogLines(db: DbSpec, dbName: string): string[] {
  return runSql(
    db,
    dbName,
    [
      `select 'TUGRA_C ' || (${SCHEMA_HASH_SQL.trim()});`,
      `select 'TUGRA_X ' || ${hx("extname")} || ' ' || ${hx("extversion")} || ' ' || ${hx("nspname")} from pg_extension e join pg_namespace n on n.oid = e.extnamespace order by extname;`,
      END(`1 + (select count(*) from pg_extension)`),
    ].join("\n"),
  );
}

const TABLES = `from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'm') and c.relpersistence <> 't' and ${USER_REL}`;

/** One page of a database's user tables (partitions count, their parents do not) with size and primary key columns. */
export function tableListLines(db: DbSpec, dbName: string, offset: number, limit = PAGE): string[] {
  const pk = `(select string_agg(${hx("a.attname")}, ',' order by array_position(i.indkey::int2[], a.attnum)) from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = c.oid and i.indisprimary)`;
  return runSql(
    db,
    dbName,
    [
      `select 'TUGRA_TTOTAL ' || count(*) ${TABLES};`,
      `select 'TUGRA_T ' || ${hx("t.nspname")} || ' ' || ${hx("t.relname")} || ' ' || t.relkind::text || ' ' || t.bytes || ' ' || coalesce(t.pk, '-') from (select n.nspname, c.relname, c.relkind, pg_table_size(c.oid) as bytes, ${pk} as pk ${TABLES} order by n.nspname, c.relname offset ${offset} limit ${limit}) t;`,
      END(`select count(*) from (select 1 ${TABLES} order by n.nspname, c.relname offset ${offset} limit ${limit}) x`),
    ].join("\n"),
  );
}

/** One page of a database's sequences. */
export function sequenceListLines(db: DbSpec, dbName: string, offset: number, limit = PAGE): string[] {
  const W = `from pg_sequences where schemaname not in ('pg_catalog', 'information_schema')`;
  return runSql(
    db,
    dbName,
    [
      `select 'TUGRA_QTOTAL ' || count(*) ${W};`,
      `select 'TUGRA_Q ' || ${hx("schemaname")} || ' ' || ${hx("sequencename")} from (select schemaname, sequencename ${W} order by schemaname, sequencename offset ${offset} limit ${limit}) q;`,
      END(`select count(*) from (select 1 ${W} order by schemaname, sequencename offset ${offset} limit ${limit}) x`),
    ].join("\n"),
  );
}

export type CheckItem =
  | { kind: "table"; schema: string; rel: string; mode: "full" | "sampled"; pk: string[] }
  | { kind: "seq"; schema: string; rel: string };

const rowHash = `('x' || substr(md5(tugra_row::text), 1, 16))::bit(64)::bigint::numeric`;

function checkSql(it: CheckItem): string {
  const q = `${qi(it.schema)}.${qi(it.rel)}`;
  const id = `${hex(it.schema)} ${hex(it.rel)}`;
  if (it.kind === "seq") return `select 'TUGRA_S ${id} ' || last_value || ' ' || is_called::int from ${q};`;
  if (it.mode === "full") return `select 'TUGRA_R ${id} ' || count(*) || ' full ' || coalesce(sum(h), 0) from (select ${rowHash} as h from ${q} tugra_row) s;`;
  const sum = (from: string): string => `(select coalesce(sum(h), 0) from (select ${rowHash} as h ${from}) x)`;
  const parts = [
    sum(`from ${q} tugra_row where (hashtextextended(tugra_row::text, 0) & ${SAMPLE_BUCKETS - 1}) = 0`),
    ...(it.pk.length > 0
      ? [
          sum(`from (select * from ${q} order by ${it.pk.map(qi).join(", ")} limit ${SAMPLE_PK_ROWS}) tugra_row`),
          sum(`from (select * from ${q} order by ${it.pk.map((c) => `${qi(c)} desc`).join(", ")} limit ${SAMPLE_PK_ROWS}) tugra_row`),
        ]
      : []),
  ];
  return `select 'TUGRA_R ${id} ' || (select count(*) from ${q}) || ' sampled ' || md5(concat_ws('|', ${parts.join(", ")}));`;
}

/** Exact counts and checksums for the tables asked for, and the position of the sequences asked for; one line each, in order. */
export function checkLines(db: DbSpec, dbName: string, items: CheckItem[]): string[] {
  return runSql(db, dbName, [...items.map(checkSql), `select 'TUGRA_END ${items.length}';`].join("\n"));
}

// ───────────────────────────── reading the output ─────────────────────────────

/** A reply that cannot be trusted: truncated, with a missing or wrong end line, or with a record that is not exactly one of the formats. */
export class InspectProtocolError extends Error {}

const H = "((?:[0-9a-f]{2})*)";
const FORMATS: Record<string, RegExp> = {
  TUGRA_DBTOTAL: /^TUGRA_DBTOTAL (\d+)$/,
  TUGRA_D: new RegExp(`^TUGRA_D ${H} ([01]) ([01])$`),
  TUGRA_C: /^TUGRA_C ([0-9a-f]{32})$/,
  TUGRA_X: new RegExp(`^TUGRA_X ${H} ${H} ${H}$`),
  TUGRA_TTOTAL: /^TUGRA_TTOTAL (\d+)$/,
  TUGRA_T: new RegExp(`^TUGRA_T ${H} ${H} ([rm]) (\\d+) ((?:[0-9a-f]{2})+(?:,(?:[0-9a-f]{2})+)*|-)$`),
  TUGRA_QTOTAL: /^TUGRA_QTOTAL (\d+)$/,
  TUGRA_Q: new RegExp(`^TUGRA_Q ${H} ${H}$`),
  TUGRA_R: new RegExp(`^TUGRA_R ${H} ${H} (\\d+) (full|sampled) (-?\\d+|[0-9a-f]{32})$`),
  TUGRA_S: new RegExp(`^TUGRA_S ${H} ${H} (-?\\d+) ([01])$`),
  TUGRA_END: /^TUGRA_END (\d+)$/,
};
const TOTALS = new Set(["TUGRA_DBTOTAL", "TUGRA_TTOTAL", "TUGRA_QTOTAL"]);

export interface Page {
  /** The count the cluster says it holds (for a listing), else null. */
  total: number | null;
  /** The records of the call, each as [kind, ...fields]. */
  records: string[][];
}

/**
 * Validate one call's whole output and return its records. Lines that do not start with `TUGRA_` (psql notices) are ignored; every line
 * that does must match its format, and the last one must be `TUGRA_END n` with n equal to the number of records read.
 */
export function readPage(output: string): Page {
  if (output.includes(AGENT_TRUNCATED)) throw new InspectProtocolError("the reply was cut off by the agent's output limit");
  let total: number | null = null;
  let end: number | null = null;
  const records: string[][] = [];
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("TUGRA_")) continue;
    if (end !== null) throw new InspectProtocolError("records after the end line");
    const kind = line.split(" ")[0];
    const re = FORMATS[kind];
    const m = re?.exec(line);
    if (!m) throw new InspectProtocolError(`a malformed ${kind in FORMATS ? kind : "TUGRA_"} record`);
    if (TOTALS.has(kind)) total = Number(m[1]);
    else if (kind === "TUGRA_END") end = Number(m[1]);
    else records.push([kind, ...m.slice(1)]);
  }
  if (end === null) throw new InspectProtocolError("the reply has no end line");
  if (end !== records.length) throw new InspectProtocolError(`the reply holds ${records.length} records, its end line says ${end}`);
  return { total, records };
}

export interface DbEntry { name: string; allowConn: boolean; template: boolean }
export interface ExtEntry { name: string; version: string; schema: string }
export interface TableEntry { schema: string; rel: string; kind: "r" | "m"; bytes: number; pk: string[] }
export interface SeqEntry { schema: string; rel: string }
export interface TableCheck { count: number; mode: "full" | "sampled"; checksum: string }
export interface SeqState { last: string; called: boolean }

export const dbEntries = (p: Page): DbEntry[] => p.records.filter((r) => r[0] === "TUGRA_D").map((r) => ({ name: unhex(r[1]), allowConn: r[2] === "1", template: r[3] === "1" }));
export const tableEntries = (p: Page): TableEntry[] =>
  p.records.filter((r) => r[0] === "TUGRA_T").map((r) => ({ schema: unhex(r[1]), rel: unhex(r[2]), kind: r[3] as "r" | "m", bytes: Number(r[4]), pk: r[5] === "-" ? [] : r[5].split(",").map(unhex) }));
export const seqEntries = (p: Page): SeqEntry[] => p.records.filter((r) => r[0] === "TUGRA_Q").map((r) => ({ schema: unhex(r[1]), rel: unhex(r[2]) }));
export function catalogOf(p: Page): { hash: string; extensions: ExtEntry[] } {
  const c = p.records.filter((r) => r[0] === "TUGRA_C");
  if (c.length !== 1) throw new InspectProtocolError("the catalog hash is missing or repeated");
  return { hash: c[0][1], extensions: p.records.filter((r) => r[0] === "TUGRA_X").map((r) => ({ name: unhex(r[1]), version: unhex(r[2]), schema: unhex(r[3]) })) };
}
/** The answers to a check call, in the order of the items asked; an answer for another item, or a missing one, is an error. */
export function checkResults(p: Page, items: CheckItem[]): Array<TableCheck | SeqState> {
  if (p.records.length !== items.length) throw new InspectProtocolError("the check answered for another number of items");
  return p.records.map((r, i) => {
    const it = items[i];
    if (r[1] !== hex(it.schema) || r[2] !== hex(it.rel)) throw new InspectProtocolError("the check answered for another item");
    if (it.kind === "seq") {
      if (r[0] !== "TUGRA_S") throw new InspectProtocolError("a sequence was answered as a table");
      return { last: r[3], called: r[4] === "1" } as SeqState;
    }
    if (r[0] !== "TUGRA_R" || r[4] !== it.mode) throw new InspectProtocolError("a table was answered as another kind");
    return { count: Number(r[3]), mode: it.mode, checksum: r[5] } as TableCheck;
  });
}

export const tableKey = (schema: string, rel: string): string => `${hex(schema)}.${hex(rel)}`;
