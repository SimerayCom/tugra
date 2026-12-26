/**
 * Pure builders for the shell scripts the agent runs to dump / restore a managed
 * database to/from a backup destination (the server's own disk, an S3 bucket or an SFTP server).
 *
 * Every engine dumps to stdout, then a uniform pipeline applies: gzip → optional
 * gpg (AES-256 symmetric) → sink (a local file, or `mc pipe` to S3). The dump is
 * never returned through the agent exec channel (which caps output at 64KB) — it
 * streams straight to the destination; only a small size line comes back.
 */

import { PROBE_NAME } from "../common/compose-members";
import {
  dbContainerName,
  type DbCredentials,
  type DbEngine,
  type DbSpec,
} from "../databases/database-script";
import { clickhouseImportRestoreLines, DB_PW_ENV, MONGO_DUMP_BODY, mongoImportRestoreLines } from "../importer/safe-db-scripts";
import { scannedPgRestoreLines } from "./restore-scan";
import {
  mcHostEnv,
  mcTarget,
  MC_ALIAS,
  MC_INSTALL,
  type DestinationSpec,
  type S3Config,
} from "./destination";
import { sftpCat, sftpCommit, sftpExists, sftpRemove, sftpRemoveDir, sftpPartKey, sftpStore } from "./sftp-script";
import { BOUND_FN, boundedRun } from "./bounded-run";
import { CONTROL_CALL_SEC, CONTROL_KILL_GRACE_SEC, CONTROL_TIMEOUT_LINE } from "./control-timeout";
import { backupSizeLines, clusterDir, mysqlCompareLines, pgClusterBackupLines, pgClusterCompareLines, pgClusterRestoreLines, pgClusterRestorePreflightLines, pgRestoreProbeCommand, pgRestoreCancelCommand, clusterManifestName } from "./pg-cluster";
import { drillMark } from "./drill-steps";
import { companionDecode, companionObject } from "./companion-object";
import { MYSQL_ROOT_CLIENT, MYSQL_USERS_OBJECT, mysqlBackupAfterLines, mysqlCarryRestoreLines } from "./mysql-move";
import { randomBytes } from "node:crypto";
import { mongoReadyLoop, mongoStagedRestoreLines } from "./mongo-move";
import { REDIS_ACL_OBJECT, redisAclBackupAfterLines, redisAclRestoreLines } from "./redis-move";
import { GPG_DECRYPT, GPG_ENCRYPT, GPG_KEY_FD, GPG_KEY_IN, gpgKeyExport, gpgKeyExportOf } from "./gpg-key";
export { gpgKeyExport } from "./gpg-key";

export const BACKUP_DIR = "/etc/tugra/backups";

const EXT: Record<DbEngine, string> = {
  POSTGRES: "dump", // pg_dump custom format (-Fc) → restore via pg_restore --clean
  MYSQL: "sql",
  MARIADB: "sql",
  REDIS: "rdb",
  KEYDB: "rdb",
  MONGO: "archive",
  DRAGONFLY: "rdb", // Dragonfly SAVE RDB → single-file RDB snapshot
  CLICKHOUSE: "zip", // ClickHouse BACKUP … TO File('.zip') → single archive
  LIBSQL: "db", // unused — libSQL has no dump/restore pipeline (supportsBackup=false)
};

export function backupDir(dbId: string): string {
  return `${BACKUP_DIR}/${dbId}`;
}

export function backupPath(dbId: string, filename: string): string {
  return `${backupDir(dbId)}/${filename}`;
}

/** Final filename including the pipeline suffixes (.gz always, .gpg if encrypted). */
export function backupFilename(engine: DbEngine, ts: string, dest: DestinationSpec): string {
  let f = `${ts}.${EXT[engine]}.gz`;
  if (dest.encryption.enabled) f += ".gpg";
  return f;
}

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** Engine-specific command that writes the raw dump of `name` (a DB container) to stdout. Exported +
 *  parameterized on (engine, container, creds) so BOTH Tugra's own backups and the importer's SSH data-plane
 *  share one source of truth — a dump therefore always matches what Tugra restores. */
export function dumpDbToStdout(engine: DbEngine, name: string, creds: DbCredentials, opts: { /** Tugra's own backup: the client is probed for the options it knows, and no secret is an argument */ own?: boolean } = {}): string {
  const { username, password, database } = creds;
  switch (engine) {
    case "POSTGRES":
      // -Fc custom format (enables pg_restore --clean/--if-exists on restore);
      // -Z0 leave compression to the shared `| gzip` stage; --no-owner/--no-acl
      // for portable restore into a differently-owned database.
      return `docker exec -e PGPASSWORD=${shq(password)} ${name} pg_dump -Fc -Z0 --no-owner --no-acl -U ${shq(username)} ${shq(database)}`;
    case "MYSQL":
      if (opts.own) {
        // The client says which options it has: --set-gtid-purged=OFF (a server with GTIDs makes the dump open with SET @@GLOBAL.GTID_PURGED, which
        // a restore into a server with its own GTID history rejects) only from MySQL 5.6, --no-tablespaces only from 5.7.31 / 8.0.21; an older client
        // keeps the arguments it always had. --default-character-set=utf8mb4: mysqldump 5.7 reads in utf8 (3 bytes) and turns every emoji into "?".
        const body = 'h=$(mysqldump --help 2>/dev/null); f=; case "$h" in *--set-gtid-purged*) f="$f --set-gtid-purged=OFF";; esac; case "$h" in *--no-tablespaces*) f="$f --no-tablespaces";; esac; exec mysqldump --single-transaction --quick --routines --events --triggers $f -u"$1" --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4 "$2"';
        return `docker exec -e MYSQL_PWD ${name} sh -c ${shq(body)} tugra-dump ${shq(username)} ${shq(database)}`; // MYSQL_PWD: exported by the script (see dumpEnvLines)
      }
      // --single-transaction: consistent InnoDB snapshot without locking tables;
      // --quick: stream rows (don't buffer whole tables in RAM); --no-tablespaces:
      // avoid needing PROCESS privilege. --protocol=TCP -h127.0.0.1: force a TCP
      // connection — the default is a unix socket whose path differs across images
      // (e.g. /run/mysqld vs /var/run/mysqld) and is often absent inside the
      // container, which made the client connect to the wrong/missing socket and
      // the dump fail with an empty/garbage result.
      // (the importer's source host: its client may be anything, so no option beyond the original ones and the character set)
      return `docker exec -e MYSQL_PWD=${shq(password)} ${name} mysqldump --single-transaction --quick --routines --events --triggers --no-tablespaces -u${shq(username)} --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4 ${shq(database)}`;
    case "MARIADB":
      if (opts.own) return `docker exec -e MYSQL_PWD ${name} mariadb-dump --single-transaction --quick --routines --events --triggers -u${shq(username)} --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4 ${shq(database)}`;
      return `docker exec -e MYSQL_PWD=${shq(password)} ${name} mariadb-dump --single-transaction --quick --routines --events --triggers -u${shq(username)} --protocol=TCP -h127.0.0.1 --default-character-set=utf8mb4 ${shq(database)}`;
    case "MONGO":
      // Tugra's own backup never puts the password on an argument: it reaches a 0600 config file inside the container (importer/safe-db-scripts.ts)
      if (opts.own) return `docker exec -e ${DB_PW_ENV} ${name} sh -c ${shq(MONGO_DUMP_BODY)} tugra-mongo ${shq(username)}`;
      return `docker exec ${name} mongodump --username ${shq(username)} --password ${shq(password)} --authenticationDatabase admin --archive`;
    case "REDIS":
    case "KEYDB": {
      // redis-cli/keydb-cli exit 0 even on NOAUTH / WRONGPASS, so the old `SAVE >/dev/null 2>&1 && cat`
      // chain silently `cat`s a STALE /data/dump.rdb when the password is wrong — staging a bogus dump that
      // looks successful. Capture SAVE's reply and read the file ONLY when it is exactly "OK" (the Dragonfly
      // pattern). Password via the REDISCLI_AUTH env so it never lands on the cli's argv (visible in host `ps`).
      const cli = engine === "KEYDB" ? "keydb-cli" : "redis-cli";
      const auth = opts.own ? `docker exec -e REDISCLI_AUTH` : `docker exec -e ${shq(`REDISCLI_AUTH=${password}`)}`;
      return `${auth} ${name} sh -c ${shq(
        `r=$(${cli} --no-auth-warning SAVE 2>&1); if [ "$r" = OK ]; then cat /data/dump.rdb; else echo "${engine} SAVE failed: $r" >&2; exit 1; fi`,
      )}`;
    }
    case "DRAGONFLY":
      // Redis-wire compatible. `SAVE RDB <base>` forces a SINGLE-file RDB snapshot (default is the
      // multi-file DFS format). We do NOT use redis-cli's `-e` here: the version bundled in the Dragonfly
      // image exits 0 even on a command error with `-e`, so it can't be trusted to signal a failed SAVE.
      // Instead capture the reply and require it to be exactly "OK" — only then is the snapshot read. Password
      // via REDISCLI_AUTH env so it never hits redis-cli's argv. rc-preserving: cleanup rm never masks the exit.
      return `docker exec -e ${opts.own ? "REDISCLI_AUTH" : shq(`REDISCLI_AUTH=${password}`)} ${name} sh -c ${shq(
        'rm -f /data/tugra_backup.rdb; r=$(redis-cli --no-auth-warning SAVE RDB tugra_backup 2>&1); if [ "$r" = OK ]; then cat /data/tugra_backup.rdb; rc=0; else echo "dragonfly SAVE failed: $r" >&2; rc=1; fi; rm -f /data/tugra_backup.rdb; exit $rc',
      )}`;
    case "CLICKHOUSE": {
      // `BACKUP … TO File('.zip')` (File backend). Written under /var/lib/clickhouse/backups — the default
      // `backups.allowed_path` (File() paths are allow-list-gated). Identifier is DOUBLE-QUOTE quoted (\"…\"),
      // NOT backtick — backticks inside the double-quoted --query would trigger shell command substitution in
      // the container's `sh -c`. We pass explicit --host/--port/--user/--password (the user/password come from
      // the container's own CLICKHOUSE_USER/CLICKHOUSE_PASSWORD env — never on our argv): the default client
      // connects as `default` with no password, which has no grant on the managed DB, so the dump failed.
      // CH_WAIT polls `SELECT 1` because clickhouse-server accepts connections only seconds after the container
      // reports running — an un-waited BACKUP raced the server startup and errored "Connection refused".
      // chown: `docker exec` runs as root, so a root-created backups dir is unwritable by the clickhouse
      // user (uid 101) the server runs as → BACKUP failed "Cannot open …zip.lock: Permission denied". Hand
      // the dir to clickhouse (idempotent — also heals a dir left root-owned by an earlier broken run).
      const chCli = `clickhouse-client --host 127.0.0.1 --port 9000 --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"`;
      const chWait = `i=0; until ${chCli} --query "SELECT 1" >/dev/null 2>&1; do i=$((i+1)); [ $i -ge 30 ] && { echo "tugra: clickhouse not ready" >&2; exit 1; }; sleep 2; done;`;
      const chDir = "mkdir -p /var/lib/clickhouse/backups; chown clickhouse:clickhouse /var/lib/clickhouse/backups 2>/dev/null || true;";
      return `docker exec ${name} sh -c ${shq(
        `${chWait} ${chDir} ${chCli} --query "BACKUP DATABASE \\"${database}\\" TO File('/var/lib/clickhouse/backups/tugra_backup.zip')" >/dev/null && cat /var/lib/clickhouse/backups/tugra_backup.zip; rc=$?; rm -f /var/lib/clickhouse/backups/tugra_backup.zip; exit $rc`,
      )}`;
    }
    case "LIBSQL":
      throw new Error("backup not supported for libsql"); // unreachable — gated by supportsBackup()
  }
}

