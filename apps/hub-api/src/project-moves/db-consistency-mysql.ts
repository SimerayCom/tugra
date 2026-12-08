/**
 * Row 20 of the move matrix for MySQL / MariaDB: after the restore, compare the copy with the source, table by table and by
 * `information_schema`, and the accounts. The check script runs INSIDE each database's container (nothing is carried through the hub but
 * the lines it prints), reads the schema as the database's own user, and the accounts as root (the container's own root password
 * variable; a server whose root login does not work reports its accounts as not checked, never as matching).
 *
 * What is printed, tab separated, one fact per line:
 *   T <table> <rows> <x|e|u>   rows of one table: x counted exactly, e the engine's estimate, u not counted (a name the script will not quote)
 *   H <group> <digest>         columns, indexes, views, routines, triggers, events: a digest of their definitions (never the text)
 *   D <kind> <name> <definer>  who each view, routine, trigger and event is defined by
 *   N users <ok|no>           whether the accounts could be read
 *   U <account> <digest>       one per account: its plugin and its grants with the password hash taken out, as a digest
 *
 * Tables under {@link EXACT_ROWS_BELOW} estimated rows are counted exactly. The copy is told which tables the source counted exactly
 * (`list` mode), so both sides count the same ones the same way and an exact count is never compared with an estimate.
 */
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { MYSQL_SYSTEM_USERS } from "../backups/mysql-move";
import { EXACT_ROWS_BELOW, FP_DONE, MAX_MISMATCHES, emptySummary, estimatesAgree, fingerprintLines, plainName, type ConsistencyOutcome } from "./db-consistency-types";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const PLAIN_DB = /^[A-Za-z0-9_]{1,64}$/;
const systemList = MYSQL_SYSTEM_USERS.map((u) => `'${u}'`).join(",");

export interface MysqlFingerprint {
  tables: Map<string, { rows: number; kind: "x" | "e" | "u" }>;
  hashes: Map<string, string>;
  definers: Map<string, string>;
  users: Map<string, string> | null;
  done: boolean;
}

/**
 * The script (in-container `sh`): `$1` database, `$2` the application login, `$3` mode (`auto` or `list`), `$4` the threshold (auto) or the
 * comma-separated tables to count exactly (list). The login's password is MYSQL_PWD in the environment of `docker exec`.
 */
