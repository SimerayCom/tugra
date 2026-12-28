/**
 * Point-in-time recovery for MySQL and MariaDB: pure builders, the binary-log counterpart of the Postgres WAL scripts.
 *
 * A PITR database runs with the binary log on (row format). The server writes its binary logs into the data volume; the
 * shipper closes the current one now and then (FLUSH BINARY LOGS), stores every closed file through the same upload sink as
 * the WAL (gzip, encryption) under the same per-database namespace, and only then purges it from the server. A stored file is
 * named `<server file>.<closed at, epoch seconds>`: the upload can lag by hours, so only the close time says what it holds. A base backup is
 * a full logical dump that records the binary log file and position it matches. A restore loads that dump into a NEW database
 * and replays the archived files from the recorded position up to the chosen moment.
 *
 * The root password is read from the container's own environment: it is never written into a script or put on an argument list.
 */
import { dbContainerName, walRestoreHostDir, type DbSpec } from "../databases/database-script";
import { buildDumpUploadScript, decodeChain, storedObjectSourceCmd } from "./backup-script";
import { baseNs } from "./base-backup-script";
import { MC_INSTALL, type DestinationSpec } from "./destination";
import { sftpNotSupported } from "./destination-key-error";
import { gpgKeyExport } from "./gpg-key";
import { MYSQL_ROOT_CLIENT } from "./mysql-move";
import { buildWalDeleteScript, type BaseCandidate, type BasePick, type WalObject } from "./pitr-restore-script";
import { walNs, walObjectName } from "./wal-ship-script";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export type BinlogEngine = "MYSQL" | "MARIADB";
export const isBinlogEngine = (engine: string): engine is BinlogEngine => engine === "MYSQL" || engine === "MARIADB";
export const supportsPitr = (engine: string): boolean => engine === "POSTGRES" || isBinlogEngine(engine) || engine === "MONGO";
export const PITR_ENGINES = ["POSTGRES", "MYSQL", "MARIADB", "MONGO"] as const;

/** Only what an image name can tell; a cluster set up by configuration is refused by the preflight, which asks the server. */
export const isClusterImage = (image: string | null | undefined): boolean => /galera|wsrep|percona-xtradb-cluster/i.test(image ?? "");
export const CLUSTER_REFUSAL = "point-in-time recovery is not supported for a clustered database (Galera or group replication)";

const DATA_DIR = "/var/lib/mysql";
/** A binary log as the server names it. */
const BINLOG_NAME = /^binlog\.(\d{6,10})$/;
/** The same file as the archive names it, with the time the server closed it. */
const ARCHIVED_NAME = /^(binlog\.(\d{6,10}))\.(\d{9,11})$/;
/** Files listed per shipper tick (the full backlog count is still reported). */
const LIST_CAP = 500;
/** Clock difference tolerated between the hub and the database server that stamps the files. */
const CLOCK_SKEW_MS = 5 * 60_000;
export const BINLOG_SHIP_BATCH = 20;

export const isBinlogName = (name: string): boolean => ARCHIVED_NAME.test(name);

/** The number of a binary log, by its server or its archive name. */
export function binlogNumber(name: string): number | null {
  const m = ARCHIVED_NAME.exec(name);
  if (m) return Number(m[2]);
  const server = BINLOG_NAME.exec(name);
  return server ? Number(server[1]) : null;
}

/** Listed archive objects carry the upload time; for a binary log the time that counts is the one it was closed at. */
export function binlogClosedObjects(objects: ReadonlyArray<WalObject>): WalObject[] {
  return objects.flatMap((o) => {
    const m = ARCHIVED_NAME.exec(o.name);
    return m ? [{ ...o, mtime: new Date(Number(m[3]) * 1000) }] : [];
  });
}

/** The server name of the file after `name`. */
export function nextBinlogName(name: string): string | null {
  const n = binlogNumber(name);
  return n === null ? null : `binlog.${String(n + 1).padStart(6, "0")}`;
}

