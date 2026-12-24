import { gunzipSync } from "node:zlib";

/**
 * What a container's image has installed, read without running anything of the image: `docker cp` takes the distribution's own
 * package database out of the (running or stopped) container and the agent cuts it down to name, version and source name.
 *
 * Everything that comes back is text an image author controls: it is size-capped on both sides and every field is checked here.
 */

export interface OsPackage {
  name: string;
  version: string;
  /** The source package advisories are filed under (openssl for libssl3), and its version when that differs. */
  source: string;
  sourceVersion: string;
}

export interface PackageList {
  imageId: string;
  /** `ID` and `VERSION_ID` of /etc/os-release, lower case; empty when the image has none (scratch). */
  distro: string;
  release: string;
  kind: "dpkg" | "apk" | "none";
  packages: OsPackage[];
}

export const PKG_BEGIN = "TUGRA_PKGS v1";
export const PKG_END = "TUGRA_PKGS_END";
/** Package text after unpacking; a full Debian build image lists about 1,500 packages in 100 KB. */
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_PACKAGES = 20_000;
/** Bytes read of a package database in the container (dpkg's status file of a very large image is about 10 MB). */
const MAX_TAR_BYTES = 64 * 1024 * 1024;
/** Files of a distroless image's status.d; such an image holds a few dozen packages. */
const MAX_STATUS_FILES = 2_000;

const CONTAINER_REF = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

// `Package:` starts a record, so the files of a distroless image (one per package, no blank line between them) read the same.
const DPKG_AWK =
  'function out() { if (p != "" && v != "" && (st == "" || st ~ / installed$/)) print p "\\t" v "\\t" s; p = v = s = st = "" } ' +
  '/^Package: / { out(); p = $2 } /^Status: / { st = $0 } /^Version: / { v = $2 } /^Source: / { s = $2 " " $3 } END { out() }';
const APK_AWK = '/^P:/ { p = substr($0, 3) } /^V:/ { v = substr($0, 3) } /^o:/ { o = substr($0, 3) } /^$/ { if (p != "") print p "\\t" v "\\t" o; p = v = o = "" } END { if (p != "") print p "\\t" v "\\t" o }';

/**
 * Read-only script for one container. Exits 0 with a complete frame or non-zero: a list cut anywhere is never a shorter list.
 * The payload is packed because an agent's output is capped at 64 KB.
 */
