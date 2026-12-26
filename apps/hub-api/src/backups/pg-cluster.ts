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
import { boundedRun } from "./bounded-run";
import { sftpCat, sftpCommit, sftpList, sftpSize, sftpStore } from "./sftp-script";
import { CONTROL_TIMEOUT_LINE } from "./control-timeout";

/** The line a script prints for the size of what it stored (see backup-size.ts). */
export const SIZE_MARKER = "TUGRA_BACKUP_SIZE";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** The folder (S3 prefix / local directory) beside a backup's main object that holds the cluster's other databases. */
export const clusterDir = (filename: string): string => `${filename}.d`;

/**
 * The manifest of a cluster backup, stored beside the main object (NOT inside `<file>.d/`, so that losing the folder cannot take it along): the list of
 * what the backup holds, written after everything in it was stored. Without it a restore cannot tell a backup whose sidecars were lost from one written
 * before sidecars existed.
 *   line 1  `tugra-cluster-backup 1` (the format version)
 *   then    `db <name>` for each database stored in `<file>.d/<name>.dump.gz[.gpg]`, and `globals` for `<file>.d/globals.sql.gz[.gpg]`.
 * It is encrypted like the rest when the destination encrypts (database names are data too).
 */
export const CLUSTER_MANIFEST_HEADER = "tugra-cluster-backup 1";
export const clusterManifestName = (filename: string, dest: DestinationSpec): string => `${filename}.manifest${dest.encryption.enabled ? ".gpg" : ""}`;

/** Suffix of one database's dump in that folder. */
const dumpSuffix = (dest: DestinationSpec): string => `.dump.gz${dest.encryption.enabled ? ".gpg" : ""}`;

const GPG_ENC = GPG_ENCRYPT;
const GPG_DEC = GPG_DECRYPT;

/** `psql` (or another client) inside the database's container, as its own user, reading stdin when `stdin`. */
function inCtr(db: DbSpec, cmd: string, stdin = false, env = ""): string {
  return `docker exec${stdin ? " -i" : ""}${env} -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} ${cmd}`;
}

/** How many plain (non-template) databases the cluster holds, the record's own included. */
function dbCountQuery(db: DbSpec): string {
  const q = `select count(*) from pg_database where not datistemplate`;
  return inCtr(db, `psql -X -At -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} -c ${shq(q)}`);
}

/**
 * Lines that list the cluster's other databases into `__dbs` BEFORE the loop that dumps them. `for x in $(cmd)` hides a failing `cmd`: a psql that
 * failed after the main dump made the loop run zero times and the backup report success with every other database missing. So the list is a checked
 * assignment, and a list that is empty while the cluster holds more than the record's own database fails the backup too.
 */
function enumerateDbsLines(db: DbSpec): string[] {
  const fail = (what: string) => `{ echo "TUGRA: could not ${what} of the cluster; the backup would miss databases" >&2; exit 4; }`;
  return [
    `__dbs=$($__t30 ${otherDbsQuery(db)}) || ${fail("list the databases")}`,
    `__dbn=$($__t30 ${dbCountQuery(db)}) || ${fail("count the databases")}`,
    `case "$__dbn" in ''|*[!0-9]*) ${fail("count the databases")};; esac`,
    `if [ -z "$__dbs" ] && [ "$__dbn" -gt 1 ]; then echo "TUGRA: the list of the cluster's other databases is empty, but the cluster holds $__dbn databases" >&2; exit 4; fi`,
  ];
}

/**
 * The restore's liveness probe, a shell command that prints `<active> <lock-waiting> <wait event>` for THIS restore's own PostgreSQL sessions (those whose
 * `application_name` is the run's id, set on the restore's clients through PGAPPNAME): how many are `active` and not waiting on a lock, how many are active
 * but waiting on a lock, and which lock wait events. A restore building indexes shows as active; one that waits for a lock does not count as progress. A
 * long query of some other session is not counted, and neither is the probe's own backend (it runs under a name of its own). The call has its own 30 s: a
 * probe that hangs prints nothing, which the watcher counts as a dead check.
 */
