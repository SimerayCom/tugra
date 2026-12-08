/**
 * What a MySQL / MariaDB project move needs beyond `mysqldump` of the one database: the accounts and their grants, and a restore that
 * does not break on objects whose DEFINER is an account the target lacks.
 *
 * Accounts and grants. The dump has no accounts. Every backup of a MySQL / MariaDB database therefore stores one more small object beside
 * the main one (`<file>.d/users.sql.gz[.gpg]`, the folder the Postgres cluster backup already uses, so deleting and measuring a backup
 * cover it): `SHOW CREATE USER` + `SHOW GRANTS` of every account that is not a system account, read as root inside the container. The
 * password hashes ride inside that object only: from the source host straight to the backup storage and from there to the target
 * host. They never pass the hub, never reach a log (every script line that could echo them is scrubbed) and never go on a command line.
 * A restore that CARRIES (a project move) creates the accounts first, restores the dump, then applies the grants (a grant on a table
 * needs the table). A restore that does not carry (restore in place, clone, the verify drill) is exactly what it was.
 *
 * DEFINER. A dump says `DEFINER=`user`@`host`` on every view, trigger, routine and event. Restored as a plain user that is a "SUPER or
 * SET_USER_ID" error; restored as root with an account the target does not have, the object is created but fails when used. The carry
 * restore runs as root and reads the target's accounts (the carried ones now exist) first: a DEFINER that exists is kept, one that does
 * not is removed (the object is then defined by root, the restoring account) and counted. Only the lines mysqldump writes its
 * definitions on are touched, so a row value that happens to hold the same text is never rewritten.
 *
 * Pure (no I/O): shell lines only. The root password is read from the container's own environment, never carried by the hub.
 */
import { dbContainerName, type DbEngine, type DbSpec } from "../databases/database-script";
import { companionUploadLines, type CompanionObject } from "./companion-object";
import type { DestinationSpec } from "./destination";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** Accounts a move never copies: the server's own (the target has its own, with its own root password). */
export const MYSQL_SYSTEM_USERS = ["root", "mysql.sys", "mysql.session", "mysql.infoschema", "mariadb.sys", "PUBLIC"] as const;
const systemList = MYSQL_SYSTEM_USERS.map((u) => `'${u}'`).join(",");

/** Name of the object that holds the accounts, beside a backup's main object. */
export const MYSQL_USERS_OBJECT = "users.sql";
/** First line of the object when the accounts could not be read (the root login did not work): the restore says so and carries none. */
export const MYSQL_USERS_UNAVAILABLE = "-- TUGRA-USERS-UNAVAILABLE";
/** The line between the account creations and the grants. */
const GRANTS_MARK = "-- TUGRA-GRANTS";

const isMaria = (e: DbEngine): boolean => e === "MARIADB";

/**
 * In-container prelude: the client, and `q`, which runs it as root with the password of the container's own environment (the image
 * reads MYSQL_ROOT_PASSWORD / MARIADB_ROOT_PASSWORD; so does the readiness check of the verify drill).
 */
const ROOT_CLIENT = `C=$(command -v mariadb || command -v mysql); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"; q() { MYSQL_PWD="$P" "$C" -uroot --protocol=TCP -h127.0.0.1 "$@"; }; `;

/** `'user'@'host'` of every account, quoted by the server itself (QUOTE), one per line. */
const ACCOUNTS_SQL = (engine: DbEngine): string =>
  `SELECT CONCAT(QUOTE(user), CHAR(64), QUOTE(host)) FROM mysql.user WHERE user <> '' AND user NOT IN (${systemList})${isMaria(engine) ? " AND is_role = 'N'" : ""} ORDER BY user, host`;

/**
 * The in-container script that prints the accounts as SQL: the creations, `-- TUGRA-GRANTS`, the grants. Every statement ends with `;`
 * and is idempotent (CREATE USER IF NOT EXISTS: an account the target already has, such as the app's own login, is not touched).
 * MariaDB has no reliable SHOW CREATE USER before 10.2 and its GRANT USAGE carries the hash, so it creates the account bare and lets the
 * first grant set the password; roles are created first. When anything cannot be read (the root login does not work) the whole output is
 * the one marker line and the exit 0: the accounts are an addition to a backup, never a reason for it to fail.
 */