/**
 * The lines that put a Tugra backup's credential into the ENVIRONMENT of the script (the agent runs it from a private file): the dump command
 * and every producer that follows (the accounts, the ACL list) name the variable only, so no password is in the argument list of a docker client,
 * of `bash -c` (the S3 upload runs the whole pipeline inside one) or of anything else on the host.
 */
export function dumpEnvLines(engine: DbEngine, creds: DbCredentials): string[] {
  const v = shq(creds.password);
  if (engine === "MYSQL" || engine === "MARIADB") return [`export MYSQL_PWD=${v}`];
  if (engine === "MONGO") return [`export ${DB_PW_ENV}=${v}`];
  if (engine === "REDIS" || engine === "KEYDB" || engine === "DRAGONFLY") return [`export REDISCLI_AUTH=${v}`];
  return [];
}

/** A managed Tugra database's dump command — the DbSpec-shaped wrapper over {@link dumpDbToStdout}. */
function dumpToStdout(db: DbSpec): string {
  return dumpDbToStdout(db.engine, dbContainerName(db), db.credentials, { own: true });
}

/**
 * A command that BLOCKS until the engine actually accepts connections, or null if the engine needs none
 * (or embeds its own wait). A container reports "running" seconds before the server is ready to serve — a
 * backup fired right after provision, or a restore into a just-created container (clone / migration), would
 * otherwise race the startup and fail. Run as its own line before the dump/restore so a never-ready server
 * fails loud. MySQL/MariaDB: poll `SELECT 1` on the target DB over TCP (also waits for the DB to be created
 * by first-boot init). ClickHouse embeds its own SELECT 1 wait inside the dump/restore command, so it
 * returns null here.
 */
export function readinessPrelude(engine: DbEngine, name: string, creds: DbCredentials, opts: { /** the password is already exported by the script (own backups): no password on any argument */ env?: boolean } = {}): string | null {
  const { username, password, database } = creds;
  switch (engine) {
    case "MYSQL":
    case "MARIADB": {
      const client = engine === "MARIADB" ? "mariadb" : "mysql";
      const u = shqInner(username);
      const db = shqInner(database);
      const wait =
        `i=0; until ${client} -u${u} --protocol=TCP -h127.0.0.1 -e "SELECT 1" ${db} >/dev/null 2>&1; ` +
        `do i=$((i+1)); [ $i -ge 60 ] && { echo "tugra: ${client} not ready" >&2; exit 1; }; sleep 1; done`;
      return opts.env ? `docker exec -e MYSQL_PWD ${name} sh -c ${shq(wait)}` : `MYSQL_PWD=${shq(password)} docker exec -e MYSQL_PWD ${name} sh -c ${shq(wait)}`;
    }
    case "POSTGRES": {
      // Wait until the role AND the target DB exist and accept connections — first-boot initdb creates them a
      // few seconds after the container reports "running", so a restore into a freshly provisioned container
      // (verify drill / clone) would otherwise race startup. psql over the local socket matches how pg_restore
      // connects below (an already-running same-DB restore passes this on the first try).
      const u = shqInner(username);
      const db = shqInner(database);
      const wait =
        `i=0; until psql -U ${u} -d ${db} -c "SELECT 1" >/dev/null 2>&1; ` +
        `do i=$((i+1)); [ $i -ge 60 ] && { echo "tugra: postgres not ready" >&2; exit 1; }; sleep 1; done`;
      return `docker exec -e PGPASSWORD=${shq(password)} ${name} sh -c ${shq(wait)}`;
    }
    case "MONGO": {
      // the root user is waited for through the same environment-password shell the dump uses: no password on the argument list of docker or of the shell inside
      return mongoReadyLoop(name, username, !opts.env, password);
    }
    default:
      return null;
  }
}

// Quote a value that is embedded inside an already single-quoted `sh -c` string.
function shqInner(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** First line of every encrypted backup/restore script: fail fast with a greppable marker (exit 5) when the host
 *  has no gpg, instead of an opaque "gpg: command not found" buried in a pipe. Added ONLY for encrypted
 *  destinations, so unencrypted scripts stay byte-identical. */
export const GPG_PREFLIGHT =
  `command -v gpg >/dev/null 2>&1 || { echo "TUGRA_GPG_MISSING: gpg not found on this host (install gnupg)" >&2; exit 5; }`;

const gpgEncrypt = (_dest: DestinationSpec): string => GPG_ENCRYPT;
const gpgDecrypt = (_dest: DestinationSpec): string => GPG_DECRYPT;

/**
 * A dump or restore runs as long as data moves, however big the database: a byte-counting stage (`dd status=progress`) sits in the pipe and a
 * watcher stops the whole pipe only after `stallSec` seconds without a single byte. A host whose `dd` cannot report progress runs without the
 * watcher (the stage is then a plain `cat`), under the hub's own ceiling.
 */
export { BOUND_FN, boundedRun, newSizeNonce } from "./bounded-run";

export const XFER_STALL_SEC = 900;
/** How often the watcher looks at the byte count. */
const XFER_POLL_SEC = 15;

/** Where one transfer's byte count is written: only [A-Za-z0-9_./-], so it is safe bare inside a quoted trap too. */
const xferFile = (): string => `"$__xf"`;
const xferPrefix = (nsId: string, filename: string): string =>
  `/tmp/tugra-xfer.${nsId.replace(/[^A-Za-z0-9_.-]/g, "_")}.${filename.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
/**
 * Defines `__xf`, the byte-count file of THIS invocation: the script's own pid is in its name, so two runs of the same backup (a restore into two
 * targets at once) never share one — one finishing would otherwise truncate and remove the file the other's watcher is reading.
 */
const xferFileLine = (nsId: string, filename: string): string => `__xf="${xferPrefix(nsId, filename)}.$$.progress"; export __xf`;

/** How the process that reads the database looks in its container, per engine (see {@link dumpDbToStdout}): an extended regular expression. */
function dumpReaderPattern(engine: DbEngine): string {
  switch (engine) {
    case "POSTGRES":
      return "pg_dump";
    case "MYSQL":
    case "MARIADB":
      return "mysqldump|mariadb-dump";
    case "MONGO":
      return "mongodump";
    case "CLICKHOUSE":
      return "BACKUP DATABASE";
    default:
      return "--no-auth-warning SAVE";
  }
}

/**
 * Does anything of the run that writes this backup still go on? Two things can:
 *  - its script. The byte-count file names the script's pid and stays until the script ends. A script that was killed leaves the file behind, so the
 *    pid must also still be a script of the agent;
 *  - the process that reads the database. The script and the upload end with the agent's container, but a `docker exec` that loses its client keeps
 *    running in the database's container: that backup is lost, and a new dump would still run beside the old one. `docker top` lists it from outside.
 * Changes nothing. Docker not answering is a failure, never a "none". Read the answer with {@link dumpAlive}.
 */
export function buildDumpAliveScript(nsId: string, filename: string, db: { container: string; engine: DbEngine }): string {
  return [
    `for f in ${xferPrefix(nsId, filename)}.*.progress; do`,
    `  p=\${f%.progress}; p=\${p##*.}`,
    `  if tr '\\0' ' ' 2>/dev/null < "/proc/$p/cmdline" | grep -q tugra-cmd-; then echo TUGRA_DUMP=running; exit 0; fi`,
    `done`,
    `docker version >/dev/null 2>&1 || exit 1`,
    `if t=$(docker top ${db.container} 2>/dev/null); then`,
    `  if grep -qE -e ${shq(dumpReaderPattern(db.engine))} <<< "$t"; then echo TUGRA_DUMP=running; exit 0; fi`,
    `elif [ "$(docker inspect -f '{{.State.Running}}' ${db.container} 2>/dev/null)" = true ]; then exit 1; fi`,
    `echo TUGRA_DUMP=none`,
  ].join("\n");
}

/** true: it runs; false: it does not; null: the server did not say. */
export function dumpAlive(output: string): boolean | null {
  const m = /^TUGRA_DUMP=(running|none)$/m.exec(output);
  return m ? m[1] === "running" : null;
}

/** The byte-counting stage of the pipe: `$TUGRA_XFER` is `dd ... status=progress` or `cat` (set by {@link stallWatchLines}). */
const xferStage = (file: string): string => `$TUGRA_XFER 2>>${file}`;
/**
 * The byte stage of a move's carry restore. What follows the end of the stream (index builds, an AOF rewrite, the switch of a staged restore, the
 * accounts) is the engine finishing, not data failing to move: when the last byte has passed the stage marks the object as ended (see {@link xferMark}),
 * so the watcher judges the byte count only while the stream runs, and the engine's own steps have their own limits (the outer timeout, their own waits).
 */
export const xferStageRestore = (file: string): string => `{ $TUGRA_XFER 2>>${file}; __rc=$?; ${xferMark(file, "end")}; exit $__rc; }`;

