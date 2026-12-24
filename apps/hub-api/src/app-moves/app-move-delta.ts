/**
 * Matrix row 97: a short outage for an app's volumes. The volume is copied ONCE while the app still runs (the pre-copy), and after the app is
 * stopped only what changed since is sent (the delta), then the target is proven to hold exactly what the stopped source holds. Everything here is
 * an optimisation of the full copy (app-move-scripts.ts): any delta that cannot be made, sent, applied or proven is answered by the full copy, with
 * the source still stopped, so correctness never rests on it.
 *
 * What a pre-copy records (beside the move's staging, `list.<idx>` and `list.<idx>.t`): one line per path of the volume, as the helper's `stat` sees it
 * (`type|size|mtime|ctime|inode|mode|uid:gid|./<path>`), and the second the listing started. The delta compares the stopped source's listing with
 * it: a line that differs, OR a path whose change time is within a second of the listing's start (the listing has whole seconds only, so a write in
 * that same second would leave the line unchanged), is sent again; a path that is gone (or changed between directory and non-directory) is deleted.
 * The proof compares, by hash, a normalised listing (type, size, mtime and link count of files, mode, owner, path), the content of every regular file,
 * every symlink's target (hex) and the volume root's mode and owner, of both ends.
 * Names with a newline cannot be listed line by line: such a volume is never pre-copied.
 */
import { BACKUP_HELPER_IMAGE } from "../volume-backups/volume-backup-script";
import { assertDockerName, assertMoveId, moveDir, partName, volDir } from "./app-move-scripts";

const IMG = BACKUP_HELPER_IMAGE;

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

function assertIdx(idx: number): number {
  if (!Number.isInteger(idx) || idx < 0 || idx > 999) throw new Error("invalid volume index");
  return idx;
}

function assertBytes(n: number, min: number, max: number, what: string): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`invalid ${what}`);
  return n;
}

function assertSha256(h: string): string {
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("invalid sha256");
  return h;
}

/** (helper) The listing of a volume mounted at /data: one line per path, see the module comment. */
const LIST_CMD = `cd /data && find . -mindepth 1 -exec stat -c '%F|%s|%Y|%Z|%i|%a|%u:%g|%n' {} +`;
/** (agent) The path of a listing line (everything after the seven metadata fields and `./`). No regex interval: mawk has none. */
const PATH_OF = `function pathof(s) { sub(/^[^|]*\\|[^|]*\\|[^|]*\\|[^|]*\\|[^|]*\\|[^|]*\\|[^|]*\\|\\.\\//, "", s); return s }`;
/**
 * (helper) Everything the proof compares, in sections: the listing (`#S`), the CONTENT of every regular file (`#C`, sha256: a write through a shared
 * memory map can change bytes without a new timestamp, so metadata alone proves nothing), every symlink's target (`#L`) and the volume root's own mode
 * and owner (`#R`).
 */
const PROOF_CMD = [
  "cd /data",
  "echo '#S'",
  "find . -mindepth 1 -exec stat -c '%F|%s|%Y|%Z|%h|%a|%u:%g|%n' {} +",
  "echo '#C'",
  "find . -type f -exec sha256sum {} +",
  "echo '#L'",
  // the target in hex: a target that ends in a newline must not look like the same target without it
  `find . -type l -exec sh -c 'for l; do printf "%s|%s\\n" "$l" "$(readlink "$l" | od -An -tx1 | tr -d " \\n")"; done' sh {} +`,
  "echo '#R'",
  "stat -c '%a|%u:%g' .",
].join("; ");
/** (agent) The proof's sections normalised: what a correct copy must reproduce exactly (no inode or ctime: they differ by nature). */
const NORMALIZE_AWK = `${PATH_OF}
/^#[SCLR]$/ { sec = $0; next }
sec == "#S" { p = pathof($0); if ($1 == "directory") print "d|" $6 "|" $7 "|" p; else if ($1 == "symbolic link") print "l|" $6 "|" $7 "|" p; else print $1 "|" $2 "|" $3 "|" $5 "|" $6 "|" $7 "|" p; next }
sec == "#C" { print "c|" $0; next }
sec == "#L" { print "t|" $0; next }
sec == "#R" { print "r|" $0; next }`;
/** (agent) A volume with a newline in a name cannot be listed line by line. */
const NEWLINE_CHECK = (vol: string): string =>
  `if [ -n "$(docker run --rm -v ${vol}:/data:ro ${IMG} find /data -mindepth 1 -name "$(printf '*\\n*')" 2>/dev/null | head -c 1)" ]; then echo "a name in the volume holds a newline: no delta copy" >&2; exit 75; fi`;

const listFile = (moveId: string, idx: number): string => `${moveDir(moveId)}/list.${assertIdx(idx)}`;

