import { gunzipSync } from "node:zlib";

/**
 * The npm and Python packages installed in a container's image, read without running anything of it: `docker export` streams the
 * container's filesystem (volumes are not in it) and tar hands each package's own manifest to a small awk program. Nothing of the image
 * is written to the server's disk. What comes back is text an image author controls and is checked here field by field.
 */

export type LibraryKind = "npm" | "pypi";

export interface Library {
  kind: LibraryKind;
  name: string;
  version: string;
  /** The directory it is installed under: "/app" for /app/node_modules/x. */
  root: string;
  /** Part of npm, corepack or pip themselves, which come with the base image and not with the app. */
  tool: boolean;
}

export const LIBS_BEGIN = "TUGRA_LIBS v1";
export const LIBS_END = "TUGRA_LIBS_END";
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_LIBRARIES = 20_000;
/** An agent's output is cut at 64 KB, and a cut list must not pass for a whole one. About 5,000 packages fit. */
const MAX_PACKED = 60_000;

const CONTAINER_REF = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * One run per manifest (tar --to-command), the path in TAR_FILENAME. package.json: the text is cut at its quotes, so every second record is
 * a string and the rest counts brackets; only `name` and `version` of the outermost object are taken. Python: the headers of METADATA /
 * PKG-INFO up to the first empty line. The input is always read to its end, because tar takes a closed pipe for an error.
 */
const MANIFEST_AWK = [
  "BEGIN {",
  '  f = ENVIRON["TAR_FILENAME"]; sub(/^[.]?\\//, "", f)',
  '  py = f !~ /\\/package[.]json$/; RS = py ? "\\n" : "\\""',
  "}",
  "py {",
  '  if (done) next',
  '  sub(/\\r$/, "")',
  '  if ($0 == "") { done = 1; next }',
  '  if (nm == "" && substr($0, 1, 6) == "Name: ") nm = substr($0, 7)',
  '  if (v == "" && substr($0, 1, 9) == "Version: ") v = substr($0, 10)',
  "  next",
  "}",
  "instr {",
  "  s = s $0; t = $0; n = 0",
  '  while (substr(t, length(t), 1) == "\\\\") { n++; t = substr(t, 1, length(t) - 1) }',
  '  if (n % 2) { s = s "\\""; next }',
  "  instr = 0",
  '  if (k == "name" && nm == "") nm = s',
  '  if (k == "version" && v == "") v = s',
  '  got = k == "" ? s : ""; k = ""',
  "  next",
  "}",
  "{",
  '  t = $0; gsub(/[ \\t\\r\\n]/, "", t); instr = 1; s = ""',
  '  if (t == ":") { k = d == 1 ? got : ""; next }',
  '  k = ""',
  '  for (i = 1; i <= length(t); i++) { c = substr(t, i, 1); if (c == "{" || c == "[") d++; else if (c == "}" || c == "]") d-- }',
  "}",
  "END {",
  '  if (nm == "" || v == "") exit',
  "  if (py) {",
  '    match(f, /[^\\/]*\\/[^\\/]*$/); root = substr(f, 1, RSTART - 1)',
  '    tool = tolower(nm) ~ /^(pip|setuptools|wheel)$/',
  "  } else {",
  // only what a package manager put there: every step between two node_modules is one package (or a store directory), so a package's own test
  // fixtures are not taken for installed packages
  '    at = index(f, "node_modules/"); root = substr(f, 1, at - 1); rest = substr(f, at + 13)',
  "    if (rest !~ /^((([.][^\\/]+\\/[^\\/]+)|(@[^\\/]+\\/)?[^\\/]+)\\/node_modules\\/)*(@[^\\/]+\\/)?[^\\/]+\\/package[.]json$/) exit",
  "    tool = rest ~ /^(npm|corepack)\\//",
  "  }",
  '  sub(/\\/$/, "", root)',
  '  print (py ? "pypi" : "npm") "\\t" nm "\\t" v "\\t" substr("/" root, 1, 160) "\\t" (tool ? "T" : "A")',
  "}",
].join("\n");

