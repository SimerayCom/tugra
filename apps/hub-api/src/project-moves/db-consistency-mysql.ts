/**
 * Row 20 of the move matrix for MySQL / MariaDB: after the restore, compare the copy with the source UNDER A WRITE FENCE (db-fence-other.ts),
 * so nothing changes between the two reads. Two kinds of read, both run INSIDE each database's container (only counts and digests come back):
 *
 *  - the INVENTORY (one command): every base table, a digest of each part of the schema's FULL definitions (columns with their defaults,
 *    indexes, view bodies, routine bodies, trigger actions, events), who defines each view / routine / trigger / event, and the accounts
 *    (a digest of plugin + authentication string + grants, so a password that differs is a difference, and no secret leaves the server);
 *  - the TABLE DIGESTS (commands of at most {@link TABLES_PER_READ} tables, so each answer stays far under the agent's 64 KiB output cap): for
 *    each table the exact `COUNT(*)` and a digest of ALL its rows, read in primary-key order (every column, in position order, for a table
 *    without one). An estimate is never part of the decision.
 *
 * Printed, tab separated: `T <table>`, `H <group> <digest>`, `D <kind> <name> <definer>`, `N users <ok|no>`, `U <account> <digest>`,
 * `C <table> <count> <digest>`; and `TUGRA_FP_DONE` at the very end. A read that fails, a table that cannot be read, a name the script will
 * not quote, or an answer without its end marker is a failure of the check, never a pass.
 */
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { MYSQL_SYSTEM_USERS } from "../backups/mysql-move";
import { FP_DONE, MAX_MISMATCHES, emptySummary, fingerprintLines, plainName, type ConsistencyOutcome } from "./db-consistency-types";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const PLAIN_DB = /^[A-Za-z0-9_]{1,64}$/;
const PLAIN_TABLE = /^[A-Za-z0-9_$-]{1,64}$/;
const systemList = MYSQL_SYSTEM_USERS.map((u) => `'${u}'`).join(",");

/** Tables read per command: 100 lines of about 150 bytes stay near 15 KiB, a quarter of the agent's output cap. */
export const TABLES_PER_READ = 100;
/** The parts of the schema that are digested, each of which must be present on both sides. */
export const MYSQL_SCHEMA_GROUPS = ["columns", "indexes", "views", "routines", "triggers", "events", "foreign_keys", "checks"] as const;
/** Digests of the server's role machinery (who has which role, which roles a login starts with), compared with the accounts. */
export const MYSQL_ACCOUNT_GROUPS = ["rolemap", "defaultroles"] as const;

export interface MysqlInventory {
  tables: string[];
  badNames: string[];
  hashes: Map<string, string>;
  definers: Map<string, string>;
  /** Keys that were printed twice (a table, a group, an object or an account named twice): an answer that contradicts itself is no answer. */
  duplicates: string[];
  /** Every account of the server as `user@host`, system accounts too (who could be a definer). */
  accounts: Set<string>;
  /** account -> digest; null when the accounts could not be read. */
  users: Map<string, string> | null;
  done: boolean;
}
export interface MysqlDigests {
  /** table -> exact count and the digest of its rows */
  tables: Map<string, { rows: number; digest: string }>;
  done: boolean;
}

/** The shell prelude of both bodies: the login is captured BEFORE any function can shadow `$2` (a function's own arguments are `$1`, `$2`...). */
function prelude(db: string): string[] {
  return [
    `D=${shq(db)}; LOGIN="$2"; C=$(command -v mariadb || command -v mysql); T=$(printf '\\t'); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"; q=$(printf '\\140')`,
    `a() { "$C" -u"$LOGIN" --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4 -N -B "$@"; }; r() { MYSQL_PWD="$P" "$C" -uroot --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4 -N -B "$@"; }`,
    `h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d" " -f1; elif command -v md5sum >/dev/null 2>&1; then md5sum | cut -d" " -f1; else cksum | tr " " "-"; fi; }`,
    `fail() { echo "TUGRA_FP_ERROR: $1" >&2; exit 1; }; export LC_ALL=C`,
  ];
}

/**
 * The role machinery, inside the `users are readable` branch: MariaDB's roles (accounts with is_role = 'Y', their grants digested like a login's),
 * who holds which role and each login's default role; MySQL 8's default roles (its roles are accounts, and their membership is in SHOW GRANTS).
 * A table the server does not have is the digest of nothing; one it has must answer.
 */
