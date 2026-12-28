/**
 * Pure builders for the shell scripts the agent runs to back up / restore a
 * Docker named volume to/from a backup destination (local disk or S3). Mirrors
 * backups/backup-script.ts but the payload is a tar of the volume instead of a
 * DB dump: `docker run --rm -v <vol>:/data alpine tar` streams to gzip → [gpg]
 * → sink, never through the 64KB exec channel.
 */
import { composeMembersCmd } from "../common/compose-members";
import { mcHostEnv, mcTarget, MC_INSTALL, type DestinationSpec } from "../backups/destination";
import { BOUND_FN, GPG_PREFLIGHT, boundedRun } from "../backups/backup-script";
import { backupSizeLines } from "../backups/pg-cluster";
import { DestinationKeyError } from "../backups/destination-key-error";
import { GPG_DECRYPT, GPG_ENCRYPT, gpgKeyExport, gpgKeyExportOf } from "../backups/gpg-key";
import { sftpCat, sftpCommit, sftpPartKey, sftpRemove, sftpStore } from "../backups/sftp-script";
// Shared mc-output parser (also used by DB backups) — re-exported so existing importers keep working.
export { parseShareUrl } from "../backups/destination";

export const VOL_BACKUP_DIR = "/etc/tugra/volume-backups";

// The tar/restore helper container. Pinned to the multi-arch manifest-list (index) @sha256 digest for
// supply-chain integrity (was a bare `alpine`, i.e. implicit :latest) — see HEALTH_PROBE_IMAGE in
// deploy-script.ts for the bump procedure. Only runs `tar`/`sh`, so the exact minor version is immaterial.
export const BACKUP_HELPER_IMAGE =
  "alpine:3.21@sha256:48b0309ca019d89d40f670aa1bc06e426dc0931948452e8491e3d65087abc07d";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** id namespace inside the bucket/dir: <appId>/<volumeName>. */
function ns(appId: string, volumeName: string): string {
  return `${appId}/${volumeName}`;
}

export function volumeBackupFilename(ts: string, dest: DestinationSpec): string {
  let f = `${ts}.tar.gz`;
  if (dest.encryption.enabled) f += ".gpg";
  return f;
}

export function volumeBackupDir(appId: string, volumeName: string): string {
  return `${VOL_BACKUP_DIR}/${appId}/${volumeName}`;
}

export function volumeBackupPath(appId: string, volumeName: string, filename: string): string {
  return `${volumeBackupDir(appId, volumeName)}/${filename}`;
}

// the passphrase reaches gpg through fd 3 from the script's own export, never as an argument (see backups/gpg-key.ts)
const gpgEncrypt = (_dest: DestinationSpec): string => GPG_ENCRYPT;
const gpgDecrypt = (_dest: DestinationSpec): string => GPG_DECRYPT;

const safe = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, "_");

export function buildVolumeBackupScript(
  appId: string,
  volumeName: string,
  dockerVolume: string,
  filename: string,
  dest: DestinationSpec,
  // the run's size nonce (see backups/backup-size.ts): the size is printed as one record carrying it, the last thing the run says
  sizeNonce?: string,
  // "stop": the containers that mount the volume are stopped for the copy (a consistent copy, at the cost of the app's downtime for it);
  // "snapshot": they are stopped only while the volume is copied on the server, and the upload reads that copy
  quiesce: VolumeBackupQuiesce = "none",
  // earlier backups of this volume have files: an empty one now is a volume that lost its data, not a backup worth keeping
  expectFiles = false,
): string {
  const runId = sizeNonce ?? "run";
  // a run that stops containers is alone on the volume and on those containers, from before it starts anything an earlier run left stopped:
  // two of them at once would each start the app again in the middle of the other's copy
  const stops = quiesce !== "none";
  const lock = stops ? [...volumeLockLines(dockerVolume, "exclusive", true), ...containerLockLines(dockerVolume, true)] : volumeLockLines(dockerVolume, "shared");
  // first what an earlier, killed run left stopped is started: the checks after it may end this run
  const pre = [...lock, ...localCopySweepLines(), ...quiesceRecoverLines(dockerVolume), ...volumeCheckLines(dockerVolume, expectFiles)];
  if (quiesce === "snapshot") {
    pre.push(...localCopyLines(dockerVolume, runId, dest.type === "LOCAL"));
    return streamToDestination(appId, volumeName, filename, dest, `docker run --rm -v ${localCopyVolume(runId)}:/copy:ro ${BACKUP_HELPER_IMAGE} cat /copy/volume.tar`, pre, sizeNonce);
  }
  if (quiesce === "stop") pre.push(HOLD_CONTAINERS, ...quiesceStopLines(dockerVolume, runId));
  return streamToDestination(appId, volumeName, filename, dest, `docker run --rm -v ${shq(dockerVolume)}:/data:ro ${BACKUP_HELPER_IMAGE} tar -C /data -cf - .`, pre, sizeNonce);
}

/** The volume is not on this server. `docker run -v` would make an empty one and the backup of it would look like any other. */
export const VOLUME_MISSING_EXIT = 77;
/** The volume has no files although an earlier backup of it does. */
export const VOLUME_EMPTY_EXIT = 79;
/** The runs that say the data is gone: until a backup works again, the earlier ones are all there is and none of them is pruned. */
export const DATA_GONE_EXITS: readonly number[] = [VOLUME_MISSING_EXIT, VOLUME_EMPTY_EXIT];

function volumeCheckLines(dockerVolume: string, expectFiles: boolean): string[] {
  const v = shq(dockerVolume);
  return [
    // a docker that does not answer is not a missing volume
    `TUGRA_V=$(docker volume inspect ${v} 2>&1 >/dev/null) || case "$TUGRA_V" in *"o such volume"*) echo "TUGRA_VOLUME_MISSING: this server has no such volume; nothing was backed up" >&2; exit ${VOLUME_MISSING_EXIT} ;; *) echo "$TUGRA_V" >&2; exit 1 ;; esac`,
    `TUGRA_V=$(docker run --rm -v ${v}:/data:ro ${BACKUP_HELPER_IMAGE} sh -c 'find /data -mindepth 1 ! -type d | head -n 1 | wc -l' | tr -d ' ')`,
    expectFiles
      ? `if [ "$TUGRA_V" = 0 ]; then echo "TUGRA_VOLUME_EMPTY: the volume has no files, but earlier backups of it do; nothing was backed up and the earlier backups are kept. If it is meant to be empty, delete those backups" >&2; exit ${VOLUME_EMPTY_EXIT}; fi; echo TUGRA_VOLUME_CONTENT=files`
      : `if [ "$TUGRA_V" = 0 ]; then echo TUGRA_VOLUME_CONTENT=empty; else echo TUGRA_VOLUME_CONTENT=files; fi`,
  ];
}

/** Was the volume empty when it was copied? null: the run did not say. */
export function parseVolumeEmpty(output: string): boolean | null {
  const m = /^TUGRA_VOLUME_CONTENT=(empty|files)\s*$/m.exec(output);
  return m ? m[1] === "empty" : null;
}

