import { dbContainerName, type DbSpec } from "../databases/database-script";

/**
 * The write fence of a project move. Stopping the project's own apps does not stop the others that hold a connection string: a worker with
 * its own variables, an app outside the project, a tool on the published port. A commit after the final comparison would be lost when the
 * source is set aside, so the database itself refuses them.
 *
 * What the fence is made of:
 *  1. a pair of `reject` rules at the top of the cluster's pg_hba.conf for every network client (IPv4 and IPv6, any role, any database, the
 *     login's own superuser included). The file is replaced atomically (a copy that keeps owner and mode, then a rename), checked for parse
 *     errors BEFORE it is loaded, and the file as it was (with the rules it held and whether a client could connect) is kept beside it;
 *  2. a reload whose result is checked, then a LIVE proof: a fresh TCP connection from inside the container must be refused by the rules.
 *     The file on disk is never taken for the proof (a reload the server refuses leaves the old rules running, with the file already changed);
 *  3. every existing network session is terminated;
 *  4. what the rules cannot stop is looked for, and the fence fails closed (naming it) when it is there: an enabled logical-replication
 *     subscription or any other process that writes on its own (a background worker, an apply worker), and any other session on the
 *     container's unix socket. The platform's own scripts use that socket and say so (`application_name = tugra-move-fence`); the others
 *     are terminated, and a quiet window of a few seconds must then show no new one. A person with a shell inside the container can always
 *     open a socket session: the fence can only catch one that is there when it is raised or checked, which is why {@link fenceHoldsLines}
 *     is run again right before the data is opened to clients and before the cutover.
 *
 * The state survives a container restart (the file lives in the data directory), and {@link unfenceLines} removes exactly the tagged lines.
 * Unlike a database-level `default_transaction_read_only`, a client cannot lift it with `SET`, and unlike a REVOKE it also holds against the
 * login role that apps share with the platform.
 *
 * Pure: shell lines only. Idempotent both ways.
 */

export const FENCE_TAG = "tugra-move-fence";
/** The `application_name` of every session these scripts open (the others on the unix socket are not the platform's). */
export const FENCE_APP = "tugra-move-fence";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** The script runs inside the database container (POSIX sh), through the unix socket. */
function inContainer(db: DbSpec, script: string): string[] {
  return [`docker exec -e PGPASSWORD=${shq(db.credentials.password)} -e PGAPPNAME=${FENCE_APP} ${dbContainerName(db)} sh -c ${shq(script)}`];
}

const PRELUDE = (db: DbSpec): string =>
  [
    `P() { psql -X -q -At -v ON_ERROR_STOP=1 -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} "$@"; }`,
    `f=$(P -c "show hba_file") || exit 3`,
    `[ -n "$f" ] && [ -w "$f" ] || { echo "TUGRA_FENCE_NOHBA" >&2; exit 4; }`,
    `orig="$f.tugra-move-orig"`,
    // the file is replaced atomically, with the owner and mode it had: a copy that keeps them, filled, then renamed over it
    `swap() { n="$f.tugra-move-new"; cp -p "$f" "$n" && cat "$1" > "$n" && mv "$n" "$f" || { rm -f "$n"; return 1; }; }`,
    // the live probe: a fresh TCP connection from inside the container, as an app would make it (prints rejected, ok, none or other)
    `port=$(P -c "show port") || exit 3`,
    `listen=$(P -c "show listen_addresses") || exit 3`,
    `h=127.0.0.1; case ",$listen," in *,\\*,*|*,localhost,*|*,127.0.0.1,*|*,0.0.0.0,*) ;; *) h=\${listen%%,*};; esac`,
    `probe() { if [ -z "$listen" ]; then echo none; return; fi; o=$(PGCONNECT_TIMEOUT=3 psql -X -q -At -h "$h" -p "$port" -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} -c 'select 1' 2>&1) && { echo ok; return; }; case "$o" in *"pg_hba.conf rejects"*|*"no pg_hba.conf entry"*) echo rejected;; *) echo other;; esac; }`,
    `RELOAD() { [ "$(P -c "select pg_reload_conf()")" = t ] || { echo TUGRA_FENCE_RELOAD >&2; exit 5; }; }`,
    `HBAOK() { [ "$(P -c "select count(*) from pg_hba_file_rules where error is not null")" = 0 ]; }`,
  ].join("\n");

/** Sessions on the container's own unix socket that are not this script's (the platform's scripts say so with their application name). */
const SOCKET = `backend_type = 'client backend' and client_addr is null and pid <> pg_backend_pid() and application_name <> '${FENCE_APP}'`;
const NETWORK = `backend_type = 'client backend' and client_addr is not null and pid <> pg_backend_pid()`;

/**
 * Writers that need no client: an enabled subscription (its apply worker commits on its own) and any process that is neither a client nor
 * one of the server's own maintenance processes (a background worker such as a scheduler runs SQL by itself). Either one fails the fence.
 */