export function pgRestoreProbeCommand(db: DbSpec): string {
  const q =
    `select count(*) filter (where state = 'active' and coalesce(wait_event_type, '') <> 'Lock'), ` +
    `count(*) filter (where state = 'active' and wait_event_type = 'Lock'), ` +
    `coalesce(string_agg(distinct wait_event, ',') filter (where wait_event_type = 'Lock'), '-') ` +
    `from pg_stat_activity where application_name = '$__run'`;
  const psql = `psql -X -At -F' ' -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} -c "${q}"`;
  return `$__t30 docker exec -e PGAPPNAME="$__run-probe" -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} ${psql} 2>/dev/null`;
}

/** Cancels, server-side, whatever the restore's tagged sessions are running (`pg_cancel_backend`): the watcher runs it on expiry before it kills the client process. */
export function pgRestoreCancelCommand(db: DbSpec): string {
  const q = `select pg_cancel_backend(pid) from pg_stat_activity where application_name = '$__run' and pid <> pg_backend_pid()`;
  const psql = `psql -X -At -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} -c "${q}"`;
  return `$__t30 docker exec -e PGAPPNAME="$__run-cancel" -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} ${psql} >/dev/null 2>&1`;
}

/** The plain user databases of the cluster other than the one the record names (templates left out). */
function otherDbsQuery(db: DbSpec): string {
  const q = `select datname from pg_database where not datistemplate and datname <> ${sqlLit(db.credentials.database)} order by 1`;
  return inCtr(db, `psql -X -At -U ${shq(db.credentials.username)} -d ${shq(db.credentials.database)} -c ${shq(q)}`);
}

const sqlLit = (v: string): string => `'${v.replaceAll("'", "''")}'`;

const NAME_GUARD = `case "$__d" in ''|*[!A-Za-z0-9_.-]*) echo "TUGRA: a database name the backup cannot carry: $__d" >&2; exit 4;; esac`;

/** A sha-256 of stdin, as a function in the script: coreutils' `sha256sum`, else the BSD `shasum -a 256`. */
const SHA256_FN = `__sha256() { sha256sum 2>/dev/null || shasum -a 256; }`;

/**
 * The manifest text in `__man` (exported for the sub-shell that uploads it): the header, every database that was stored, the globals, and a TERMINAL
 * record `end <count> <sha256 of every line before it>`. A manifest cut off anywhere (after the header, after a database line) has no valid terminal
 * record, so a restore can tell it from a complete one.
 */
function manifestLines(): string[] {
  return [
    SHA256_FN,
    `__cnt=0; for __d in $__dbs; do __cnt=$((__cnt + 1)); done`,
    `__body=$(printf '%s\\n' ${shq(CLUSTER_MANIFEST_HEADER)}; for __d in $__dbs; do printf 'db %s\\n' "$__d"; done; printf 'globals\\n')`,
    `__man=$(printf '%s\\n' "$__body"; printf 'end %s %s\\n' "$__cnt" "$(printf '%s\\n' "$__body" | __sha256 | cut -d' ' -f1)")`,
    `export __man`,
  ];
}

/**
 * Lines that dump every other database and the globals beside `filename`, then print `TUGRA_BACKUP_SIZE <bytes>`: the main object and
 * everything beside it. `xfer` is the byte-counting stage of the main dump (see backup-script.ts), reused so a stall anywhere stops the run.
 */
