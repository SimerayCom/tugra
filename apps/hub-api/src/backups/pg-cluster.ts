/**
 * A Postgres backup covers the whole cluster, not only the database the record names. Apps often create their own database next to the
 * one the image was started with (a record says `postgres`, the data lives in `sytrase`), and a dump of the named one alone was an
 * empty, "successful" backup. So every other database of the cluster is dumped beside the main object, each on its own
 * (`<file>.d/<name>.dump.gz[.gpg]`), and the roles and other cluster-wide definitions with them (`<file>.d/globals.sql.gz[.gpg]`).
 *
 * A restore loads every database it finds there, each with `pg_restore --clean --if-exists --single-transaction` like the main one. The
 * globals are kept for a manual recovery and never applied by a restore: an older backup would set roles back to old passwords.
 *
 * The restore-verify drill compares the copy it restored with the source cluster, database by database: tables and (estimated) rows.
 * A copy that lacks what the source holds fails the drill (`TUGRA_VERIFY_MISMATCH`), so an empty dump can never pass as a good backup.
 *
 * Pure (no I/O): shell lines only. Database names are taken from the cluster and must be plain ([A-Za-z0-9_.-]); any other name fails
 * the backup loudly instead of being skipped.
 */
import type { DbSpec } from "../databases/database-script";
import { dbContainerName } from "../databases/database-script";
import { GPG_DECRYPT, GPG_ENCRYPT, gpgKeyExport } from "./gpg-key";
import { mcHostEnv, mcTarget, type DestinationSpec } from "./destination";

/** The line a script prints for the size of what it stored (see backup-size.ts). */
export const SIZE_MARKER = "TUGRA_BACKUP_SIZE";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** The folder (S3 prefix / local directory) beside a backup's main object that holds the cluster's other databases. */
export const clusterDir = (filename: string): string => `${filename}.d`;

/** Suffix of one database's dump in that folder. */
const dumpSuffix = (dest: DestinationSpec): string => `.dump.gz${dest.encryption.enabled ? ".gpg" : ""}`;

const GPG_ENC = GPG_ENCRYPT;
const GPG_DEC = GPG_DECRYPT;

/** `psql` (or another client) inside the database's container, as its own user, reading stdin when `stdin`. */
function inCtr(db: DbSpec, cmd: string, stdin = false): string {
  return `docker exec${stdin ? " -i" : ""} -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} ${cmd}`;
}

/** The plain user databases of the cluster other than the one the record names (templates left out). */
function otherDbsQuery(db: DbSpec): string {
  const q = `select datname from pg_database where not datistemplate and datname <> ${sqlLit(db.credentials.database)} order by 1`;
  return inCtr(db, `psql -X -At -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} -c ${shq(q)}`);
}

const sqlLit = (v: string): string => `'${v.replaceAll("'", "''")}'`;

const NAME_GUARD = `case "$__d" in ''|*[!A-Za-z0-9_.-]*) echo "TUGRA: a database name the backup cannot carry: $__d" >&2; exit 4;; esac`;

/**
 * Lines that dump every other database and the globals beside `filename`, then print `TUGRA_BACKUP_SIZE <bytes>`: the main object and
 * everything beside it. `xfer` is the byte-counting stage of the main dump (see backup-script.ts), reused so a stall anywhere stops the run.
 */
export function pgClusterBackupLines(db: DbSpec, nsId: string, filename: string, dest: DestinationSpec, xfer: string | null): string[] {
  const user = shq(db.credentials.username);
  const enc = dest.encryption.enabled ? ` | ${GPG_ENC}` : "";
  const stage = xfer ? ` | ${xfer}` : "";
  const dump = `${inCtr(db, `pg_dump -Fc -Z0 --no-owner --no-acl -U ${user} "$__d"`)}${stage} | gzip${enc}`;
  const globals = `${inCtr(db, `pg_dumpall -g -U ${user} -l ${shq(db.credentials.database)}`)} | gzip${enc}`;
  const lines: string[] = [];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  if (dest.type === "S3" && dest.s3) {
    const env = mcHostEnv(dest.s3);
    const dir = mcTarget(dest.s3, nsId, clusterDir(filename));
    lines.push(
      `for __d in $(${otherDbsQuery(db)}); do`,
      `  ${NAME_GUARD}`,
      `  export __d`,
      `  ${env} bash -o pipefail -c ${shq(`${dump} | mc --quiet pipe ${dir}/"$__d"${dumpSuffix(dest)}`)}`,
      `done`,
      `${env} bash -o pipefail -c ${shq(`${globals} | mc --quiet pipe ${dir}/globals.sql.gz${dest.encryption.enabled ? ".gpg" : ""}`)}`,
      ...backupSizeLines(nsId, filename, dest),
    );
  } else {
    const main = `/etc/tugra/backups/${nsId}/${filename}`;
    const dir = `${main}.d`;
    lines.push(
      `mkdir -p ${shq(dir)}`,
      `for __d in $(${otherDbsQuery(db)}); do`,
      `  ${NAME_GUARD}`,
      `  ${dump} > ${shq(dir)}/"$__d"${dumpSuffix(dest)}`,
      `done`,
      `${globals} > ${shq(dir)}/globals.sql.gz${dest.encryption.enabled ? ".gpg" : ""}`,
      ...backupSizeLines(nsId, filename, dest),
    );
  }
  return lines;
}