/** `docker exec` of a shell body that has `q` (the client as root). */
function asRoot(container: string, body: string, shell = "sh", stdin = false): string {
  return `docker exec ${stdin ? "-i " : ""}${container} ${shell} -c ${shq(`${MYSQL_ROOT_CLIENT}${body}`)}`;
}

/** Wait for the real server: the image's first-boot server does not listen on TCP. */
const WAIT_READY = `i=0; until q -e "SELECT 1" >/dev/null 2>&1; do i=$((i+1)); [ $i -ge 60 ] && { echo "tugra: the database is not ready" >&2; exit 43; }; sleep 1; done; `;

// ── enabling ──

/** Read-only checks on the RUNNING database, before anything is restarted. A replica or change-data reader that is connected would lose the files it reads. */
export function buildBinlogPreflightScript(db: DbSpec): string {
  const body = [
    WAIT_READY,
    `command -v mysqlbinlog >/dev/null 2>&1 || command -v mariadb-binlog >/dev/null 2>&1 || exit 41; `,
    `command -v mysqldump >/dev/null 2>&1 || command -v mariadb-dump >/dev/null 2>&1 || exit 42; `,
    `w=$(q -N -B -e "SHOW GLOBAL VARIABLES LIKE 'wsrep_on'") || exit 43; case "$w" in *ON) exit 44;; esac; `,
    `g=$(q -N -B -e "SELECT COUNT(*) FROM information_schema.plugins WHERE plugin_name = 'group_replication' AND plugin_status = 'ACTIVE'") || exit 43; [ "$g" = 0 ] || exit 44; `,
    `r=$(q -N -B -e "SELECT COUNT(*) FROM information_schema.processlist WHERE command LIKE 'Binlog Dump%'") || exit 43; [ "$r" = 0 ] || exit 49; `,
    `d=$(q -N -B -e "SELECT @@datadir") || exit 43; [ "$d" = ${DATA_DIR}/ ] || exit 45; `,
    `e=$(q -N -B -e "SHOW GLOBAL VARIABLES WHERE Variable_name IN ('binlog_encryption', 'encrypt_binlog')") || exit 43; case "$e" in *ON) exit 46;; esac; `,
    `echo "TUGRA_BINLOG_PREFLIGHT ok"`,
  ].join("");
  return asRoot(dbContainerName(db), body);
}

/** After the restart: the binary log is on in row format and can be closed. Files from before are dropped: the archive starts here. */
export function buildBinlogVerifyScript(db: DbSpec): string {
  const body = [
    WAIT_READY,
    `s=$(q -N -B -e "SELECT @@log_bin, @@binlog_format") || exit 43; `,
    `[ "$s" = "$(printf '1\\tROW')" ] || { echo "tugra: binary log settings are $s" >&2; exit 47; }; `,
    `q -e "FLUSH BINARY LOGS" || exit 48; `,
    `f=$(q -N -B -e "SHOW BINARY LOGS" | tail -n 1 | cut -f1); [ -n "$f" ] || exit 48; `,
    `q -e "PURGE BINARY LOGS TO '$f'" || exit 48; `,
    `echo "TUGRA_BINLOG_VERIFY ok file=$f"`,
  ].join("");
  return asRoot(dbContainerName(db), body);
}

export function parseBinlogVerify(output: string): { wal: string } | null {
  const m = /^TUGRA_BINLOG_VERIFY ok file=(binlog\.\d+)$/m.exec(output);
  return m ? { wal: m[1] } : null;
}

