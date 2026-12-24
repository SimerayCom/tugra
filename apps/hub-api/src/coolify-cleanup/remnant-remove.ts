import type { CleanupRemnant, CleanupResult, CleanupResultCode } from "@tugra/shared";
import { CLEANUP_RESULT_CODES } from "@tugra/shared";
import { buildDumpUploadScript, decodeChain, storedObjectSourceCmd } from "../backups/backup-script";
import { objectKey, type DestinationSpec } from "../backups/destination";
import { gpgKeyExport } from "../backups/gpg-key";
import { COOLIFY_IMAGE_RE, COOLIFY_NETWORKS, COOLIFY_ROOT, CONTROL_PLANE_CONTAINERS, DATA_DIRECTORIES, OWN_DIRECTORIES, UUID_RE } from "./remnant-scan";

/**
 * Removal of the Coolify leftovers the owner confirmed (Coolify hub takeover, lane G). The script is generated from a validated list,
 * checks every object AGAIN on the host before touching it, and can only do five things: `docker rm` a Coolify container, `docker
 * network rm` an empty Coolify network, `docker rmi` a Coolify image, `rm -rf` a validated directory under /data/coolify, and `rmdir`
 * the empty parents. It never passes -v to docker rm, never removes a volume, never prunes, never uses -f on an image, and never
 * touches a directory a container still mounts.
 */

export const REMOVE_DONE = "TUGRA_CU_DONE";
const RESULT_TAG = "TUGRA_CU_R";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const DIR_RE = new RegExp(
  `^${COOLIFY_ROOT}/(?:(?:${OWN_DIRECTORIES.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})|(?:applications|services)/[A-Za-z0-9_-]{1,64})$`,
);

export class UnsafeRemnantError extends Error {
  constructor(readonly kind: string) {
    super(`unsafe remnant: ${kind}`);
  }
}

/** Single-quote for sh. Inputs are validated first; this is a second line. */
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Throws UnsafeRemnantError for anything outside the allow-list: a hub bug must never reach a host. */
export function assertRemovable(r: CleanupRemnant): void {
  if (r.keep) throw new UnsafeRemnantError(r.kind);
  if (r.kind === "container" && NAME_RE.test(r.name) && !CONTROL_PLANE_CONTAINERS.includes(r.name)) return;
  if (r.kind === "network" && NAME_RE.test(r.name) && (COOLIFY_NETWORKS.includes(r.name) || UUID_RE.test(r.name))) return;
  if (r.kind === "image" && COOLIFY_IMAGE_RE.test(r.name)) return;
  if (r.kind === "directory" && DIR_RE.test(r.name) && !DATA_DIRECTORIES.some((d) => r.name.startsWith(`${COOLIFY_ROOT}/${d}`))) return;
  throw new UnsafeRemnantError(r.kind);
}

// Each kind of object is handled by ONE shell function (defined once), and every item is a single call line: the script stays a few
// dozen bytes per item, so a large fleet's list never nears the kernel's per-argument limit the wrapper has to fit under.
const CONTAINER_FN = [
  "rm_container() {",
  '  n="$1"',
  '  if ! docker inspect "$n" >/dev/null 2>&1; then r container "$n" absent; return; fi',
  `  img=$(docker inspect -f '{{.Config.Image}}' "$n" 2>/dev/null); lbl=$(docker inspect -f '{{index .Config.Labels "coolify.managed"}}' "$n" 2>/dev/null); run=$(docker inspect -f '{{.State.Running}}' "$n" 2>/dev/null)`,
  "  own=0",
  `  [ "$n" = 'coolify-proxy' ] && own=1`,
  `  sent=0; if [ "$n" = 'coolify-sentinel' ]; then sent=1; fi; case "$img" in *coollabsio/sentinel*) sent=1;; esac`,
  '  [ "$sent" = 1 ] && own=1',
  "  case \"$img\" in *coollabsio/coolify-helper*) own=1;; esac",
  '  [ "$lbl" = "true" ] && own=1',
  '  if [ "$own" != 1 ]; then r container "$n" refused',
  '  elif [ "$run" = "true" ] && [ "$sent" != 1 ]; then r container "$n" running',
  '  elif [ "$sent" = 1 ] && [ "$run" = "true" ]; then if docker rm -f "$n" >/dev/null 2>&1; then r container "$n" ok; else r container "$n" failed; fi',
  '  elif docker rm "$n" >/dev/null 2>&1; then r container "$n" ok; else r container "$n" failed; fi',
  "}",
].join("\n");