/** Exit code of a script that found its volume (or dump) in use by another backup or restore: it stopped before touching anything. */
export const VOLUME_BUSY_EXIT = 76;
/** Exit code of a run that must be alone on its volume on a server that cannot lock it: nothing was stopped or copied. */
export const VOLUME_LOCK_UNAVAILABLE_EXIT = 73;
/** Where the locks live (one empty file per volume or dump); TUGRA_VOL_LOCK_DIR only for tests. */
export const VOLUME_LOCK_DIR = `"\${TUGRA_VOL_LOCK_DIR:-${VOL_BACKUP_DIR}/.locks}"`;

/**
 * Hold a volume for the rest of the script: "shared" for a backup of the live volume (those may overlap), "exclusive" for a backup that
 * stops the app, and for a restore or an import, which overwrite it. A copy read while the volume is replaced is half old, half new, and a
 * second stop-copy-start would start the app in the middle of the first one's copy. The lock is the kernel's (flock on descriptor 9), on the
 * host: it also covers a run the hub lost track of (a timeout, a hub restart) and another app on the same volume, and it is gone the moment
 * the script and its children are, however they ended: a script the agent kills lets it go although a helper container the daemon runs may
 * still be writing. Never waits: a held one ends the script with VOLUME_BUSY_EXIT. A host without flock runs unlocked, as before (the hub's
 * own guard remains), unless the lock is `required`: then the script ends with VOLUME_LOCK_UNAVAILABLE_EXIT.
 */
export function volumeLockLines(name: string, mode: "shared" | "exclusive", required = false): string[] {
  const file = `${VOLUME_LOCK_DIR}/${safe(name)}.lock`;
  if (required) {
    return [
      `tugra_no_lock() { echo "TUGRA_VOLUME_LOCK_UNAVAILABLE: this server cannot lock the volume; nothing was stopped" >&2; exit ${VOLUME_LOCK_UNAVAILABLE_EXIT}; }`,
      `tugra_busy() { echo "TUGRA_VOLUME_BUSY: a backup, restore or import is running on it or on a container that uses it" >&2; exit ${VOLUME_BUSY_EXIT}; }`,
      `command -v flock >/dev/null 2>&1 && mkdir -p ${VOLUME_LOCK_DIR} 2>/dev/null && { exec 9>>${file}; } 2>/dev/null || tugra_no_lock`,
      `flock ${mode === "shared" ? "-s" : "-x"} -n 9 || { [ $? -eq 1 ] && tugra_busy; tugra_no_lock; }`,
    ];
  }
  return [
    `if command -v flock >/dev/null 2>&1 && mkdir -p ${VOLUME_LOCK_DIR} 2>/dev/null && { exec 9>>${file}; } 2>/dev/null; then flock ${mode === "shared" ? "-s" : "-x"} -n 9 || [ $? -ne 1 ] || { echo "TUGRA_VOLUME_BUSY: ${mode === "shared" ? "a restore or import" : "a backup, restore or import"} is running on it" >&2; exit ${VOLUME_BUSY_EXIT}; }; fi`,
  ];
}
/** Lock the containers that mount the volume and are not held yet (containerLockLines). */
const HOLD_CONTAINERS = "tugra_hold_containers";

/**
 * A container can mount two volumes. A run that stops it for one of them holds the container too, so that no run on the other volume finds
 * it stopped, takes that for its own quiet copy and has the app started under it. Every container that mounts the volume counts, stopped or
 * not, in the order of their names; by name, because a redeploy makes a new container with the same one. The function is called again right
 * before the stop, for what came up in between. Not `required` (a restore): a server without flock goes on unlocked, as volumeLockLines does.
 */
export function containerLockLines(dockerVolume: string, required: boolean): string[] {
  const busy = `{ echo "TUGRA_VOLUME_BUSY: a backup or restore is running on a container that uses it" >&2; exit ${VOLUME_BUSY_EXIT}; }`;
  const none = required ? "tugra_no_lock" : "return 0";
  return [
    'TUGRA_HELD=""; TUGRA_HELD_FDS=""; TUGRA_HELD_N=20',
    `tugra_hold_containers() {`,
    ...(required ? [] : [`  command -v flock >/dev/null 2>&1 && mkdir -p ${VOLUME_LOCK_DIR} 2>/dev/null || return 0`]),
    `  TUGRA_C=$(docker ps -a --filter volume=${shq(dockerVolume)} --format '{{.Names}}') || exit 1`,
    `  for c in $(printf '%s\\n' "$TUGRA_C" | tr -c 'A-Za-z0-9_.\\n-' _ | LC_ALL=C sort -u); do`,
    `    case " $TUGRA_HELD " in *" $c "*) continue ;; esac`,
    `    TUGRA_F=${VOLUME_LOCK_DIR}/.container."$c".lock`,
    `    { eval "exec $TUGRA_HELD_N>>\\"\\$TUGRA_F\\""; } 2>/dev/null || ${none}`,
    `    flock -x -n "$TUGRA_HELD_N" || { [ $? -eq 1 ] && ${busy}; ${none}; }`,
    `    TUGRA_HELD="$TUGRA_HELD $c"; TUGRA_HELD_FDS="$TUGRA_HELD_FDS $TUGRA_HELD_N"; TUGRA_HELD_N=$((TUGRA_HELD_N+1))`,
    `  done`,
    `}`,
    HOLD_CONTAINERS,
  ];
}
/** Let the containers go (the volume stays held); also for a child that outlives the script. */
const RELEASE_CONTAINERS = 'for x in $TUGRA_HELD_FDS; do eval "exec $x>&-"; done';

/** The lock name of a compose service's database dump (a dump and its restore, not a volume). Kept apart from volumes by its leading dot, which
 *  no docker volume name has. */
const dumpLockName = (project: string, service: string): string => `.dump.${project}.${service}`;

/**
 * How a volume backup treats the app while it copies: "none" copies the live volume (a crash-consistent copy at best), "stop" stops it until
 * the backup is stored, "snapshot" stops it only while the volume is copied on the server's own disk and uploads from that copy.
 */
export const VOLUME_BACKUP_QUIESCE = ["none", "stop", "snapshot"] as const;
export type VolumeBackupQuiesce = (typeof VOLUME_BACKUP_QUIESCE)[number];
/** The stored setting as the script takes it; anything this hub does not know copies the live volume. */
export const volumeQuiesceOf = (v: string | null | undefined): VolumeBackupQuiesce => VOLUME_BACKUP_QUIESCE.find((q) => q === v) ?? "none";

/**
 * Stop-copy-start: the running containers that mount the volume are stopped before the copy and started again when the script ends,
 * whatever happened (the EXIT trap runs on success, on a failed copy and on `set -e`), so a failed backup never leaves the app down.
 * Only the containers that were running are started again. Printed: `TUGRA_QUIESCE stopped=<n>` and `TUGRA_QUIESCE started=<n>` (the ones
 * that really started). One that does not start fails the backup (exit 75), so the owner is told the app is down.
 *
 * A run the agent kills (timeout, cancel, an agent restart: SIGKILL, no EXIT trap) cannot start them itself. The stopped ids are written
 * to a marker of this run first (`runId`); the hub starts them from it after the failed run (buildQuiesceRecoverScript with the same id),
 * and a later run starts those of any marker older than QUIESCE_STALE_MIN before it stops anything: never a younger one, which may belong
 * to a run still copying (on a server without flock two runs of one volume can overlap). A marker is removed once every container in it started again.
 */
