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
export const MYSQL_ROOT_CLIENT = `C=$(command -v mariadb || command -v mysql); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"; q() { MYSQL_PWD="$P" "$C" -uroot --protocol=TCP -h127.0.0.1 "$@"; }; `;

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
    : `printf '%s\\n' "$a" | while IFS= read -r x; do [ -n "$x" ] || continue; s=$(q -N -B --raw -e "SHOW CREATE USER $x") || exit 1; printf '%s\\n' "$s" | sed 's/^CREATE USER /CREATE USER IF NOT EXISTS /; s/$/;/'; printf '%s\\n' "$s" | sed 's/^CREATE USER /ALTER USER /; s/$/;/'; done`;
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
  return `${MYSQL_ROOT_CLIENT}${gen}; o=$(gen 2>/dev/null); rc=$?; if [ "$rc" = 0 ]; then printf '%s\\n' "$o"; else echo ${shq(MYSQL_USERS_UNAVAILABLE)}; fi`;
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
 * The awk program that rewrites the DEFINER of an object header, and nothing else. It reads the dump as SQL: it tracks quoted strings and
 * identifiers (with their escapes), comments, versioned comments (`/*!50003 ... *\/`, which are code) and the delimiter the dump sets with
 * `DELIMITER`, so a line that merely LOOKS like a header (the text of a routine's body, a row value) is never one: only the first line of a
 * statement can be, and the view's second header line (`/*!50013 DEFINER=... SQL SECURITY DEFINER *\/`) of a statement that opened as a view.
 *
 * A definer the copy has is kept. One it lacks is an account that did not exist on the source either (the carried accounts are the source's):
 * with `TUGRA_ORPHAN_DEFINER` (the account the owner accepted for such objects, in the dump's own spelling) it is replaced by that account, and
 * counted on stderr; without it the restore STOPS (`TUGRA_MYSQL_DEFINER_MISSING`), so an object never quietly changes hands, never to root.
 * The known accounts arrive in `TUGRA_KNOWN`, one `` `user`@`host` `` per line.
 */
export const MYSQL_DEFINER_AWK = String.raw`
function qident(s, p,   q, c) {
  q = substr(s, p, 1); if (q != BT && q != "'") return 0
  p++
  while (p <= length(s)) { c = substr(s, p, 1); if (c == q) { if (substr(s, p + 1, 1) == q) { p += 2; continue } return p + 1 } p++ }
  return 0
}
function fix(line,   k, st, p1, p2, d) {
  k = index(line, "DEFINER="); if (k == 0) return line
  st = k + 8; p1 = qident(line, st); if (p1 == 0 || substr(line, p1, 1) != "@") return line
  p2 = qident(line, p1 + 1); if (p2 == 0) return line
  d = substr(line, st, p2 - st)
  if (d in known) return line
  if (orphan == "") { print "TUGRA_MYSQL_DEFINER_MISSING" > "/dev/stderr"; exit 3 }
  fixed++
  return substr(line, 1, st - 1) orphan substr(line, p2)
}
function scan(line,   i, n, c, c2, dl) {
  n = length(line); dl = length(delim)
  for (i = 1; i <= n; i++) {
    c = substr(line, i, 1); c2 = substr(line, i, 2)
    if (inbc) { if (c2 == "*/") { inbc = 0; i++ } continue }
    if (inq != "") { if (c == "\\" && inq != BT) { i++ } else if (c == inq) { if (substr(line, i + 1, 1) == inq) i++; else inq = "" } continue }
    if (c2 == "*/" && inver > 0) { inver--; i++; continue }
    if (c2 == "/*") {
      if (substr(line, i + 2, 1) == "!" || substr(line, i + 2, 2) == "M!") { inver++; i += 2; while (substr(line, i + 1, 1) ~ /[!M0-9]/) i++; continue }
      inbc = 1; i++; continue
    }
    if (c == "'" || c == "\"" || c == BT) { inq = c; atstart = 0; continue }
    if ((c2 == "--" && (substr(line, i + 2, 1) == " " || i + 1 == n)) || c == "#") break
    if (substr(line, i, dl) == delim) { atstart = 1; viewhdr = 0; i += dl - 1; continue }
    if (c != " " && c != "\t" && c != "\r") atstart = 0
  }
}
BEGIN { BT = sprintf("%c", 96); n = split(ENVIRON["TUGRA_KNOWN"], K, "\n"); for (i = 1; i <= n; i++) if (K[i] != "") known[K[i]] = 1; orphan = ENVIRON["TUGRA_ORPHAN_DEFINER"]; delim = ";"; atstart = 1; inq = ""; inbc = 0; inver = 0; viewhdr = 0; fixed = 0 }
{
  line = $0
  if (atstart && inq == "" && !inbc) {
    if (substr(line, 1, 12) == "INSERT INTO " && substr(line, length(line)) == ";") { print line; next }
    if (substr(line, 1, 10) == "DELIMITER ") { delim = substr(line, 11); sub(/[ \r\t]+$/, "", delim); print line; next }
    if (line ~ /^\/\*!50001 CREATE/) viewhdr = 1
    if (line ~ /^\/\*!50(003|106) CREATE\*\/ \/\*!50[0-9][0-9][0-9] DEFINER=/ || line ~ /^\/\*!50013 DEFINER=/ || line ~ /^CREATE DEFINER=/) line = fix(line)
  } else if (viewhdr && inq == "" && !inbc && line ~ /^\/\*!50013 DEFINER=/) line = fix(line)
  print line
  scan(line)
}
END { printf "TUGRA_MYSQL_DEFINERS_REWRITTEN %d\n", fixed > "/dev/stderr" }
`;

/** SQL that lists the target's accounts the way a dump spells a definer: `` `user`@`host` `` (a backtick doubled), by CHAR(96) so no backtick sits in the shell. */
const KNOWN_SQL =
  "SELECT CONCAT(CHAR(96), REPLACE(user, CHAR(96), CONCAT(CHAR(96), CHAR(96))), CHAR(96), CHAR(64), CHAR(96), REPLACE(host, CHAR(96), CONCAT(CHAR(96), CHAR(96))), CHAR(96)) FROM mysql.user";

/**
 * The restore of a backup in a project move into the copy `db`. `decoded` is the source→(gpg)→gunzip chain of the main object; the
 * companion object comes from `users`. A restore whose accounts it cannot carry STOPS: an account list that is absent or unreadable is never
 * "nothing to carry". What a failing step prints is a fixed code and the server's error NUMBER, never its text (which can quote an account or a
 * hash). `orphan`: the account that objects of a definer nobody has belong to (the owner accepted it), in the dump's spelling; null = stop.
 */
export function mysqlCarryRestoreLines(db: DbSpec, o: { decoded: string; users: CompanionObject; usersDecode: string; readiness: string | null; orphan?: string | null }): string[] {
  const name = dbContainerName(db);
  const apply = (sql: string, what: string) =>
    `__e=$({ printf '%s\\n' ${sql} | docker exec -i ${name} sh -c ${shq(`${MYSQL_ROOT_CLIENT}q --default-character-set=utf8mb4`)} >/dev/null; } 2>&1) || { echo "TUGRA_MYSQL_${what}_FAILED: $(printf '%s\\n' "$__e" | grep -Eo '^ERROR [0-9]+' | head -n 1)" >&2; exit 1; }`;
  const orphan = o.orphan ? `TUGRA_ORPHAN_DEFINER=${shq(o.orphan)} ` : "";
  return [
    ...(o.readiness ? [o.readiness] : []),
    // the accounts: read in memory (they hold password hashes: never a file, never an argument)
    `if ! ${o.users.exists}; then echo "TUGRA_MYSQL_USERS_FAILED: absent" >&2; exit 1; fi`,
    `__u=$(${o.usersDecode})`,
    `case "$__u" in ${shq(MYSQL_USERS_UNAVAILABLE)}*|"") echo "TUGRA_MYSQL_USERS_FAILED: unavailable" >&2; exit 1;; esac`,
    `__cu=$(printf '%s\\n' "$__u" | sed '/^${GRANTS_MARK}/,$d')`,
    `__gr=$(printf '%s\\n' "$__u" | sed '1,/^${GRANTS_MARK}/d')`,
    // accounts the copy already has (the application's own login, an image's) take the source's authentication string too: CREATE ... IF NOT EXISTS then ALTER
    apply('"$__cu"', "USERS"),
    // what the target knows now: a definer that is not in it is a definer nobody has
    `__known=$(docker exec ${name} sh -c ${shq(`${MYSQL_ROOT_CLIENT}q -N -B -e "${KNOWN_SQL}"`)})`,
    `${o.decoded} | TUGRA_KNOWN="$__known" ${orphan}awk ${shq(MYSQL_DEFINER_AWK)} | docker exec -i ${name} sh -c ${shq(`${MYSQL_ROOT_CLIENT}q --default-character-set=utf8mb4 "$1"`)} sh ${shq(db.credentials.database)}`,
    apply('"$__gr"', "GRANTS"),
  ];
}