const NETWORK_FN = [
  "rm_network() {",
  '  n="$1"',
  '  if ! docker network inspect "$n" >/dev/null 2>&1; then r network "$n" absent; return; fi',
  `  c=$(docker network inspect -f '{{len .Containers}}' "$n" 2>/dev/null)`,
  '  if [ "${c:-1}" != "0" ]; then r network "$n" in_use',
  '  elif docker network rm "$n" >/dev/null 2>&1; then r network "$n" ok; else r network "$n" failed; fi',
  "}",
].join("\n");

const IMAGE_FN = [
  "rm_image() {",
  '  n="$1"',
  '  if ! docker image inspect "$n" >/dev/null 2>&1; then r image "$n" absent',
  '  elif docker rmi "$n" >/dev/null 2>&1; then r image "$n" ok',
  '  else r image "$n" in_use; fi', // docker refuses to remove an image a container uses: that is the guard, no -f
  "}",
].join("\n");

const DIRECTORY_FN = [
  "rm_directory() {",
  '  p="$1"',
  '  if [ -L "$p" ]; then r directory "$p" refused; return; fi',
  '  if [ ! -e "$p" ]; then r directory "$p" absent; return; fi',
  '  real=$(cd -P "$p" 2>/dev/null && pwd -P)',
  '  if [ "$real" != "$p" ]; then r directory "$p" refused',
  '  elif mounted "$p"; then r directory "$p" mounted',
  '  elif hasdata "$p"; then r directory "$p" refused',
  '  elif rm -rf -- "$p" 2>/dev/null && [ ! -e "$p" ]; then r directory "$p" ok',
  '  else r directory "$p" failed; fi',
  "}",
].join("\n");

/** The removal script for a validated list (containers first, then networks, images, directories). */
export function buildRemoveScript(items: readonly CleanupRemnant[]): string {
  for (const i of items) assertRemovable(i);
  const by = (k: CleanupRemnant["kind"]) => items.filter((i) => i.kind === k).map((i) => i.name);
  return [
    "#!/bin/sh",
    "# Tugra: remove the Coolify leftovers the owner confirmed. Every object is checked again here first.",
    `command -v docker >/dev/null 2>&1 || { echo "${RESULT_TAG}|all|-|failed"; echo ${REMOVE_DONE}; exit 0; }`,
    `r() { echo "${RESULT_TAG}|$1|$2|$3"; }`,
    // The bind sources of every container (running or stopped) as they are BEFORE anything is removed: a stopped container removed by this
    // very script must still protect the directory it mounted.
    `SNAP=$(for id in $(docker ps -aq 2>/dev/null); do docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$id" 2>/dev/null; done)`,
    // Is any container still mounting this directory, or a parent or a child of it (now, or at the start of this run)?
    `mounted() {`,
    `  d="$1"`,
    `  for s in $SNAP $(for id in $(docker ps -aq 2>/dev/null); do docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$id" 2>/dev/null; done); do`,
    `    case "$s" in "$d"|"$d"/*) return 0;; esac`,
    `    case "$d" in "$s"/*) return 0;; esac`,
    `  done`,
    `  return 1`,
    `}`,
    // A resource directory holding anything besides compose files and .env is the owner's data (an unreadable one counts as data).
    `hasdata() {`,
    `  case "$1" in ${COOLIFY_ROOT}/applications/*|${COOLIFY_ROOT}/services/*)`,
    `    { [ -r "$1" ] && [ -x "$1" ]; } || return 0`,
    `    [ -n "$(find "$1" -mindepth 1 ! -type d ! -name docker-compose.yaml ! -name docker-compose.yml ! -name .env 2>/dev/null | head -n 1)" ];;`,
    `  *) return 1;;`,
    `  esac`,
    `}`,
    CONTAINER_FN,
    NETWORK_FN,
    IMAGE_FN,
    DIRECTORY_FN,
    ...by("container").map((n) => `rm_container ${q(n)}`),
    ...by("network").map((n) => `rm_network ${q(n)}`),
    ...by("image").map((n) => `rm_image ${q(n)}`),
    ...by("directory").map((n) => `rm_directory ${q(n)}`),
    // Empty parents only: rmdir refuses a directory that still holds anything.
    `rmdir ${COOLIFY_ROOT}/applications ${COOLIFY_ROOT}/services ${COOLIFY_ROOT} 2>/dev/null || true`,
    `echo ${REMOVE_DONE}`,
    "",
  ].join("\n");
}

