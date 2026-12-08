/**
 * The ACL users of a Redis / KeyDB server travel with a project move.
 *
 * An RDB snapshot holds keys only. A server's ACL users (`ACL SETUSER`, or `user` lines of its config, or an aclfile) are not in it, so a
 * copy restored from the snapshot would start with the default user alone and every other client would be locked out. Every backup of a
 * Redis / KeyDB database therefore stores one more small object beside the snapshot (`<file>.d/acl.txt.gz[.gpg]`, the folder every
 * companion object uses): the server's `ACL LIST`, minus the default user (the copy has its own, set by the same `--requirepass`).
 * ACL LIST shows a password only as its SHA-256 (`#hash`), so nothing readable is stored; the lines still never reach the hub, a command
 * line of the hub or a log. A restore that CARRIES (a project move) applies each user (`ACL SETUSER <name> reset <rules>`) and then reads
 * the copy's ACL LIST back: a user that is missing or differs fails the restore with its name only.
 *
 * A server without ACL (Redis before 6) and one whose list could not be read store a one-line marker (a backup is never failed for it); the
 * restore says so and carries nothing, and the comparison of the ACL users after the restore finds any that are missing. A restore that does not carry is exactly what it was.
 *
 * Pure (no I/O): shell lines only.
 */
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { companionUploadLines, type CompanionObject } from "./companion-object";
import type { DestinationSpec } from "./destination";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** Name of the object that holds the ACL list, beside a backup's main object. */
export const REDIS_ACL_OBJECT = "acl.txt";
/** The server has no ACL commands (Redis before 6): nothing to carry. */
export const REDIS_ACL_UNSUPPORTED = "-- TUGRA-ACL-UNSUPPORTED";
/** The ACL list could not be read: nothing to carry (a backup is never failed for it). */
export const REDIS_ACL_UNAVAILABLE = "-- TUGRA-ACL-UNAVAILABLE";
/** A user name the carry handles (a name outside it fails the backup loudly rather than being skipped). */
export const REDIS_ACL_NAME_RE = /^[A-Za-z0-9_.@:-]{1,128}$/;

const cliOf = (engine: DbSpec["engine"]): string => (engine === "KEYDB" ? "keydb-cli" : "redis-cli");

/** The command (on the source host) that prints the ACL users, one line each, the default user left out. */
export function redisAclDumpCommand(db: DbSpec): string {
  const cli = cliOf(db.engine);
  const body =
    `r=$(${cli} --no-auth-warning ACL LIST 2>&1); ` +
    `case "$r" in ` +
    `"user "*) printf '%s\\n' "$r" | grep -v '^user default ' || true ;; ` +
    `*"unknown command"*|*"unknown subcommand"*) echo ${shq(REDIS_ACL_UNSUPPORTED)} ;; ` +
    `*) echo ${shq(REDIS_ACL_UNAVAILABLE)} ;; ` +
    `esac`;
  return `docker exec -e ${shq(`REDISCLI_AUTH=${db.credentials.password}`)} ${dbContainerName(db)} sh -c ${shq(body)}`;
}

/** The lines a Redis / KeyDB backup adds after its snapshot: the ACL object, then the size line of everything stored. */
export function redisAclBackupAfterLines(db: DbSpec, nsId: string, filename: string, dest: DestinationSpec, sizeLines: string[]): string[] {
  return companionUploadLines(dest, nsId, filename, REDIS_ACL_OBJECT, redisAclDumpCommand(db), sizeLines);
}

/** Per line of an ACL list: the user and the command that sets it. Lines are `user <name> <rules...>`; a selector `(...)` is one argument. */
const TO_COMMANDS = `while IFS= read -r l; do case "$l" in "user "*) ;; *) continue;; esac; n=\${l#user }; n=\${n%% *}; case "$n" in ''|*[!A-Za-z0-9_.@:-]*) echo "TUGRA_REDIS_ACL_FAILED: a user name the carry cannot handle" >&2; exit 1;; esac; r=\${l#user $n }; r=$(printf '%s' "$r" | sed 's/(\\([^)]*\\))/"(\\1)"/g'); printf 'ACL SETUSER %s reset %s\\n' "$n" "$r"; done`;

/**
 * Lines run after a Redis / KeyDB restore into the copy `db` (its server is up and answers PING): apply the carried users and check the
 * copy holds them. `users` is the companion object, `usersDecode` its decode chain.
 */
export function redisAclRestoreLines(db: DbSpec, o: { users: CompanionObject; usersDecode: string }): string[] {
  const name = dbContainerName(db);
  const cli = cliOf(db.engine);
  const run = (stdin: boolean) => `docker exec${stdin ? " -i" : ""} -e ${shq(`REDISCLI_AUTH=${db.credentials.password}`)} ${name} ${cli} --no-auth-warning`;
  return [
    `__acl=""`,
    `if ${o.users.exists}; then __acl=$(${o.usersDecode}); else echo "TUGRA_REDIS_ACL: this backup holds no ACL list, so no user is carried" >&2; fi`,
    `case "$__acl" in ${shq(REDIS_ACL_UNSUPPORTED)}*) __acl=""; echo "TUGRA_REDIS_ACL: the source has no ACL, so no user is carried" >&2;; esac`,
    `case "$__acl" in ${shq(REDIS_ACL_UNAVAILABLE)}*) __acl=""; echo "TUGRA_REDIS_ACL: the ACL list of the source could not be read, so no user is carried" >&2;; esac`,
    `if [ -n "$__acl" ]; then`,
    // a function, not an inline block: older bash cannot parse a `case` inside `$( )`
    `  __acl_cmds() { ${TO_COMMANDS}; }`,
    `  __cmds=$(printf '%s\\n' "$__acl" | __acl_cmds)`,
    // redis-cli exits 0 on a refused command: every reply must be OK, and an error is cut down to its words (a modifier quoted in it holds a hash)
    `  __out=$(printf '%s\\n' "$__cmds" | ${run(true)} 2>&1) || true`,
    `  if printf '%s\\n' "$__out" | grep -qv '^OK$'; then echo "TUGRA_REDIS_ACL_FAILED:" >&2; printf '%s\\n' "$__out" | grep -v '^OK$' | sed -E "s/'[^']*'/'?'/g" | head -n 3 | cut -c1-200 >&2; exit 1; fi`,
    // the copy must hold every carried user, rule for rule
    `  __have=$(${run(false)} ACL LIST 2>&1 | tr -d '\\r')`,
    `  printf '%s\\n' "$__acl" | while IFS= read -r l; do case "$l" in "user "*) ;; *) continue;; esac; printf '%s\\n' "$__have" | grep -qxF -- "$l" || { n=\${l#user }; echo "TUGRA_REDIS_ACL_MISMATCH: user \${n%% *} is not on the copy as it was" >&2; exit 1; }; done`,
    // persists where the server keeps an aclfile; a server without one keeps the users as its source did (in memory or in its config)
    `  ${run(false)} ACL SAVE >/dev/null 2>&1 || true`,
    `fi`,
  ];
}