export function buildPackageListScript(container: string): string {
  if (!CONTAINER_REF.test(container)) throw new Error("not a container name");
  return [
    "set -u; umask 077",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    `C='${container}'`,
    'img=$(timeout 20 docker inspect --type container --format "{{.Image}}" "$C") || { echo "no such container" >&2; exit 3; }',
    "T=$(mktemp -d) || exit 4",
    `trap 'rm -rf "$T"' EXIT`,
    // -L: os-release and, on merged images, the databases are links; docker resolves them inside the container's own filesystem
    // fetch: 0 = copied whole, 1 = the container has no such path; any other failure ends the script, so half a database is never read as one
    "fetch() {",
    `  timeout 60 docker cp -L "$C:$1" - 2> "$T/err" | head -c ${MAX_TAR_BYTES + 1} > "$T/tar"; st=("\${PIPESTATUS[@]}")`,
    `  [ "$(wc -c < "$T/tar")" -le ${MAX_TAR_BYTES} ] || { echo "package database too large" >&2; exit 5; }`,
    '  [ "${st[1]}" = 0 ] || { echo "could not keep the copy" >&2; exit 7; }',
    '  [ "${st[0]}" = 0 ] && return 0',
    // the daemon's, the older client's and the archive's words for a missing path; a missing socket says "no such file" too
    "  grep -qiE 'dial |/docker[.]sock' \"$T/err\" || { grep -qiE 'could not find the file|no such container:path|no such file or directory|not a directory' \"$T/err\" && return 1; }",
    '  echo "docker cp failed" >&2; exit 7',
    "}",
    'take() { fetch "$1" || return 1; tar -xOf "$T/tar" > "$T/$2" || exit 7; [ -s "$T/$2" ]; }',
    // one file per package (distroless): each is read on its own, since a file need not end with a newline
    "take_each() {",
    '  fetch "$1" || return 1',
    '  tar -tf "$T/tar" > "$T/names" || exit 7',
    `  grep -E '^[^/]+/[A-Za-z0-9][A-Za-z0-9+._-]*$' "$T/names" | grep -v '[.]md5sums$' > "$T/use"`,
    `  [ "$(wc -l < "$T/use")" -le ${MAX_STATUS_FILES} ] || { echo "too many package files" >&2; exit 5; }`,
    '  : > "$T/$2"',
    '  while IFS= read -r f; do { tar -xOf "$T/tar" "$f" && echo; } >> "$T/$2" || exit 7; done < "$T/use"',
    '  [ -s "$T/$2" ]',
    "}",
    'take /etc/os-release os || take /usr/lib/os-release os || : > "$T/os"',
    "kind=none",
    "if take /lib/apk/db/installed db || take /usr/lib/apk/db/installed db; then kind=apk",
    "elif take /var/lib/dpkg/status db; then kind=dpkg",
    "elif take_each /var/lib/dpkg/status.d db; then kind=dpkg; fi",
    'case $kind in',
    `  apk) awk '${APK_AWK}' "$T/db" > "$T/list" || exit 6 ;;`,
    `  dpkg) awk '${DPKG_AWK}' "$T/db" > "$T/list" || exit 6 ;;`,
    '  *) : > "$T/list" ;;',
    "esac",
    `echo "${PKG_BEGIN}"`,
    'echo "image $img"',
    'echo "kind $kind"',
    'echo "os $(head -c 4096 "$T/os" | base64 | tr -d "\\n")"',
    'echo "list $(gzip -c "$T/list" | base64 | tr -d "\\n")"',
    `echo "${PKG_END}"`,
  ].join("\n");
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9+._-]{0,199}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+:~_-]{0,199}$/;

function osField(text: string, key: string): string {
  const m = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  const v = (m?.[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").toLowerCase();
  return /^[a-z0-9._-]{1,40}$/.test(v) ? v : "";
}

/** The list a script run printed; null when the frame is not whole or a value does not read as what it should be. */
export function parsePackageList(output: string): PackageList | null {
  const from = output.indexOf(`${PKG_BEGIN}\n`);
  const to = output.lastIndexOf(PKG_END);
  if (from < 0 || to < from) return null;
  const fields = new Map<string, string>();
  for (const line of output.slice(from + PKG_BEGIN.length + 1, to).split("\n")) {
    const sp = line.indexOf(" ");
    if (sp > 0) fields.set(line.slice(0, sp), line.slice(sp + 1).trim());
  }
  const imageId = fields.get("image") ?? "";
  const kind = fields.get("kind");
  const packed = fields.get("list");
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId) || (kind !== "dpkg" && kind !== "apk" && kind !== "none") || packed === undefined) return null;
  let text: string;
  try {
    text = gunzipSync(Buffer.from(packed, "base64"), { maxOutputLength: MAX_TEXT }).toString("utf8");
  } catch {
    return null;
  }
  const os = Buffer.from(fields.get("os") ?? "", "base64").toString("utf8");
  const packages: OsPackage[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [name = "", version = "", src = ""] = line.split("\t");
    // One odd record must not hide the others, and must not be stored either.
    if (!NAME.test(name) || !VERSION.test(version)) continue;
    // dpkg writes `Source: name (version)` when the version differs from the binary package's
    const m = /^(\S+)(?:\s+\(([^)]+)\))?\s*$/.exec(src);
    const source = m && NAME.test(m[1]!) ? m[1]! : name;
    const sourceVersion = m?.[2] && VERSION.test(m[2]) ? m[2] : version;
    packages.push({ name, version, source, sourceVersion });
    if (packages.length > MAX_PACKAGES) return null;
  }
  if (kind !== "none" && packages.length === 0) return null;
  return { imageId, distro: osField(os, "ID"), release: osField(os, "VERSION_ID"), kind, packages };
}