/**
 * Lines that restore every database beside the backup's main object into `target` (created first when the cluster lacks it). The main
 * database is restored by the caller. Nothing beside it (an older backup) is a no-op.
 */
export function pgClusterRestoreLines(target: DbSpec, storageDbId: string, filename: string, dest: DestinationSpec): string[] {
  const user = shq(target.credentials.username);
  const suffix = dumpSuffix(dest);
  const dec = dest.encryption.enabled ? ` | ${GPG_DEC}` : "";
  const create = inCtr(target, `psql -X -v ON_ERROR_STOP=1 -U ${user} -d ${shq(target.credentials.database)} -c "CREATE DATABASE \\"$__d\\""`);
  const exists = inCtr(target, `psql -X -At -U ${user} -d ${shq(target.credentials.database)} -c "select 1 from pg_database where datname = '$__d'"`);
  const restore = inCtr(target, `pg_restore --no-owner --clean --if-exists --single-transaction -U ${user} -d "$__d"`, true);
  const lines: string[] = [];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  let list: string;
  let source: string;
  if (dest.type === "S3" && dest.s3) {
    const env = mcHostEnv(dest.s3);
    const dir = mcTarget(dest.s3, storageDbId, clusterDir(filename));
    list = `${env} mc ls ${dir}/ 2>/dev/null | awk '{print $NF}'`;
    source = `${env} mc cat ${dir}/"$__f"`;
  } else {
    const dir = `/etc/tugra/backups/${storageDbId}/${clusterDir(filename)}`;
    list = `ls -1 ${shq(dir)} 2>/dev/null`;
    source = `cat ${shq(dir)}/"$__f"`;
  }
  lines.push(
    `for __f in $(${list}); do`,
    `  case "$__f" in *${suffix}) ;; *) continue;; esac`,
    `  __d="\${__f%${suffix}}"`,
    `  ${NAME_GUARD}`,
    `  [ "$(${exists})" = 1 ] || ${create}`,
    `  ${source}${dec} | gunzip | ${restore}`,
    `done`,
  );
  return lines;
}

/** Per database of a cluster: `<name> <tables> <rows>` (rows: the planner's estimate, kept across restarts). */
function countLines(db: DbSpec, analyze: boolean, rename: { from: string; to: string } | null): string {
  const user = shq(db.credentials.username);
  const q = `select count(*), coalesce(sum(greatest(c.reltuples, 0)), 0)::bigint from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'`;
  const each = `${analyze ? `${inCtr(db, `psql -X -q -U ${user} -d "$__d" -c ANALYZE`)} >/dev/null; ` : ""}echo "$__n $(${inCtr(db, `psql -X -At -F' ' -U ${user} -d "$__d" -c ${shq(q)}`)})"`;
  const name = rename ? `__n="$__d"; [ "$__d" = ${shq(rename.from)} ] && __n=${shq(rename.to)}; ` : `__n="$__d"; `;
  return `for __d in $(${inCtr(db, `psql -X -At -U ${user} -d ${shq(db.credentials.database)} -c ${shq("select datname from pg_database where not datistemplate order by 1")}`)}); do ${name}${each}; done`;
}

/**
 * Lines that compare a restored copy with its source cluster (both on this host) and fail with `TUGRA_VERIFY_MISMATCH` when the copy
 * lacks what the source holds: a database with tables that is missing, fewer than 90% of its tables, or under half of its rows (counted
 * only from 1000 rows, so a small, busy database does not fail on its own churn). The copy's main database stands for the source's.
 */
export function pgClusterCompareLines(source: DbSpec, copy: DbSpec): string[] {
  return [
    `__src=$(${countLines(source, false, null)})`,
    `__dst=$(${countLines(copy, true, { from: copy.credentials.database, to: source.credentials.database })})`,
    `echo "TUGRA_VERIFY source:"; echo "$__src"; echo "TUGRA_VERIFY copy:"; echo "$__dst"`,
    `printf '%s\\n' "$__dst" | TUGRA_SRC="$__src" awk 'BEGIN { n = split(ENVIRON["TUGRA_SRC"], L, "\\n"); for (i = 1; i <= n; i++) { split(L[i], f, " "); if (f[1] != "") { st[f[1]] = f[2]; sr[f[1]] = f[3] } } } { dt[$1] = $2; dr[$1] = $3 } END { bad = 0; for (d in st) { t = dt[d] + 0; r = dr[d] + 0; if (st[d] > 0 && (t * 10 < st[d] * 9 || (sr[d] >= 1000 && r * 2 < sr[d]))) { print "TUGRA_VERIFY_MISMATCH " d ": source " st[d] " tables / " sr[d] " rows, copy " t " / " r > "/dev/stderr"; bad = 1 } } exit bad }'`,
  ];
}