export function pgClusterBackupLines(db: DbSpec, nsId: string, filename: string, dest: DestinationSpec, xfer: string | null, sizeNonce?: string, marks: { start: string; end: string } | null = null): string[] {
  const user = shq(db.credentials.username);
  const enc = dest.encryption.enabled ? ` | ${GPG_ENC}` : "";
  const stage = xfer ? ` | ${xfer}` : "";
  const dump = `${inCtr(db, `pg_dump -Fc -Z0 --no-owner --no-acl -U ${user} "$__d"`)}${stage} | gzip${enc}`;
  // the roles are an object of their own: counted, and with their own phases like every database
  const globals = `${inCtr(db, `pg_dumpall -g -U ${user} -l ${shq(db.credentials.database)}`)}${stage} | gzip${enc}`;
  const lines: string[] = [];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  // Each sidecar runs through the bounded collector and says nothing unless it failed: a cluster of many databases must not fill the run's output
  // with the chatter of the ones that worked, ahead of the size record.
  if (dest.type === "S3" && dest.s3) {
    const env = mcHostEnv(dest.s3);
    const dir = mcTarget(dest.s3, nsId, clusterDir(filename));
    lines.push(
      ...enumerateDbsLines(db),
      `for __d in $__dbs; do`,
      `  ${NAME_GUARD}`,
      `  export __d`,
      ...(marks ? [`  ${marks.start}`] : []),
      ...boundedRun(`${env} bash -o pipefail -c ${shq(`${dump} | mc --quiet pipe ${dir}/"$__d"${dumpSuffix(dest)}`)}`, { quiet: true }),
      ...(marks ? [`  ${marks.end}`] : []),
      `done`,
      ...(marks ? [marks.start] : []),
      ...boundedRun(`${env} bash -o pipefail -c ${shq(`${globals} | mc --quiet pipe ${dir}/globals.sql.gz${dest.encryption.enabled ? ".gpg" : ""}`)}`, { quiet: true }),
      ...(marks ? [marks.end] : []),
      // the manifest comes last: a backup that failed half way has none, and a restore refuses a folder without one
      ...manifestLines(),
      ...boundedRun(`${env} $__t120 bash -o pipefail -c ${shq(`printf '%s\\n' "$__man"${enc} | mc --quiet pipe ${mcTarget(dest.s3, nsId, clusterManifestName(filename, dest))}`)}`, { quiet: true }),
    );
  } else if (dest.type === "SFTP" && dest.sftp) {
    const sftp = dest.sftp;
    const dir = `${nsId}/${clusterDir(filename)}`;
    const store = (key: string, producer: string, maxSec: number | null = null) => [...boundedRun(sftpStore(sftp, key, producer, maxSec), { quiet: true }), ...boundedRun(sftpCommit(sftp, key), { quiet: true })];
    lines.push(
      ...enumerateDbsLines(db),
      `for __d in $__dbs; do`,
      `  ${NAME_GUARD}`,
      ...(marks ? [`  ${marks.start}`] : []),
      ...store(`${dir}/$__d${dumpSuffix(dest)}`, dump),
      ...(marks ? [`  ${marks.end}`] : []),
      `done`,
      ...(marks ? [marks.start] : []),
      ...store(`${dir}/globals.sql.gz${dest.encryption.enabled ? ".gpg" : ""}`, globals),
      ...(marks ? [marks.end] : []),
      // the manifest comes last, as for every destination
      ...manifestLines(),
      ...store(`${nsId}/${clusterManifestName(filename, dest)}`, `printf '%s\\n' "$__man"${enc}`, 120),
    );
  } else {
    const main = `/etc/tugra/backups/${nsId}/${filename}`;
    const dir = `${main}.d`;
    lines.push(
      `mkdir -p ${shq(dir)}`,
      ...enumerateDbsLines(db),
      `for __d in $__dbs; do`,
      `  ${NAME_GUARD}`,
      ...(marks ? [`  ${marks.start}`] : []),
      ...boundedRun(`{ ${dump} > ${shq(dir)}/"$__d"${dumpSuffix(dest)}; }`, { quiet: true }),
      ...(marks ? [`  ${marks.end}`] : []),
      `done`,
      ...(marks ? [marks.start] : []),
      ...boundedRun(`{ ${globals} > ${shq(dir)}/globals.sql.gz${dest.encryption.enabled ? ".gpg" : ""}; }`, { quiet: true }),
      ...(marks ? [marks.end] : []),
      ...manifestLines(),
      ...boundedRun(`$__t120 bash -o pipefail -c ${shq(`printf '%s\\n' "$__man"${enc} > ${shq(`${main}.manifest${dest.encryption.enabled ? ".gpg" : ""}`)}`)}`, { quiet: true }),
    );
  }
  // ONE size record, after everything is stored: the main object and all of the sidecars
  lines.push(...backupSizeLines(nsId, filename, dest, { cluster: true, nonce: sizeNonce }));
  return lines;
}