/**
 * How long a transfer may go without moving, per OBJECT (the main dump, each of a cluster's other databases, its roles; on a restore the main database
 * and each of the others). Each object has three phases and a budget of its own, re-armed whenever a new object starts; the script marks the start and
 * the end of an object in the byte-count file (see {@link xferMark}), the end only once the object is confirmed stored / restored:
 *  - startup (before its first byte: a dump waiting on a lock, a hung connect): {@link XFER_FIRST_BYTE_SEC};
 *  - streaming (bytes counted, a counting stage running): {@link XFER_STALL_SEC} without a new byte;
 *  - finalization (after its last byte): on a BACKUP the upload gets {@link XFER_TAIL_SEC}; on a RESTORE (`pg_restore` building indexes, minutes to
 *    hours) there is no time budget but the restore must be provably alive — the restore's own client process (found by the run's tag, not by being a
 *    docker child) running, or PostgreSQL sessions tagged with the run's `application_name` actively working — and {@link XFER_DEAD_CHECKS} polls in a
 *    row without either stop the run with a clear reason.
 * Between objects, and after the last one (the size measured, the copy compared), nothing here is judged: those steps have their own short timeouts.
 * The hub's two-week ceiling (backup-runner.service.ts) bounds what none of this sees, and a restore's caller can put a deadline of its own on top
 * (`deadlineSec`: the outage a project move may cost).
 */
export const XFER_FIRST_BYTE_SEC = 1800;
export const XFER_TAIL_SEC = 1800;
export const XFER_DEAD_CHECKS = 4;
/** A restore session that stays `active` but waits on a lock this long is as good as dead: it is stopped with the lock it waits on in the reason. */
export const XFER_LOCK_SEC = 600;

export { CONTROL_CALL_SEC, CONTROL_KILL_GRACE_SEC, CONTROL_TIMEOUT_LINE };

export interface StallWatchOpts {
  /** Stop the run when an object moved no byte within this many seconds of its start. */
  firstByteSec?: number;
  /** After an object's last byte (no counting stage running) stop the run when this many seconds passed: a BACKUP's upload finishing, or an engine without a session probe. */
  tailSec?: number;
  /**
   * RESTORE: after an object's last byte, the restore is alive while its own client process is (found by the run's tag, `TUGRA_RUN=$__run` on its command
   * line), and `checks` polls in a row with that client GONE (and no sign of work from the database) stop the run. A live client is never stopped for quiet:
   * a restore that works for hours after its last byte is what a big database does, and only the caller's deadline (`deadlineSec`) ends it.
   *  - `probe` (PostgreSQL): a shell command printing `<active> <lock-waiting> <wait event>` for the run's own tagged sessions (`application_name` = `$__run`).
   *    An `active` session not waiting on a lock is a sign of work. A probe that fails or prints nothing says nothing (it is not "no work"). Sessions that wait
   *    on a lock are "alive but stuck": after `lockSec` of that the run is stopped saying which lock, whatever the client does.
   *  - no `probe` (other engines): the client process is the only evidence there is.
   *  - `cancel`: a shell command that cancels the restore's sessions server-side; on expiry it runs first, then the client process is killed by its tag.
   * `$__run` must be set by the script before the watcher starts.
   */
  restore?: { probe?: string | null; cancel?: string | null; checks?: number; lockSec?: number };
  /**
   * Stop the run when it is still going after this many seconds in all, whatever phase it is in or whether any object is in flight. This is the hook for a
   * caller's own outage budget (a project move that froze its writers passes the longest it may stay frozen); it is read at the call that builds the script.
   */
  deadlineSec?: number;
  /**
   * Outside a restore (see `restore.cancel`): a shell command run first when the watcher stops the run, for work that killing the script's own
   * processes does not stop (a `docker exec` client is killed on the host while what it started keeps running in the container).
   */
  cancel?: string;
}

/** The line that marks the start (`start`) or the end (`end`) of one object's transfer in the byte-count file (the watcher's phase boundaries). */
export const xferMark = (file: string, kind: "start" | "end"): string => `echo @${kind} >> ${file.startsWith('"') ? file : shq(file)}`;

/**
 * The lines that set up the byte count and its watcher. The watcher runs in the background of the script; when a transfer stalls or one of the
 * {@link StallWatchOpts} budgets runs out it says `TUGRA_STALLED: <why>`, makes the script itself end non-zero and stops every process of the script
 * but itself (children first). It ends with the script.
 */
export function stallWatchLines(file: string, stallSec: number, pollSec = XFER_POLL_SEC, opts: StallWatchOpts = {}): string[] {
  const f = file.startsWith('"') ? file : shq(file);
  const kill = (why: string) => `__stop ${shq(why)}`;
  const rs = opts.restore;
  const checks = rs?.checks ?? XFER_DEAD_CHECKS;
  const lockSec = rs?.lockSec ?? XFER_LOCK_SEC;
  const probe = rs?.probe ?? null;
  return [
    `if dd if=/dev/null of=/dev/null status=progress 2>/dev/null; then TUGRA_XFER="dd bs=64k status=progress"; else TUGRA_XFER=cat; fi; export TUGRA_XFER`,
    `: > ${f}`,
    `if [ "$TUGRA_XFER" != cat ]; then`,
    // the watcher needs pgrep (procps): without it it can neither see the byte counter nor find anything to stop, and a watcher that cannot
    // see would let a stuck run go on while looking as if it were watched. Say so and stop before anything starts.
    `  command -v pgrep >/dev/null 2>&1 || { echo "TUGRA: pgrep (procps) is not installed on this host, so the transfer watcher cannot run; upgrade the agent image" >&2; exit 6; }`,
    // A watcher that gives up on a run must make the SCRIPT end non-zero, whatever it can or cannot stop: the hub judges a run by the script's own exit
    // code. USR2 makes the script exit 124 as soon as its foreground command returns; the children are stopped (TERM, then KILL); and a script that
    // is still there ten seconds later is killed outright (137).
    `  trap 'exit 124' USR2`,
    `  ( set +e +o pipefail`,
    `    __tk() { for __c in $(pgrep -P "$1" 2>/dev/null); do __tk "$__c" "$2"; done; kill -"\${2:-TERM}" "$1" 2>/dev/null; }`,
    `    __kids() { for __c in $(pgrep -P $$ 2>/dev/null); do [ "$__c" = "$BASHPID" ] || __tk "$__c" "$1"; done; }`,
    // a restore's own database client and sessions go first: cancelling the sessions server-side (killing the docker client does not stop what runs in the
    // container), then the client process, found by the run's tag, even where it is no child of the script
    ...(rs
      ? [
          `    __cancel() { ${rs.cancel ?? "true"}; pkill -TERM -f -- "TUGRA_RUN=$__run( |$)" 2>/dev/null; sleep 1; pkill -KILL -f -- "TUGRA_RUN=$__run( |$)" 2>/dev/null; return 0; }`,
        ]
      : [`    __cancel() { ${opts.cancel ? `${opts.cancel}; ` : ""}return 0; }`]),
    `    __stop() { echo "TUGRA_STALLED: $1" >&2; __cancel; kill -USR2 $$ 2>/dev/null; __kids TERM; for __i in 1 2 3 4 5; do sleep 1; kill -0 $$ 2>/dev/null || exit 0; done; __kids KILL; for __i in 1 2 3 4 5; do sleep 1; kill -0 $$ 2>/dev/null || exit 0; done; kill -KILL $$ 2>/dev/null; exit 0; }`,
    // a counting stage (`dd`) is running somewhere below the script
    `    __dd() { pgrep -P "$1" -x dd >/dev/null 2>&1 && return 0; for __c in $(pgrep -P "$1" 2>/dev/null); do __dd "$__c" && return 0; done; return 1; }`,
    // Elapsed time is read from a MONOTONIC clock: the seconds since boot in /proc/uptime (the agent is Linux), `printf %d` of its first field because
    // that works in mawk as in gawk. A step of the wall clock (an NTP correction, a manual change, a VM resume) must not move a deadline: a backward step
    // would stretch a ten-minute outage budget by the size of the step, a forward one would abort the run early. Only where /proc/uptime does not exist
    // (a macOS test host) does it fall back to `date +%s`. A caller that already defines __now (a test with a clock of its own) keeps its own.
    `    declare -F __now >/dev/null 2>&1 || __now() { __u=$(awk 'NR==1{printf "%d\\n",$1}' /proc/uptime 2>/dev/null); case "$__u" in ''|*[!0-9]*) date +%s ;; *) printf '%s\\n' "$__u" ;; esac; }`,
    `    __last=-1; __idle=0; __t=0; __seen=0; __pre=0; __tail=0; __dead=0; __lock=0; __lsz=-1; __pns=-1; __t0=$(__now)`,
    // the deadline is ELAPSED time on that clock (probes and every slow call included), never a count of polls
    ...(opts.deadlineSec
      ? [`    __dl() { if [ $(($(__now) - __t0)) -ge ${opts.deadlineSec} ]; then ${kill(`the run did not finish within its deadline of ${opts.deadlineSec}s`)}; fi; }`]
      : []),
    // sleep holds no pipe of the run: the agent waits for the script's output to close, and a watcher's sleep outliving the script
    // would keep it open until the agent gives up on the run. The watcher itself still holds the run's output, so it looks for its
    // script EVERY second and leaves within a second of its end — even when a later `trap … EXIT` replaced the one that kills it
    // (6 Dec 2026: the Redis restore's own trap did, the watcher outlived the script by up to 15 s and the agent cut the run with
    // "WaitDelay expired", so every Redis restore and project move with a Redis failed).
    `    while sleep 1 </dev/null >/dev/null 2>&1; do`,
    `      kill -0 $$ 2>/dev/null || exit 0`,
    ...(opts.deadlineSec ? [`      __dl`] : []),
    `      __t=$((__t + 1)); [ "$__t" -ge ${pollSec} ] || continue; __t=0`,
    // the file holds dd's progress lines and the script's @start / @end marks: how many objects started and ended, and the last count of the current one
    `      read -r __ns __ne __cur <<< "$(tr '\\r' '\\n' < ${f} 2>/dev/null | awk '/^@start/{s++;c=0;next}/^@end/{e++;next}/^ *[0-9]/{c=$1+0}END{printf "%d %d %.0f\\n",s,e,c}')"`,
    `      __ns=\${__ns:-0}; __ne=\${__ne:-0}; __cur=\${__cur:-0}`,
    // a new object starts every clock afresh
    `      if [ "$__ns" != "$__pns" ]; then __pns=$__ns; __last=-1; __idle=0; __seen=0; __pre=0; __tail=0; __dead=0; __lock=0; fi`,
    `      [ "$__cur" != 0 ] && __seen=1`,
    // any new line in the byte-count file (a transfer's last count included, even when it equals the one before) is progress for the quiet-phase budgets
    `      __sz=$(wc -c < ${f} 2>/dev/null | tr -d ' '); [ "$__sz" != "$__lsz" ] && { __lsz=$__sz; __tail=0; __dead=0; __lock=0; }`,
    // (the overall deadline is judged at the top of every second, on its own: whatever phase the run is in, and whether or not any object is in flight)
    // an object is in flight from its @start to its @end; a script that marks nothing is one object for its whole run
    `      if [ "$__ns" = 0 ] || [ "$__ns" -gt "$__ne" ]; then`,
    // with a first-byte budget an object that has not moved a byte yet is judged by THAT budget alone (a counter waiting for its first byte must not
    // trip the shorter stall limit); without one the stall limit counts from the start, as it always did
    `        if [ "$__cur" != "$__last" ]; then __last=$__cur; __idle=0; elif ${opts.firstByteSec ? '[ "$__seen" = 1 ] && ' : ""}__dd $$; then __idle=$((__idle + ${pollSec})); else __idle=0; fi`,
    `        if [ "$__idle" -ge ${stallSec} ]; then ${kill(`no data moved for ${stallSec}s`)}; fi`,
    ...(opts.firstByteSec
      ? [`        if [ "$__seen" = 0 ]; then __pre=$((__pre + ${pollSec})); if [ "$__pre" -ge ${opts.firstByteSec} ]; then ${kill(`no byte was moved within ${opts.firstByteSec}s of the start`)}; fi; fi`]
      : []),
    ...(opts.tailSec || rs
      ? [
          `        if [ "$__seen" = 1 ] && ! __dd $$; then`,
          ...(opts.tailSec
            ? [`          __tail=$((__tail + ${pollSec})); if [ "$__tail" -ge ${opts.tailSec} ]; then ${kill(`the transfer did not finish within ${opts.tailSec}s of its last byte`)}; fi`]
            : []),
          ...(rs && probe
            ? [
                // evidence from the database: an active session of this run that is not waiting on a lock is work; sessions waiting on a lock are "alive, but
                // stuck" until their budget; nothing at all (or a probe that failed) falls back to the client process, which a healthy restore keeps
                `          read -r __pa __pl __pe <<< "$(${probe})"; __pa=\${__pa:-0}; __pl=\${__pl:-0}; __pe=\${__pe:--}`,
                `          if [ "$__pa" -gt 0 ] 2>/dev/null; then __dead=0; __lock=0`,
                `          elif [ "$__pl" -gt 0 ] 2>/dev/null; then __dead=0; __lock=$((__lock + ${pollSec})); if [ "$__lock" -ge ${lockSec} ]; then __stop "the restore has been waiting on a lock (wait event: $__pe) for ${lockSec}s"; fi`,
                `          else __lock=0; if pgrep -f -- "TUGRA_RUN=$__run( |$)" >/dev/null 2>&1; then __dead=0; else __dead=$((__dead + 1)); fi; fi`,
                ...(opts.deadlineSec ? [`          __dl`] : []), // the probe took its time: the deadline counts it
              ]
            : rs
              ? [
                  // no session probe: the tagged client process is the only evidence there is
                  `          if pgrep -f -- "TUGRA_RUN=$__run( |$)" >/dev/null 2>&1; then __dead=0; else __dead=$((__dead + 1)); fi`,
                ]
              : []),
          ...(rs ? [`          if [ "$__dead" -ge ${checks} ]; then ${kill(`the restore shows no sign of life after its last byte (${checks} checks)`)}; fi`] : []),
          `        else __tail=0; __dead=0; __lock=0; fi`,
        ]
      : []),
    `      else __idle=0; __pre=0; __tail=0; __dead=0; __lock=0; fi`,
    `    done ) &`,
    `  TUGRA_WATCH=$!; disown "$TUGRA_WATCH" 2>/dev/null || true`,
    `  trap 'kill "$TUGRA_WATCH" 2>/dev/null; rm -f ${file}' EXIT`,
    `else`,
    `  trap 'rm -f ${file}' EXIT`,
    `fi`,
  ];
}