function accountExtras(engine: "MYSQL" | "MARIADB"): string[] {
  const has = (table: string) => `[ "$(r -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'mysql' AND table_name = '${table}'")" = 1 ]`;
  const group = (name: string, table: string, query: string) =>
    `  if ${has(table)}; then o=$(r -e "${query}") || fail ${name}; else o=""; fi; x=$(printf '%s\\n' "$o" | h); printf 'TUGRA_FP\\tH\\t${name}\\t%s\\n' "$x"`;
  if (engine === "MARIADB") {
    return [
      `  ro=$(r -e "SELECT CONCAT(QUOTE(user), CHAR(64), QUOTE(host)) FROM mysql.user WHERE is_role = 'Y' AND user NOT IN (${systemList}) ORDER BY user, host") || fail roles`,
      `  while IFS= read -r x; do [ -n "$x" ] || continue; g=$(r -e "SHOW GRANTS FOR $x" 2>/dev/null) || fail grants; g=$(printf '%s\\n' "$g" | sort | h); printf 'TUGRA_FP\\tU\\trole:%s\\t%s\\n' "$x" "$g"; done <<TUGRA_EOF`,
      `$ro`,
      `TUGRA_EOF`,
      group("rolemap", "roles_mapping", "SELECT user, host, role, admin_option FROM mysql.roles_mapping ORDER BY user, host, role"),
      `  o=$(r -e "SELECT CONCAT(QUOTE(user), CHAR(64), QUOTE(host)), default_role FROM mysql.user WHERE is_role = 'N' AND user <> '' AND default_role <> '' ORDER BY user, host") || fail defaultroles; x=$(printf '%s\\n' "$o" | h); printf 'TUGRA_FP\\tH\\tdefaultroles\\t%s\\n' "$x"`,
    ];
  }
  return [
    `  printf 'TUGRA_FP\\tH\\trolemap\\t%s\\n' "$(printf '' | h)"`, // MySQL: a role's members are in their SHOW GRANTS, already part of every account's digest
    group("defaultroles", "default_roles", "SELECT CONCAT(QUOTE(user), CHAR(64), QUOTE(host)), CONCAT(QUOTE(default_role_user), CHAR(64), QUOTE(default_role_host)) FROM mysql.default_roles ORDER BY user, host, default_role_user, default_role_host"),
  ];
}