export interface PrecopyInput {
  moveId: string;
  idx: number;
  dockerVolume: string;
  partBytes: number;
}

/**
 * (source, the app still RUNNING) The pre-copy: record the listing and the second it started, then pack the volume exactly like a full pack (a file
 * that changes or vanishes while it is read does not stop the pack: the delta sends it again). Prints `TUGRA_VX_PACKED parts=N entries=E` where E counts
 * the packed stream's own entries, so the target's count check matches what it received. Exit 75: this volume cannot be pre-copied.
 */
export function buildMovePrecopyPackScript(i: PrecopyInput): string {
  const vol = shq(assertDockerName(i.dockerVolume));
  const dir = volDir(i.moveId, i.idx);
  const list = listFile(i.moveId, i.idx);
  assertBytes(i.partBytes, 1024, 2 * 1024 ** 3, "part size");
  return [
    "set -e",
    "set -o pipefail",
    `D=${dir}`,
    'umask 077; rm -rf "$D"; mkdir -p "$D"',
    NEWLINE_CHECK(vol),
    // the second BEFORE the listing: a change at or after it may hide inside an unchanged whole-second line, and is sent again by the delta
    `T0=$(date +%s)`,
    `docker run --rm -v ${vol}:/data:ro ${IMG} sh -c ${shq(LIST_CMD)} > ${list}.tmp`,
    `mv ${list}.tmp ${list}; echo "$T0" > ${list}.t`,
    `{ docker run --rm -v ${vol}:/data:ro ${IMG} tar --numeric-owner -C /data -cf - . 2>"$D/tar.err" || true; } | gzip -1 | split -b ${i.partBytes} -d -a 5 - "$D/p."`,
    `N=$(ls "$D" | grep -c '^p\\.' || true)`,
    '[ "$N" -ge 1 ] || { echo "empty pack" >&2; exit 67; }',
    '( cd "$D" && sha256sum p.* > sums )',
    // the entries of the stream itself (the volume changes while the app runs): what the target's count check compares with
    `E=$(cat "$D"/p.* | gunzip | tar -tf - 2>/dev/null | grep -vc '^\\./$' || true)`,
    'echo "TUGRA_VX_PACKED parts=$N entries=$E"',
  ].join("\n");
}

/**
 * (source, the app STOPPED) The delta against the pre-copy's listing: the changed and new paths (`--no-recursion`, parents before children) in a tar,
 * the gone ones in a list, both in one outer tar split into parts like a full pack; and the hash of the stopped source's normalised listing, which the
 * target must reproduce. Prints `TUGRA_VX_DELTA parts=N changed=C deleted=X entries=E verify=<sha256>`. Exit 75: no pre-copy listing, or a name with a
 * newline (the caller copies in full).
 */
export function buildMoveDeltaPackScript(i: PrecopyInput): string {
  const vol = shq(assertDockerName(i.dockerVolume));
  const dir = volDir(i.moveId, i.idx);
  const list = listFile(i.moveId, i.idx);
  assertBytes(i.partBytes, 1024, 2 * 1024 ** 3, "part size");
  // old listing first (FNR==NR), then the new one: a line not seen before, or one whose ctime ($4) is within a second of the pre-copy's start, is
  // changed; a path of the old listing missing from the new, or whose kind (directory or not) changed, is deleted first
  // (the old listing is read in BEGIN, not as the first file: an EMPTY old listing must not make every new line look like the old one)
  const diffAwk = [
    PATH_OF,
    `BEGIN { while ((getline line < oldf) > 0) { seen[line] = 1; split(line, f, "|"); p = pathof(line); old[p] = (f[1] == "directory") ? "d" : "f" } close(oldf) }`,
    `{ p = pathof($0); k = ($1 == "directory") ? "d" : "f"; now[p] = k; if (!($0 in seen) || ($4 + 0) >= t0 - 1) print "./" p > ch; if ((p in old) && old[p] != k) print p > del }`,
    `END { for (p in old) if (!(p in now)) print p > del }`,
  ].join("\n");
  return [
    "set -e",
    "set -o pipefail",
    `D=${dir}`,
    `[ -f ${list} ] && [ -f ${list}.t ] || { echo "no pre-copy listing" >&2; exit 75; }`,
    'umask 077; rm -rf "$D"; mkdir -p "$D/out"',
    NEWLINE_CHECK(vol),
    `docker run --rm -v ${vol}:/data:ro ${IMG} sh -c ${shq(LIST_CMD)} > "$D/list.1"`,
    `: > "$D/changed"; : > "$D/out/deleted"`,
    `awk -F'|' -v t0="$(cat ${list}.t)" -v oldf=${list} -v ch="$D/changed" -v del="$D/out/deleted" ${shq(diffAwk)} "$D/list.1"`,
    `LC_ALL=C sort -o "$D/changed" "$D/changed"; LC_ALL=C sort -u -o "$D/out/deleted" "$D/out/deleted"`,
    // the changed paths, each on its own (directories without their contents), with numeric owners
    `if [ -s "$D/changed" ]; then docker run --rm -v ${vol}:/data:ro -v "$D":/tugra-list:ro ${IMG} tar --numeric-owner --no-recursion -C /data -cf - -T /tugra-list/changed > "$D/out/data.tar"; else tar -cf "$D/out/data.tar" --files-from /dev/null; fi`,
    `H=$(docker run --rm -v ${vol}:/data:ro ${IMG} sh -c ${shq(PROOF_CMD)} | awk -F'|' ${shq(NORMALIZE_AWK)} | LC_ALL=C sort | sha256sum | cut -d' ' -f1)`,
    `tar -C "$D/out" -cf - data.tar deleted | gzip -1 | split -b ${i.partBytes} -d -a 5 - "$D/p."`,
    'C=$(wc -l < "$D/changed" | tr -d " "); X=$(wc -l < "$D/out/deleted" | tr -d " "); E=$(wc -l < "$D/list.1" | tr -d " ")',
    'rm -rf "$D/out"',
    `N=$(ls "$D" | grep -c '^p\\.' || true)`,
    '[ "$N" -ge 1 ] || { echo "empty pack" >&2; exit 67; }',
    '( cd "$D" && sha256sum p.* > sums )',
    'echo "TUGRA_VX_DELTA parts=$N changed=$C deleted=$X entries=$E verify=$H"',
  ].join("\n");
}