/** An SFTP object's name under the destination's directory. */
const objectKeyOf = (nsId: string, filename: string): string => `${nsId}/${filename}`;

/**
 * The check that an uploaded object is THERE: `mc stat` exits 0 (given 60 s; a hung stat is a failed check, not a hung run) / the file exists. It does
 * not read a size, so a destination that accepts uploads but will not answer a byte count does not fail the run.
 */
export function storedObjectExistsLines(nsId: string, filename: string, dest: DestinationSpec): string[] {
  const fail = `{ echo "TUGRA: the stored object could not be verified" >&2; exit 1; }`;
  if (dest.type === "S3" && dest.s3) {
    return [
      `command -v timeout >/dev/null 2>&1 && __to="timeout 60" || __to=""`,
      `${mcHostEnv(dest.s3)} $__to mc stat ${mcTarget(dest.s3, nsId, filename)} >/dev/null 2>&1 || ${fail}`,
    ];
  }
  if (dest.type === "SFTP" && dest.sftp) return [`${sftpExists(dest.sftp, objectKeyOf(nsId, filename))} >/dev/null 2>&1 || ${fail}`];
  return [`[ -f ${backupPath(nsId, filename)} ] || ${fail}`];
}

/** Shell lines that mark one object's transfer in the byte-count file (see {@link xferMark}); null when the script runs without a watcher. */
export interface XferMarks {
  start: string;
  end: string;
}

/**
 * Shared dump→gzip→(gpg)→sink pipeline, decoupled from the managed-DB shape so the HUB's own Postgres backup
 * can reuse it. `dumpCmd` writes the raw dump to stdout; `nsId` is the storage namespace (the S3 object prefix
 * / local subdir, e.g. a database id or "hub"); `prelude` lines (a readiness/existence check) run first. The
 * encrypted/plain object is streamed straight to the destination — only a size line comes back.
 */
export function buildDumpUploadScript(
  dumpCmd: string,
  nsId: string,
  filename: string,
  dest: DestinationSpec,
  prelude?: string | null,
  // atomicLocal (default off): for the LOCAL branch, stream to `<file>.part` then `mv` to the final name, so a
  // crash mid-write never leaves a truncated object at the real path. Default off keeps every existing caller
  // (dump / base backup / hub backup) byte-identical; the WAL shipper opts in because its objects are replayed
  // by PITR and a half-written segment would silently corrupt recovery. The S3 branch is NOT made atomic here:
  // `mc pipe` finalizes whatever bytes arrived before EOF, so an upstream (cat/gzip/gpg) failure can briefly
  // leave a truncated object at the key — the caller must treat the non-zero exit as a failure (the WAL shipper
  // does: it keeps the spool copy and re-ships, and the deterministic key means the retry overwrites it).
  // stallSec: run while data moves, stop after this many seconds without a byte (see stallWatchLines); absent keeps the script as it was
  // after: lines that run once the main object is stored, handed the byte-counting stage (null without a watcher)
  // sizeNonce: the run's nonce; the size is then printed as `TUGRA_BACKUP_SIZE.<nonce>=<bytes|unreadable>` (see backup-size.ts)
  // verifyStored (default on): the stored object must EXIST (`mc stat` exits 0 / the file is there), whatever its size can be read as — the WAL shipper keeps
  //   a segment's spool copy until this passes. The backups that record their own size and say so when they cannot pass false: nothing about the size is a
  //   reason to fail an upload; `size: false` prints no size record (nothing reads it)
  // quiet: print the stage's stderr only when it failed (WAL batches: nothing may crowd out the acknowledgement of each segment)
  // deadlineSec: the longest the whole run may take, enforced by the watcher on its own (see StallWatchOpts.deadlineSec)
  opts?: { atomicLocal?: boolean; stallSec?: number; pollSec?: number; after?: (xfer: string | null, marks: XferMarks | null) => string[]; sizeNonce?: string; verifyStored?: boolean; quiet?: boolean; size?: boolean; deadlineSec?: number },
): string {
  const lines = ["set -e", "set -o pipefail", CONTROL_TIMEOUT_LINE];
  if (dest.encryption.enabled) lines.push(GPG_PREFLIGHT, gpgKeyExport(dest)!);
  if (prelude) lines.push(prelude);
  const watch = opts?.stallSec ? xferFile() : null;
  if (watch) lines.push(xferFileLine(nsId, filename), ...stallWatchLines(watch, opts!.stallSec!, opts?.pollSec, { firstByteSec: XFER_FIRST_BYTE_SEC, tailSec: XFER_TAIL_SEC, deadlineSec: opts?.deadlineSec }));
  const pipe = watch ? [dumpCmd, xferStage(watch), "gzip"] : [dumpCmd, "gzip"];
  if (dest.encryption.enabled) pipe.push(gpgEncrypt(dest));
  const marks: XferMarks | null = watch ? { start: xferMark(watch, "start"), end: xferMark(watch, "end") } : null;

  // The run's own stderr (a dump tool's progress, an upload client's chatter) goes to a file and only a bounded, collapsed excerpt is
  // printed: the agent keeps the first 64 KB of a run's output, so unbounded noise would push the size line off the end.
  lines.push(BOUND_FN);
  if (dest.type === "S3" && dest.s3) {
    lines.push(MC_INSTALL);
    const target = mcTarget(dest.s3, nsId, filename);
    // bash -o pipefail (NOT plain `sh -c`): the inner shell must fail the whole command when the DUMP
    // stage fails — otherwise `mc pipe` still exits 0 after uploading a truncated/empty object and the
    // backup is recorded SUCCESS (silent data loss). The outer script's pipefail does not reach this subshell.
    if (marks) lines.push(marks.start);
    lines.push(...boundedRun(`${mcHostEnv(dest.s3)} bash -o pipefail -c ${shq(`${pipe.join(" | ")} | mc --quiet pipe ${target}`)}`, { quiet: opts?.quiet }));
    if (marks) lines.push(marks.end); // the upload is confirmed (its pipeline succeeded): the transfer's budgets end here, the size is measured outside them
  } else if (dest.type === "SFTP" && dest.sftp) {
    // uploaded as `<name>.part`, renamed only once the whole pipeline succeeded: a failed dump leaves nothing at the final name
    if (marks) lines.push(marks.start);
    lines.push(...boundedRun(sftpStore(dest.sftp, objectKeyOf(nsId, filename), pipe.join(" | ")), { quiet: opts?.quiet }));
    lines.push(...boundedRun(sftpCommit(dest.sftp, objectKeyOf(nsId, filename)), { quiet: opts?.quiet }));
    if (marks) lines.push(marks.end);
  } else {
    const dir = backupDir(nsId);
    const file = backupPath(nsId, filename);
    lines.push(`mkdir -p ${dir}`);
    if (marks) lines.push(marks.start);
    if (opts?.atomicLocal) {
      lines.push(...boundedRun(`{ ${pipe.join(" | ")} > ${file}.part; }`, { quiet: opts?.quiet }));
      lines.push(`mv ${file}.part ${file}`);
    } else {
      lines.push(...boundedRun(`{ ${pipe.join(" | ")} > ${file}; }`, { quiet: opts?.quiet }));
    }
    if (marks) lines.push(marks.end);
  }
  // The size of what was stored, in ONE record that is the last thing the run says: the main object's, or — when `after` stores more beside it (the
  // other databases of a cluster) — the total, printed by `after` once everything is stored.
  if (opts?.after) lines.push(...opts.after(watch ? xferStage(watch) : null, marks));
  else if (opts?.size !== false) lines.push(...backupSizeLines(nsId, filename, dest, { cluster: false, nonce: opts?.sizeNonce }));
  if (opts?.verifyStored !== false) lines.push(...storedObjectExistsLines(nsId, filename, dest));
  return lines.join("\n");
}