/** `$1` database, `$2` the application login (its password is MYSQL_PWD in the environment of `docker exec`). */
export function mysqlInventoryBody(engine: "MYSQL" | "MARIADB", db: string): string {
  if (!PLAIN_DB.test(db)) throw new Error("the database name cannot be checked");
  const inDb = (col: string) => `${col} = '${db}'`;
  const groups: Record<(typeof MYSQL_SCHEMA_GROUPS)[number], string> = {
    columns: `SELECT table_name, column_name, ordinal_position, column_type, is_nullable, IFNULL(column_default, '<NULL>'), extra, IFNULL(generation_expression, ''), IFNULL(character_set_name, ''), IFNULL(collation_name, '') FROM information_schema.columns WHERE ${inDb("table_schema")} ORDER BY table_name, ordinal_position`,
    indexes: `SELECT table_name, index_name, seq_in_index, IFNULL(column_name, ''), IFNULL(sub_part, ''), non_unique, index_type FROM information_schema.statistics WHERE ${inDb("table_schema")} ORDER BY table_name, index_name, seq_in_index`,
    views: `SELECT table_name, view_definition, check_option, is_updatable, security_type FROM information_schema.views WHERE ${inDb("table_schema")} ORDER BY table_name`,
    routines: `SELECT routine_type, routine_name, IFNULL(data_type, ''), IFNULL(routine_definition, ''), is_deterministic, sql_data_access, security_type FROM information_schema.routines WHERE ${inDb("routine_schema")} ORDER BY routine_type, routine_name`,
    triggers: `SELECT trigger_name, event_object_table, action_timing, event_manipulation, action_orientation, action_statement FROM information_schema.triggers WHERE ${inDb("trigger_schema")} ORDER BY trigger_name`,
    foreign_keys: `SELECT k.table_name, k.constraint_name, k.ordinal_position, k.column_name, IFNULL(k.referenced_table_schema, ''), IFNULL(k.referenced_table_name, ''), IFNULL(k.referenced_column_name, ''), r.update_rule, r.delete_rule FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name WHERE ${inDb("k.table_schema")} AND k.referenced_table_name IS NOT NULL ORDER BY k.table_name, k.constraint_name, k.ordinal_position`,
    checks: "", // read below: only a server that has check constraints can be asked
    events: `SELECT event_name, status, on_completion, IFNULL(event_definition, ''), IFNULL(interval_value, ''), IFNULL(interval_field, ''), event_type FROM information_schema.events WHERE ${inDb("event_schema")} ORDER BY event_name`,
  };
  // a routine is a PROCEDURE or a FUNCTION: both may carry one name, so the type is part of who it is
  const definers = [
    `SELECT 'view', table_name, definer FROM information_schema.views WHERE ${inDb("table_schema")}`,
    `SELECT 'routine', CONCAT(routine_type, ':', routine_name), definer FROM information_schema.routines WHERE ${inDb("routine_schema")}`,
    `SELECT 'trigger', trigger_name, definer FROM information_schema.triggers WHERE ${inDb("trigger_schema")}`,
    `SELECT 'event', event_name, definer FROM information_schema.events WHERE ${inDb("event_schema")}`,
  ].join(" UNION ALL ");
  // MySQL keeps the hash in authentication_string and shows no hash in a grant; MariaDB's GRANT USAGE line carries it, so its grants are
  // digested whole. Either way the digest is made in the container: nothing secret is ever printed.
  return [
    ...prelude(db),
    `t=$(a -e "SELECT table_name FROM information_schema.tables WHERE ${inDb("table_schema")} AND table_type = 'BASE TABLE' ORDER BY table_name") || fail tables`,
    `printf '%s\\n' "$t" | while IFS= read -r n; do [ -n "$n" ] || continue; case "$n" in *[!A-Za-z0-9_$-]*) printf 'TUGRA_FP\\tB\\t%s\\n' "$n";; *) printf 'TUGRA_FP\\tT\\t%s\\n' "$n";; esac; done`,
    ...MYSQL_SCHEMA_GROUPS.map((g) =>
      g === "checks"
        ? // check constraints exist from MySQL 8.0.16 and MariaDB 10.2.1: a server without the table has none (the digest of nothing); one that has it must answer
          `if [ "$(a -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'information_schema' AND table_name = 'CHECK_CONSTRAINTS'")" = 1 ]; then o=$(a -e "SELECT constraint_name, check_clause FROM information_schema.check_constraints WHERE ${inDb("constraint_schema")} ORDER BY constraint_name") || fail checks; else o=""; fi; x=$(printf '%s\\n' "$o" | h); printf 'TUGRA_FP\\tH\\tchecks\\t%s\\n' "$x"`
        : `o=$(a -e "${groups[g]}") || fail ${g}; x=$(printf '%s\\n' "$o" | h); printf 'TUGRA_FP\\tH\\t${g}\\t%s\\n' "$x"`,
    ),
    `o=$(a -e "${definers}") || fail definers; printf '%s\\n' "$o" | while IFS="$T" read -r k n d; do [ -n "$k" ] && printf 'TUGRA_FP\\tD\\t%s\\t%s\\t%s\\n' "$k" "$n" "$d"; done`,
    `k=$(r -e "SELECT CONCAT(user, CHAR(64), host) FROM mysql.user" 2>/dev/null) && printf '%s\\n' "$k" | while IFS= read -r x; do [ -n "$x" ] && printf 'TUGRA_FP\\tK\\t%s\\n' "$x"; done`,
    `if u=$(r -e "SELECT CONCAT(QUOTE(user), CHAR(64), QUOTE(host)), IFNULL(plugin, ''), IFNULL(authentication_string, '') FROM mysql.user WHERE user <> '' AND user NOT IN (${systemList})${engine === "MARIADB" ? " AND is_role = 'N'" : ""} ORDER BY user, host" 2>/dev/null); then`,
    `  printf 'TUGRA_FP\\tN\\tusers\\tok\\n'`,
    // no pipe into the loop: a failure inside it must end THIS script (a subshell's exit would let it print its end marker over a half answer)
    `  while IFS="$T" read -r x pl au; do [ -n "$x" ] || continue; g=$(r -e "SHOW GRANTS FOR $x" 2>/dev/null) || fail grants; g=$(printf '%s\\n' "$g" | sort | h); printf 'TUGRA_FP\\tU\\t%s\\t%s\\n' "$x" "$(printf '%s|%s|%s' "$pl" "$au" "$g" | h)"; done <<TUGRA_EOF`,
    `$u`,
    `TUGRA_EOF`,
    ...accountExtras(engine),
    `else printf 'TUGRA_FP\\tN\\tusers\\tno\\n'; fi`,
    `echo ${FP_DONE}`,
  ].join("\n");
}