const BACKGROUND = [
  `subs=$(P -c "select count(*) from pg_subscription where subenabled") || { echo TUGRA_FENCE_READ >&2; exit 6; }`,
  `[ "$subs" = 0 ] || { echo "TUGRA_FENCE_REPL $subs" >&2; exit 8; }`,
  `bg=$(P -c "select coalesce(string_agg(distinct backend_type, ','), '') from pg_stat_activity where backend_type not in ('client backend','parallel worker','autovacuum launcher','autovacuum worker','checkpointer','background writer','walwriter','archiver','startup','walreceiver','walsender','walsummarizer','io worker','slotsync worker','logical replication launcher')") || { echo TUGRA_FENCE_READ >&2; exit 6; }`,
  `[ -z "$bg" ] || { echo "TUGRA_FENCE_BGW $bg" >&2; exit 8; }`,
].join("\n");

/**
 * Look for sessions on the unix socket that are not this script's, for a few seconds. Two ways, because a writer that reconnects for every row
 * lives a few milliseconds per cycle and one that is open now is seen at once:
 *  - the sessions the server counted while one session of ours slept (`pg_stat_database.sessions`, PostgreSQL 14 and later): every
 *    connection of that time shows, however short. Our own start may land in the count, so one is allowed; a writer adds dozens;
 *  - samples of the open sessions (the only way where that counter does not exist), many more of them there.
 */
const quietWindow = (seconds: number, samples: number, samplesWithoutCounter: number): string =>
  [
    `have=$(P -c "select (select count(*) from pg_attribute where attrelid = 'pg_stat_database'::regclass and attname = 'sessions') > 0 and current_setting('track_counts') = 'on'") || { echo TUGRA_FENCE_READ >&2; exit 6; }`,
    `if [ "$have" = t ]; then`,
    `  set -- $(printf 'select pg_stat_clear_snapshot();\\nselect coalesce(sum(sessions), 0) from pg_stat_database;\\nselect pg_sleep(${seconds});\\nselect pg_stat_clear_snapshot();\\nselect coalesce(sum(sessions), 0) from pg_stat_database;\\n' | P -f - | grep -E '^[0-9]+$')`,
    `  [ $# -eq 2 ] || { echo TUGRA_FENCE_READ >&2; exit 6; }`,
    `  d=$(($2-$1)); [ $d -le 1 ] || { echo "TUGRA_FENCE_SOCKET $d" >&2; exit 9; }`,
    `  want=${samples}`,
    `else`,
    `  want=${samplesWithoutCounter}`,
    `fi`,
    `k=0; while [ $k -lt $want ]; do`,
    `  n=$(P -c "select count(*) from pg_stat_activity where ${SOCKET}") || { echo TUGRA_FENCE_READ >&2; exit 6; }`,
    `  [ "$n" = 0 ] || { echo "TUGRA_FENCE_SOCKET $n" >&2; exit 9; }`,
    `  k=$((k+1)); sleep 0.1`,
    `done`,
  ].join("\n");

const REFUSED = `p=$(probe); [ "$p" = rejected ] || [ "$p" = none ] || { echo "TUGRA_FENCE_NOTLOADED $p" >&2; exit 5; }`;

/** Lines that fence the cluster and print `TUGRA_FENCED` (exit 0) once a live connection is refused and nothing else can write. */
export function fenceLines(db: DbSpec): string[] {
  return inContainer(
    db,
    [
      PRELUDE(db),
      // what cannot be fenced is looked for first: a move that cannot be fenced must not leave the rules behind longer than needed
      BACKGROUND,
      `if ! grep -q '${FENCE_TAG}' "$f"; then`,
      // the file as it was, the rules it held and whether a client could connect: what the unfence puts back and proves
      `  cp -p "$f" "$orig" || { echo TUGRA_FENCE_WRITE >&2; exit 4; }`,
      `  P -c "select type, database, user_name, address, netmask, auth_method, options from pg_hba_file_rules where error is null order by line_number" > "$orig.rules" || exit 4`,
      `  probe > "$orig.access"`,
      `  t=$(mktemp)`,
      `  { printf 'host all all 0.0.0.0/0 reject # ${FENCE_TAG}\\nhost all all ::/0 reject # ${FENCE_TAG}\\n'; cat "$f"; } > "$t"`,
      `  swap "$t" || { rm -f "$t"; echo TUGRA_FENCE_WRITE >&2; exit 4; }`,
      `  rm -f "$t"`,
      `fi`,
      // a file that does not parse is never loaded (the old rules would keep running while the file says otherwise): the file goes back
      `HBAOK || { [ -f "$orig" ] && swap "$orig"; P -c "select pg_reload_conf()" >/dev/null; rm -f "$orig" "$orig.rules" "$orig.access"; echo TUGRA_FENCE_HBAERR >&2; exit 7; }`,
      `RELOAD`,
      // the proof is a refused connection, not the file: the reload reaches the postmaster a moment after the signal
      `i=0; until p=$(probe); [ "$p" = rejected ] || [ "$p" = none ]; do i=$((i+1)); [ $i -ge 30 ] && { echo "TUGRA_FENCE_NOTLOADED $p" >&2; exit 5; }; sleep 1; done`,
      `i=0; while :; do`,
      `  n=$(P -c "select count(*) from pg_stat_activity where ${NETWORK}")`,
      `  [ "$n" = 0 ] && break`,
      `  P -c "select pg_terminate_backend(pid) from pg_stat_activity where ${NETWORK}" >/dev/null`,
      `  i=$((i+1)); [ $i -ge 30 ] && { echo "TUGRA_FENCE_BUSY $n" >&2; exit 6; }; sleep 1`,
      `done`,
      // the container's unix socket stays open for the platform's own scripts: every other session on it is ended, and none may come back
      `P -c "select pg_terminate_backend(pid) from pg_stat_activity where ${SOCKET}" >/dev/null`,
      `sleep 0.3`,
      quietWindow(3, 5, 30),
      BACKGROUND,
      REFUSED,
      `echo TUGRA_FENCED`,
    ].join("\n"),
  );
}