/** `deadlineSec`: the longest the whole backup may take (a project move's freeze passes what is left of it); absent, only the stall rules apply. */
export function buildBackupScript(db: DbSpec, filename: string, dest: DestinationSpec, sizeNonce?: string, opts: { deadlineSec?: number } = {}): string {
  // the password reaches the dump command and every producer after it through the script's environment, never an argument (see dumpEnvLines)
  const envLines = dumpEnvLines(db.engine, db.credentials);
  const prelude = [...envLines, readinessPrelude(db.engine, dbContainerName(db), db.credentials, { env: envLines.length > 0 })].filter((l): l is string => !!l).join("\n") || null;
  // a Postgres backup takes the whole cluster: every other database and the roles go beside the main object (see pg-cluster.ts)
  // a MySQL / MariaDB backup stores its accounts and grants beside the main object (see mysql-move.ts), a Redis / KeyDB one its ACL users (see redis-move.ts)
  const after =
    db.engine === "POSTGRES"
      ? (xfer: string | null, marks: XferMarks | null) => pgClusterBackupLines(db, db.id, filename, dest, xfer, sizeNonce, marks)
      : db.engine === "MYSQL" || db.engine === "MARIADB"
        ? () => mysqlBackupAfterLines(db, db.id, filename, dest, backupSizeLines(db.id, filename, dest, { nonce: sizeNonce }))
        : db.engine === "REDIS" || db.engine === "KEYDB"
          ? () => redisAclBackupAfterLines(db, db.id, filename, dest, backupSizeLines(db.id, filename, dest, { nonce: sizeNonce }))
          : undefined;
  return buildDumpUploadScript(dumpToStdout(db), db.id, filename, dest, prelude, { stallSec: XFER_STALL_SEC, after, sizeNonce, verifyStored: false, ...(opts.deadlineSec ? { deadlineSec: opts.deadlineSec } : {}) });
}

export function buildRestoreScript(
  db: DbSpec,
  filename: string,
  dest: DestinationSpec,
  // The id the backup is STORED under (S3 object prefix / local path). Defaults to the target db's id for a
  // same-database restore, but for a cross-database restore ("restore-to" / clone) the backup lives under the
  // SOURCE db's id while `db` is the TARGET we load into — so the two differ and the caller passes the source.
  storageDbId: string = db.id,
  // the restore-verify drill: the source cluster the restored copy must hold the data of (Postgres)
  // format: the hub's record of how the backup is laid out (Backup.format): 1 = written with a manifest (strict checks), null = legacy (restored as found)
  // deadlineSec: the longest the whole restore may take (a project move's outage budget lives here: the move runner passes it); absent, only the stall
  //   rules and the hub's outer ceiling apply
  opts: {
    verifyAgainst?: DbSpec;
    /** a restore test without a comparison (the live server is not running): it prints its step marks all the same */
    drill?: boolean;
    deadlineSec?: number;
    format?: number | null;
    /** a project move's restore: the accounts and grants travel with the data (see mysql-move.ts) */
    carry?: boolean;
    /** the account (in the dump's spelling) objects of a definer nobody has belong to; absent = such a restore stops */
    orphanDefiner?: string;
  } = {},
): string {
  // source → [gpg -d] → gunzip → engine restore. Source is a stored backup
  // (S3 object or local file); the pipeline + engine handling is shared.
  const source = storedObjectSourceCmd(dest, storageDbId, filename);
  // Postgres backups written before the custom-format switch are plain SQL
  // (`.sql.gz`); newer ones are `.dump.gz`. Both are OUR dumps of a single DB,
  // so the plain path can safely run atomically (--single-transaction).
  const pgMode: PgMode = filename.includes(".dump") ? "custom" : "sql-atomic";
  const watch = xferFile();
  const cluster = (marks: XferMarks): string[] =>
    db.engine === "POSTGRES"
      ? [...pgClusterRestoreLines(db, storageDbId, filename, dest, xferStage(watch), marks, opts.format ?? null), ...(opts.verifyAgainst ? [drillMark("check"), ...pgClusterCompareLines(opts.verifyAgainst, db)] : [])]
      : (db.engine === "MYSQL" || db.engine === "MARIADB") && opts.verifyAgainst
        ? [drillMark("check"), ...mysqlCompareLines(opts.verifyAgainst, db)]
        : [];
  // a project move's restore also carries what lives beside the data (see mysql-move.ts, redis-move.ts, mongo-move.ts). The byte count judges only the
  // stream: the stream's own stage marks the end of the object when the last byte has passed, so what follows (the accounts, the switch of a staged
  // restore, an AOF rewrite) is the engine finishing and has the waits and limits of its own.
  if (opts.carry && (db.engine === "MYSQL" || db.engine === "MARIADB" || db.engine === "MONGO")) {
    const carryHead = [
      CONTROL_TIMEOUT_LINE,
      xferFileLine(storageDbId, filename),
      // what runs inside the database container is stopped there too when the watcher gives up (the import's server sessions, the staged restore)
      ...stallWatchLines(watch, XFER_STALL_SEC, XFER_POLL_SEC, { firstByteSec: XFER_FIRST_BYTE_SEC, deadlineSec: opts.deadlineSec, cancel: carryCancelCommand(db) }),
      xferMark(watch, "start"),
    ];
    const key = gpgKeyExport(dest);
    const decoded = decodeChain(dest, `${source} | ${xferStageRestore(watch)}`, { gzip: true });
    if (db.engine === "MONGO") {
      // a move's Mongo restore never drops into the server it restores to: staged beside the real databases, then switched in (see mongo-move.ts)
      const lines = ["set -e", "set -o pipefail", ...(key ? [key] : []), ...mongoStagedRestoreLines(dbContainerName(db), db.credentials.username, db.credentials.password, decoded, randomBytes(4).toString("hex"))];
      return [...carryHead, ...lines].join("\n");
    }
    const users = companionObject(dest, storageDbId, filename, MYSQL_USERS_OBJECT);
    const lines = ["set -e", "set -o pipefail", ...(key ? [key] : []), ...mysqlCarryRestoreLines(db, { decoded, users, usersDecode: companionDecode(dest, users), readiness: readinessPrelude(db.engine, dbContainerName(db), db.credentials), orphan: opts.orphanDefiner })];
    return [...carryHead, ...lines].join("\n");
  }
  // the ACL users of a Redis / KeyDB server come after its data, once the server is back up
  const aclLines: string[] = [];
  if (opts.carry && (db.engine === "REDIS" || db.engine === "KEYDB")) {
    const users = companionObject(dest, storageDbId, filename, REDIS_ACL_OBJECT);
    aclLines.push(...redisAclRestoreLines(db, { users, usersDecode: companionDecode(dest, users) }));
  }
  // Every client of this restore that does the real work carries the run's id (see StallWatchOpts.restore): its command line (`TUGRA_RUN=`) for the process, its
  // `application_name` for the sessions. After an object's last byte (pg_restore building indexes, hours on a big table) the restore is kept while one of them is alive.
  const tagged = db.engine === "POSTGRES" || db.engine === "MYSQL" || db.engine === "MARIADB" || db.engine === "MONGO";
  // PostgreSQL has a session probe (active sessions of this run, lock waits told apart) and a cancel; the others are judged by their client process alone, which is
  // bounded by a budget of its own
  const probe = db.engine === "POSTGRES" ? pgRestoreProbeCommand(db) : null;
  const cancel = db.engine === "POSTGRES" ? pgRestoreCancelCommand(db) : null;
  // a Postgres cluster's sidecars are checked against its manifest BEFORE the main restore touches the target (see pgClusterRestorePreflightLines)
  const preflight = db.engine === "POSTGRES" ? pgClusterRestorePreflightLines(storageDbId, filename, dest, opts.format ?? null) : [];
  const watcher = stallWatchLines(watch, XFER_STALL_SEC, XFER_POLL_SEC, {
    firstByteSec: XFER_FIRST_BYTE_SEC,
    deadlineSec: opts.deadlineSec,
    ...(tagged ? { restore: { probe, cancel } } : {}),
  });
  const marks = { start: xferMark(watch, "start"), end: xferMark(watch, "end") };
  const drill = opts.drill || opts.verifyAgainst !== undefined;
  return [
    `__run="tugra-restore-$$-$(date +%s)"`,
    CONTROL_TIMEOUT_LINE,
    xferFileLine(storageDbId, filename),
    ...watcher,
    ...(drill ? [drillMark("restore")] : []),
    ...preflight,
    marks.start,
    restorePipeline(db, `${source} | ${xferStage(watch)}`, dest, true, pgMode, { tagRun: tagged }),
    marks.end,
    ...cluster(marks),
    ...aclLines,
    ...(drill ? [drillMark("end")] : []),
  ].join("\n");
}

