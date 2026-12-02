/**
 * Pure builders + strict parsers for the shell the agents run when an image travels from one server to another (image carry). Same
 * discipline as the app-move scripts: no I/O, no DI, golden-string tested; the ref is validated BEFORE it is interpolated and shell-quoted on
 * top. Only a Tugra-owned local tag (`localhost/tugra-exact/<kind>-<id>:<12 hex>`) may reach `docker save` or `docker load`: a registry ref
 * is pulled by its own deploy and is never carried here.
 *
 * The staging layout is the app move's: parts `p.00000...` plus a `sums` file under `/etc/tugra/app-moves/<moveId>/<idx>/`, so the part stat,
 * the hub relay and the part drop of the volume carry are reused as they are. Nothing in these scripts holds a credential (the relay path
 * only appears in the part send/receive builders of the app move).
 */
import { LOCAL_EXACT_RE } from "../importer/exact-image";
import { assertIdx, assertMoveId, moveDir, shq, volDir } from "../app-moves/app-move-scripts";

/** The first staging index image carries use inside a project move (volumes use 0.. and the undo's volume carries 500..). */
export const IMAGE_IDX_BASE = 700;
/** How many image staging indexes there are (700..999). */
export const IMAGE_IDX_SPAN = 300;

/** `sha256:` plus 64 lower-case hex, as `docker image inspect --format {{.Id}}` prints it. */
export const IMAGE_ID_RE = /^sha256:[0-9a-f]{64}$/;

/** Only a Tugra-owned local tag may be saved or loaded by these scripts. */
export function assertLocalImageRef(ref: string): string {
  if (typeof ref !== "string" || !LOCAL_EXACT_RE.test(ref)) throw new Error("not a Tugra-owned local image tag");
  return ref;
}

/** The first twelve hex digits of the image id the tag names (the tag's own suffix). */
export function localTagIdPrefix(ref: string): string {
  assertLocalImageRef(ref);
  return ref.slice(-12);
}

/** Does this image id match what the local tag says it is (`sha256:<12 hex>...`)? */
export const idMatchesTag = (id: string, ref: string): boolean => IMAGE_ID_RE.test(id) && id.startsWith(`sha256:${localTagIdPrefix(ref)}`);

// ───────────────────────────── probe ─────────────────────────────

/**
 * (either host, read-only) Is the image there, and how big is it? `TUGRA_IMG PRESENT <id> <size bytes> <free KB|->` or `TUGRA_IMG ABSENT <free KB|->`
 * (free = space left where the parts are staged, as the agent sees it). A docker that does not answer, or an error other than "no such image",
 * is a failure (exit 70/71) and never read as "absent".
 */
export function buildImageProbeScript(ref: string): string {
  const q = shq(assertLocalImageRef(ref));
  return [
    "set +e",
    "export LC_ALL=C",
    'docker info >/dev/null 2>&1 || { echo "docker unavailable" >&2; exit 70; }',
    "FREE=$(df -Pk /etc/tugra 2>/dev/null | awk 'NR==2{print $4}')",
    'case "$FREE" in \'\'|*[!0-9]*) FREE=- ;; esac',
    `O=$(docker image inspect --format ${shq("{{.Id}} {{.Size}}")} ${q} 2>&1); rc=$?`,
    'if [ "$rc" -eq 0 ]; then echo "TUGRA_IMG PRESENT $(printf \'%s\\n\' "$O" | tail -n 1) $FREE"',
    `elif printf '%s' "$O" | grep -qi 'no such image'; then echo "TUGRA_IMG ABSENT $FREE"`,
    'else echo "image inspect failed" >&2; exit 71; fi',
  ].join("\n");
}

export type ImageProbe = { present: false; freeKb: number | null } | { present: true; id: string; sizeBytes: number; freeKb: number | null };

const PRESENT_RE = /^TUGRA_IMG PRESENT (sha256:[0-9a-f]{64}) (\d{1,15}) (\d{1,15}|-)$/;
const ABSENT_RE = /^TUGRA_IMG ABSENT (\d{1,15}|-)$/;

/** Exactly one probe line; anything else is null (the caller fails closed). */
export function parseImageProbe(output: string): ImageProbe | null {
  const hits = (output ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("TUGRA_IMG "));
  if (hits.length !== 1) return null;
  const free = (v: string): number | null => (v === "-" ? null : Number(v));
  let m = PRESENT_RE.exec(hits[0]);
  if (m) return { present: true, id: m[1], sizeBytes: Number(m[2]), freeKb: free(m[3]) };
  m = ABSENT_RE.exec(hits[0]);
  return m ? { present: false, freeKb: free(m[1]) } : null;
}