export function binlogExitHint(exitCode: number | null): string {
  const table: Record<number, string> = {
    41: "This database image does not ship mysqlbinlog / mariadb-binlog, so a point in time could never be replayed.",
    42: "This database image does not ship mysqldump / mariadb-dump.",
    43: "The database did not answer the root login.",
    44: `${CLUSTER_REFUSAL}.`,
    45: "The data directory is not /var/lib/mysql.",
    46: "Binary log encryption is on in the server; turn it off to use point-in-time recovery.",
    47: "The server did not come up with the binary log on in row format.",
    48: "The binary log could not be closed.",
    49: "Another server or program is reading this database's binary log. Point-in-time recovery removes a binary log from the server once it is stored, which would stop that reader.",
  };
  return table[exitCode ?? -1] ?? `The check failed (exit ${exitCode ?? "?"}).`;
}

// ── shipping ──

/**
 * List the CLOSED binary logs (all but the one being written) in the WAL list format. With `flush`, the current file is first
 * closed when it has grown past `flushAbove` bytes (null = close it anyway) and the new file's size is reported, so an idle
 * server does not pile up empty files.
 */
export function buildBinlogListScript(db: { id: string }, flush: { flushAbove: number | null } | null): string {
  const c = dbContainerName(db);
  const logs = `q -N -B -e "SHOW BINARY LOGS"`;
  const lines: string[] = [];
  if (flush) {
    const close = `q -e "FLUSH BINARY LOGS" || exit 1; n=$(${logs} | tail -n 1 | cut -f2); echo "TUGRA_BINLOG_ACTIVE size=$n"`;
    const body = flush.flushAbove === null ? close : `s=$(${logs} | tail -n 1 | cut -f2); if [ "$s" -gt ${Math.floor(flush.flushAbove)} ]; then ${close}; fi`;
    lines.push(`${asRoot(c, body)} || exit 1`);
  }
  // each listed file gets the time it was last written, which is when it was closed
  const stamp = `while read -r n s; do if [ "$n" = - ]; then echo "TUGRA_WAL_LIST total=$s"; else t=$(stat -c %Y "${DATA_DIR}/$n") || exit 1; echo "WAL $n.$t $s"; fi; done`;
  lines.push(
    `OUT=$(${asRoot(c, logs)}) || exit 1`,
    `printf '%s\\n' "$OUT" | awk 'NF{c++; n[c]=$1; s[c]=$2} END{for(i=1;i<c && i<=${LIST_CAP};i++) print n[i] " " s[i]; print "- " (c>0?c-1:0)}' | docker exec -i ${c} sh -c ${shq(stamp)}`,
  );
  return lines.join("\n");
}

export function parseBinlogActiveSize(output: string): number | null {
  const m = /^TUGRA_BINLOG_ACTIVE size=(\d+)$/m.exec(output);
  return m ? Number(m[1]) : null;
}

/**
 * Store the closed files in order; each one is purged from the server only after its upload succeeded. The first failure stops. A file the
 * server cannot hand out is not uploaded over a stored copy, and a failed S3 upload is removed: a cut object must not pass for the file.
 */
export function buildBinlogShipScript(db: { id: string }, names: ReadonlyArray<string>, dest: DestinationSpec): string {
  if (dest.type === "SFTP") throw sftpNotSupported("point-in-time recovery");
  const c = dbContainerName(db);
  return names
    .map((name) => {
      const file = ARCHIVED_NAME.exec(name)?.[1];
      const next = file ? nextBinlogName(file) : null;
      if (!next) throw new Error(`refusing to ship an invalid binary log name: ${name}`);
      const upload = buildDumpUploadScript(`docker exec ${c} cat ${DATA_DIR}/${file}`, walNs(db.id), walObjectName(name, dest), dest, null, {
        atomicLocal: true,
        quiet: true,
        size: false,
      });
      // only S3 can be left with part of an object: a local file is renamed into place once it is whole
      const discard = dest.type === "S3" ? ["if [ \"$rc\" -ne 0 ]; then", "  (", buildWalDeleteScript(db.id, [name], dest, isBinlogName), "  ) >/dev/null 2>&1", "fi"] : [];
      return [
        `if ! docker exec ${c} test -f ${DATA_DIR}/${file}; then`,
        `  echo "TUGRA_WAL_FAIL ${name}"`,
        `  exit 1`,
        `fi`,
        `(`,
        upload,
        `) >/dev/null`,
        `rc=$?`,
        ...discard,
        `if [ "$rc" -eq 0 ] && ${asRoot(c, `q -e "PURGE BINARY LOGS TO '${next}'"`)}; then`,
        `  echo "TUGRA_WAL_OK ${name}"`,
        `else`,
        `  echo "TUGRA_WAL_FAIL ${name}"`,
        `  exit 1`,
        `fi`,
      ].join("\n");
    })
    .join("\n");
}

