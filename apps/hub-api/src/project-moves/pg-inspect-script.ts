import { dbContainerName, type DbSpec } from "../databases/database-script";

/**
 * What a project move reads out of a Postgres cluster to prove a copy holds what its source held (pure: shell lines and a parser, no I/O).
 * The script runs on the host of ONE cluster (source or copy) and prints, for every database of the cluster:
 *
 *   TUGRA_DB <db> tables=<n> schema=<md5> exact=<n> exactsum=<md5> est=<n>
 *   TUGRA_EXT <db> <extension> <version>
 *   TUGRA_EST <db> <schema.table> <rows>      one per table at or above the size threshold (the planner's estimate, after an ANALYZE)
 *   TUGRA_ROW <db> <schema.table> <rows>      detail mode only: every table below the threshold, counted exactly
 *
 * `schema` is a hash over the catalogs (columns, constraints, indexes, views, routines, triggers, enums, sequences, policies, extension
 * names): owners, privileges and OIDs stay out of it, because a restore with --no-owner --no-acl changes those on purpose. Tables below the
 * threshold are counted exactly (`exactsum` hashes the sorted `table=count` lines); tables at or above it are estimated from the planner's
 * statistics and labelled so. The output never carries a row's value.
 */

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** Tables smaller than this are counted exactly; larger ones are estimated (and said so). */
export const EXACT_COUNT_BELOW_BYTES = 512 * 1024 * 1024;
/** A table estimate may differ this much between source and copy (the planner samples). */
export const ESTIMATE_TOLERANCE = 0.2;
/** …and at least this many rows before the tolerance counts (a tiny table's estimate is noise). */
export const ESTIMATE_FLOOR_ROWS = 1000;
/** How many estimated tables / detail rows one database prints (the agent's output is capped). */
const MAX_EST = 150;
const MAX_ROWS = 400;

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

/** The user tables a count is made of: ordinary tables (a partition is one; its parent is not, so no row counts twice) and materialized views. */
const COUNTED = `from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'm') and c.relpersistence <> 't' and ${USER_REL}`;

/** The SQL one database runs (psql, one session: the counts go through a temporary table). */
function inspectSql(exactBelow: number, detail: boolean): string {
  return `
create temp table tugra_cnt(t text, c bigint);
select format('insert into tugra_cnt select %L, count(*) from %I.%I', quote_ident(n.nspname) || '.' || quote_ident(c.relname), n.nspname, c.relname) ${COUNTED} and pg_relation_size(c.oid) < ${exactBelow} \\gexec
select format('analyze %I.%I', n.nspname, c.relname) ${COUNTED} and pg_relation_size(c.oid) >= ${exactBelow} \\gexec
create temp table tugra_est as select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as t, greatest(c.reltuples, 0)::bigint as c ${COUNTED} and pg_relation_size(c.oid) >= ${exactBelow};
select 'TUGRA_DB ' || current_database() || ' tables=' || ((select count(*) from tugra_cnt) + (select count(*) from tugra_est)) || ' schema=' || (${SCHEMA_HASH_SQL.trim()}) || ' exact=' || (select count(*) from tugra_cnt) || ' exactsum=' || (select md5(coalesce(string_agg(t || '=' || c, ',' order by md5(t)), '')) from tugra_cnt) || ' est=' || (select count(*) from tugra_est);
select 'TUGRA_EXT ' || current_database() || ' ' || extname || ' ' || extversion from pg_extension order by extname;
select 'TUGRA_EST ' || current_database() || ' ' || t || ' ' || c from (select * from tugra_est order by c desc, t limit ${MAX_EST}) x order by t;
${detail ? `select 'TUGRA_ROW ' || current_database() || ' ' || t || ' ' || c from (select * from tugra_cnt order by t limit ${MAX_ROWS}) x;` : ""}
`.trimStart();
}

/** psql inside the cluster's container, as its own login. */
const psql = (db: DbSpec, args: string, stdin = false): string =>
  `docker exec${stdin ? " -i" : ""} -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} psql -X -q -At -v ON_ERROR_STOP=1 -U ${shq(db.credentials.username)} ${args}`;

const NAME_GUARD = `case "$__d" in ''|*[!A-Za-z0-9_.-]*) echo "TUGRA_BAD_DB_NAME" >&2; exit 4;; esac`;

/** Lines that print the facts above for every database of the cluster (templates left out). Read-only apart from the planner statistics. */
export function pgInspectLines(db: DbSpec, opts: { exactBelow?: number; detail?: boolean } = {}): string[] {
  const sql = inspectSql(opts.exactBelow ?? EXACT_COUNT_BELOW_BYTES, opts.detail === true);
  return [
    `__sql=${shq(sql)}`,
    // a cluster that cannot be listed or read is an error, never an empty answer ("no database" would read as "everything is missing")
    `__dbs=$(${psql(db, `-d ${shq(db.credentials.database)} -c ${shq("select datname from pg_database where not datistemplate and datallowconn order by 1")}`)}) || { echo "TUGRA_UNREADABLE: the databases of the cluster could not be listed" >&2; exit 3; }`,
    `[ -n "$__dbs" ] || { echo "TUGRA_UNREADABLE: the cluster lists no database" >&2; exit 3; }`,
    `for __d in $__dbs; do`,
    `  ${NAME_GUARD}`,
    `  printf '%s\\n' "$__sql" | ${psql(db, `-d "$__d" -f -`, true)} || { echo "TUGRA_UNREADABLE: $__d could not be read" >&2; exit 3; }`,
    `done`,
  ];
}

// ───────────────────────────── reading the output ─────────────────────────────

export interface InspectedDb {
  name: string;
  tables: number;
  schema: string;
  exact: number;
  exactSum: string;
  /** How many tables are at or above the size threshold (only the largest few are listed in `est`). */
  estCount: number;
  /** Table -> estimated rows (tables at or above the size threshold). */
  est: Record<string, number>;
  /** Table -> exact rows (detail mode only). */
  rows: Record<string, number>;
  extensions: Array<{ name: string; version: string }>;
}

/** Parse the output of {@link pgInspectLines}. Lines of any other kind are ignored; a cluster that printed none yields no databases. */
export function parseInspect(output: string): Record<string, InspectedDb> {
  const out: Record<string, InspectedDb> = {};
  const db = (name: string): InspectedDb => (out[name] ??= { name, tables: 0, schema: "", exact: 0, exactSum: "", estCount: 0, est: {}, rows: {}, extensions: [] });
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const p = line.split(" ");
    if (p[0] === "TUGRA_DB" && p.length >= 7) {
      const kv = Object.fromEntries(p.slice(2).map((x) => x.split("=") as [string, string]));
      const d = db(p[1]);
      d.tables = Number(kv.tables);
      d.schema = kv.schema ?? "";
      d.exact = Number(kv.exact);
      d.exactSum = kv.exactsum ?? "";
      d.estCount = Number(kv.est ?? 0);
    } else if (p[0] === "TUGRA_EXT" && p.length >= 4) db(p[1]).extensions.push({ name: p[2], version: p[3] });
    else if (p[0] === "TUGRA_EST" && p.length >= 4) db(p[1]).est[p[2]] = Number(p[3]);
    else if (p[0] === "TUGRA_ROW" && p.length >= 4) db(p[1]).rows[p[2]] = Number(p[3]);
  }
  return out;
}