export function quiesceLines(dockerVolume: string, runId: string): string[] {
  return [...quiesceRecoverLines(dockerVolume), ...quiesceStopLines(dockerVolume, runId)];
}

/** The EXIT trap of a run that stops containers. The code the run came to its end with is kept first: a container that does not start again
 *  ends the run with 75, and what became of the copy would be lost behind it. */
const exitTrap = (fn: string): string => `trap 'TUGRA_RC=$?; ${fn}' EXIT`;
const QUIESCE_TRAP = exitTrap("tugra_quiesce_back");
/** Says how the copy (storing it included) ended; nothing while the run goes on. */
const SAY_COPY = `[ -z "\${TUGRA_RC:-}" ] || echo "TUGRA_QUIESCE copy=$TUGRA_RC"`;

function quiesceStopLines(dockerVolume: string, runId: string): string[] {
  const marker = quiesceMarker(dockerVolume, runId);
  return [
    `TUGRA_Q=$(docker ps -q --filter volume=${shq(dockerVolume)} | tr '\\n' ' ')`,
    `tugra_quiesce_back() { ${SAY_COPY}; n=0; for c in $TUGRA_Q; do docker start "$c" >/dev/null 2>&1 && n=$((n+1)); done; echo "TUGRA_QUIESCE started=$n"; if [ "$n" -eq "$(echo $TUGRA_Q | wc -w)" ]; then rm -f ${marker}; else echo "TUGRA: a container stopped for the backup did not start again"; exit ${RESTART_FAILED_EXIT}; fi; }`,
    QUIESCE_TRAP,
    `if [ -n "$TUGRA_Q" ]; then mkdir -p ${QUIESCE_DIR} && printf '%s\\n' "$TUGRA_Q" > ${marker}; docker stop -t 30 $TUGRA_Q >/dev/null; fi`,
    `echo "TUGRA_QUIESCE stopped=$(echo $TUGRA_Q | wc -w | tr -d ' ')"`,
  ];
}

/** Exit code of a run after which a container it had stopped did not start again. */
export const RESTART_FAILED_EXIT = 75;

/** Exit code of a "snapshot" run whose server has no room for the local copy: it ended before anything was stopped. */
export const VOLUME_NO_SPACE_EXIT = 74;
/** What must stay free on the server's disk beside the local copy of a volume. */
export const LOCAL_COPY_RESERVE_KB = 1024 * 1024;
/** The volume that holds the local copy of one run (labelled, so one an interrupted run left behind is found and removed). */
const localCopyVolume = (runId: string): string => `tugra_volcopy_${safe(runId)}`;

/**
 * The first half of a "snapshot" run: with the containers that mount the volume stopped, the volume is written as one tar into a volume of
 * this run on the server's disk, then the containers start again and the caller uploads from the copy. The app is down for a local copy,
 * not for the upload.
 *
 * The room for the copy is measured first, with the app still running: file sizes as tar writes them (a sparse file counts in full) plus a
 * reserve, and twice that when the backup itself stays on this server (`keptHere`: copy and archive exist side by side, and an archive of
 * compressed files is as large as they are). Without it the run ends with VOLUME_NO_SPACE_EXIT and nothing was stopped: a full disk would
 * hurt every app on the server. The caller has started what an earlier, killed run left stopped before that check, which may end the run.
 *
 * One EXIT trap for the whole run: it starts what is still stopped (as quiesceLines does, marker included) and removes the copy. Once the
 * containers were started again it leaves them alone, so an app someone stops during the upload stays stopped.
 */
function localCopyLines(dockerVolume: string, runId: string, keptHere: boolean): string[] {
  const copy = localCopyVolume(runId);
  const vol = shq(dockerVolume);
  const measure =
    `find /data -type f -exec stat -c %s {} + 2>/dev/null | awk '{ s += $1; n++ } END { printf "%.0f ", (s + n * 1536) / 1024 }'; ` +
    `df -Pk /copy | tail -n 1 | awk '{ print $4 }'`;
  const q = quiesceStopLines(dockerVolume, runId);
  const at = q.indexOf(QUIESCE_TRAP);
  if (at < 0) throw new Error("quiesce lines without their trap");
  q[at] = 'TUGRA_COPY_UP=""'; // from here on containers may be stopped: the trap below starts them again
  return [
    "TUGRA_COPY_UP=1",
    `tugra_copy_exit() { r=0; if [ -n "$TUGRA_COPY_UP" ]; then ${SAY_COPY}; else ( tugra_quiesce_back ) || r=75; fi; docker volume rm ${copy} >/dev/null 2>&1 || true; [ "$r" -eq 0 ] || exit "$r"; }`,
    exitTrap("tugra_copy_exit"),
    `docker volume create --label tugra.volcopy=1 --label "tugra.volcopy-at=$(date +%s)" ${copy} >/dev/null`,
    `TUGRA_ROOM=$(docker run --rm -v ${vol}:/data:ro -v ${copy}:/copy ${BACKUP_HELPER_IMAGE} sh -c ${shq(measure)})`,
    'TUGRA_NEED="${TUGRA_ROOM%% *}"; TUGRA_FREE="${TUGRA_ROOM##* }"',
    `case "$TUGRA_NEED:$TUGRA_FREE" in :*|*:|*[!0-9:]*) echo "TUGRA_VOLUME_NO_SPACE unknown" >&2; exit ${VOLUME_NO_SPACE_EXIT} ;; esac`,
    ...(keptHere ? ["TUGRA_NEED=$((TUGRA_NEED * 2))"] : []),
    `[ "$TUGRA_FREE" -ge $((TUGRA_NEED + ${LOCAL_COPY_RESERVE_KB})) ] || { echo "TUGRA_VOLUME_NO_SPACE need_kb=$TUGRA_NEED free_kb=$TUGRA_FREE" >&2; exit ${VOLUME_NO_SPACE_EXIT}; }`,
    HOLD_CONTAINERS,
    ...q,
    ...boundedRun(`docker run --rm -v ${vol}:/data:ro -v ${copy}:/copy ${BACKUP_HELPER_IMAGE} tar -C /data -cf /copy/volume.tar .`),
    "tugra_quiesce_back",
    "TUGRA_COPY_UP=1",
    // the app is up and the upload reads the copy: others may stop these containers now, and back up the live volume
    `${RELEASE_CONTAINERS}; TUGRA_HELD_FDS=""; flock -s -n 9 || true`,
  ];
}

/** Every volume backup removes the local copies that runs killed long ago left behind. One still in use is refused by Docker itself. */
function localCopySweepLines(): string[] {
  return [
    `for v in $(docker volume ls -q --filter label=tugra.volcopy 2>/dev/null || true); do a=$(docker volume inspect -f '{{index .Labels "tugra.volcopy-at"}}' "$v" 2>/dev/null) || continue; case "$a" in ''|*[!0-9]*) continue ;; esac; [ $(( $(date +%s) - a )) -lt ${QUIESCE_STALE_MIN * 60} ] || docker volume rm "$v" >/dev/null 2>&1 || true; done`,
  ];
}