/** Read-only script for one container; exits 0 with a complete frame or non-zero. Needs GNU tar on the server. */
export function buildLibraryListScript(container: string): string {
  if (!CONTAINER_REF.test(container)) throw new Error("not a container name");
  return [
    "set -u; umask 077",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C",
    `C='${container}'`,
    "tar --version 2>/dev/null | head -n 1 | grep -q 'GNU tar' || { echo \"GNU tar is needed to read the libraries\" >&2; exit 9; }",
    "T=$(mktemp -d) || exit 4",
    `trap 'rm -rf "$T"' EXIT`,
    `cat > "$T/one.awk" <<'TUGRA_AWK'`,
    MANIFEST_AWK,
    "TUGRA_AWK",
    'timeout 300 docker export "$C" 2> "$T/err" | nice -n 10 tar -xf - --wildcards --no-wildcards-match-slash --no-anchored --to-command="exec awk -f $T/one.awk" ' +
      `'node_modules/*/package.json' 'node_modules/@*/*/package.json' '*.dist-info/METADATA' '*.egg-info/PKG-INFO' > "$T/raw" 2> "$T/terr"; st=("\${PIPESTATUS[@]}")`,
    '[ "${st[0]}" = 0 ] || { echo "docker export failed" >&2; exit 7; }',
    // tar ends with 2 when one of the patterns matched nothing, which is the normal case; any other complaint is a list that may be short
    `if [ "\${st[1]}" != 0 ]; then ! grep -vE ': Not found in archive$|Exiting with failure status|Removing leading' "$T/terr" | grep -q . || { echo "could not read the filesystem" >&2; exit 8; }; fi`,
    'sort -u "$T/raw" | gzip -9 | base64 | tr -d "\\n" > "$T/list" || exit 6',
    `[ "$(wc -c < "$T/list")" -le ${MAX_PACKED} ] || { echo "too many libraries" >&2; exit 10; }`,
    `echo "${LIBS_BEGIN}"`,
    'echo "list $(cat "$T/list")"',
    `echo "${LIBS_END}"`,
  ].join("\n");
}

const NPM_NAME = /^(?:@[A-Za-z0-9~_.-]{1,100}\/)?[A-Za-z0-9~_.-]{1,214}$/;
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+!_-]{0,99}$/;
/** Where a distribution's own Python packages live: it fixes those itself, under its own version, and they are judged with the system packages. */
const DISTRO_PYTHON = /^\/usr\/lib\/python3(?:\.\d+)?\/(dist|site)-packages$/;

/** PyPI treats `Foo.Bar`, `foo_bar` and `foo-bar` as one project; its advisories use the last form. */
export const pypiName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");
export const isLibraryName = (kind: LibraryKind, name: string): boolean => (kind === "npm" ? NPM_NAME : PYPI_NAME).test(name);

/** The list a script run printed, one line per package and version; null when the frame is not whole. `osNames`: the image's system packages. */
export function parseLibraryList(output: string, osNames: ReadonlySet<string> = new Set()): Library[] | null {
  const from = output.indexOf(`${LIBS_BEGIN}\nlist `);
  const to = output.lastIndexOf(`\n${LIBS_END}`);
  if (from < 0 || to < from) return null;
  let text: string;
  try {
    text = gunzipSync(Buffer.from(output.slice(from + LIBS_BEGIN.length + 6, to).trim(), "base64"), { maxOutputLength: MAX_TEXT }).toString("utf8");
  } catch {
    return null;
  }
  const out = new Map<string, Library>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    const [kind, raw = "", version = "", root = "", mark] = parts;
    // One odd manifest must not hide the others, and must not be stored either.
    if (parts.length !== 5 || (kind !== "npm" && kind !== "pypi") || !isLibraryName(kind, raw) || !VERSION.test(version) || /[^\x20-\x7e]/.test(root)) continue;
    const name = kind === "pypi" ? pypiName(raw) : raw;
    const own = kind === "pypi" ? DISTRO_PYTHON.exec(root) : null;
    if (own && (own[1] === "dist" || osNames.has(`py3-${name}`) || osNames.has(`python3-${name}`))) continue;
    const key = `${kind} ${name} ${version}`;
    const seen = out.get(key);
    const tool = mark === "T";
    // the same package in the app and in npm is the app's
    if (!seen || (seen.tool && !tool)) out.set(key, { kind, name, version, root, tool });
    if (out.size > MAX_LIBRARIES) return null;
  }
  return [...out.values()];
}