const DELTA_RE = /^TUGRA_VX_DELTA parts=(\d+) changed=(\d+) deleted=(\d+) entries=(\d+) verify=([0-9a-f]{64})$/;

export interface DeltaPacked {
  parts: number;
  changed: number;
  deleted: number;
  entries: number;
  verify: string;
}

/** The delta pack's one result line; anything else is null. */
export function parseMoveDeltaPacked(output: string): DeltaPacked | null {
  const hits = (output ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("TUGRA_VX_DELTA "));
  if (hits.length !== 1) return null;
  const m = DELTA_RE.exec(hits[0]);
  if (!m) return null;
  const n = (k: number) => Number(m[k]);
  if (n(1) < 1 || n(1) > 100_000) return null;
  return { parts: n(1), changed: n(2), deleted: n(3), entries: n(4), verify: m[5] };
}

export interface DeltaApplyInput {
  moveId: string;
  idx: number;
  dockerVolume: string;
  /** The parts exactly as the sender stated them (size, sha256), in order: nothing else is read, and all are checked before the volume is touched. */
  parts: Array<{ size: number; sha256: string }>;
  /** The hash of the stopped source's normalised listing (from the delta pack): the target must reproduce it. */
  verify: string;
}

/**
 * (target) Apply a delta onto the pre-copied volume: the parts are pinned and verified, unpacked into a private directory, every name in them is checked
 * (no absolute path, no `..`), the gone paths are removed, the changed ones extracted over the volume, and the volume's normalised listing must hash to
 * the source's. Exit 0 + `TUGRA_VX_DELTA_OK entries=<n>`; 72: refused before the volume was touched; 69: applied but not proven equal (the caller
 * copies in full, which wipes and extracts).
 */