/** Where a stop-copy-start run records what it stopped (one file per run); TUGRA_QUIESCE_DIR only for tests. */
export const QUIESCE_DIR = `"\${TUGRA_QUIESCE_DIR:-${VOL_BACKUP_DIR}/.quiesce}"`;
/** A marker older than this belongs to a run that is over (a backup run is cut off well before it): its containers may be started. */
export const QUIESCE_STALE_MIN = 15;
function quiesceMarker(dockerVolume: string, runId: string): string {
  return `${QUIESCE_DIR}/${safe(dockerVolume)}.${safe(runId)}.ids`;
}

/**
 * Start every container listed in the marker file `$f`; drop the marker once each of them started or Docker says it no longer exists (a
 * redeploy gave the app new containers). One that exists and does not start, or a Docker that cannot be asked, keeps the marker, so the
 * next recovery tries again.
 */
// no pipeline here: the backup script runs with pipefail, where `inspect | grep` would fail on inspect's own exit code
const RECOVER_ONE = `ok=1; for c in $(cat "$f"); do docker start "$c" >/dev/null 2>&1 || case "$(docker container inspect "$c" 2>&1)" in *"o such"*) ;; *) ok=0 ;; esac; done; TUGRA_R="\${f%.ids}"; TUGRA_R="\${TUGRA_R##*.}"; if [ "$ok" = 1 ]; then rm -f "$f"; echo "TUGRA_QUIESCE recovered run=$TUGRA_R"; else echo "TUGRA_QUIESCE recovery incomplete run=$TUGRA_R"; fi`;

/**
 * Start what an earlier stop-copy-start run on this volume left stopped: with `runId`, that run's own marker (the hub, right after the run
 * failed); without, every marker of the volume older than QUIESCE_STALE_MIN (a run that is over). A no-op when there is none. Every
 * backup of the volume runs it, also once stop-copy-start is turned off, so what an interrupted run left stopped is started again.
 */
function quiesceRecoverLines(dockerVolume: string, runId?: string): string[] {
  if (runId) return [`f=${quiesceMarker(dockerVolume, runId)}; if [ -f "$f" ]; then ${RECOVER_ONE}; fi`];
  // `<volume>.<run>.ids`, the run id has no dot: a name with one more dot is the marker of another volume (`<volume>.old`) and is left to it
  return [`for f in $(find ${QUIESCE_DIR} -maxdepth 1 -name '${safe(dockerVolume)}.*.ids' -mmin +${QUIESCE_STALE_MIN} 2>/dev/null); do case "\${f##*/}" in '${safe(dockerVolume)}'.*.*.ids) continue ;; esac; ${RECOVER_ONE}; done`];
}

/** Drop every marker of the volume (never those of `<volume>.old`), inside a trap: no single quotes. */
const quiesceForgetAll = (dockerVolume: string): string =>
  `for f in $(find ${QUIESCE_DIR} -maxdepth 1 -name "${safe(dockerVolume)}.*.ids" 2>/dev/null); do case "\${f##*/}" in ${safe(dockerVolume)}.*.*.ids) ;; *) rm -f "$f" ;; esac; done`;

/**
 * Sent by the hub for one run that stops containers: starts the ones that run had stopped if it could not (it was killed), and removes its
 * local copy ("snapshot"; a no-op otherwise), with the helper container the daemon may still run on it. It holds the volume and the containers
 * that use it while it does so, as a backup and a restore do: one that runs now ends this with VOLUME_BUSY_EXIT and nothing is started. A run
 * the agent has just killed may need a moment to let go, so it is asked for a few seconds.
 */
export function buildQuiesceRecoverScript(dockerVolume: string, runId: string): string {
  return ["set -e", ...quiesceHoldLines(dockerVolume), ...quiesceRecoverLines(dockerVolume, runId), ...localCopyRemoveLines(runId)].join("\n");
}

/** Forget what a run left stopped: its containers are not to be started any more (the app was stopped, deployed again or moved since). */
export function buildQuiesceForgetScript(dockerVolume: string, runId: string): string {
  return ["set -e", ...quiesceHoldLines(dockerVolume), `rm -f ${quiesceMarker(dockerVolume, runId)}`, ...localCopyRemoveLines(runId)].join("\n");
}

const localCopyRemoveLines = (runId: string): string[] => [
  `for c in $(docker ps -aq --filter volume=${localCopyVolume(runId)} 2>/dev/null || true); do docker rm -f "$c" >/dev/null 2>&1 || true; done`,
  `docker volume rm ${localCopyVolume(runId)} >/dev/null 2>&1 || true`,
];

/** How often a held volume is asked for again, one second apart. */
const HOLD_TRIES = 10;
function quiesceHoldLines(dockerVolume: string): string[] {
  const busy = `{ echo "TUGRA_VOLUME_BUSY: a backup, restore or import is running on it" >&2; exit ${VOLUME_BUSY_EXIT}; }`;
  return [
    `if command -v flock >/dev/null 2>&1 && mkdir -p ${VOLUME_LOCK_DIR} 2>/dev/null && { exec 9>>${VOLUME_LOCK_DIR}/${safe(dockerVolume)}.lock; } 2>/dev/null; then n=0; until flock -x -n 9; do [ $? -eq 1 ] || break; n=$((n+1)); [ "$n" -lt ${HOLD_TRIES} ] || ${busy}; sleep 1; done; fi`,
    ...containerLockLines(dockerVolume, false),
  ];
}

/** Codes a backup script ends with before it stops anything: there is nothing to start again. */
export const NOTHING_STOPPED_EXITS: readonly number[] = [VOLUME_LOCK_UNAVAILABLE_EXIT, VOLUME_NO_SPACE_EXIT, VOLUME_BUSY_EXIT, ...DATA_GONE_EXITS];

/** What a backup or recovery script said about the containers that were stopped for a copy. */
export interface QuiesceReport {
  /** How many containers the run stopped; null: it did not say. */
  stopped: number | null;
  /** The code the copy (storing it included) ended with; null: not said, or the run ended because a container did not start again before the upload. */
  copyExitCode: number | null;
  /** Runs whose containers this script tried to start: true once every one is up (or gone). */
  recovered: Map<string, boolean>;
}

export function parseQuiesce(output: string): QuiesceReport {
  const last = (re: RegExp): number | null => {
    const m = [...output.matchAll(re)].at(-1);
    return m ? Number(m[1]) : null;
  };
  const copy = last(/^TUGRA_QUIESCE copy=(\d{1,3})\s*$/gm);
  return {
    stopped: last(/^TUGRA_QUIESCE stopped=(\d{1,6})\s*$/gm),
    copyExitCode: copy === RESTART_FAILED_EXIT ? null : copy,
    recovered: new Map([...output.matchAll(/^TUGRA_QUIESCE (recovered|recovery incomplete) run=([A-Za-z0-9_-]{1,64})\s*$/gm)].map((m) => [m[2], m[1] === "recovered"])),
  };
}