// ── base backup ──

export function binlogBaseFilename(ts: string, dest: DestinationSpec): string {
  return `${ts}.basebackup.sql.gz${dest.encryption.enabled ? ".gpg" : ""}`;
}

/**
 * A full dump of every database with the binary log position it matches, written as a comment at its head. `--source-data=2` where
 * the client knows it (MySQL 8.0.26+), `--master-data=2` otherwise (older MySQL, MariaDB). The head line is copied to stderr,
 * which is how the position reaches the hub.
 */
export function buildBinlogBaseScript(db: DbSpec, filename: string, dest: DestinationSpec, sizeNonce?: string): string {
  if (dest.type === "SFTP") throw sftpNotSupported("point-in-time recovery");
  const body = [
    WAIT_READY,
    `D=$(command -v mariadb-dump || command -v mysqldump) || exit 42; h=$("$D" --help 2>/dev/null); `,
    `case "$h" in *--source-data*) f=--source-data=2;; *) f=--master-data=2;; esac; `,
    `case "$h" in *--set-gtid-purged*) f="$f --set-gtid-purged=OFF";; esac; `,
    `MYSQL_PWD="$P" exec "$D" --all-databases --single-transaction --quick --routines --events --triggers --hex-blob --flush-privileges $f -uroot --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4`,
  ].join("");
  const producer = `${asRoot(dbContainerName(db), body)} | sed -e '1,200{/^-- CHANGE [MR]/w /dev/stderr' -e '}'`;
  return buildDumpUploadScript(producer, baseNs(db.id), filename, dest, null, { sizeNonce, verifyStored: false });
}

const POSITION = /CHANGE (?:MASTER|REPLICATION SOURCE) TO (?:MASTER|SOURCE)_LOG_FILE='(binlog\.\d{6,10})', (?:MASTER|SOURCE)_LOG_POS=(\d+)/;

/** The anchor of a base backup, stored in BaseBackup.startLsn as `<file>:<position>`. */
export function parseBinlogAnchor(output: string): string | null {
  const m = POSITION.exec(output);
  return m ? `${m[1]}:${m[2]}` : null;
}

export function splitAnchor(anchor: string | null | undefined): { file: string; position: number } | null {
  const m = /^(binlog\.\d{6,10}):(\d+)$/.exec(anchor ?? "");
  return m ? { file: m[1], position: Number(m[2]) } : null;
}

/**
 * Close the current binary log once a base backup is recorded. The dump writes nothing to the log, so on an idle server the
 * file holding the base's position would otherwise never be closed, stored, or restorable. The pause keeps the close time,
 * which has whole seconds, after the recorded completion.
 */
export function buildBinlogCloseScript(db: { id: string }): string {
  return asRoot(dbContainerName(db), `sleep 2; q -e "FLUSH BINARY LOGS"`);
}

// ── window ──

/**
 * Per base: the files from its recorded one on, with no number missing. Each file must have been closed after the base started and
 * not before the one that precedes it, so files left from an earlier numbering are never taken as a continuation. `mtime` is the
 * close time (see binlogClosedObjects), so `reach` is the moment up to which the files really hold the changes.
 */