/** `$1` database, `$2` the application login, `$3` the comma-separated tables to read. */
export function mysqlDigestBody(db: string): string {
  if (!PLAIN_DB.test(db)) throw new Error("the database name cannot be checked");
  return [
    ...prelude(db),
    `rcf=$(mktemp 2>/dev/null || echo "/tmp/.tugrafp.$$"); trap 'rm -f "$rcf"' EXIT`,
    `OLDIFS=$IFS; IFS=,; set -- $3; IFS=$OLDIFS`,
    `for n in "$@"; do`,
    `  case "$n" in ''|*[!A-Za-z0-9_$-]*) fail "table name";; esac`,
    `  pk=$(a -e "SELECT GROUP_CONCAT(CONCAT(CHAR(96), column_name, CHAR(96)) ORDER BY seq_in_index SEPARATOR ',') FROM information_schema.statistics WHERE table_schema = '$D' AND table_name = '$n' AND index_name = 'PRIMARY'") || fail pk`,
    `  case "$pk" in ''|NULL) nc=$(a -e "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = '$D' AND table_name = '$n'") || fail columns; ord=1; i=2; while [ "$i" -le "$nc" ]; do ord="$ord,$i"; i=$((i+1)); done;; *) ord="$pk";; esac`,
    `  cnt=$(a -e "SELECT COUNT(*) FROM \${q}$D\${q}.\${q}$n\${q}") || fail count`,
    `  dg=$( { a -e "SELECT * FROM \${q}$D\${q}.\${q}$n\${q} ORDER BY $ord"; echo $? > "$rcf"; } | h )`,
    `  [ "$(cat "$rcf" 2>/dev/null)" = 0 ] || fail rows`,
    `  printf 'TUGRA_FP\\tC\\t%s\\t%s\\t%s\\n' "$n" "$cnt" "$dg"`,
    `done`,
    `echo ${FP_DONE}`,
  ].join("\n");
}

function exec(db: DbSpec, body: string, args: string[]): string {
  if (db.engine !== "MYSQL" && db.engine !== "MARIADB") throw new Error("not a MySQL / MariaDB database");
  // the password reaches `docker exec` through the caller's environment, never as an argument of the docker client
  return `MYSQL_PWD=${shq(db.credentials.password)} docker exec -e MYSQL_PWD ${dbContainerName(db)} sh -c ${shq(body)} tugra-fp ${args.map(shq).join(" ")}`;
}

export function mysqlInventoryCommand(db: DbSpec): string {
  const engine = db.engine as "MYSQL" | "MARIADB";
  return exec(db, mysqlInventoryBody(engine, db.credentials.database), [db.credentials.database, db.credentials.username]);
}

export function mysqlDigestCommand(db: DbSpec, tables: string[]): string {
  if (tables.length === 0 || tables.length > TABLES_PER_READ || tables.some((t) => !PLAIN_TABLE.test(t))) throw new Error("a table list the check cannot read");
  return exec(db, mysqlDigestBody(db.credentials.database), [db.credentials.database, db.credentials.username, tables.join(",")]);
}

export function parseMysqlInventory(output: string): MysqlInventory {
  const inv: MysqlInventory = { tables: [], badNames: [], hashes: new Map(), definers: new Map(), duplicates: [], accounts: new Set(), users: null, done: output.includes(FP_DONE) };
  let usersOk = false;
  for (const f of fingerprintLines(output)) {
    if (f[0] === "T" && f.length >= 2) {
      if (inv.tables.includes(f[1])) inv.duplicates.push(`table ${plainName(f[1])}`);
      inv.tables.push(f[1]);
    } else if (f[0] === "B" && f.length >= 2) inv.badNames.push(plainName(f[1]));
    else if (f[0] === "H" && f.length >= 3) {
      if (inv.hashes.has(f[1])) inv.duplicates.push(`${f[1]}`);
      inv.hashes.set(f[1], f[2]);
    } else if (f[0] === "D" && f.length >= 4) {
      const key = `${f[1]} ${plainName(f[2])}`;
      if (inv.definers.has(key)) inv.duplicates.push(key); // a name printed twice cannot be told apart: it is no longer who defines what
      inv.definers.set(key, f[3]);
    }
    else if (f[0] === "K" && f.length >= 2) inv.accounts.add(f[1]);
    else if (f[0] === "N" && f[1] === "users") usersOk = f[2] === "ok";
    else if (f[0] === "U" && f.length >= 3) {
      if (inv.users?.has(f[1])) inv.duplicates.push(`account ${plainName(f[1])}`);
      (inv.users ??= new Map()).set(f[1], f[2]);
    }
  }
  if (usersOk && !inv.users) inv.users = new Map();
  if (!usersOk) inv.users = null;
  return inv;
}