/**
 * The shared body of a backup item: `source` (a command writing the raw stream) | gzip | [gpg] into the destination, then the size
 * record. `pre` lines run first (after the preflight), e.g. finding the container a dump runs in.
 */
function streamToDestination(appId: string, volumeName: string, filename: string, dest: DestinationSpec, source: string, pre: string[], sizeNonce?: string): string {
  const lines = ["set -e", "set -o pipefail"];
  if (dest.encryption.enabled) lines.push(GPG_PREFLIGHT, gpgKeyExport(dest)!);
  // docker's and the upload client's stderr go through the bounded collector, so a noisy successful run still ends with its size record
  lines.push(BOUND_FN);
  lines.push(...pre);
  const pipe = [source, "gzip"];
  if (dest.encryption.enabled) pipe.push(gpgEncrypt(dest));

  if (dest.type === "S3" && dest.s3) {
    lines.push(MC_INSTALL);
    const target = mcTarget(dest.s3, ns(appId, volumeName), filename);
    // bash -o pipefail so a failed tar/dump stage fails the whole command (plain `sh -c` would let
    // `mc pipe` exit 0 after uploading a truncated object → backup wrongly recorded SUCCESS).
    lines.push(...boundedRun(`${mcHostEnv(dest.s3)} bash -o pipefail -c ${shq(`${pipe.join(" | ")} | mc --quiet pipe ${target}`)}`));
  } else if (dest.type === "SFTP" && dest.sftp) {
    // `<name>.part`, renamed only once the whole pipeline succeeded
    const key = `${ns(appId, volumeName)}/${filename}`;
    lines.push(...boundedRun(sftpStore(dest.sftp, key, pipe.join(" | "))));
    lines.push(...boundedRun(sftpCommit(dest.sftp, key)));
  } else {
    const dir = volumeBackupDir(appId, volumeName);
    const file = volumeBackupPath(appId, volumeName, filename);
    lines.push(`mkdir -p ${dir}`);
    if (dest.encryption.enabled) {
      // Encrypted object: stream to `<file>.part` then `mv`, so a crash mid-write never leaves a truncated
      // .gpg at the real path. (Unencrypted LOCAL stays a direct write — that script is byte-identical.)
      // A failed run removes its own `.part` (EXIT trap); a SIGKILLed one cannot, so stale ones (> 1 day, far past
      // the backup timeout) are swept before the next write.
      lines.push(`find ${dir} -maxdepth 1 -name '*.part' -mmin +1440 -delete 2>/dev/null || true`);
      // one EXIT trap per shell: a stop-copy-start run's own (in `pre`) is kept by calling it from this one, and a cleanup that fails
      // (set -e is still on inside the trap) must not skip it
      const own = pre.map((l) => /^trap 'TUGRA_RC=\$\?; (tugra_[a-z_]+)' EXIT$/.exec(l)?.[1]).find(Boolean);
      lines.push(own ? exitTrap(`rm -f ${file}.part 2>/dev/null || true; ${own}`) : `trap 'rm -f ${file}.part' EXIT`);
      lines.push(...boundedRun(`{ ${pipe.join(" | ")} > ${file}.part; }`));
      lines.push(`mv ${file}.part ${file}`);
    } else {
      lines.push(...boundedRun(`{ ${pipe.join(" | ")} > ${file}; }`));
    }
  }
  // one size record, last; a size that cannot be read is said so in it and never fails an uploaded backup
  lines.push(...backupSizeLines(ns(appId, volumeName), filename, dest, { cluster: false, nonce: sizeNonce, localRoot: VOL_BACKUP_DIR }));
  return lines.join("\n");
}

/**
 * The validated, rollback-protected wipe+extract shared by restore and import. The decoded archive is
 * already staged at $TMP. Steps:
 *  1. VALIDATE the tar layer BEFORE touching the volume — a valid gzip wrapping a corrupt/truncated tar
 *     would otherwise wipe the volume and only then fail (`tar -tf` lists without extracting, in a helper
 *     with NO volume mounted, so a bad archive aborts here under `set -e` with the live data intact).
 *  2. Reject absolute paths and `..` traversal entries (defence in depth, even for our own backup).
 *  3. SNAPSHOT the live volume to a rollback volume, so a failed/interrupted extract can be rolled back and
 *     the old data is preserved. If the disk is too full to snapshot, `set -e` aborts HERE (before the
 *     wipe) → the live data stays intact.
 *  4. Wipe + extract the validated archive. On failure, restore from the snapshot; if that also fails,
 *     leave BOTH volumes and signal recovery.
 * Exit/marker contract the hub reads: exit 0 + `TUGRA_RESTORE_OK` = success; exit 1 = failed, old data
 * restored; exit 2 + `TUGRA_RESTORE_RECOVERY_REQUIRED` = failed, manual recovery required. This is NOT
 * atomic — Docker has no atomic volume swap; a hard kill mid-extract is recoverable from the snapshot, not
 * seamless. `tarFlags` is "" for our own backup (keep ownership) or "--no-same-owner " for an untrusted import.
 */
/** Where safeWipeExtract reads the (decoded) tar from: the staged `$TMP` file (restore/import — the default), or a
 *  hub-built shell function that STREAMS it (`fn` is a constant function name such as `vx_stream`, never user text) so
 *  the decoded tar is never stored on disk — the app move reads its gzip parts twice (validate, then extract) instead. */
export type WipeExtractInput =
  | { kind: "tmp" }
  | {
      kind: "stream";
      fn: string;
      /** Opt-in: after tar returns, drain what is left of stdin (`cat >/dev/null`) and keep tar's exit code. busybox tar
       *  stops reading at the end-of-archive marker, so under `pipefail` an upstream SIGPIPE (141) would turn a VALID
       *  archive into "invalid archive". Absent/false = byte-identical to every existing caller. */
      drain?: boolean;
      /**
       * Opt-in (the app and project moves): the rollback snapshot is HELD. It is made once and marked complete, an earlier snapshot of the
       * same restore id that is complete is REUSED (a replayed apply never snapshots a half-wiped volume over the original), a successful
       * extract does NOT remove it, and the caller releases it only after its own checks and its own durable record
       * (see buildMoveSnapshotReleaseScript). Absent/false = byte-identical to every existing caller.
       */
      hold?: boolean;
      /**
       * Opt-in (the app and project moves): every helper container this run starts carries this `key=value` label, so a helper the daemon
       * kept running after the shell that started it was killed (a deadline) can be found and stopped before anything touches the volume
       * again (see buildMoveApplyScript). Absent = byte-identical to every existing caller.
       */
      helperLabel?: string | string[];
    };

/**
 * A HELD snapshot keeps the copy of the volume under `data/` and its completion marker beside it at the snapshot's root, OUTSIDE the copied
 * data: the marker is written last and can never be copied back into a volume (so nothing has to be removed afterwards, and no removal can
 * mask a failed copy).
 */
