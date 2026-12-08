import { dbContainerName, type DbSpec } from "../databases/database-script";

/**
 * The write fence of a project move. Stopping the project's own apps does not stop the others that hold a connection string: a worker with
 * its own variables, an app outside the project, a tool on the published port. A commit after the final comparison would be lost when the
 * source is set aside, so the database itself refuses them.
 *
 * The fence is a pair of `reject` rules at the top of the cluster's pg_hba.conf for every network client (IPv4 and IPv6, any role, any
 * database, the login's own superuser included), then a reload, then every existing network session is terminated. What stays open is the
 * container's unix socket, which only the platform's own scripts (`docker exec`) use: the dump, the comparison and the roles. Unlike a
 * database-level `default_transaction_read_only`, a client cannot lift it with `SET`, and unlike a REVOKE it also holds against the login
 * role that apps share with the platform. The rules are tagged, the state survives a container restart (the file lives in the data
 * directory), and {@link unfenceLines} removes exactly those lines.
 *
 * Pure: shell lines only. Idempotent both ways.
 */

export const FENCE_TAG = "tugra-move-fence";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** The script runs inside the database container (POSIX sh), through the unix socket. */
function inContainer(db: DbSpec, script: string): string[] {
  return [`docker exec -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} sh -c ${shq(script)}`];
}

const PRELUDE = (db: DbSpec): string =>
  [
    `P() { psql -X -q -At -v ON_ERROR_STOP=1 -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} "$@"; }`,
    `f=$(P -c "show hba_file") || exit 3`,
    `[ -n "$f" ] && [ -w "$f" ] || { echo "TUGRA_FENCE_NOHBA" >&2; exit 4; }`,
  ].join("\n");

/** Lines that fence the cluster and print `TUGRA_FENCED` (exit 0) once the rules are loaded and no network session is left. */
export function fenceLines(db: DbSpec): string[] {
  return inContainer(
    db,
    [
      PRELUDE(db),
      `if ! grep -q '${FENCE_TAG}' "$f"; then`,
      `  t=$(mktemp)`,
      `  { printf 'host all all 0.0.0.0/0 reject # ${FENCE_TAG}\\nhost all all ::/0 reject # ${FENCE_TAG}\\n'; cat "$f"; } > "$t"`,
      // the file keeps its owner and mode: it is overwritten in place, never replaced
      `  cat "$t" > "$f"; rm -f "$t"`,
      `fi`,
      `P -c "select pg_reload_conf()" >/dev/null`,
      `i=0; until [ "$(P -c "select auth_method from pg_hba_file_rules where error is null order by line_number limit 1")" = reject ]; do i=$((i+1)); [ $i -ge 30 ] && { echo "TUGRA_FENCE_NOTLOADED" >&2; exit 5; }; sleep 1; done`,
      // the reload reaches the postmaster a moment after the signal
      `sleep 1`,
      `NET="backend_type = 'client backend' and client_addr is not null and pid <> pg_backend_pid()"`,
      `i=0; while :; do`,
      `  n=$(P -c "select count(*) from pg_stat_activity where $NET")`,
      `  [ "$n" = 0 ] && break`,
      `  P -c "select pg_terminate_backend(pid) from pg_stat_activity where $NET" >/dev/null`,
      `  i=$((i+1)); [ $i -ge 30 ] && { echo "TUGRA_FENCE_BUSY $n" >&2; exit 6; }; sleep 1`,
      `done`,
      `echo TUGRA_FENCED`,
    ].join("\n"),
  );
}

/** Lines that lift the fence (only the tagged rules) and print `TUGRA_UNFENCED` once no tagged rule is left in the loaded rules. */
export function unfenceLines(db: DbSpec): string[] {
  return inContainer(
    db,
    [
      PRELUDE(db),
      `if grep -q '${FENCE_TAG}' "$f"; then`,
      `  t=$(mktemp)`,
      `  grep -v '${FENCE_TAG}' "$f" > "$t" || true`,
      `  cat "$t" > "$f"; rm -f "$t"`,
      `fi`,
      `P -c "select pg_reload_conf()" >/dev/null`,
      `i=0; until [ "$(P -c "select count(*) from pg_hba_file_rules where auth_method = 'reject' and address in ('0.0.0.0', '::')")" = 0 ]; do i=$((i+1)); [ $i -ge 30 ] && { echo "TUGRA_FENCE_STILL" >&2; exit 5; }; sleep 1; done`,
      `sleep 1`,
      `echo TUGRA_UNFENCED`,
    ].join("\n"),
  );
}

export const isFenced = (output: string): boolean => /(^|\n)TUGRA_FENCED\s*$/.test(output.trim());
export const isUnfenced = (output: string): boolean => /(^|\n)TUGRA_UNFENCED\s*$/.test(output.trim());