export function mysqlUsersBody(engine: DbEngine): string {
  const creations = isMaria(engine)
    ? `printf '%s\\n' "$r" | while IFS= read -r x; do if [ -n "$x" ]; then echo "CREATE ROLE IF NOT EXISTS $x;"; fi; done; printf '%s\\n' "$a" | while IFS= read -r x; do if [ -n "$x" ]; then echo "CREATE USER IF NOT EXISTS $x;"; fi; done`
    : `printf '%s\\n' "$a" | while IFS= read -r x; do [ -n "$x" ] || continue; s=$(q -N -B --raw -e "SHOW CREATE USER $x") || exit 1; printf '%s\\n' "$s" | sed 's/^CREATE USER /CREATE USER IF NOT EXISTS /; s/$/;/'; done`;
  const grantFor = (list: string) =>
    `printf '%s\\n' "${list}" | while IFS= read -r x; do [ -n "$x" ] || continue; g=$(q -N -B --raw -e "SHOW GRANTS FOR $x") || exit 1; printf '%s\\n' "$g" | sed 's/$/;/'; done`;
  // Everything is generated by one function run in a command substitution: any failure (root cannot log in, an account the server will not
  // show) makes the WHOLE object the marker line, never a half list and never a failed backup. A move then says nothing was carried, and its
  // comparison of the accounts after the restore finds the ones that are missing.
  const gen =
    `gen() { set -e; ` +
    `a=$(q -N -B -e "${ACCOUNTS_SQL(engine)}"); ` +
    (isMaria(engine) ? `r=$(q -N -B -e "SELECT QUOTE(user) FROM mysql.user WHERE is_role = 'Y' AND user NOT IN ('PUBLIC')" 2>/dev/null) || r=""; ` : "") +
    `echo "-- TUGRA-USERS v1"; ${creations}; echo ${shq(GRANTS_MARK)}; ` +
    (isMaria(engine) ? `${grantFor("$r")}; ` : "") +
    `${grantFor("$a")}; }`;
  return `${ROOT_CLIENT}${gen}; o=$(gen 2>/dev/null); rc=$?; if [ "$rc" = 0 ]; then printf '%s\\n' "$o"; else echo ${shq(MYSQL_USERS_UNAVAILABLE)}; fi`;
}

/** The command (run on the source host) that prints the accounts SQL of one database's container. */
export function mysqlUsersDumpCommand(engine: DbEngine, container: string): string {
  return `docker exec ${container} sh -c ${shq(mysqlUsersBody(engine))}`;
}

/** The lines a MySQL / MariaDB backup adds after its main object: the accounts object, then the size line of everything stored. */
export function mysqlBackupAfterLines(db: DbSpec, nsId: string, filename: string, dest: DestinationSpec, sizeLines: string[]): string[] {
  return companionUploadLines(dest, nsId, filename, MYSQL_USERS_OBJECT, mysqlUsersDumpCommand(db.engine, dbContainerName(db)), sizeLines);
}

// ───────────────────────────── the carry restore ─────────────────────────────

/**
 * The awk program that keeps a DEFINER the target has and removes one it lacks, on the definition lines of a dump only (a line that
 * starts with a version comment, or `CREATE DEFINER=` as MariaDB writes a routine: the view, the trigger, the routine and the event forms). The known accounts arrive in `TUGRA_KNOWN`,
 * one `` `user`@`host` `` per line. It says how many it removed on stderr.
 */