export const SNAPSHOT_COMPLETE_MARKER = ".tugra_snapshot_complete";
export const SNAPSHOT_DATA_DIR = "files";

export function safeWipeExtract(dockerVolume: string, restoreId: string, tarFlags: string, input: WipeExtractInput = { kind: "tmp" }): string[] {
  const img = BACKUP_HELPER_IMAGE;
  if (input.kind === "stream" && !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(input.fn)) throw new Error("invalid stream function name");
  const labels = input.kind === "stream" && input.helperLabel !== undefined ? (Array.isArray(input.helperLabel) ? input.helperLabel : [input.helperLabel]) : [];
  for (const l of labels) if (!/^[a-z][a-z0-9.-]{0,62}=[A-Za-z0-9_]{1,80}$/.test(l)) throw new Error("invalid helper label");
  // every helper of a labelled run says whose it is (`docker run --label k=v`); an unlabelled run emits exactly what it always did
  const dr = labels.length > 0 ? `docker run ${labels.map((l) => `--label ${l}`).join(" ")}` : "docker run";
  // Stream mode: `<fn> |` feeds each docker invocation (pipefail, already set, makes a failed/truncated producer fail the
  // pipeline); tmp mode: the staged file is redirected in, byte-for-byte what restore/import have always emitted.
  const drain = input.kind === "stream" && input.drain === true;
  const validateCmd =
    input.kind === "stream"
      ? drain
        ? `${input.fn} | ${dr} --rm -i ${img} sh -c 'tar -tf -; r=$?; cat >/dev/null; exit $r' > "$TMP.list" 2>/dev/null || { echo "invalid archive" >&2; exit 72; }`
        : `${input.fn} | ${dr} --rm -i ${img} tar -tf - > "$TMP.list" 2>/dev/null || { echo "invalid archive" >&2; exit 72; }`
      : `docker run --rm -i ${img} tar -tf - < "$TMP" > "$TMP.list" 2>/dev/null || { echo "invalid archive" >&2; exit 72; }`;
  const extractIf = (vol: string): string =>
    input.kind === "stream"
      ? drain
        ? `if ${input.fn} | ${dr} --rm -i -v ${vol}:/data ${img} sh -c 'cd /data && find . -mindepth 1 -delete; tar ${tarFlags}-xf -; r=$?; cat >/dev/null; exit $r'; then`
        : `if ${input.fn} | ${dr} --rm -i -v ${vol}:/data ${img} sh -c 'cd /data && find . -mindepth 1 -delete; tar ${tarFlags}-xf -'; then`
      : `if docker run --rm -i -v ${vol}:/data ${img} sh -c 'cd /data && find . -mindepth 1 -delete; tar ${tarFlags}-xf -' < "$TMP"; then`;
  const rb = `tugra_restore_rb_${restoreId}`;
  const vol = shq(dockerVolume);
  const rbq = shq(rb);
  const hold = input.kind === "stream" && input.hold === true;
  // Held: EVERY step must succeed (`&&`) - a copy that fails (the volume ran out of space) must be an error, not be followed by a "successful"
  // clean-up; the snapshot is only ever removed after this command exited 0.
  const restoreCmd = hold ? `cd /data && find . -mindepth 1 -delete && cp -a /src/${SNAPSHOT_DATA_DIR}/. /data/` : `cd /data && find . -mindepth 1 -delete; cp -a /src/. /data/`;
  // Exit-code contract the hub reads (robust to the agent's output cap — the hub keys off the code, not an
  // end-of-output marker): 0 = success; 72 = aborted BEFORE the wipe (live data intact); 71 = extract
  // failed, rolled back from the snapshot (live data intact); 70 = extract AND rollback failed, snapshot
  // kept for manual recovery. A SIGKILL (timeout/cancel, exit -1/137) skips all of this → the hub treats
  // any other code as an unknown outcome (possibly mid-restore; the snapshot volume survives for recovery).
  return [
    // 1. VALIDATE the tar layer before touching the volume. Corrupt/truncated → exit 72, data intact.
    validateCmd,
    // 2. An all-zero / empty tar lists nothing and `tar -tf` exits 0 — reject it so it can't wipe to empty.
    //    Our own backups always carry a `./` entry.
    `[ -s "$TMP.list" ] || { echo "empty archive" >&2; exit 72; }`,
    // 3. Reject absolute / `..` entries (LC_ALL=C so an invalid-UTF-8 byte can't dodge the match).
    `if LC_ALL=C grep -Eq '^/|(^|/)[.][.](/|$)' "$TMP.list"; then echo "unsafe archive entry" >&2; exit 72; fi`,
    // 4. SNAPSHOT the live volume (labelled for discovery/cleanup) so a failed/interrupted extract rolls
    //    back. A snapshot failure (e.g. disk full) → exit 72 with data intact; clean up any partial snapshot.
    ...(hold
      ? [
          // a COMPLETE snapshot from an earlier run of this very operation is the original: keep it. An incomplete one was never followed
          // by a wipe (the wipe waits for the marker), so the volume is intact and the snapshot is made again.
          `if docker volume inspect ${rbq} >/dev/null 2>&1; then`,
          `  if ${dr} --rm -v ${rbq}:/src:ro ${img} test -e /src/${SNAPSHOT_COMPLETE_MARKER}; then echo TUGRA_VX_SNAPSHOT_REUSED; else docker volume rm ${rbq} >/dev/null 2>&1 || { echo "stale snapshot cannot be removed" >&2; exit 72; }; fi`,
          `fi`,
          `if ! docker volume inspect ${rbq} >/dev/null 2>&1; then`,
          `  docker volume create --label tugra.restore-rb=${shq(restoreId)} ${rbq} >/dev/null || { echo "snapshot volume create failed" >&2; exit 72; }`,
          `  ${dr} --rm -v ${vol}:/src:ro -v ${rbq}:/dst ${img} sh -c 'mkdir -p /dst/${SNAPSHOT_DATA_DIR} && cp -a /src/. /dst/${SNAPSHOT_DATA_DIR}/ && : > /dst/${SNAPSHOT_COMPLETE_MARKER}' || { docker volume rm ${rbq} >/dev/null 2>&1 || true; echo "snapshot failed" >&2; exit 72; }`,
          `fi`,
        ]
      : [
          `docker volume create --label tugra.restore-rb=${shq(restoreId)} ${rbq} >/dev/null || { echo "snapshot volume create failed" >&2; exit 72; }`,
          `docker run --rm -v ${vol}:/src:ro -v ${rbq}:/dst ${img} sh -c 'cp -a /src/. /dst/' || { docker volume rm ${rbq} >/dev/null 2>&1 || true; echo "snapshot failed" >&2; exit 72; }`,
        ]),
    // 5. Extract the validated archive into the live volume; on failure restore from the snapshot.
    extractIf(vol),
    ...(hold ? [] : [`  docker volume rm ${rbq} >/dev/null 2>&1 || true`]),
    `  echo TUGRA_RESTORE_OK`,
    `elif ${dr} --rm -v ${rbq}:/src:ro -v ${vol}:/data ${img} sh -c '${restoreCmd}'; then`,
    `  docker volume rm ${rbq} >/dev/null 2>&1 || true`,
    `  echo TUGRA_RESTORE_FAILED_ROLLED_BACK >&2; exit 71`,
    `else`,
    `  echo "TUGRA_RESTORE_RECOVERY_REQUIRED rollback=${rb}" >&2; exit 70`,
    `fi`,
  ];
}