/** The command that streams ONE stored object (S3 `mc cat` with creds in the MC_HOST env, or a LOCAL `cat`) to
 *  stdout. `nsId` is the storage namespace (a db id, `<id>/base`, `<id>/wal`, "hub"…). Shared by every read path
 *  (logical restore, PITR base seed, WAL staging) so the source shape has one definition. */
export function storedObjectSourceCmd(dest: DestinationSpec, nsId: string, filename: string): string {
  if (dest.type === "SFTP" && dest.sftp) return sftpCat(dest.sftp, objectKeyOf(nsId, filename));
  return dest.type === "S3" && dest.s3 ? `${mcHostEnv(dest.s3)} mc cat ${mcTarget(dest.s3, nsId, filename)}` : `cat ${backupPath(nsId, filename)}`;
}

/** source → [gpg -d] → [gunzip] as one pipe string — the decode half of the restore pipeline, reusable on its
 *  own (PITR stages WAL and seeds the base tar through it without an engine client at the end). */
export function decodeChain(dest: DestinationSpec, sourceCmd: string, opts: { gzip: boolean }): string {
  const decode = [sourceCmd];
  if (dest.encryption.enabled) decode.push(gpgDecrypt(dest));
  if (opts.gzip) decode.push("gunzip");
  return decode.join(" | ");
}

/**
 * Import an external dump straight from a URL into the DB (migrate-in). Reuses
 * the same decode + engine-restore pipeline; only the source differs (`curl`).
 */
export function buildImportScript(
  db: DbSpec,
  url: string,
  opts: { encrypted: boolean; key: string; gzip: boolean; pgFormat?: "custom" | "sql" },
): string {
  const dest: DestinationSpec = { type: "LOCAL", encryption: { enabled: opts.encrypted, key: opts.key } };
  // (Postgres only.) `pgFormat` is an EXPLICIT override for a foreign dump whose extension lies — e.g.
  // Coolify names its custom-format Postgres dumps `.dmp`, which the extension sniff below would misread as
  // plain SQL and feed to psql, failing on the binary archive. When `pgFormat` is unset we fall back to the
  // sniff: a `.dump[.gz][.gpg]` object is a CUSTOM-format archive → pg_restore (so a URL exported from
  // another Tugra backup imports cleanly); anything else is plain SQL fed to psql (sql-loose: fail-loud but
  // not forced-atomic, since an external dump's transaction structure is unknown). Match the URL PATH only
  // (end-anchored) — a `.dump`-like tail in a query param must NOT flip the mode. Unparseable URL → sql-loose.
  let pgMode: PgMode;
  if (opts.pgFormat === "custom") {
    pgMode = "custom";
  } else if (opts.pgFormat === "sql") {
    pgMode = "sql-loose";
  } else {
    pgMode = "sql-loose";
    try {
      if (/\.dump(\.gz)?(\.gpg)?$/i.test(new URL(url).pathname)) pgMode = "custom";
    } catch {
      /* not a parseable URL — leave sql-loose (psql fail-loud) */
    }
  }
  return restorePipeline(db, urlFetchCommand(url), dest, opts.gzip, pgMode, { importMode: true });
}

/** The fetch an import from a URL starts with: http(s) only, never file:// or gopher://, nor a redirect to them, and a bounded
 *  redirect chain. Callers that swap the source of an import pipeline match on this exact command. */
export function urlFetchCommand(url: string): string {
  return `curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 ${shq(url)}`;
}

// custom = pg_restore of a custom-format archive; sql-atomic = our own plain
// dump (safe to wrap in one transaction); sql-loose = external SQL of unknown
// transaction structure (fail-loud, but not forced-atomic).
type PgMode = "custom" | "sql-atomic" | "sql-loose";

/**
 * The restore of a Redis / KeyDB dump into the (running or stopped) container `name`.
 *
 * A graceful `docker restart` sends SIGTERM, which makes the server SAVE its CURRENT (just-wiped) dataset over the file we copied in,
 * so the container is `docker kill`ed (no shutdown save) before the dump is copied in, and the PONG wait makes a failed boot surface.
 *
 * A server that runs with the append-only file ON (Coolify starts its Redis and KeyDB with `--appendonly yes`; a carried config file
 * can say `appendonly yes`) never reads the dump at start: it loads its append-only files, or starts EMPTY when there are none. So
 * the restore first reads the target's live persistence settings and, when the append-only file is on:
 *  - removes the old append-only files (a seed's would otherwise win over the final dump),
 *  - loads the dump in a throwaway server of the same image on the same volumes, with the append-only file off, no network and no
 *    snapshot rule,
 *  - turns the append-only file on there (`CONFIG SET appendonly yes`) and waits for the rewrite to finish, which writes the whole
 *    dataset as the new append-only base,
 *  - starts the real container, which loads that base, and checks it holds the same number of keys without an expiry as the dump.
 * The copy is therefore neither empty nor downgraded to snapshots. Settings that cannot be read stop the restore (never a guess).
 */
function redisRestoreLines(engine: "REDIS" | "KEYDB", name: string, password: string, decoded: string): string[] {
  const cli = engine === "KEYDB" ? "keydb-cli" : "redis-cli";
  const server = engine === "KEYDB" ? "keydb-server" : "redis-server";
  const tmp = `/tmp/${name}.rdb`;
  const helper = `${name}-tugra-load`;
  // the password comes from the environment of the docker client, never from an argument of it or of the shell inside the container
  const asEnv = `REDISCLI_AUTH=${shq(password)} docker exec -e REDISCLI_AUTH`;
  const authed = (cmd: string) => `${asEnv} ${name} sh -c ${shq(`${cli} --no-auth-warning ${cmd} 2>&1`)}`;
  const waitPong = (what: string) =>
    `ok=0; for i in $(seq 1 600); do if ${authed("PING")} | grep -q PONG; then ok=1; break; fi; sleep 1; done; [ "$ok" = 1 ] || { echo "${engine} ${what}" >&2; exit 1; }`;
  // the count of keys without an expiry (they cannot vanish between two reads) in an `INFO keyspace` answer
  const nonExpiring = `tr -d '\\r' | awk -F'[:=,]' '/^db[0-9]+:/{k+=$3; e+=$5} END{print k-e}'`;
  return [
    // replaces the stall watcher's EXIT trap, so it stops the watcher too
    `trap 'kill "\${TUGRA_WATCH:-}" 2>/dev/null; rm -f ${tmp}; docker rm -f ${helper} >/dev/null 2>&1 || true' EXIT`,
    `${decoded} > ${tmp}`,
    `head -c5 ${tmp} | grep -q REDIS`,
    // the target's own persistence settings, read while it runs (its data is replaced anyway)
    `docker rm -f ${helper} >/dev/null 2>&1 || true`,
    `docker start ${name} >/dev/null 2>&1 || true`,
    waitPong("is not ready, so the restore cannot read its settings"),
    // one setting's value (empty when the server does not have it); a failed read is caught by the checks below, never by `set -e` mid-way
    `cfg() { { ${asEnv} ${name} sh -c ${shq(`${cli} --no-auth-warning CONFIG GET "$1" 2>/dev/null`)} sh "$1" || true; } | tr -d '\\r' | sed -n 2p; }`,
    `aof=$(cfg appendonly); dir=$(cfg dir); dbf=$(cfg dbfilename); adir=$(cfg appenddirname); afile=$(cfg appendfilename)`,
    `case "$aof" in yes|no) ;; *) echo "tugra: ${engine} persistence settings cannot be read (CONFIG is unavailable), so the restore stops" >&2; exit 1;; esac`,
    `case "$dir" in /*) ;; *) echo "tugra: ${engine} data directory cannot be read" >&2; exit 1;; esac`,
    `for v in "$dir" "$dbf" "$adir" "$afile"; do case "$v" in *[!A-Za-z0-9._/-]*|*..*) echo "tugra: unexpected ${engine} persistence setting" >&2; exit 1;; esac; done`,
    `for v in "$dbf" "$afile"; do case "$v" in ''|*/*|.) echo "tugra: unexpected ${engine} file name" >&2; exit 1;; esac; done`,
    `case "$adir" in */*|.) echo "tugra: unexpected ${engine} append-only directory" >&2; exit 1;; esac`,
    `docker kill ${name} >/dev/null 2>&1 || true`,
    `docker cp ${tmp} ${name}:"$dir/$dbf"`,
    `want=""`,
    `if [ "$aof" = yes ]; then`,
    `  img=$(docker inspect -f '{{.Config.Image}}' ${name})`,
    // the old append-only files: loaded at start instead of the dump (Redis 7 keeps them in a directory, older servers in one file)
    `  docker run --rm ${PROBE_NAME} --network none --volumes-from ${name} --entrypoint sh "$img" -c '[ -z "$2" ] || rm -rf -- "$1/$2"; rm -f -- "$1/$3"' sh "$dir" "$adir" "$afile"`,
    `  docker run -d --name ${helper} --network none --volumes-from ${name} "$img" ${server} --dir "$dir" --dbfilename "$dbf" --appendonly no --save '' --appendfilename "$afile" \${adir:+--appenddirname "$adir"} >/dev/null`,
    `  ok=0; for i in $(seq 1 600); do if docker exec ${helper} ${cli} PING 2>&1 | grep -q PONG; then ok=1; break; fi; [ "$(docker inspect -f '{{.State.Running}}' ${helper} 2>/dev/null)" = true ] || break; sleep 1; done; [ "$ok" = 1 ] || { echo "${engine} could not load the dump" >&2; exit 1; }`,
    `  docker exec ${helper} ${cli} CONFIG SET appendonly yes | grep -q OK || { echo "${engine} could not turn the append-only file on" >&2; exit 1; }`,
    // no pipe into `grep -q`: it leaves at the first match, bash writes the text line by line, and under pipefail the write it no longer reads fails the check
    `  ok=0; for i in $(seq 1 3600); do p=$(docker exec ${helper} ${cli} INFO persistence | tr -d '\\r'); if grep -qx 'aof_rewrite_in_progress:0' <<< "$p" && grep -qx 'aof_rewrite_scheduled:0' <<< "$p"; then ok=1; break; fi; sleep 1; done`,
    `  [ "$ok" = 1 ] && grep -qx 'aof_enabled:1' <<< "$p" && grep -qx 'aof_last_bgrewrite_status:ok' <<< "$p" || { echo "${engine} could not write the append-only file" >&2; exit 1; }`,
    `  want=$(docker exec ${helper} ${cli} INFO keyspace | ${nonExpiring})`,
    `  docker exec ${helper} ${cli} SHUTDOWN NOSAVE >/dev/null 2>&1 || true`,
    `  docker wait ${helper} >/dev/null 2>&1 || true`,
    `  docker rm -f ${helper} >/dev/null 2>&1 || true`,
    `fi`,
    `docker start ${name}`,
    waitPong("did not become ready after restore"),
    `if [ -n "$want" ]; then`,
    `  got=$(${authed("INFO keyspace")} | ${nonExpiring}); [ "$got" = "$want" ] || { echo "${engine} holds $got keys without expiry after the restore, the dump holds $want" >&2; exit 1; }`,
    `  [ "$(cfg appendonly)" = yes ] || { echo "${engine} does not run with the append-only file after the restore" >&2; exit 1; }`,
    `fi`,
  ];
}