export function mysqlFingerprintBody(engine: "MYSQL" | "MARIADB", db: string): string {
  if (!PLAIN_DB.test(db)) throw new Error("the database name cannot be checked");
  const stats = engine === "MYSQL" ? "SET SESSION information_schema_stats_expiry = 0; " : "";
  const inDb = (col: string) => `${col} = '${db}'`;
  const groups: Array<[string, string]> = [
    ["columns", `SELECT table_name, column_name, ordinal_position, column_type, is_nullable, extra, IFNULL(character_set_name, ''), IFNULL(collation_name, '') FROM information_schema.columns WHERE ${inDb("table_schema")} ORDER BY table_name, ordinal_position`],
    ["indexes", `SELECT table_name, index_name, seq_in_index, IFNULL(column_name, ''), non_unique, index_type FROM information_schema.statistics WHERE ${inDb("table_schema")} ORDER BY table_name, index_name, seq_in_index`],
    ["views", `SELECT table_name, security_type FROM information_schema.views WHERE ${inDb("table_schema")} ORDER BY table_name`],
    ["routines", `SELECT routine_type, routine_name FROM information_schema.routines WHERE ${inDb("routine_schema")} ORDER BY routine_type, routine_name`],
    ["triggers", `SELECT trigger_name, event_object_table, action_timing, event_manipulation FROM information_schema.triggers WHERE ${inDb("trigger_schema")} ORDER BY trigger_name`],
    ["events", `SELECT event_name, status FROM information_schema.events WHERE ${inDb("event_schema")} ORDER BY event_name`],
  ];
  const definers = [
    `SELECT 'view', table_name, definer FROM information_schema.views WHERE ${inDb("table_schema")}`,
    `SELECT 'routine', routine_name, definer FROM information_schema.routines WHERE ${inDb("routine_schema")}`,
    `SELECT 'trigger', trigger_name, definer FROM information_schema.triggers WHERE ${inDb("trigger_schema")}`,
    `SELECT 'event', event_name, definer FROM information_schema.events WHERE ${inDb("event_schema")}`,
  ].join(" UNION ALL ");
  const tab = `printf '\\t'`;
  return [
    `C=$(command -v mariadb || command -v mysql); T=$(${tab}); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"`,
    `a() { "$C" -u"$2" --protocol=TCP -h127.0.0.1 -N -B "$@"; }; r() { MYSQL_PWD="$P" "$C" -uroot --protocol=TCP -h127.0.0.1 -N -B "$@"; }`,
    `h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d" " -f1; elif command -v md5sum >/dev/null 2>&1; then md5sum | cut -d" " -f1; else cksum | tr " " "-"; fi; }`,
    `fail() { echo "TUGRA_FP_ERROR: $1" >&2; exit 1; }; export LC_ALL=C`,
    // tables and their rows
    `t=$(a -e "${stats}SELECT table_name, IFNULL(table_rows, 0) FROM information_schema.tables WHERE ${inDb("table_schema")} AND table_type = 'BASE TABLE' ORDER BY table_name") || fail tables`,
    `q=$(printf '\\140')`,
    `printf '%s\\n' "$t" | while IFS="$T" read -r n est; do`,
    `  [ -n "$n" ] || continue`,
    `  case "$n" in *[!A-Za-z0-9_]*) printf 'TUGRA_FP\\tT\\t%s\\t-1\\tu\\n' "$n"; continue;; esac`,
    `  case "$est" in ''|*[!0-9]*) est=0;; esac`,
    `  if [ "$3" = list ]; then case ",$4," in *",$n,"*) exact=1;; *) exact=0;; esac; elif [ "$est" -lt "$4" ]; then exact=1; else exact=0; fi`,
    `  if [ "$exact" = 1 ]; then c=$(a -e "SELECT COUNT(*) FROM \${q}$1\${q}.\${q}$n\${q}" 2>/dev/null) && printf 'TUGRA_FP\\tT\\t%s\\t%s\\tx\\n' "$n" "$c" || printf 'TUGRA_FP\\tT\\t%s\\t-1\\tu\\n' "$n"; else printf 'TUGRA_FP\\tT\\t%s\\t%s\\te\\n' "$n" "$est"; fi`,
    `done`,
    // schema digests
    ...groups.map(([g, sql]) => `o=$(a -e "${sql}") || fail ${g}; x=$(printf '%s\\n' "$o" | h); printf 'TUGRA_FP\\tH\\t${g}\\t%s\\n' "$x"`),
    `o=$(a -e "${definers}") || fail definers; printf '%s\\n' "$o" | while IFS="$T" read -r k n d; do [ -n "$k" ] && printf 'TUGRA_FP\\tD\\t%s\\t%s\\t%s\\n' "$k" "$n" "$d"; done`,
    // accounts (root)
    `if u=$(r -e "SELECT CONCAT(QUOTE(user), CHAR(64), QUOTE(host)), IFNULL(plugin, '') FROM mysql.user WHERE user <> '' AND user NOT IN (${systemList})${engine === "MARIADB" ? " AND is_role = 'N'" : ""} ORDER BY user, host" 2>/dev/null); then`,
    `  printf 'TUGRA_FP\\tN\\tusers\\tok\\n'`,
    `  printf '%s\\n' "$u" | while IFS="$T" read -r x pl; do [ -n "$x" ] || continue; g=$(r -e "SHOW GRANTS FOR $x" 2>/dev/null | sed -E 's/ IDENTIFIED (BY|VIA|WITH).*$//' | sort | h); printf 'TUGRA_FP\\tU\\t%s\\t%s\\n' "$x" "$(printf '%s|%s' "$pl" "$g" | h)"; done`,
    `else printf 'TUGRA_FP\\tN\\tusers\\tno\\n'; fi`,
    `echo ${FP_DONE}`,
  ].join("\n");
}

export type MysqlMode = { kind: "auto"; below: number } | { kind: "list"; tables: string[] };

/** The command (on the database's own server) that prints the fingerprint. */
export function mysqlFingerprintCommand(db: DbSpec, mode: MysqlMode = { kind: "auto", below: EXACT_ROWS_BELOW }): string {
  if (db.engine !== "MYSQL" && db.engine !== "MARIADB") throw new Error("not a MySQL / MariaDB database");
  const { username, password, database } = db.credentials;
  const arg = mode.kind === "auto" ? ["auto", String(Math.floor(mode.below))] : ["list", mode.tables.join(",")];
  return `docker exec -e MYSQL_PWD=${shq(password)} ${dbContainerName(db)} sh -c ${shq(mysqlFingerprintBody(db.engine, database))} tugra-fp ${shq(database)} ${shq(username)} ${arg.map(shq).join(" ")}`;
}