/** A clustered app runs on the volume that a restore would overwrite: nothing was touched. */
export const VOLUME_IN_USE_EXIT = 78;

function volumeUnusedLines(dockerVolume: string): string[] {
  return [
    `TUGRA_V=$(docker ps -q --filter volume=${shq(dockerVolume)})`, // a docker that does not answer ends the run here (set -e)
    `if [ -n "$TUGRA_V" ]; then echo "TUGRA_VOLUME_IN_USE: a container is running on it" >&2; exit ${VOLUME_IN_USE_EXIT}; fi`,
  ];
}

export function buildVolumeRestoreScript(
  appId: string,
  volumeName: string,
  dockerVolume: string,
  filename: string,
  dest: DestinationSpec,
  restoreId: string,
  opts: { stopContainers?: boolean } = {},
): string {
  // this restores OUR OWN backup → ownership is preserved (tarFlags ""). The backup is fetched and decoded first, with the app still
  // running; only then are the containers that mount the volume stopped for the overwrite, and started again whatever happens (as
  // stop-copy-start does for a backup): an app writing into the volume while it is replaced leaves neither its data nor the backup's.
  // A container that does not start again ends the run with 75 (the data is restored; the app needs starting). A clustered app's
  // containers are not stopped (swarm would replace a stopped task at once): `stopContainers: false` refuses while one runs on the volume.
  // the volume is held from after the download: a backup still running on it refuses the restore before anything is stopped or touched
  const stage = [...stageBackup(appId, volumeName, filename, dest), ...volumeLockLines(dockerVolume, "exclusive")];
  // the containers too: a backup of another volume may have one of them stopped, and would start it in the middle of the overwrite
  if (opts.stopContainers === false) return [...stage, ...volumeUnusedLines(dockerVolume), ...safeWipeExtract(dockerVolume, restoreId, "")].join("\n");
  const marker = quiesceMarker(dockerVolume, restoreId);
  // one EXIT trap, set before anything is stopped: the staged archive is removed and what was stopped is started again whatever fails;
  // the restore's own exit code is kept (75 only when the restore itself succeeded and a container did not start again)
  // Exit 70 (the overwrite and its rollback both failed) leaves the app stopped over the half-written volume, and its marker is dropped so
  // no later scan starts it either: the owner recovers the volume first. The same goes for what an earlier backup of this volume left stopped.
  const trap = `trap 'rc=$?; kill "$TUGRA_KEEP" 2>/dev/null || true; rm -f "$TMP" "$TMP.list" 2>/dev/null || true; if [ "$rc" -eq 70 ]; then rm -f ${marker}; ${quiesceForgetAll(dockerVolume)}; echo "TUGRA_QUIESCE left stopped"; exit 70; fi; ( tugra_quiesce_back ) || { [ "$rc" -eq 0 ] && exit 75; exit "$rc"; }' EXIT`;
  const q = quiesceLines(dockerVolume, restoreId);
  const at = q.indexOf(QUIESCE_TRAP);
  if (at < 0) throw new Error("quiesce lines without their trap");
  q[at] = trap;
  return [
    ...stage,
    ...containerLockLines(dockerVolume, false),
    'TUGRA_KEEP=""',
    ...q,
    // A restore can outlast QUIESCE_STALE_MIN (a big volume): its marker is touched while it runs, so the stale scan of a backup of this
    // volume never takes it for an interrupted run and starts the app mid-overwrite. The loop goes with the script's process group when
    // the run is killed (the marker then ages into a normal stale one) and ends by itself once the marker is gone.
    `if [ -f ${marker} ]; then ( ${RELEASE_CONTAINERS}; while sleep "\${TUGRA_QUIESCE_KEEP_S:-${QUIESCE_KEEP_S}}"; do kill -0 $$ 2>/dev/null || exit 0; [ -f ${marker} ] || exit 0; touch ${marker}; done ) >/dev/null 2>&1 </dev/null 9>&- & TUGRA_KEEP=$!; fi`,
    ...safeWipeExtract(dockerVolume, restoreId, ""),
  ].join("\n");
}

/** How often a running restore touches its marker (well under QUIESCE_STALE_MIN). TUGRA_QUIESCE_KEEP_S only for tests. */
export const QUIESCE_KEEP_S = 60;

/** The stale-marker scan of a volume alone (markers older than QUIESCE_STALE_MIN): what an interrupted run or restore left stopped. */
export function buildQuiesceStaleRecoverScript(dockerVolume: string): string {
  return ["set -e", ...quiesceRecoverLines(dockerVolume)].join("\n");
}

/**
 * The first half of every restore: fetch the stored object, decrypt it and gunzip it into `$TMP`. With `set -e` + `set -o
 * pipefail`, a failed/expired source (S3 fetch, wrong decryption key, gzip mismatch, truncated stream) aborts HERE — before
 * anything is touched. Decryption is driven by the OBJECT's suffix, not the destination's current flag: rows written before the
 * LOCAL-encryption fix are cleartext even on an encrypted destination and must keep restoring, while a `.gpg` object always needs
 * its key — and a missing key (destination deleted) must fail loud, never run `gpg --passphrase ''`.
 */
function stageBackup(appId: string, volumeName: string, filename: string, dest: DestinationSpec): string[] {
  const source =
    dest.type === "S3" && dest.s3
      ? `${mcHostEnv(dest.s3)} mc cat ${mcTarget(dest.s3, ns(appId, volumeName), filename)}`
      : dest.type === "SFTP" && dest.sftp
        ? sftpCat(dest.sftp, `${ns(appId, volumeName)}/${filename}`)
        : `cat ${volumeBackupPath(appId, volumeName, filename)}`;
  const encrypted = filename.endsWith(".gpg");
  if (encrypted && !dest.encryption.key) {
    throw new DestinationKeyError("backup_key_missing", "backup is encrypted but the destination has no key (destination deleted?)");
  }
  const decode = [source];
  if (encrypted) decode.push(gpgDecrypt(dest));
  decode.push("gunzip");
  return [
    "set -e",
    "set -o pipefail",
    ...(encrypted ? [GPG_PREFLIGHT, gpgKeyExportOf(dest.encryption.key)] : []),
    "TMP=$(mktemp)",
    `trap 'rm -f "$TMP" "$TMP.list"' EXIT`,
    `${decode.join(" | ")} > "$TMP"`,
  ];
}

// ───────────────────────────── a compose service's database dump ─────────────────────────────

export function dumpBackupFilename(ts: string, dest: DestinationSpec): string {
  return dest.encryption.enabled ? `${ts}.dump.gz.gpg` : `${ts}.dump.gz`;
}