export function binlogIntervals(bases: ReadonlyArray<BaseCandidate>, objects: ReadonlyArray<WalObject>, max: number): BasePick[] {
  const byNumber = new Map<number, WalObject[]>();
  for (const o of objects) {
    const n = binlogNumber(o.name);
    if (n === null) continue;
    byNumber.set(n, [...(byNumber.get(n) ?? []), o].sort((a, b) => a.mtime.getTime() - b.mtime.getTime()));
  }
  const out: BasePick[] = [];
  for (const b of bases) {
    const anchor = splitAnchor(b.startLsn);
    if (!anchor || !b.completedAt) continue;
    const run: WalObject[] = [];
    let floor = b.createdAt.getTime() - CLOCK_SKEW_MS;
    for (let n = binlogNumber(anchor.file)!; run.length < max; n++) {
      const o = byNumber.get(n)?.find((c) => c.mtime.getTime() >= floor);
      if (!o) break;
      run.push(o);
      floor = o.mtime.getTime();
    }
    if (run.length === 0) continue;
    const reach = run[run.length - 1].mtime;
    if (reach < b.completedAt) continue;
    out.push({ base: b, startSeg: anchor.file, run, reach });
  }
  return out;
}

/** The newest base whose interval covers `target`. */
export function pickBinlogBase(picks: ReadonlyArray<BasePick>, target: Date): BasePick | null {
  const usable = picks.filter((p) => p.base.completedAt! <= target && target <= p.reach);
  usable.sort((a, b) => b.base.createdAt.getTime() - a.base.createdAt.getTime());
  return usable[0] ?? null;
}

// ── retention ──

/** Stored files older than the first one the oldest kept base needs. */
export function binlogGcCandidates(objects: ReadonlyArray<{ name: string }>, anchors: ReadonlyArray<string | null>): string[] | null {
  const starts = anchors.map((a) => binlogNumber(splitAnchor(a)?.file ?? ""));
  if (starts.length === 0 || starts.some((n) => n === null)) return null;
  const cutoff = Math.min(...(starts as number[]));
  return objects
    .map((o) => o.name)
    .filter((name) => {
      const n = binlogNumber(name);
      return n !== null && n < cutoff;
    })
    .sort((a, b) => binlogNumber(a)! - binlogNumber(b)!);
}

// ── restore ──

export function buildBinlogPrepareScript(newId: string, bytes: number, what = "binary logs"): string {
  const dir = walRestoreHostDir(newId);
  // the listed sizes are compressed; the files and the replay text they turn into are far larger
  const needKb = Math.ceil((bytes * 8) / 1024) + 1_048_576;
  return [
    "set -e",
    `mkdir -p /etc/tugra; AVAIL=$(df -Pk /etc/tugra 2>/dev/null | awk 'NR==2{print $4}' || true)`,
    `if [ -n "$AVAIL" ] && [ "$AVAIL" -lt ${needKb} ] 2>/dev/null; then echo "tugra: not enough free disk to stage the ${what} (need ~${Math.ceil(needKb / 1024)} MiB under /etc/tugra)" >&2; exit 24; fi`,
    `rm -rf ${shq(dir)} && mkdir -p ${shq(dir)} && chmod 700 ${shq(dir)}`,
  ].join("\n");
}

export function binlogRestoreExitHint(exitCode: number | null, phase: "prepare" | "seed" | "stage"): string {
  if (phase === "prepare" && exitCode === 24) return "Not enough free disk under /etc/tugra to stage the binary logs for this restore.";
  if (phase === "stage" && exitCode === 1) return "A binary log file could not be downloaded from the backup destination.";
  return `PITR ${phase} failed (exit ${exitCode ?? "?"}).`;
}