/**
 * The checks that run BEFORE anything of a restore touches the target, and leave the databases to restore in `__mdbs`. Which rules apply comes from the
 * hub's record of the backup (`format`), never from what storage happens to hold:
 *   - format 1 (written with a manifest, see {@link CLUSTER_MANIFEST_HEADER}): STRICT. The manifest must be there, every database it lists and the globals
 *     must be in `<file>.d/`; a folder without its manifest is a backup that was cut off partway, a manifest without its folder is a lost one: abort.
 *   - format null (every backup from before manifests): LEGACY. There is nothing to verify against, so the backup is restored as it always was: the main
 *     database, then every `<name>.dump.gz` found in `<file>.d/` (the roles are left alone, as always). No `.d` is a backup from before clusters were
 *     backed up and restores the main database alone. The listing itself is still checked: one that fails, or a folder that exists and lists nothing, aborts.
 * A listing or a read that FAILS is never read as "nothing there": it aborts (exit 4) with the reason. Every call has its own 30 s.
 */
export function pgClusterRestorePreflightLines(storageDbId: string, filename: string, dest: DestinationSpec, format: number | null = null): string[] {
  const suffix = dumpSuffix(dest);
  const globalsName = `globals.sql.gz${dest.encryption.enabled ? ".gpg" : ""}`;
  const manifest = clusterManifestName(filename, dest);
  const abort = (what: string) => `{ echo "TUGRA: ${what}; the restore stops before it touches the target" >&2; exit 4; }`;
  const lines: string[] = [`set -e`, `set -o pipefail`, SHA256_FN, CONTROL_TIMEOUT_LINE, `__mdbs=""`];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  const dec = dest.encryption.enabled ? ` | ${GPG_DEC}` : "";
  let present: string[]; // sets __names
  let readManifest: string;
  let listSidecars: string;
  if (dest.type === "S3" && dest.s3) {
    const env = mcHostEnv(dest.s3);
    const dir = mcTarget(dest.s3, storageDbId, clusterDir(filename));
    const parent = mcTarget(dest.s3, storageDbId, "").replace(/\/+$/, "");
    present = [
      `__par=$(${env} $__t30 mc ls ${parent}/ 2>&1) || ${abort("could not list the folder the backup is stored in")}`,
      // present = an EXACT name in the parent's listing, with or without the trailing slash (how a listing prints a prefix is not ours to depend on)
      `__names=$(printf '%s\\n' "$__par" | awk 'NF{print $NF}' | sed 's#/$##')`,
    ];
    // the whole read — the transfer AND the decryption — is one bounded call
    readManifest = `${env} $__t30 bash -o pipefail -c ${shq(`mc cat ${mcTarget(dest.s3, storageDbId, manifest)}${dec}`)}`;
    listSidecars = `__fs=$(${env} $__t30 mc ls ${dir}/ 2>&1) || ${abort("could not list the databases stored beside the backup")}; __fs=$(printf '%s\\n' "$__fs" | awk 'NF{print $NF}' | sed 's#/$##')`;
  } else if (dest.type === "SFTP" && dest.sftp) {
    present = [`__names=$(${sftpList(dest.sftp, storageDbId, { maxSec: 30 })}) || ${abort("could not list the folder the backup is stored in")}`];
    readManifest = `${sftpCat(dest.sftp, `${storageDbId}/${manifest}`, 30)}${dec}`;
    listSidecars = `__fs=$(${sftpList(dest.sftp, `${storageDbId}/${clusterDir(filename)}`, { maxSec: 30 })}) || ${abort("could not list the databases stored beside the backup")}`;
  } else {
    const root = `/etc/tugra/backups/${storageDbId}`;
    present = [`__names=$($__t30 ls -1 ${shq(root)} 2>/dev/null) || ${abort("could not list the folder the backup is stored in")}`];
    readManifest = `$__t30 bash -o pipefail -c ${shq(`cat ${shq(`${root}/${manifest}`)}${dec}`)}`;
    listSidecars = `__fs=$($__t30 ls -1 ${shq(`${root}/${clusterDir(filename)}`)}) || ${abort("could not list the databases stored beside the backup")}`;
  }
  lines.push(
    ...present,
    `__hasd=0; __hasm=0`,
    `printf '%s\\n' "$__names" | grep -Fx ${shq(clusterDir(filename))} >/dev/null && __hasd=1`,
    `printf '%s\\n' "$__names" | grep -Fx ${shq(manifest)} >/dev/null && __hasm=1`,
  );
  if (format === 1) {
    lines.push(
      `if [ "$__hasm" = 0 ] && [ "$__hasd" = 0 ]; then`,
      `  ${abort("the backup is recorded with a manifest, but neither the manifest nor the folder stored beside it is there")}`,
      `elif [ "$__hasm" = 0 ]; then`,
      `  ${abort("the folder stored beside the backup has no manifest (the backup was cut off partway), so what it should hold is unknown")}`,
      `else`,
      `  __man=$(${readManifest}) || ${abort("could not read the backup's manifest")}`,
      `  [ "$(printf '%s\\n' "$__man" | head -n 1)" = ${shq(CLUSTER_MANIFEST_HEADER)} ] || ${abort("the backup's manifest is of an unknown format")}`,
      // the manifest must be COMPLETE: a terminal record `end <count> <sha256 of the lines before it>`, a count that matches, no malformed, duplicate or
      // unknown record. A manifest cut off anywhere has none of that, and restoring from what survived would load fewer databases than were backed up.
      `  __end=$(printf '%s\\n' "$__man" | tail -n 1)`,
      `  __pre=$(printf '%s\\n' "$__man" | sed '$d')`,
      `  __en=$(printf '%s\\n' "$__end" | awk 'NF == 3 && $1 == "end" && $2 ~ /^[0-9]+$/ && length($3) == 64 && $3 ~ /^[0-9a-f]+$/ { print $2 }')`,
      `  [ -n "$__en" ] || ${abort("the backup's manifest has no terminal record (it was cut off)")}`,
      `  [ "$(printf '%s\\n' "$__end" | awk '{ print $3 }')" = "$(printf '%s\\n' "$__pre" | __sha256 | cut -d' ' -f1)" ] || ${abort("the backup's manifest does not match its own checksum")}`,
      `  printf '%s\\n' "$__pre" | awk -v n="$__en" -v hdr=${shq(CLUSTER_MANIFEST_HEADER)} 'NR == 1 { if ($0 != hdr) bad = 1; next } $1 == "db" && NF == 2 && $2 ~ /^[A-Za-z0-9_.-]+$/ { if (seen[$2]++) bad = 1; c++; next } $0 == "globals" { g++; next } { bad = 1 } END { exit (bad || g != 1 || c != n) }' || ${abort("the backup's manifest has a malformed, duplicate or unknown record, or a wrong database count")}`,
      `  [ "$__hasd" = 1 ] || ${abort("the backup's manifest lists databases but the folder stored beside the backup is gone")}`,
      `  ${listSidecars}`,
      `  printf '%s\\n' "$__fs" | grep -Fx ${shq(globalsName)} >/dev/null || ${abort("the roles (globals) are missing beside the backup")}`,
      `  __mdbs=$(printf '%s\\n' "$__man" | awk '$1 == "db" { print $2 }')`,
      `  for __d in $__mdbs; do`,
      `    ${NAME_GUARD}`,
      `    printf '%s\\n' "$__fs" | grep -Fx "$__d${suffix}" >/dev/null || { echo "TUGRA: the dump of database $__d is missing beside the backup; the restore stops before it touches the target" >&2; exit 4; }`,
      `  done`,
      `fi`,
    );
  } else {
    lines.push(
      // legacy: no manifest to check against; the folder, when there, is restored as it is
      `if [ "$__hasd" = 1 ]; then`,
      `  ${listSidecars}`,
      `  [ -n "$__fs" ] || ${abort("the folder stored beside the backup exists but lists nothing")}`,
      `  __mdbs=$(printf '%s\\n' "$__fs" | awk -v s=${shq(suffix)} 'length($0) > length(s) && substr($0, length($0) - length(s) + 1) == s { print substr($0, 1, length($0) - length(s)) }')`,
      `  for __d in $__mdbs; do`,
      `    ${NAME_GUARD}`,
      `  done`,
      `fi`,
    );
  }
  return lines;
}