/** The running container of one service of a compose project (by compose's own labels), or the script stops: nothing was touched. */
function findServiceContainer(project: string, service: string): string[] {
  return [
    `C=$(${composeMembersCmd(project, { service })} | head -n 1)`,
    `[ -n "$C" ] || { echo "TUGRA_DUMP_NO_CONTAINER service=${service}" >&2; exit 72; }`,
  ];
}

/**
 * Back up a compose service's database with its own dump command (`dump.dump`, run as `sh -c` inside the service's running
 * container): its output | gzip | [gpg] into the destination, exactly like a volume item (same paths, retention, size record).
 */
export function buildComposeDumpScript(
  appId: string,
  itemName: string,
  project: string,
  dump: { service: string; dump: string },
  filename: string,
  dest: DestinationSpec,
  sizeNonce?: string,
): string {
  return streamToDestination(appId, itemName, filename, dest, `docker exec "$C" sh -c ${shq(dump.dump)} | ${DUMP_NONEMPTY}`, [...volumeLockLines(dumpLockName(project, dump.service), "shared"), ...findServiceContainer(project, dump.service)], sizeNonce);
}

/**
 * Between a dump command and gzip: fails the run (exit 65, TUGRA_DUMP_EMPTY) when the dump wrote nothing, so a dump command that ran
 * but produced no data is never recorded as a backup (gzip of nothing is a valid, tiny file). Passes every byte on as it is: the first
 * byte is read with dd (binary-safe), then the rest streams through.
 */
export const DUMP_NONEMPTY = `{ t=$(mktemp); dd bs=1 count=1 of="$t" 2>/dev/null; if [ ! -s "$t" ]; then rm -f "$t"; echo "TUGRA_DUMP_EMPTY: the dump command wrote nothing" >&2; exit 65; fi; cat "$t"; rm -f "$t"; cat; }`;

/**
 * Restore a dump: stage and decode the whole object first (a broken download touches nothing), then feed it to `dump.restore` in
 * the service's running container. Exit 72 = no container, nothing touched; 70 + TUGRA_RESTORE_RECOVERY_REQUIRED = the restore
 * command failed and may have applied part of the dump (a database has no snapshot to roll back to here).
 */
export function buildComposeDumpRestoreScript(
  appId: string,
  itemName: string,
  project: string,
  dump: { service: string; restore: string },
  filename: string,
  dest: DestinationSpec,
): string {
  return [
    ...stageBackup(appId, itemName, filename, dest),
    ...volumeLockLines(dumpLockName(project, dump.service), "exclusive"),
    ...findServiceContainer(project, dump.service),
    `if ! docker exec -i "$C" sh -c ${shq(dump.restore)} < "$TMP"; then echo "TUGRA_RESTORE_RECOVERY_REQUIRED service=${dump.service}" >&2; exit 70; fi`,
    "echo TUGRA_RESTORE_OK",
  ].join("\n");
}

/**
 * Import an app volume's data from an external tar(.gz) URL (migrator data-pull).
 * Mirrors buildImportScript (DB) + buildVolumeRestoreScript's clean extract: fetch
 * the staged tar → [gpg -d] → [gunzip] → wipe the volume then extract into it.
 */
export function buildVolumeImportScript(
  dockerVolume: string,
  url: string,
  restoreId: string,
  opts: { encrypted: boolean; key: string; gzip: boolean; maxDecodedBytes?: number; refuseInUse?: boolean },
): string {
  const dest: DestinationSpec = { type: "LOCAL", encryption: { enabled: opts.encrypted, key: opts.key } };
  const decode = [`curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 ${shq(url)}`]; // http(s) only: never file://, gopher:// or a redirect to them
  if (opts.encrypted) decode.push(gpgDecrypt(dest));
  if (opts.gzip) decode.push("gunzip");
  // Bound the DECODED size when the tarball is UNTRUSTED (migration ingest passes maxDecodedBytes): a gzip
  // bomb (~1000:1) would otherwise decompress to hundreds of GiB and fill the target host's disk during the
  // restore. `head -c (cap+1)` stops reading past the cap — gunzip then dies on SIGPIPE, which trips pipefail
  // and aborts BEFORE the wipe; the explicit size check below also catches the exact-boundary case. Unset
  // (the user-driven import-from-url path) keeps the original unbounded behavior.
  const cap = opts.maxDecodedBytes && opts.maxDecodedBytes > 0 ? Math.floor(opts.maxDecodedBytes) : 0;
  if (cap) decode.push(`head -c ${cap + 1}`);
  // Download + decode to a TEMP FILE FIRST. With `set -e` + `set -o pipefail`, a failed/expired URL, wrong
  // key, or gzip-flag mismatch aborts HERE — before the volume is touched. Then the validated,
  // rollback-protected wipe+extract (safeWipeExtract) also validates the tar layer and snapshots the live
  // volume, so a corrupt tar or an interrupted extract never destroys existing data. --no-same-owner: an
  // UNTRUSTED external tar must not restore arbitrary uid/gid.
  const lines = [
    "set -e",
    "set -o pipefail",
    ...(opts.encrypted ? [gpgKeyExportOf(opts.key)] : []),
    "TMP=$(mktemp)",
    `trap 'rm -f "$TMP" "$TMP.list"' EXIT`,
    `${decode.join(" | ")} > "$TMP"`,
  ];
  if (cap) lines.push(`if [ "$(wc -c < "$TMP")" -gt ${cap} ]; then echo "decoded volume exceeds the ${cap}-byte cap" >&2; exit 1; fi`);
  lines.push(...volumeLockLines(dockerVolume, "exclusive"), ...(opts.refuseInUse ? volumeUnusedLines(dockerVolume) : []), ...safeWipeExtract(dockerVolume, restoreId, "--no-same-owner "));
  return lines.join("\n");
}

export function buildVolumeDeleteScript(
  appId: string,
  volumeName: string,
  filename: string,
  dest: DestinationSpec,
): string {
  if (dest.type === "S3" && dest.s3) {
    return `${mcHostEnv(dest.s3)} mc rm ${mcTarget(dest.s3, ns(appId, volumeName), filename)} 2>/dev/null || true`;
  }
  if (dest.type === "SFTP" && dest.sftp) {
    const key = `${ns(appId, volumeName)}/${filename}`;
    return `${sftpRemove(dest.sftp, [key, sftpPartKey(key)])} 2>/dev/null || true`;
  }
  return `rm -f ${volumeBackupPath(appId, volumeName, filename)} 2>/dev/null || true`;
}

/**
 * Produce a presigned download URL for an existing S3 volume backup so it can be pulled by the
 * import-from-URL flow on another server (migration). `expire` is an mc duration string like "24h".
 * S3-only — the caller guards `dest.type === "S3"` first (a LOCAL backup has no presignable object).
 */
export function buildVolumeExportUrlScript(
  appId: string,
  volumeName: string,
  filename: string,
  dest: DestinationSpec,
  expire: string,
): string {
  if (dest.type !== "S3" || !dest.s3) throw new Error("export URL requires an S3 destination");
  const target = mcTarget(dest.s3, ns(appId, volumeName), filename);
  return [MC_INSTALL, `${mcHostEnv(dest.s3)} mc share download --expire ${shq(expire)} --json ${shq(target)}`].join("\n");
}