export function parseMysqlDigests(output: string): MysqlDigests {
  const d: MysqlDigests = { tables: new Map(), done: output.includes(FP_DONE) };
  for (const f of fingerprintLines(output)) if (f[0] === "C" && f.length >= 4) d.tables.set(f[1], { rows: Number(f[2]), digest: f[3] });
  return d;
}

/** Orphan definers (an account the SOURCE does not have either) map to this account when the owner accepted it; see the DEFINER notes in mysql-move.ts. */
export interface DefinerPolicy {
  /** `user@host` the objects of a missing definer belong to after the move; null = none accepted. */
  orphanTo: string | null;
}

export function compareMysql(src: MysqlInventory, dst: MysqlInventory, srcRows: MysqlDigests, dstRows: MysqlDigests, policy: DefinerPolicy = { orphanTo: null }): ConsistencyOutcome {
  const bad: string[] = [];
  const out = emptySummary();
  let countsOk = true;
  let schemaOk = true;
  let usersOk = true;
  const say = (kind: "counts" | "schema" | "users", s: string) => {
    if (kind === "counts") countsOk = false;
    else if (kind === "schema") schemaOk = false;
    else usersOk = false;
    if (bad.length < MAX_MISMATCHES) bad.push(s);
  };
  if (!src.done || !dst.done || !srcRows.done || !dstRows.done) say("counts", "a check did not run to its end");
  for (const n of [...src.badNames, ...dst.badNames]) say("counts", `table ${n} has a name the check cannot read`);
  for (const [side, inv] of [["source", src], ["copy", dst]] as const) for (const k of inv.duplicates) say("schema", `${k} is listed twice by the ${side}`);
  const dstSet = new Set(dst.tables);
  for (const name of src.tables) {
    out.objects++;
    const s = srcRows.tables.get(name);
    const d = dstRows.tables.get(name);
    if (!dstSet.has(name)) {
      say("counts", `table ${name} is missing on the copy`);
      continue;
    }
    if (!s || !d || !(s.rows >= 0) || !(d.rows >= 0) || !s.digest || !d.digest) {
      say("counts", `table ${name} could not be read completely`);
      continue;
    }
    out.exactObjects++;
    out.rows += s.rows;
    if (s.rows !== d.rows) say("counts", `table ${name}: ${s.rows} rows on the source, ${d.rows} on the copy`);
    else if (s.digest !== d.digest) say("counts", `table ${name}: the same ${s.rows} rows, but their content differs`);
  }
  const srcSet = new Set(src.tables);
  for (const name of dst.tables) if (!srcSet.has(name)) say("counts", `table ${name} is on the copy but not on the source`);
  out.schemaChecked = true;
  for (const g of MYSQL_SCHEMA_GROUPS) {
    const a = src.hashes.get(g);
    const b = dst.hashes.get(g);
    if (!a || !b) say("schema", `the ${g} could not be read`);
    else if (a !== b) say("schema", `the ${g} of the copy differ from the source's`);
  }
  // who defines what: an object keeps its definer; an object of an account that never existed on the source belongs to the account the owner accepted, never to root
  for (const [k, definer] of src.definers) {
    const d = dst.definers.get(k);
    if (d === undefined) say("schema", `${k} is missing on the copy`);
    else if (d !== definer) {
      const orphan = src.accounts.size > 0 && !src.accounts.has(definer);
      if (orphan && policy.orphanTo && d === policy.orphanTo) out.definersRewritten++;
      else say("schema", `${k}: defined by ${definer} on the source, by ${d} on the copy`);
    }
  }
  if (!src.users || !dst.users) {
    say("users", "the accounts could not be read, so they could not be checked");
  } else {
    out.usersChecked = true;
    out.users = src.users.size;
    for (const g of MYSQL_ACCOUNT_GROUPS) {
      const a = src.hashes.get(g);
      const b = dst.hashes.get(g);
      if (!a || !b) say("users", `the ${g} could not be read`);
      else if (a !== b) say("users", `the ${g} of the copy differ from the source's`);
    }
    for (const [acct, digest] of src.users) {
      if (!dst.users.has(acct)) say("users", `account ${acct} is missing on the copy`);
      else if (dst.users.get(acct) !== digest) say("users", `account ${acct}: its password, plugin or grants differ on the copy`);
    }
  }
  return { ok: countsOk && schemaOk && usersOk, countsOk, schemaOk, usersOk, summary: out, mismatches: bad };
}
