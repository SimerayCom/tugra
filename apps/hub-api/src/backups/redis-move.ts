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
/** The server has no user but the default one: an EMPTY object is never taken for it (a producer that failed or was cut short prints nothing). */
export const REDIS_ACL_NONE = "-- TUGRA-ACL-NONE";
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
    `"user "*) o=$(printf '%s\\n' "$r" | grep -v '^user default ' || true); if [ -n "$o" ]; then printf '%s\\n' "$o"; else echo ${shq(REDIS_ACL_NONE)}; fi ;; ` +
    `*"unknown command"*|*"unknown subcommand"*) echo ${shq(REDIS_ACL_UNSUPPORTED)} ;; ` +
    `*) echo ${shq(REDIS_ACL_UNAVAILABLE)} ;; ` +
    `esac`;
  // REDISCLI_AUTH is exported by the backup script (dumpEnvLines): the S3 upload runs this inside `bash -c`, whose arguments must hold no password
  return `docker exec -e REDISCLI_AUTH ${dbContainerName(db)} sh -c ${shq(body)}`;
}

/** The lines a Redis / KeyDB backup adds after its snapshot: the ACL object, then the size line of everything stored. */
export function redisAclBackupAfterLines(db: DbSpec, nsId: string, filename: string, dest: DestinationSpec, sizeLines: string[]): string[] {
  return companionUploadLines(dest, nsId, filename, REDIS_ACL_OBJECT, redisAclDumpCommand(db), sizeLines);
}

/** Per line of an ACL list: the user and the command that sets it. Lines are `user <name> <rules...>`; a selector `(...)` is one argument. */
const TO_COMMANDS = `while IFS= read -r l; do case "$l" in "user "*) ;; *) continue;; esac; n=\${l#user }; n=\${n%% *}; case "$n" in ''|*[!A-Za-z0-9_.@:-]*) echo "TUGRA_REDIS_ACL_FAILED: a user name the carry cannot handle" >&2; exit 1;; esac; r=\${l#user $n }; r=$(printf '%s' "$r" | sed 's/(\\([^)]*\\))/"(\\1)"/g'); printf 'ACL SETUSER %s reset %s\\n' "$n" "$r"; done`;

/**
 * Lines run after a Redis / KeyDB restore into the copy `db` (its server is up and answers PING): apply the carried users, make them durable and
 * check that the copy still holds them AFTER IT RESTARTS from its persisted configuration. A list that is absent or could not be read stops the
 * restore (a Redis without ACL, before 6, has nothing to carry). A refused command, an `ACL SAVE` that fails on a server that has an aclfile, or a
 * user that is not there after the restart ends with a fixed code and the user's NAME only. A server that has neither an aclfile nor `user` lines in
 * its configuration cannot keep users across a restart, which this finds out here, not after the move.
 */
export function redisAclRestoreLines(db: DbSpec, o: { users: CompanionObject; usersDecode: string }): string[] {
  const name = dbContainerName(db);
  const cli = cliOf(db.engine);
  const env = `REDISCLI_AUTH=${shq(db.credentials.password)}`;
  const run = (stdin: boolean) => `${env} docker exec${stdin ? " -i" : ""} -e REDISCLI_AUTH ${name} ${cli} --no-auth-warning`;
  const pong = `ok=0; for i in $(seq 1 300); do if ${run(false)} PING 2>&1 | grep -q PONG; then ok=1; break; fi; sleep 1; done; [ "$ok" = 1 ] || { echo "TUGRA_REDIS_ACL_FAILED: restart" >&2; exit 1; }`;
  const verify = `printf '%s\\n' "$__acl" | while IFS= read -r l; do case "$l" in "user "*) ;; *) continue;; esac; grep -qxF -- "$l" <<< "$__have" || { n=\${l#user }; echo "TUGRA_REDIS_ACL_MISMATCH: user \${n%% *} $1" >&2; exit 1; }; done`;
  return [
    `if ! ${o.users.exists}; then echo "TUGRA_REDIS_ACL_FAILED: absent" >&2; exit 1; fi`,
    `__acl=$(${o.usersDecode})`,
    `case "$__acl" in ${shq(REDIS_ACL_UNSUPPORTED)}*|${shq(REDIS_ACL_NONE)}*) __acl="";; ${shq(REDIS_ACL_UNAVAILABLE)}*|"") echo "TUGRA_REDIS_ACL_FAILED: unavailable" >&2; exit 1;; esac`,
    `if [ -n "$__acl" ]; then`,
    // a function, not an inline block: older bash cannot parse a `case` inside `$( )`
    `  __acl_cmds() { ${TO_COMMANDS}; }`,
    `  __cmds=$(printf '%s\\n' "$__acl" | __acl_cmds)`,
    // `grep -q` reads a here-string, never a pipe: it leaves at the first match, and under pipefail the writer it cuts off would turn the answer around
    // redis-cli exits 0 on a refused command: every reply must be OK; what it said is never printed (a modifier it quotes holds a hash)
    `  __out=$(printf '%s\\n' "$__cmds" | ${run(true)} 2>&1) || true`,
    `  if grep -qv '^OK$' <<< "$__out"; then echo "TUGRA_REDIS_ACL_FAILED: command" >&2; exit 1; fi`,
    `  __have=$(${run(false)} ACL LIST 2>&1 | tr -d '\\r')`,
    `  ${verify.replace("$1", "is not on the copy as it was")}`,
    // durable: an aclfile is saved (a failure is a failure); a server without one keeps its users only if its configuration holds them, which the restart below proves
    `  af=$(${run(false)} CONFIG GET aclfile 2>/dev/null | tr -d '\\r' | sed -n 2p)`,
    `  if [ -n "$af" ]; then [ "$(${run(false)} ACL SAVE 2>&1)" = OK ] || { echo "TUGRA_REDIS_ACL_FAILED: save" >&2; exit 1; }; fi`,
    `  ${env} docker restart ${name} >/dev/null 2>&1 || { echo "TUGRA_REDIS_ACL_FAILED: restart" >&2; exit 1; }`,
    `  ${pong}`,
    `  __have=$(${run(false)} ACL LIST 2>&1 | tr -d '\\r')`,
    `  ${verify.replace("$1", "is not kept across a restart")}`,
    `fi`,
  ];
}