export function buildMoveDeltaApplyScript(i: DeltaApplyInput): string {
  const vol = shq(assertDockerName(i.dockerVolume));
  const dir = volDir(i.moveId, i.idx);
  const root = moveDir(i.moveId);
  assertSha256(i.verify);
  if (!Array.isArray(i.parts) || i.parts.length < 1 || i.parts.length > 100_000) throw new Error("invalid parts");
  const manifest = i.parts.map((p, n) => `${partName(n).slice(2)} ${assertBytes(p.size, 0, 2 * 1024 ** 3, "part size")} ${assertSha256(p.sha256)}`);
  // a path whose parent (as the TARGET holds it) is a symlink is never touched: a delete or an extract through it could land elsewhere. Checked for
  // every name before anything changes (exit 3 = refused, nothing touched)
  const parentCheck = [
    'bad() { d=$(dirname "$1"); while [ "$d" != "." ] && [ "$d" != "/" ] && [ -n "$d" ]; do [ -L "$d" ] && return 0; d=$(dirname "$d"); done; return 1; }',
    '{ tar -tf /tugra-delta/data.tar; sed "s|^|./|" /tugra-delta/deleted; } | while IFS= read -r p; do bad "$p" && echo BAD; done | grep -q BAD && exit 3',
  ].join("; ");
  const apply = [
    "set -e",
    "cd /data",
    parentCheck,
    'while IFS= read -r p; do [ -n "$p" ] && rm -rf -- "./$p"; done < /tugra-delta/deleted',
    "tar --numeric-owner -xpf /tugra-delta/data.tar",
  ].join("; ");
  const labels = `--label tugra.vx-move=${assertMoveId(i.moveId)} --label tugra.vx-op=${assertMoveId(i.moveId)}_${assertIdx(i.idx)}_delta`;
  return [
    "set -e",
    "set -o pipefail",
    `mkdir -p ${root}`,
    `S=$(mktemp -d ${shq(`${root}/delta.`)}XXXXXX)`,
    `trap 'rm -rf "$S"' EXIT`,
    `M="$S/manifest"`,
    `cat > "$M" <<'TUGRA_MANIFEST'`,
    ...manifest,
    "TUGRA_MANIFEST",
    // pinned (a hard link of the very inode, or a copy) and verified through the pins, before anything is unpacked
    `while read -r n sz h; do f=${dir}/p.$n; [ -f "$f" ] || { echo "part $n failed verification" >&2; exit 72; }; ln "$f" "$S/p.$n" 2>/dev/null || cp "$f" "$S/p.$n" || exit 72; [ "$(stat -c %s "$S/p.$n")" = "$sz" ] && [ "$(sha256sum "$S/p.$n" | cut -d' ' -f1)" = "$h" ] || { echo "part $n failed verification" >&2; exit 72; }; done < "$M"`,
    `mkdir "$S/d"; while read -r n _ _; do cat "$S/p.$n"; done < "$M" | gunzip | tar -C "$S/d" -xf - || { echo "invalid delta" >&2; exit 72; }`,
    `[ -f "$S/d/data.tar" ] && [ -f "$S/d/deleted" ] || { echo "invalid delta" >&2; exit 72; }`,
    // no name may leave the volume
    `if LC_ALL=C grep -Eq '^/|(^|/)[.][.](/|$)' "$S/d/deleted"; then echo "unsafe delta entry" >&2; exit 72; fi`,
    // listed to a file first: `grep -q` leaves at the first hit, and under pipefail the tar it cuts off would turn that hit into "nothing found"
    `tar -tf "$S/d/data.tar" > "$S/names" 2>/dev/null || { echo "invalid delta" >&2; exit 72; }`,
    `if LC_ALL=C grep -Eq '^/|(^|/)[.][.](/|$)' "$S/names"; then echo "unsafe delta entry" >&2; exit 72; fi`,
    `set +e; docker run ${labels} --rm -v ${vol}:/data -v "$S/d":/tugra-delta:ro ${IMG} sh -c ${shq(apply)}; rc=$?; set -e`,
    `[ "$rc" = 3 ] && { echo "a path of the delta lies under a symlink on the target" >&2; exit 72; }`,
    `[ "$rc" = 0 ] || { echo "delta apply failed" >&2; exit 69; }`,
    `H=$(docker run ${labels} --rm -v ${vol}:/data:ro ${IMG} sh -c ${shq(PROOF_CMD)} | awk -F'|' ${shq(NORMALIZE_AWK)} | LC_ALL=C sort | sha256sum | cut -d' ' -f1)`,
    `[ "$H" = ${shq(i.verify)} ] || { echo "the volume does not match the source after the delta" >&2; exit 69; }`,
    `E=$(docker run --rm -v ${vol}:/data:ro ${IMG} sh -c 'find /data -mindepth 1 | wc -l | tr -d " "')`,
    `rm -rf ${dir}`,
    'echo "TUGRA_VX_DELTA_OK entries=$E"',
  ].join("\n");
}

/** `TUGRA_VX_DELTA_OK entries=<n>` exactly once, or null. */
export function parseMoveDeltaApplied(output: string): number | null {
  const hits = (output ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("TUGRA_VX_DELTA_OK"));
  if (hits.length !== 1) return null;
  const m = /^TUGRA_VX_DELTA_OK entries=(\d+)$/.exec(hits[0]);
  return m ? Number(m[1]) : null;
}

/**
 * (target) Before a full copy replaces a pre-copied volume (the delta could not be used): empty it, so the full apply's own snapshot holds nothing and
 * the target needs no room for two copies. Only for a volume THIS move created (the runner pre-copies nothing else). Labelled like every helper of the
 * move, so a cleanup can find it. Prints `TUGRA_VX_EMPTIED`.
 */
export function buildMovePrecopyDropScript(moveId: string, idx: number, dockerVolume: string): string {
  const vol = shq(assertDockerName(dockerVolume));
  return [
    "set -e",
    `docker run --label tugra.vx-move=${assertMoveId(moveId)} --label tugra.vx-op=${assertMoveId(moveId)}_${assertIdx(idx)}_delta --rm -v ${vol}:/data ${IMG} sh -c 'cd /data && find . -mindepth 1 -delete'`,
    "echo TUGRA_VX_EMPTIED",
  ].join("\n");
}