/** Parse the result lines. A listed item with no result line (cut output) is `failed`: unknown is never "ok". */
export function parseRemoveOutput(output: string, items: readonly CleanupRemnant[]): CleanupResult[] {
  const done = output.includes(REMOVE_DONE);
  const seen = new Map<string, CleanupResultCode>();
  for (const line of output.split("\n")) {
    if (!line.startsWith(`${RESULT_TAG}|`)) continue;
    const [, kind, nameRaw, code] = line.replace(/\r$/, "").split("|");
    if (!kind || !nameRaw || !code) continue;
    const name = nameRaw.replace(/^'(.*)'$/, "$1");
    if ((CLEANUP_RESULT_CODES as readonly string[]).includes(code.trim())) seen.set(`${kind}:${name}`, code.trim() as CleanupResultCode);
  }
  return items.map((i) => ({ kind: i.kind, name: i.name, code: done ? (seen.get(`${i.kind}:${i.name}`) ?? "failed") : "failed" }));
}

// ---- the last Coolify folders -----------------------------------------------------------------------------------------
// What the cleanup keeps (possible user data, unknown folders) goes only on its own confirmation, and only after an encrypted archive of
// exactly these paths was read back from the destination with the same sha256. A path a container, a volume or a mount uses is never removed.

const LEFTOVER_PARENTS = "applications|services|databases";
const LEFTOVER_RE = new RegExp(`^${COOLIFY_ROOT}/(?:(?:${LEFTOVER_PARENTS})/[A-Za-z0-9][A-Za-z0-9._-]{0,127}|(?!(?:${LEFTOVER_PARENTS})$)[A-Za-z0-9][A-Za-z0-9._-]{0,127})$`);
const LEFTOVER_ARCHIVE_ROOT = "/root/tugra-backups/coolify-leftovers";
const STAMP_RE = /^\d{8}T\d{6}Z$/;
const NS_RE = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,120}$/;

export const isLeftoverPath = (p: string): boolean => LEFTOVER_RE.test(p);

function assertLeftovers(paths: readonly string[]): void {
  if (paths.length === 0 || !paths.every(isLeftoverPath)) throw new UnsafeRemnantError("directory");
}

export const leftoverObjectName = (stamp: string, dest: DestinationSpec): string => `${stamp}-coolify-leftovers.tar.gz${dest.encryption.enabled ? ".gpg" : ""}`;

/** Where the archive is on the destination, bucket and prefix included: what the owner looks for. */
export function leftoverArchivePath(nsId: string, stamp: string, dest: DestinationSpec): string {
  const name = leftoverObjectName(stamp, dest);
  return dest.s3 ? `${dest.s3.bucket}/${objectKey(dest.s3, nsId, name)}` : `${nsId}/${name}`;
}

export const LEFTOVER_NO_SPACE = "TUGRA_LO_NOSPACE";
const LEFTOVER_SINCE = "TUGRA_LO_SINCE";

/** When the pack started (seconds, the server's own clock); null when it did not say. */
export function leftoverPackedAt(output: string): number | null {
  const m = new RegExp(`^${LEFTOVER_SINCE} (\\d{9,12})\\r?$`, "m").exec(output);
  return m ? Number(m[1]) : null;
}
/** Left free on the disk beside the archive: a full root file system takes the host down. */
const LEFTOVER_RESERVE_BYTES = 256 * 1024 * 1024;