export const MYSQL_DEFINER_AWK =
  'BEGIN { n = split(ENVIRON["TUGRA_KNOWN"], K, "\\n"); for (i = 1; i <= n; i++) if (K[i] != "") known[K[i]] = 1; fixed = 0 } ' +
  '{ line = $0; ' +
  'if ((substr(line, 1, 3) == "/*!" || substr(line, 1, 15) == "CREATE DEFINER=") && index(line, "DEFINER=") > 0 && (line ~ /^\\/\\*!50(003|106) CREATE\\*\\/ \\/\\*!50[0-9][0-9][0-9] DEFINER=/ || line ~ /^\\/\\*!50013 DEFINER=/ || line ~ /^CREATE DEFINER=/)) { ' +
  'if (match(line, /DEFINER=`([^`]|``)*`@`([^`]|``)*`/)) { d = substr(line, RSTART + 8, RLENGTH - 8); if (!(d in known)) { line = substr(line, 1, RSTART - 1) substr(line, RSTART + RLENGTH); fixed++ } } } ' +
  "print line } " +
  'END { printf "TUGRA_MYSQL_DEFINERS_REWRITTEN %d\\n", fixed > "/dev/stderr" }';

/** SQL that lists the target's accounts the way a dump spells a definer: `` `user`@`host` `` (a backtick doubled), by CHAR(96) so no backtick sits in the shell. */
const KNOWN_SQL =
  "SELECT CONCAT(CHAR(96), REPLACE(user, CHAR(96), CONCAT(CHAR(96), CHAR(96))), CHAR(96), CHAR(64), CHAR(96), REPLACE(host, CHAR(96), CONCAT(CHAR(96), CHAR(96))), CHAR(96)) FROM mysql.user";

/** Everything printed by a failing apply is cut down to the error code: a quoted string (an account, a hash) is never echoed. */
const SCRUB_ERR = `sed -E "s/'[^']*'/'?'/g" | grep -E '^ERROR' | head -n 3 | cut -c1-200`;

/**
 * The restore of a backup in a project move into the copy `db`. `decoded` is the source→(gpg)→gunzip chain of the main object; the
 * companion object comes from `users`. `preamble` is the script's own opening (`set -e`, pipefail, the passphrase export).
 */
export function mysqlCarryRestoreLines(db: DbSpec, o: { decoded: string; users: CompanionObject; usersDecode: string; readiness: string | null }): string[] {
  const name = dbContainerName(db);
  const apply = (sql: string, tail: string, what: string) =>
    `__e=$({ printf '%s\\n' ${sql} | docker exec -i ${name} sh -c ${shq(`${ROOT_CLIENT}q ${tail}`)} >/dev/null; } 2>&1) || { echo "TUGRA_MYSQL_${what}_FAILED:" >&2; printf '%s\\n' "$__e" | ${SCRUB_ERR} >&2; exit 1; }`;
  return [
    ...(o.readiness ? [o.readiness] : []),
    // the accounts: read in memory (they hold password hashes: never a file, never an argument)
    `__u=""`,
    `if ${o.users.exists}; then __u=$(${o.usersDecode}); else echo "TUGRA_MYSQL_USERS: this backup holds no account list, so no account is carried" >&2; fi`,
    `case "$__u" in ${shq(MYSQL_USERS_UNAVAILABLE)}*) __u=""; echo "TUGRA_MYSQL_USERS: the accounts of the source could not be read, so none is carried" >&2;; esac`,
    `__cu=$(printf '%s\\n' "$__u" | sed '/^${GRANTS_MARK}/,$d')`,
    `__gr=$(printf '%s\\n' "$__u" | sed '1,/^${GRANTS_MARK}/d')`,
    `if [ -n "$__cu" ]; then`,
    `  ${apply('"$__cu"', "--default-character-set=utf8mb4", "USERS")}`,
    `fi`,
    // what the target knows now: a definer that is not in it is removed from the dump on its way in
    `__known=$(docker exec ${name} sh -c ${shq(`${ROOT_CLIENT}q -N -B -e "${KNOWN_SQL}"`)})`,
    `${o.decoded} | TUGRA_KNOWN="$__known" awk ${shq(MYSQL_DEFINER_AWK)} | docker exec -i ${name} sh -c ${shq(`${ROOT_CLIENT}q --default-character-set=utf8mb4 "$1"`)} sh ${shq(db.credentials.database)}`,
    `if [ -n "$__gr" ]; then`,
    `  ${apply('"$__gr"', "--default-character-set=utf8mb4", "GRANTS")}`,
    `fi`,
  ];
}