/**
 * Lines that restore every database the manifest listed (see {@link pgClusterRestorePreflightLines}, which must have run first and left them in
 * `__mdbs`) into `target`, each created first when the cluster lacks it. The main database is restored by the caller. The roles are never applied.
 */
export function pgClusterRestoreLines(target: DbSpec, storageDbId: string, filename: string, dest: DestinationSpec, xfer: string | null = null, marks: { start: string; end: string } | null = null, format: number | null = null): string[] {
  const user = shq(target.credentials.username);
  const suffix = dumpSuffix(dest);
  const dec = dest.encryption.enabled ? ` | ${GPG_DEC}` : "";
  const create = inCtr(target, `psql -X -v ON_ERROR_STOP=1 -U ${user} -d ${shq(target.credentials.database)} -c "CREATE DATABASE \\"$__d\\""`);
  const exists = inCtr(target, `psql -X -At -U ${user} -d ${shq(target.credentials.database)} -c "select 1 from pg_database where datname = '$__d'"`);
  // the data client carries the run's id (its command line, its application_name): the stall watcher keeps the restore alive by it, and by nothing else
  const restore = inCtr(target, `pg_restore --no-owner --clean --if-exists --single-transaction -U ${user} -d "$__d"`, true, ' -e PGAPPNAME="$__run" -e TUGRA_RUN="$__run"');
  const lines: string[] = [];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  const source =
    dest.type === "S3" && dest.s3
      ? `${mcHostEnv(dest.s3)} mc cat ${mcTarget(dest.s3, storageDbId, clusterDir(filename))}/"$__f"`
      : dest.type === "SFTP" && dest.sftp
        ? sftpCat(dest.sftp, `${storageDbId}/${clusterDir(filename)}/$__f`)
        : `cat ${shq(`/etc/tugra/backups/${storageDbId}/${clusterDir(filename)}`)}/"$__f"`;
  lines.push(
    `for __d in $__mdbs; do`,
    `  __f="$__d${suffix}"`,
    `  ${NAME_GUARD}`,
    // control calls: a database-exists check that hangs is a failed call, not a restore that is "alive"
    `  [ "$($__t30 ${exists})" = 1 ] || $__t30 ${create}`,
    ...(marks ? [`  ${marks.start}`] : []),
    // the byte-counting stage of the main restore (see backup-script.ts): the other databases' bytes are counted and watched too
    `  ${source}${xfer ? ` | ${xfer}` : ""}${dec} | gunzip | ${restore}`,
    ...(marks ? [`  ${marks.end}`] : []),
    `done`,
    // a legacy restore says so, and how many other databases it restored without anything to verify them against (the hub keeps it on the restore)
    ...(format === 1 ? [] : [`echo "TUGRA_RESTORE_MODE legacy-unverified databases=$(printf '%s\\n' "$__mdbs" | grep -c . || true)"`]),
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

/** Said instead of a comparison when the live server could not be read: that is no word about the backup, so the drill goes on without one. */
const COMPARE_UNREAD = "TUGRA_VERIFY the live database could not be read";

/**
 * Lines that compare a restored copy with its source cluster (both on this host) and fail with `TUGRA_VERIFY_MISMATCH` when the copy
 * lacks what the source holds: a database with tables that is missing, fewer than 90% of its tables, or under half of its rows (counted
 * only from 1000 rows, so a small, busy database does not fail on its own churn). The copy's main database stands for the source's.
 */
export function pgClusterCompareLines(source: DbSpec, copy: DbSpec): string[] {
  return [
    `__src=$(${countLines(source, false, null)})`,
    `if [ -z "$__src" ]; then echo ${shq(COMPARE_UNREAD)}; else`,
    `__dst=$(${countLines(copy, true, { from: copy.credentials.database, to: source.credentials.database })})`,
    `echo "TUGRA_VERIFY source:"; echo "$__src"; echo "TUGRA_VERIFY copy:"; echo "$__dst"`,
    `printf '%s\\n' "$__dst" | TUGRA_SRC="$__src" awk 'BEGIN { n = split(ENVIRON["TUGRA_SRC"], L, "\\n"); for (i = 1; i <= n; i++) { split(L[i], f, " "); if (f[1] != "") { st[f[1]] = f[2]; sr[f[1]] = f[3] } } } { dt[$1] = $2; dr[$1] = $3 } END { bad = 0; for (d in st) { t = dt[d] + 0; r = dr[d] + 0; if (st[d] > 0 && (t * 10 < st[d] * 9 || (sr[d] >= 1000 && r * 2 < sr[d]))) { print "TUGRA_VERIFY_MISMATCH " d ": source " st[d] " tables / " sr[d] " rows, copy " t " / " r > "/dev/stderr"; bad = 1 } } exit bad }'`,
    `fi`,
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
    `if ! __src=$(${run(source, q("")).replaceAll("\n", " ")} | tr '\\t' ' '); then echo ${shq(COMPARE_UNREAD)}; else`,
    `__dst=$(${run(copy, q(` and table_schema = ${sqlLit(copy.credentials.database)}`))} | tr '\\t' ' ' | awk -v m=${shq(source.credentials.database)} '{ $1 = m; print }')`,
    `echo "TUGRA_VERIFY source:"; echo "$__src"; echo "TUGRA_VERIFY copy:"; echo "$__dst"`,
    `printf '%s\\n' "$__dst" | TUGRA_SRC="$__src" awk -v main=${shq(source.credentials.database)} 'BEGIN { n = split(ENVIRON["TUGRA_SRC"], L, "\\n"); for (i = 1; i <= n; i++) { split(L[i], f, " "); if (f[1] != "") { st[f[1]] = f[2]; sr[f[1]] = f[3] } } } { dt[$1] = $2; dr[$1] = $3 } END { bad = 0; for (d in st) { if (d != main) { if (st[d] > 0) { print "TUGRA_VERIFY_MISMATCH " d ": " st[d] " tables on the server are not in the backup" > "/dev/stderr"; bad = 1 } continue } t = dt[d] + 0; r = dr[d] + 0; if (st[d] > 0 && (t * 10 < st[d] * 9 || (sr[d] >= 1000 && r * 2 < sr[d]))) { print "TUGRA_VERIFY_MISMATCH " d ": source " st[d] " tables / " sr[d] " rows, copy " t " / " r > "/dev/stderr"; bad = 1 } } exit bad }'`,
    `fi`,
  ].filter(() => main.length > 0);
}

/** The prefix of the line a run's size is printed on: with a nonce `TUGRA_BACKUP_SIZE.<nonce>=`, which no tool's output can produce by accident. */
export function sizeRecordPrefix(nonce?: string): string {
  if (nonce !== undefined && !/^[0-9a-f]{8,64}$/.test(nonce)) throw new Error("invalid size nonce");
  return nonce ? `${SIZE_MARKER}.${nonce}` : SIZE_MARKER;
}

/** The default root of a LOCAL destination's backups. */
export const LOCAL_BACKUP_ROOT = "/etc/tugra/backups";

/**
 * Lines that print the size of what a backup stored as ONE record on a line of its own: `TUGRA_BACKUP_SIZE.<nonce>=<bytes>`, or `…=unreadable` when it
 * cannot be measured (never a silent 0 and never a partial total). By default the main object and everything stored beside it (`<file>.d/`);
 * `cluster: false` counts the main object alone. Read-only, and it NEVER fails the run: every read is guarded, a listing that fails (even after
 * returning some entries) or that holds nothing where the cluster's sidecars must be makes the whole record `unreadable`, and the sum is done in the
 * shell's own integer arithmetic (a multi-GiB total through awk's `print s+0` came out as `1.5e+10` on mawk, which bash arithmetic rejects).
 * S3 listings are JSON and local ones are one decimal size per file; both go through the same checked sum. A remote `mc` call gets 60 s of its own, so
 * a hung one is `unreadable` instead of eating the deadline of an upload that already succeeded. The lines leave `__ok` (1 when the record is a size)
 * and `__main` behind.
 */
export function backupSizeLines(nsId: string, filename: string, dest: DestinationSpec, opts: { cluster?: boolean; nonce?: string; localRoot?: string } = {}): string[] {
  const cluster = opts.cluster !== false;
  const prefix = sizeRecordPrefix(opts.nonce);
  const lines: string[] = [`__ok=1; __rest=0; __cnt=0`, `command -v timeout >/dev/null 2>&1 && __to="timeout 60" || __to=""`];
  // the sizes of a listing, one number per word, validated: a word that is not a plain number makes the record unreadable
  const sum = (list: string, numbers: string): string[] => [
    `for __n in ${numbers}; do`,
    `  case "$__n" in ''|*[!0-9]*) __ok=0;; *) if [ "\${#__n}" -le 15 ]; then __rest=$((__rest + 10#$__n)); __cnt=$((__cnt + 1)); else __ok=0; fi;; esac`,
    `done`,
  ];
  if (dest.type === "S3" && dest.s3) {
    const env = mcHostEnv(dest.s3);
    lines.push(`__main=$(${env} $__to mc stat --json ${mcTarget(dest.s3, nsId, filename)} 2>/dev/null | grep -Eo '"size": *[0-9]+' | head -n 1 | grep -Eo '[0-9]+' || true)`);
    if (cluster) {
      lines.push(
        `__lst=$(${env} $__to mc ls --json --recursive ${mcTarget(dest.s3, nsId, clusterDir(filename))}/ 2>/dev/null) || __ok=0`,
        ...sum("__lst", `$(printf '%s\\n' "$__lst" | grep -Eo '"size": *[0-9]+' | grep -Eo '[0-9]+' || true)`),
      );
    }
  } else if (dest.type === "SFTP" && dest.sftp) {
    lines.push(`__main=$(${sftpSize(dest.sftp, `${nsId}/${filename}`)} 2>/dev/null || true)`);
    if (cluster) {
      lines.push(
        `__lst=$(${sftpList(dest.sftp, `${nsId}/${clusterDir(filename)}`, { long: true })} 2>/dev/null) || __ok=0`,
        ...sum("__lst", `$(printf '%s\\n' "$__lst" | awk '$1 ~ /^-/ { print $5 }')`),
      );
    }
  } else {
    const main = `${opts.localRoot ?? LOCAL_BACKUP_ROOT}/${nsId}/${filename}`;
    lines.push(`__main=$(stat -c %s ${shq(main)} 2>/dev/null || { wc -c < ${shq(main)}; } 2>/dev/null | tr -d ' ' || true)`);
    if (cluster) {
      // portable (no find -printf): the sidecars are plain files of one folder; a file that cannot be measured reads as `bad`
      lines.push(
        `__lst=$(for __f in ${shq(`${main}.d`)}/*; do if [ -f "$__f" ]; then __s=$({ wc -c < "$__f"; } 2>/dev/null | tr -d ' '); echo "\${__s:-bad}"; fi; done) || __ok=0`,
        ...sum("__lst", `$__lst`),
      );
    }
  }
  lines.push(
    // a cluster backup always has at least its roles beside the main object: a listing with no sizes in it is not a measurement
    ...(cluster ? [`if [ "$__cnt" -eq 0 ]; then __ok=0; fi`] : []),
    `case "$__main" in ''|*[!0-9]*) __ok=0;; esac`,
    `if [ "\${#__main}" -gt 15 ]; then __ok=0; fi`,
    `if [ "$__ok" = 1 ]; then __sz=$((10#$__main + __rest)); else __sz=unreadable; fi`,
    `printf '\\n${prefix}=%s\\n' "$__sz"`,
  );
  return lines;
}