const leftoverFiles = (stamp: string): { dir: string; file: string } => {
  if (!STAMP_RE.test(stamp)) throw new UnsafeRemnantError("directory");
  const dir = `${LEFTOVER_ARCHIVE_ROOT}/${stamp}`;
  return { dir, file: `${dir}/coolify-leftovers.tar` };
};

/**
 * HOST namespaces, no secret: tar the paths into a root-only file, after measuring it. An archive that does not fit on the disk is
 * refused before anything is written. The file stays for {@link buildLeftoverUploadScript} and goes with {@link buildLeftoverDiscardScript}.
 */
export function buildLeftoverPackScript(stamp: string, paths: readonly string[]): string {
  assertLeftovers(paths);
  const { dir, file } = leftoverFiles(stamp);
  const list = paths.map((p) => q(p.slice(COOLIFY_ROOT.length + 1))).join(" ");
  return [
    "set -e",
    "set -o pipefail",
    "umask 077",
    // a copy an interrupted run left behind is ours and is never the only one of anything
    `rm -f ${LEFTOVER_ARCHIVE_ROOT}/*/coolify-leftovers.tar`,
    // whatever changes from here on is not surely in the archive: the removal keeps it
    `echo "${LEFTOVER_SINCE} $(( $(date +%s) - 1 ))"`,
    `need=$(tar -C ${COOLIFY_ROOT} -cf - -- ${list} | wc -c | tr -d ' ')`,
    `free=$(df -Pk /root | awk 'NR==2 { printf "%.0f", $4 * 1024 }')`,
    // one per line: `set -e` does not stop on the first half of an `&&` list
    '[ -n "$need" ]',
    '[ -n "$free" ]',
    `if [ $((need + ${LEFTOVER_RESERVE_BYTES})) -ge "$free" ]; then echo "${LEFTOVER_NO_SPACE} $need $free"; exit 0; fi`,
    `mkdir -p ${dir}`,
    "ok=0",
    `trap '[ "$ok" = 1 ] || { rm -f ${file}; rmdir ${dir} 2>/dev/null || true; }' EXIT`,
    `tar -C ${COOLIFY_ROOT} -cf ${file} -- ${list}`,
    `echo "TUGRA_LO_FILE $(stat -c %s ${file}) $(sha256sum ${file} | cut -d' ' -f1)"`,
    "ok=1",
  ].join("\n");
}

/**
 * AGENT container (not wrapped: the storage keys and the passphrase must not ride in the host helper's environment or arguments): read the
 * packed file through a throwaway reader, upload it encrypted, and read it back through the restore chain. Send it `sensitive`.
 */
export function buildLeftoverUploadScript(stamp: string, nsId: string, dest: DestinationSpec): string {
  const { dir } = leftoverFiles(stamp);
  if (!NS_RE.test(nsId)) throw new UnsafeRemnantError("directory");
  if (dest.type !== "S3" || !dest.s3 || !dest.encryption.enabled) throw new UnsafeRemnantError("directory");
  const name = leftoverObjectName(stamp, dest);
  // --log-driver none: Docker would otherwise also write the plain archive into the reader's log file
  const read = `docker run --rm --pull never --log-driver none --network none --userns=host --cap-drop ALL --cap-add DAC_READ_SEARCH --label tugra.role=host-probe --mount type=bind,src=${dir},dst=/x,readonly --entrypoint cat "\${TUGRA_AGENT_IMAGE:?}" /x/coolify-leftovers.tar`;
  return [
    "set -e",
    "set -o pipefail",
    "umask 077",
    gpgKeyExport(dest)!,
    `( ${buildDumpUploadScript(read, nsId, name, dest, null, { verifyStored: false }).split("\n").join("\n  ")}\n) >/dev/null`,
    `echo "TUGRA_LO_VERIFY $(${decodeChain(dest, storedObjectSourceCmd(dest, nsId, name), { gzip: true })} | sha256sum | cut -d' ' -f1)"`,
  ].join("\n");
}