/**
 * Lines that check, without changing anything, that the fence still holds RIGHT NOW: a live connection is refused, nothing writes on its own
 * and no foreign session is open on the unix socket. Prints `TUGRA_FENCE_HOLDS`.
 */
export function fenceHoldsLines(db: DbSpec): string[] {
  return inContainer(db, [PRELUDE(db), REFUSED, BACKGROUND, quietWindow(1, 3, 10), REFUSED, `echo TUGRA_FENCE_HOLDS`].join("\n"));
}

/**
 * Lines that lift the fence: the tagged rules come out, the file is replaced atomically, the reload is checked and the access the cluster
 * had before the fence is proven again (the rules the file holds are the ones it held, and a live connection behaves as it did). A wildcard
 * reject the cluster had of its own is therefore not mistaken for ours. Prints `TUGRA_UNFENCED`.
 */
export function unfenceLines(db: DbSpec): string[] {
  return inContainer(
    db,
    [
      PRELUDE(db),
      `if grep -q '${FENCE_TAG}' "$f"; then`,
      `  t=$(mktemp)`,
      `  grep -v '${FENCE_TAG}' "$f" > "$t" || true`,
      `  swap "$t" || { rm -f "$t"; echo TUGRA_FENCE_WRITE >&2; exit 4; }`,
      `  rm -f "$t"`,
      `fi`,
      `HBAOK || { echo TUGRA_FENCE_HBAERR >&2; exit 7; }`,
      `RELOAD`,
      `if [ -f "$orig.rules" ]; then`,
      `  P -c "select type, database, user_name, address, netmask, auth_method, options from pg_hba_file_rules where error is null order by line_number" > "$orig.now" || exit 4`,
      `  cmp -s "$orig.now" "$orig.rules" || { rm -f "$orig.now"; echo "TUGRA_FENCE_STILL rules" >&2; exit 5; }`,
      `  rm -f "$orig.now"`,
      `fi`,
      // the loaded rules, not the file, decide what a client meets: a connection that worked before the fence must work again
      `if [ -f "$orig.access" ]; then`,
      `  want=$(cat "$orig.access")`,
      `  i=0; until [ "$(probe)" = "$want" ]; do i=$((i+1)); [ $i -ge 30 ] && { echo "TUGRA_FENCE_STILL access $want" >&2; exit 5; }; sleep 1; done`,
      `fi`,
      `rm -f "$orig" "$orig.rules" "$orig.access"`,
      `echo TUGRA_UNFENCED`,
    ].join("\n"),
  );
}

export const isFenced = (output: string): boolean => /(^|\n)TUGRA_FENCED\s*$/.test(output.trim());
export const isUnfenced = (output: string): boolean => /(^|\n)TUGRA_UNFENCED\s*$/.test(output.trim());
export const fenceHolds = (output: string): boolean => /(^|\n)TUGRA_FENCE_HOLDS\s*$/.test(output.trim());

/** Why a fence script stopped, in words (never the raw output; what a marker carries is cut to a number or a plain word), or null when it printed none of its markers. */
export function fenceReason(output: string): string | null {
  const m = /TUGRA_FENCE_(REPL|BGW|SOCKET|NOTLOADED|HBAERR|RELOAD|STILL|BUSY|WRITE|READ|NOHBA)[ \t]*([^\n]{0,60})/.exec(output);
  if (!m) return null;
  const count = /^\d{1,6}/.exec(m[2].trim())?.[0] ?? "some";
  const word = /^[A-Za-z0-9_,. -]{1,60}/.exec(m[2].trim())?.[0].trim() ?? "";
  switch (m[1]) {
    case "REPL":
      return `${count} logical-replication subscription(s) are enabled and write on their own: disable them first`;
    case "BGW":
      return `a background process (${word || "unnamed"}) can write on its own`;
    case "SOCKET":
      return `${count} other session(s) keep using the database's local socket`;
    case "NOTLOADED":
      return "a live connection was not refused after the rules were loaded";
    case "HBAERR":
      return "the access file did not parse with the fence rules in it (it was put back)";
    case "RELOAD":
      return "the server did not accept the reload";
    case "STILL":
      return `the access the database had before the fence is not back (${/^(rules|access)/.exec(word)?.[0] ?? "unknown"})`;
    case "BUSY":
      return `${count} network session(s) could not be ended`;
    default:
      return "the database's access file could not be read or written";
  }
}