export function parseMysqlFingerprint(output: string): MysqlFingerprint {
  const fp: MysqlFingerprint = { tables: new Map(), hashes: new Map(), definers: new Map(), users: null, done: output.includes(FP_DONE) };
  let usersOk = false;
  for (const f of fingerprintLines(output)) {
    if (f[0] === "T" && f.length >= 4) fp.tables.set(plainName(f[1]), { rows: Number(f[2]), kind: f[3] === "x" || f[3] === "e" ? f[3] : "u" });
    else if (f[0] === "H" && f.length >= 3) fp.hashes.set(f[1], f[2]);
    else if (f[0] === "D" && f.length >= 4) fp.definers.set(`${f[1]} ${plainName(f[2])}`, f[3]);
    else if (f[0] === "N" && f[1] === "users") usersOk = f[2] === "ok";
    else if (f[0] === "U" && f.length >= 3) (fp.users ??= new Map()).set(f[1], f[2]);
  }
  if (usersOk && !fp.users) fp.users = new Map(); // readable and none
  if (!usersOk) fp.users = null;
  return fp;
}

/** The tables the source counted exactly: the copy counts these ones exactly too. */
export const exactTablesOf = (fp: MysqlFingerprint): string[] => [...fp.tables].filter(([, v]) => v.kind === "x").map(([n]) => n).filter((n) => /^[A-Za-z0-9_]+$/.test(n));

export function compareMysql(src: MysqlFingerprint, dst: MysqlFingerprint): ConsistencyOutcome {
  const bad: string[] = [];
  const out = emptySummary();
  let countsOk = true;
  let schemaOk = true;
  let usersOk = true;
  const say = (s: string) => {
    if (bad.length < MAX_MISMATCHES) bad.push(s);
  };
  for (const [name, s] of src.tables) {
    const d = dst.tables.get(name);
    if (s.kind === "u") continue;
    out.objects++;
    if (!d) {
      countsOk = false;
      say(`table ${name} is missing on the copy`);
      continue;
    }
    if (s.kind === "x" && d.kind === "x") {
      out.exactObjects++;
      out.rows += s.rows;
      if (s.rows !== d.rows) {
        countsOk = false;
        say(`table ${name}: ${s.rows} rows on the source, ${d.rows} on the copy`);
      }
    } else {
      out.estimatedObjects++;
      if (!estimatesAgree(s.rows, d.rows)) {
        countsOk = false;
        say(`table ${name}: about ${s.rows} rows (estimated) on the source, about ${d.rows} on the copy`);
      }
    }
  }
  for (const name of dst.tables.keys()) {
    if (!src.tables.has(name)) {
      countsOk = false;
      say(`table ${name} is on the copy but not on the source`);
    }
  }
  out.schemaChecked = src.hashes.size > 0;
  for (const [g, h] of src.hashes) {
    if (dst.hashes.get(g) !== h) {
      schemaOk = false;
      say(`the ${g} of the copy differ from the source's`);
    }
  }
  if (!src.hashes.size || !dst.hashes.size) {
    schemaOk = false;
    say("the schema could not be read");
  }
  for (const [k, definer] of src.definers) if (dst.definers.has(k) && dst.definers.get(k) !== definer) out.definersRewritten++;
  for (const k of src.definers.keys()) {
    if (!dst.definers.has(k)) {
      schemaOk = false;
      say(`${k} is missing on the copy`);
    }
  }
  if (src.users && dst.users) {
    out.usersChecked = true;
    out.users = src.users.size;
    for (const [acct, digest] of src.users) {
      if (dst.users.get(acct) !== digest) {
        usersOk = false;
        say(dst.users.has(acct) ? `account ${acct}: its plugin or grants differ on the copy` : `account ${acct} is missing on the copy`);
      }
    }
  }
  if (!src.done || !dst.done) {
    countsOk = false;
    say("a check did not run to its end");
  }
  return { ok: countsOk && schemaOk && usersOk, countsOk, schemaOk, usersOk, summary: out, mismatches: bad };
}