/** HOST namespaces: the plain copy goes, whatever happened to the upload. */
export function buildLeftoverDiscardScript(stamp: string): string {
  const { dir, file } = leftoverFiles(stamp);
  return [`rm -f ${file}`, `rmdir ${dir} 2>/dev/null || true`].join("\n");
}

/** True only when the archive was written, is not empty, and was read back with the very sha it was written with. */
export function leftoverArchiveVerified(output: string): boolean {
  const lines = output.split("\n").map((l) => l.replace(/\r$/, ""));
  const written = lines.map((l) => /^TUGRA_LO_FILE (\d+) ([0-9a-f]{64})$/.exec(l)).find((m) => m);
  return !!written && Number(written[1]) > 0 && lines.includes(`TUGRA_LO_VERIFY ${written[2]}`);
}

/**
 * Remove the archived paths, checking each on the host again: in use by any container, volume or mount, a link, or anything in it written,
 * moved or added since `packedAt` (the archive does not hold that), stays.
 */
export function buildLeftoverRemoveScript(paths: readonly string[], packedAt: number): string {
  assertLeftovers(paths);
  if (!Number.isSafeInteger(packedAt) || packedAt <= 0) throw new UnsafeRemnantError("directory");
  return [
    "#!/bin/sh",
    "# Tugra: remove the last Coolify folders, archived first. Every path is checked again here.",
    `r() { echo "${RESULT_TAG}|$1|$2|$3"; }`,
    // Docker must answer: an unreadable container or volume list counts as "in use"
    `ids=$(docker ps -aq 2>/dev/null) && vols=$(docker volume ls -q 2>/dev/null) || { echo "${RESULT_TAG}|all|-|failed"; echo ${REMOVE_DONE}; exit 0; }`,
    // and so does one container or volume that cannot be read: it is taken to hold the whole tree
    `USED=$( { for id in $ids; do docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "$id" || echo ${COOLIFY_ROOT}; done; for v in $vols; do docker volume inspect -f '{{with .Options}}{{println .device}}{{end}}' "$v" || echo ${COOLIFY_ROOT}; done; } 2>/dev/null | grep '^/' | while IFS= read -r s; do printf '%s\\n' "$s"; readlink -f -- "$s"; done)`,
    "busy() {",
    '  printf \'%s\\n\' "$USED" | while IFS= read -r s; do',
    '    [ -n "$s" ] || continue',
    '    case "$s" in "$1"|"$1"/*) echo x;; esac',
    // a container or volume holding a parent folder holds the path too
    '    case "$1" in "$s"/*) echo x;; esac',
    "  done | grep -q x && return 0",
    // something mounted at or under the path: its files are another filesystem's
    `  awk -v d="$1" '$2 == d || index($2, d "/") == 1 { f = 1 } END { exit !f }' /proc/mounts`,
    "}",
    // 0 changed, 1 not, 2 this host's find cannot answer: the folder stays then too
    `changed() { n=$(find "$1" \\( -newermt '@${packedAt}' -o -newerct '@${packedAt}' \\) -print 2>/dev/null) || return 2; [ -n "$n" ]; }`,
    "rm_leftover() {",
    '  p="$1"',
    '  if [ -L "$p" ]; then r directory "$p" refused',
    '  elif [ ! -e "$p" ]; then r directory "$p" absent',
    '  elif [ "$(readlink -f -- "$p")" != "$p" ]; then r directory "$p" refused',
    '  elif busy "$p"; then r directory "$p" mounted',
    '  elif changed "$p"; then r directory "$p" changed',
    // the status of the check just made
    '  elif [ $? -ne 1 ]; then r directory "$p" failed',
    '  elif rm -rf -- "$p" 2>/dev/null && [ ! -e "$p" ]; then r directory "$p" ok',
    '  else r directory "$p" failed; fi',
    "}",
    ...paths.map((p) => `rm_leftover ${q(p)}`),
    `rmdir ${COOLIFY_ROOT}/applications ${COOLIFY_ROOT}/services ${COOLIFY_ROOT}/databases ${COOLIFY_ROOT} 2>/dev/null || true`,
    `echo ${REMOVE_DONE}`,
    "",
  ].join("\n");
}