// ───────────────────────────── pack (source) ─────────────────────────────

export interface ImagePackInput {
  moveId: string;
  idx: number;
  ref: string;
  partBytes: number;
}

/**
 * (source) `docker save` of exactly this ref, gzip -1, split into fixed-size parts under the staging dir, then the checksum file. A save that
 * fails trips pipefail (non-zero exit). Prints `TUGRA_IMG_PACKED parts=<n>`.
 */
export function buildImagePackScript(i: ImagePackInput): string {
  const q = shq(assertLocalImageRef(i.ref));
  if (!Number.isInteger(i.partBytes) || i.partBytes < 1024 || i.partBytes > 2 * 1024 ** 3) throw new Error(`invalid part size: ${i.partBytes}`);
  const dir = volDir(assertMoveId(i.moveId), assertIdx(i.idx));
  return [
    "set -e",
    "set -o pipefail",
    `D=${dir}`,
    'umask 077; rm -rf "$D"; mkdir -p "$D"',
    `docker save ${q} | gzip -1 | split -b ${i.partBytes} -d -a 5 - "$D/p."`,
    `N=$(ls "$D" | grep -c '^p\\.' || true)`,
    '[ "$N" -ge 1 ] || { echo "empty pack" >&2; exit 67; }',
    '( cd "$D" && sha256sum p.* > sums )',
    'echo "TUGRA_IMG_PACKED parts=$N"',
  ].join("\n");
}

const PACKED_RE = /^TUGRA_IMG_PACKED parts=(\d+)$/;

export function parseImagePacked(output: string): { parts: number } | null {
  const hits = (output ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("TUGRA_IMG_PACKED"));
  if (hits.length !== 1) return null;
  const m = PACKED_RE.exec(hits[0]);
  const parts = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(parts) && parts >= 1 && parts <= 100_000 ? { parts } : null;
}

// ───────────────────────────── load (target) ─────────────────────────────

export interface ImageLoadInput {
  moveId: string;
  idx: number;
  ref: string;
  /** How many parts the pack made: the load refuses a staging dir with another count. */
  parts: number;
}

/**
 * (target) The received parts, in order, gunzipped into `docker load`; then the id the loaded tag has is printed
 * (`TUGRA_IMG_LOADED sha256:<64 hex>`) for the hub to compare with the source's. The staging dir is removed after a successful load.
 */
export function buildImageLoadScript(i: ImageLoadInput): string {
  const q = shq(assertLocalImageRef(i.ref));
  if (!Number.isInteger(i.parts) || i.parts < 1 || i.parts > 100_000) throw new Error(`invalid part count: ${i.parts}`);
  const dir = volDir(assertMoveId(i.moveId), assertIdx(i.idx));
  return [
    "set -e",
    "set -o pipefail",
    `D=${dir}`,
    `N=$(ls "$D" 2>/dev/null | grep -c '^p\\.' || true)`,
    `[ "$N" = "${i.parts}" ] || { echo "part count mismatch" >&2; exit 65; }`,
    // glob order is lexical = part order (5-digit suffixes)
    'cat "$D"/p.* | gunzip | docker load >/dev/null',
    `ID=$(docker image inspect --format ${shq("{{.Id}}")} ${q})`,
    'echo "TUGRA_IMG_LOADED $ID"',
    'rm -rf "$D"',
  ].join("\n");
}

const LOADED_RE = /^TUGRA_IMG_LOADED (sha256:[0-9a-f]{64})$/;

export function parseImageLoaded(output: string): string | null {
  const hits = (output ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("TUGRA_IMG_LOADED"));
  if (hits.length !== 1) return null;
  const m = LOADED_RE.exec(hits[0]);
  return m ? m[1] : null;
}

/** (either host) Remove THIS image's staging dir only: other carries of the same move keep theirs. */
export function buildImageStagingDropScript(moveId: string, idx: number): string {
  const dir = volDir(assertMoveId(moveId), assertIdx(idx));
  if (!dir.startsWith(`${moveDir(moveId)}/`)) throw new Error("invalid staging dir");
  return `rm -rf ${dir}`;
}