/**
 * The drill's comparison for MySQL / MariaDB. Their backup is one schema (the record's), so the drill fails when the source server holds
 * another user schema with tables (`TUGRA_VERIFY_MISMATCH <schema>: not in the backup`), and when the copy lacks the main schema's tables
 * or rows, by the same rule as Postgres. Read as root inside each container (the image's own root password variable).
 */
export function mysqlCompareLines(source: DbSpec, copy: DbSpec): string[] {
  const q = (where: string) =>
    `select table_schema, count(*), coalesce(sum(table_rows), 0) from information_schema.tables where table_schema not in ('mysql', 'information_schema', 'performance_schema', 'sys')${where} group by 1`;
  const run = (db: DbSpec, sql: string) =>
    `docker exec ${dbContainerName(db)} sh -c ${shq(`C=$(command -v mariadb || command -v mysql); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"; MYSQL_PWD="$P" $C -uroot -N -e ${shq(sql)}`)}`;
  const main = sqlLit(source.credentials.database);
  return [
    `__src=$(${run(source, q("")).replaceAll("\n", " ")} | tr '\\t' ' ')`,
    `__dst=$(${run(copy, q(` and table_schema = ${sqlLit(copy.credentials.database)}`))} | tr '\\t' ' ' | awk -v m=${shq(source.credentials.database)} '{ $1 = m; print }')`,
    `echo "TUGRA_VERIFY source:"; echo "$__src"; echo "TUGRA_VERIFY copy:"; echo "$__dst"`,
    `printf '%s\\n' "$__dst" | TUGRA_SRC="$__src" awk -v main=${shq(source.credentials.database)} 'BEGIN { n = split(ENVIRON["TUGRA_SRC"], L, "\\n"); for (i = 1; i <= n; i++) { split(L[i], f, " "); if (f[1] != "") { st[f[1]] = f[2]; sr[f[1]] = f[3] } } } { dt[$1] = $2; dr[$1] = $3 } END { bad = 0; for (d in st) { if (d != main) { if (st[d] > 0) { print "TUGRA_VERIFY_MISMATCH " d ": " st[d] " tables on the server are not in the backup" > "/dev/stderr"; bad = 1 } continue } t = dt[d] + 0; r = dr[d] + 0; if (st[d] > 0 && (t * 10 < st[d] * 9 || (sr[d] >= 1000 && r * 2 < sr[d]))) { print "TUGRA_VERIFY_MISMATCH " d ": source " st[d] " tables / " sr[d] " rows, copy " t " / " r > "/dev/stderr"; bad = 1 } } exit bad }'`,
  ].filter(() => main.length > 0);
}

/**
 * Lines that print the size of what a backup stored, on a line of their own: `TUGRA_BACKUP_SIZE=<bytes>`, or `TUGRA_BACKUP_SIZE=unreadable`
 * when the object cannot be measured (never a silent 0). By default the main object and everything stored beside it (`<file>.d/`, none for
 * most engines); `cluster: false` counts the main object alone. Read-only, and it never fails the run: a missing folder counts as nothing,
 * an unreadable main object is reported as such.
 */
export function backupSizeLines(nsId: string, filename: string, dest: DestinationSpec, opts: { cluster?: boolean } = {}): string[] {
  const cluster = opts.cluster !== false;
  const report = `if [ -n "$__main" ]; then printf '\\n${SIZE_MARKER}=%s\\n' "$(( __main + \${__rest:-0} ))"; else printf '\\n${SIZE_MARKER}=unreadable\\n'; fi`;
  if (dest.type === "S3" && dest.s3) {
    const env = mcHostEnv(dest.s3);
    const dir = mcTarget(dest.s3, nsId, clusterDir(filename));
    return [
      `__main=$(${env} mc stat --json ${mcTarget(dest.s3, nsId, filename)} 2>/dev/null | grep -Eo '"size": *[0-9]+' | head -n 1 | grep -Eo '[0-9]+' || true)`,
      cluster
        ? `__rest=$(${env} mc ls --json --recursive ${dir}/ 2>/dev/null | grep -Eo '"size": *[0-9]+' | grep -Eo '[0-9]+' | awk '{s+=$1} END {print s+0}' || true)`
        : `__rest=0`,
      report,
    ];
  }
  const main = `/etc/tugra/backups/${nsId}/${filename}`;
  return [
    `__main=$(stat -c %s ${shq(main)} 2>/dev/null || { wc -c < ${shq(main)}; } 2>/dev/null | tr -d ' ' || true)`,
    cluster ? `__rest=$(find ${shq(`${main}.d`)} -type f -printf '%s\\n' 2>/dev/null | awk '{s+=$1} END {print s+0}' || true)` : `__rest=0`,
    report,
  ];
}