/** The new database keeps one of these files once the replay has ended, for whoever lost the command's answer. */
export const DONE_MARK = "/tmp/tugra-pitr-done";
export const FAILED_MARK = "/tmp/tugra-pitr-failed";
const EVENTS_MARK = "/tmp/tugra-events-off";
export const BINLOG_REPLAY_FAILED = 3;
const REPLAY_DIR = "/tmp/tugra-binlog";

/** `YYYY-MM-DD HH:MM:SS` in UTC; the replay runs with TZ=UTC. Always built from a Date, never a user string. */
export function binlogStopDatetime(t: Date): string {
  return t.toISOString().slice(0, 19).replace("T", " ");
}

/** Load the base dump into the new (running, empty) database, then replay the staged files up to the target. */
export function buildBinlogApplyScript(input: {
  target: DbSpec;
  srcId: string;
  baseFilename: string;
  dest: DestinationSpec;
  files: ReadonlyArray<string>;
  position: number;
  targetTime: Date;
}): string {
  const { target, srcId, baseFilename, dest, files, position, targetTime } = input;
  if (dest.type === "SFTP") throw sftpNotSupported("point-in-time recovery");
  for (const f of files) if (!isBinlogName(f)) throw new Error(`refusing to replay an invalid binary log name: ${f}`);
  const c = dbContainerName(target);
  const load = decodeChain(dest, storedObjectSourceCmd(dest, baseNs(srcId), baseFilename), { gzip: true });
  const replay = [
    "set -e; set -o pipefail; ",
    `cd ${REPLAY_DIR}; B=$(command -v mariadb-binlog || command -v mysqlbinlog); g=; case "$("$B" --help 2>/dev/null)" in *--skip-gtids*) g=--skip-gtids;; esac; `,
    `TZ=UTC "$B" $g --start-position=${Math.floor(position)} --stop-datetime=${shq(binlogStopDatetime(targetTime))} ${files.join(" ")} | q --binary-mode; `,
    `q -e "FLUSH PRIVILEGES"; [ ! -f ${EVENTS_MARK} ] || q -e "SET GLOBAL event_scheduler = ON"; cd /; rm -rf ${REPLAY_DIR}; touch ${DONE_MARK}`,
  ].join("");
  const lines = ["set -e", "set -o pipefail", `trap 'rc=$?; [ "$rc" -eq 0 ] || docker exec ${c} touch ${FAILED_MARK} >/dev/null 2>&1' EXIT`];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  if (dest.type === "S3" && dest.s3) lines.push(MC_INSTALL);
  // the dump brings the source's events: one that ran while the log is replayed would write its rows a second time
  const eventsOff = `e=$(q -N -B -e "SELECT @@GLOBAL.event_scheduler") || exit 43; if [ "$e" = ON ]; then q -e "SET GLOBAL event_scheduler = OFF" && touch ${EVENTS_MARK}; fi`;
  lines.push(
    asRoot(c, WAIT_READY + eventsOff),
    `${load} | ${asRoot(c, "q --binary-mode", "sh", true)}`,
    `docker cp ${walRestoreHostDir(target.id)}/. ${c}:${REPLAY_DIR}`,
    asRoot(c, replay, "bash"),
    `echo "TUGRA_BINLOG_APPLIED ok"`,
  );
  return lines.join("\n");
}

export const binlogApplied = (output: string): boolean => /^TUGRA_BINLOG_APPLIED ok$/m.test(output);

/** The line a finished load and replay prints (MongoDB prints the same one). */
export const REPLAY_APPLIED_LINE = "TUGRA_BINLOG_APPLIED ok";

/** One-shot look at a replay: exit 0 = completed, BINLOG_REPLAY_FAILED = it failed, anything else = no verdict yet. */
export function buildBinlogDoneProbeScript(db: { id: string }): string {
  return `docker exec ${dbContainerName(db)} sh -c ${shq(`[ -f ${DONE_MARK} ] && exit 0; [ -f ${FAILED_MARK} ] && exit ${BINLOG_REPLAY_FAILED}; exit 1`)}`;
}