/** Shared: pipe an arbitrary source command through optional gpg/gunzip into the engine's restore client.
 *  `importMode` loads a FOREIGN dump (migrate-in / URL import) rather than one of Tugra's own backups, so it
 *  hardens two engines against another installation's artifacts — see the per-engine notes below. It defaults
 *  to false so Tugra's own backup/clone restores stay byte-identical. */
function restorePipeline(db: DbSpec, sourceCmd: string, dest: DestinationSpec, gzip: boolean, pgMode: PgMode = "sql-atomic", opts: { importMode?: boolean; tagRun?: boolean } = {}): string {
  const name = dbContainerName(db);
  const { username, password, database } = db.credentials;

  const decoded = decodeChain(dest, sourceCmd, { gzip });
  // the run's id on the client that does the work (see buildRestoreScript): in its command line for the stall watcher, and as the PostgreSQL session's application_name
  const tag = opts.tagRun ? ' -e PGAPPNAME="$__run" -e TUGRA_RUN="$__run"' : "";

  const lines = ["set -e", "set -o pipefail"];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  switch (db.engine) {
    case "POSTGRES": {
      // Block until the engine accepts connections first — a restore into a freshly provisioned container
      // (verify drill / clone) otherwise races startup and mis-records a GOOD backup as unrestorable.
      const prelude = readinessPrelude(db.engine, name, db.credentials);
      if (prelude) lines.push(prelude);
      const pg =
        pgMode === "custom"
          ? // custom-format archive → pg_restore. --clean --if-exists makes it
            // idempotent on a populated DB; --single-transaction wraps the whole
            // restore in ONE transaction (implies --exit-on-error) so a mid-way
            // failure rolls back — no half-dropped, data-losing database.
            `pg_restore --no-owner --clean --if-exists --single-transaction -U ${shq(username)} -d ${shq(database)}`
          : pgMode === "sql-atomic"
            ? // our own plain-SQL dump → psql, fail-loud + all-or-nothing.
              `psql -v ON_ERROR_STOP=1 --single-transaction -U ${shq(username)} -d ${shq(database)}`
            : // external SQL (import) → fail-loud only; its own transaction
              // structure may forbid a single wrapping transaction.
              `psql -v ON_ERROR_STOP=1 -U ${shq(username)} -d ${shq(database)}`;
      if (opts.importMode && pgMode !== "sql-atomic") {
        // R37: a foreign dump is restored as the superuser, so it is read as SQL and inspected on its way in (see restore-scan.ts)
        const psql = `docker exec -i -e PGPASSWORD=${shq(password)} ${name} psql${pgMode === "custom" ? " -X -q -o /dev/null" : ""} -v ON_ERROR_STOP=1 -U ${shq(username)} -d ${shq(database)}`;
        lines.push(...scannedPgRestoreLines(decoded, name, psql, pgMode === "custom", shq));
        break;
      }
      lines.push(`${decoded} | docker exec -i${tag} -e PGPASSWORD=${shq(password)} ${name} ${pg}`);
      break;
    }
    case "MYSQL":
    case "MARIADB": {
      // Wait for the server to accept connections before piping the dump in (a restore into a freshly
      // created container — clone / migration — otherwise races startup). --protocol=TCP -h127.0.0.1:
      // force TCP — the default unix-socket path differs across images and is usually absent inside the
      // container, which broke the restore client's connect.
      const prelude = readinessPrelude(db.engine, name, db.credentials);
      if (prelude) lines.push(prelude);
      const client = db.engine === "MARIADB" ? "mariadb" : "mysql";
      // Importing a foreign dump: load as root (the target's ROOT password == creds.password, set at provision
      // via credentialEnv) so DEFINER/SQL-SECURITY and privilege gaps in another installation's views, triggers
      // and routines don't abort the restore. Tugra's own restores stay as the app user (byte-identical).
      const restoreUser = opts.importMode ? "root" : username;
      // R37: --binary-mode turns off every client command of the dump (`\!` / `system` run a shell in the container) except DELIMITER and
      // charset, in MySQL and MariaDB alike. A mysqldump / mariadb-dump file needs none of them, so its restore is unchanged.
      const clientMode = opts.importMode ? " --binary-mode" : "";
      lines.push(`${decoded} | ${opts.importMode ? "" : `MYSQL_PWD=${shq(password)} `}docker exec -i${tag} -e MYSQL_PWD${opts.importMode ? `=${shq(password)}` : ""} ${name} ${client}${clientMode} -u${shq(restoreUser)} --protocol=TCP -h127.0.0.1 ${shq(database)}`);
      break;
    }
    case "MONGO": {
      // Importing a foreign archive: the password goes through a 0600 config file in the container (never an argv, host or container).
      if (opts.importMode) {
        lines.push(...mongoImportRestoreLines(name, username, password, decoded));
        break;
      }
      // Block until mongod accepts authenticated connections first — a restore into a freshly provisioned
      // container (verify drill / clone) otherwise races the root-user creation and fails auth.
      const prelude = readinessPrelude(db.engine, name, db.credentials);
      if (prelude) lines.push(prelude);
      // Importing a foreign dump: a full-instance `mongodump --archive` carries admin.system.users /
      // admin.system.version. Under `--drop` those would overwrite the target's own Tugra root user and lock
      // out the stored credentials, so exclude the admin namespaces on import. Tugra's own clone keeps them.
      const nsExclude = opts.importMode ? " --nsExclude 'admin.*'" : "";
      lines.push(`${decoded} | docker exec -i${tag} ${name} mongorestore --username ${shq(username)} --password ${shq(password)} --authenticationDatabase admin --archive --drop${nsExclude}`);
      break;
    }
    case "REDIS":
    case "KEYDB":
      lines.push(...redisRestoreLines(db.engine, name, password, decoded));
      break;
    case "DRAGONFLY": {
      // DFLY LOAD does FlushAll-then-load, so VALIDATE the RDB signature FIRST — an obviously corrupt/wrong
      // file must not wipe the live dataset before we even try to load it. We do NOT rely on redis-cli's `-e`
      // (the Dragonfly-bundled build can exit 0 even on error); instead capture the DFLY LOAD reply and
      // require it to be exactly "OK", so a failed load surfaces as a non-zero exit rather than silent success.
      const inner =
        "cat > /data/tugra_restore.rdb && head -c5 /data/tugra_restore.rdb | grep -q REDIS || " +
        '{ rm -f /data/tugra_restore.rdb; echo "tugra: bad rdb signature" >&2; exit 1; }; ' +
        "r=$(redis-cli --no-auth-warning DFLY LOAD /data/tugra_restore.rdb 2>&1); rm -f /data/tugra_restore.rdb; " +
        '[ "$r" = OK ] || { echo "dragonfly DFLY LOAD failed: $r" >&2; exit 1; }';
      lines.push(`${decoded} | REDISCLI_AUTH=${shq(password)} docker exec -i -e REDISCLI_AUTH ${name} sh -c ${shq(inner)}`);
      break;
    }
    case "CLICKHOUSE": {
      // Importing a foreign backup: argv-safe (config file), and the database the archive holds is read from the archive itself, so the
      // destination may be named differently from the source.
      if (opts.importMode) {
        lines.push(...clickhouseImportRestoreLines(name, username, password, database, decoded));
        break;
      }
      // Restore to a TEMP database, then DROP the real one and RENAME temp→real — so a corrupt/rejected backup
      // never destroys the live DB before the restore is known good (stage-then-swap). A prior-run temp is
      // cleared up front; on failure the data survives in EITHER the real DB or the temp (never both dropped).
      // Identifiers are DOUBLE-QUOTE quoted (\"…\") — backticks in the double-quoted --query would trigger shell
      // command substitution. Explicit --host/--port/--user/--password (user/password from the container's own
      // CLICKHOUSE_USER/CLICKHOUSE_PASSWORD env) + a SELECT 1 readiness wait — same reasons as the dump path.
      const tmpDb = `${database}__tugra_restore_tmp`;
      const zip = "/var/lib/clickhouse/backups/tugra_restore.zip";
      const chCli = `clickhouse-client --host 127.0.0.1 --port 9000 --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"`;
      const chWait = `i=0; until ${chCli} --query "SELECT 1" >/dev/null 2>&1; do i=$((i+1)); [ $i -ge 30 ] && { echo "tugra: clickhouse not ready" >&2; exit 1; }; sleep 2; done;`;
      // chown the backups dir to the clickhouse user (docker exec is root; the server runs as uid 101 and
      // must create its .lock / read the staged zip) — see the dump path.
      const chDir = "mkdir -p /var/lib/clickhouse/backups; chown clickhouse:clickhouse /var/lib/clickhouse/backups 2>/dev/null || true;";
      const inner =
        `${chWait} ${chDir} ` +
        `${chCli} --query "DROP DATABASE IF EXISTS \\"${tmpDb}\\" SYNC" 2>/dev/null; ` +
        `cat > ${zip} && ` +
        `${chCli} --query "RESTORE DATABASE \\"${database}\\" AS \\"${tmpDb}\\" FROM File('${zip}')" >/dev/null && ` +
        `${chCli} --query "DROP DATABASE IF EXISTS \\"${database}\\" SYNC" && ` +
        `${chCli} --query "RENAME DATABASE \\"${tmpDb}\\" TO \\"${database}\\""; ` +
        `rc=$?; rm -f ${zip}; exit $rc`;
      lines.push(`${decoded} | docker exec -i ${name} sh -c ${shq(inner)}`);
      break;
    }
    case "LIBSQL":
      throw new Error("restore not supported for libsql"); // unreachable — gated by supportsBackup()
  }
  return lines.join("\n");
}

export function buildDeleteBackupScript(
  dbId: string,
  filename: string,
  dest: DestinationSpec,
): string {
  // the main object and, for a Postgres cluster backup, the databases stored beside it
  if (dest.type === "S3" && dest.s3) {
    return [
      `${mcHostEnv(dest.s3)} mc rm ${mcTarget(dest.s3, dbId, filename)} 2>/dev/null || true`,
      `${mcHostEnv(dest.s3)} mc rm --recursive --force ${mcTarget(dest.s3, dbId, clusterDir(filename))}/ 2>/dev/null || true`,
      `${mcHostEnv(dest.s3)} mc rm ${mcTarget(dest.s3, dbId, clusterManifestName(filename, dest))} 2>/dev/null || true`,
    ].join("\n");
  }
  if (dest.type === "SFTP" && dest.sftp) {
    const key = objectKeyOf(dbId, filename);
    return [
      `${sftpRemove(dest.sftp, [key, sftpPartKey(key), objectKeyOf(dbId, clusterManifestName(filename, dest)), sftpPartKey(objectKeyOf(dbId, clusterManifestName(filename, dest)))])} 2>/dev/null || true`,
      `${sftpRemoveDir(dest.sftp, objectKeyOf(dbId, clusterDir(filename)))} 2>/dev/null || true`,
    ].join("\n");
  }
  return `rm -f ${backupPath(dbId, filename)} ${backupPath(dbId, clusterManifestName(filename, dest))} 2>/dev/null || true\nrm -rf ${backupPath(dbId, clusterDir(filename))} 2>/dev/null || true`;
}

/**
 * Presigned download URL for an existing S3 database backup, so it can be pulled by import-from-URL
 * on another server (migration). `expire` is an mc duration string like "24h". S3-only — a LOCAL
 * backup has no presignable object (the caller guards `dest.type === "S3"` first).
 */
export function buildBackupExportUrlScript(dbId: string, filename: string, dest: DestinationSpec, expire: string): string {
  if (dest.type !== "S3" || !dest.s3) throw new Error("export URL requires an S3 destination");
  const target = mcTarget(dest.s3, dbId, filename);
  return [MC_INSTALL, `${mcHostEnv(dest.s3)} mc share download --expire ${shq(expire)} --json ${shq(target)}`].join("\n");
}

/** Reachability/credentials check for an S3 destination: `mc ls <alias>/<bucket>`. Exit 0 = OK. */
export function buildDestinationTestScript(s3: S3Config): string {
  return [MC_INSTALL, `${mcHostEnv(s3)} mc ls ${MC_ALIAS}/${s3.bucket}`].join("\n");
}

/** If a backup run's output shows the host had no gpg (the {@link GPG_PREFLIGHT} marker, or exit 5 on an
 *  encrypted destination), the one-line scrubbed message to store as errorTail; otherwise null. */
export function gpgMissingTail(
  output: string,
  exitCode: number | null,
  encrypted: boolean,
  secrets: ReadonlyArray<string | null | undefined> = [],
): string | null {
  const line = (output ?? "").split("\n").find((l) => l.includes("TUGRA_GPG_MISSING"));
  if (!line && !(encrypted && exitCode === 5)) return null;
  return scrubRunOutput((line ?? "TUGRA_GPG_MISSING: gpg not found on this host (install gnupg)").trim(), secrets);
}

/** Prelude for any script that starts MORE THAN ONE gpg at the same time (a pipe `gpg … | gpg …`): on a host whose
 *  gpg home does not exist yet (a fresh agent container after every (re)start/self-update), each gpg creates ~/.gnupg
 *  on first use and the loser of that race dies with `Fatal: can't create directory … File exists`. Creating the
 *  directory first (gpg's own 0700, GNUPGHOME honoured) removes the race; the mkdir is harmless when it exists.
 *  Single-gpg scripts (backup, restore, WAL ship) never race and stay byte-identical without it. */
export const GPG_HOME_PRELUDE = `mkdir -p -m 700 "\${GNUPGHOME:-$HOME/.gnupg}" 2>/dev/null || true`;

/** Round-trips a canary through the destination's gpg stage (encrypt → decrypt) on the agent host, proving gpg is
 *  installed and the stored key works. Exit 5 = no gpg, 6 = round-trip mismatch. The key goes only through shq().
 *  The two gpg processes of the pipe run concurrently, hence {@link GPG_HOME_PRELUDE} (after the gpg check, so a
 *  gpg-less host still exits 5 before anything is created). */
export function buildEncryptionCheckScript(key: string): string {
  return [
    `command -v gpg >/dev/null 2>&1 || { echo TUGRA_GPG_MISSING; exit 5; }`,
    GPG_HOME_PRELUDE,
    gpgKeyExportOf(key),
    `[ "$(printf %s tugra-canary | gzip | gpg --batch --yes ${GPG_KEY_FD} --symmetric --cipher-algo AES256 ${GPG_KEY_IN} | gpg --batch --yes ${GPG_KEY_FD} --decrypt ${GPG_KEY_IN} | gunzip)" = tugra-canary ] && echo TUGRA_ENC_OK || { echo TUGRA_ENC_FAIL; exit 6; }`,
  ].join("\n");
}

/**
 * Redact customer row data from a restore command's error output before we
 * persist it. pg_restore/psql/mysql echo the offending VALUES in their errors
 * (Postgres `DETAIL: Failing row contains (...)`, `Key (col)=(value)`,
 * `STATEMENT: INSERT ...`; MySQL `Duplicate entry '...'`). We keep the last 2KB
 * and the diagnostic scaffolding (error class, constraint/relation names) but
 * strip the value-bearing fragments so tenant data never lands in the hub DB.
 */
export function scrubRestoreOutput(output: string): string {
  const redactLine = /^(\s*)(DETAIL|CONTEXT|HINT|STATEMENT|QUERY|LINE \d+)\s*:.*/i;
  return output
    .slice(-2000)
    .split("\n")
    .map((line) => {
      if (redactLine.test(line)) return line.replace(redactLine, "$1$2: <redacted>");
      return line
        .replace(/Key \(([^)]*)\)=\([^)]*\)/g, "Key ($1)=(<redacted>)")
        .replace(/Failing row contains \([^)]*\)/g, "Failing row contains (<redacted>)")
        .replace(/Duplicate entry '[^']*'/g, "Duplicate entry '<redacted>'");
    })
    .join("\n");
}

/**
 * A progress meter redraws one line with `\r` (`2.04 GiB / ?  7.05 MiB/s\r…`): left as is, a long transfer fills the whole kept tail
 * with redraws and pushes out the line that says why the run failed. Keep only what each line finally showed.
 */
export function collapseProgress(output: string): string {
  return output
    .split("\n")
    .map((line) => {
      const shown = line.split("\r").filter((part) => part.trim() !== "");
      return shown.length ? shown[shown.length - 1] : "";
    })
    .join("\n");
}

/**
 * Scrub a BACKUP run's output before it is persisted (Backup/VolumeBackup.errorTail) or put on a
 * notification. Builds on scrubRestoreOutput (row data) and additionally strips credentials: every
 * literal secret the run was given (DB password, S3 access/secret key, encryption key — redacted BEFORE the
 * 2KB tail cut so a secret straddling the boundary can't survive), connection-URI userinfo
 * (`scheme://user:pass@host`) and `PASSWORD=…`/`SECRET=…`/`TOKEN=…`-style assignments (mc/mysql/pg echo these).
 */
export function scrubRunOutput(output: string, secrets: ReadonlyArray<string | null | undefined> = []): string {
  let out = collapseProgress(output ?? "");
  for (const sec of secrets) {
    if (sec && sec.length >= 4) out = out.split(sec).join("<redacted>");
  }
  out = out
    .replace(/(:\/\/)[^\s/]*@/g, "$1<redacted>@")
    .replace(
      /\b(PGPASSWORD|MYSQL_PWD|MC_HOST_\w+|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|password|passwd|secret|token)(\s*[=:]\s*)\S+/gi,
      "$1$2<redacted>",
    );
  return scrubRestoreOutput(out);
}

/**
 * Measure a stored backup again, for a run whose own output could not carry its size. `cluster` counts what is stored beside the main object
 * (`<file>.d/`) too, and is for a Postgres logical backup only: every other kind stores one object, and a sibling prefix must never add to it.
 * `localRoot` is where a LOCAL destination keeps its files (volume backups keep theirs elsewhere).
 */
export function buildBackupSizeScript(nsId: string, filename: string, dest: DestinationSpec, opts: { cluster: boolean; nonce?: string; localRoot?: string }): string {
  return [
    "set -e",
    ...(dest.type === "S3" && dest.s3 ? [MC_INSTALL] : []),
    ...backupSizeLines(nsId, filename, dest, { cluster: opts.cluster, nonce: opts.nonce, localRoot: opts.localRoot }),
  ].join("\n");
}

/**
 * (agent) Stop what a move's carry restore started INSIDE the database container: MySQL / MariaDB: every other root session over TCP loopback
 * (the import's) is killed server-side, busy or idle; MongoDB: the staged mongorestore is killed by its process name (the switch that follows
 * it is journaled and is waited for, never killed: the hub's quiet check sees it inside the container). Best effort, bounded (the script's own `__t30` where `timeout` exists), never
 * fails the caller.
 */
export function carryCancelCommand(db: DbSpec): string {
  const ctr = dbContainerName(db);
  if (db.engine === "MYSQL" || db.engine === "MARIADB") {
    // the import's session, busy or idle between two statements: root over TCP loopback (what the carry's own client uses; an operator's shell
    // in the container uses the socket and is left alone)
    const body = `${MYSQL_ROOT_CLIENT}for i in $(q -N -B -e "SELECT id FROM information_schema.processlist WHERE id <> CONNECTION_ID() AND user = 'root' AND host LIKE '127.0.0.1:%'" 2>/dev/null); do q -e "KILL $i" >/dev/null 2>&1; done; true`;
    return `\${__t30:-} docker exec ${ctr} sh -c ${shq(body)} >/dev/null 2>&1 || true`;
  }
  if (db.engine === "MONGO") {
    const body = `for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = mongorestore ] && kill -TERM "\${p#/proc/}" 2>/dev/null; done; true`;
    return `\${__t30:-} docker exec ${ctr} sh -c ${shq(body)} >/dev/null 2>&1 || true`;
  }
  return "true";
}
