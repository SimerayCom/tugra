/**
 * A registry that no longer serves an image (401/403/404, a timeout, a network error) must not stop a deploy of an image that is already on
 * the server. Every pull a deploy makes goes through here: pull first (an image that CAN be pulled is refreshed exactly as before), and when the
 * pull fails for any reason, carry on with the copy on the server if the exact reference (or its pinned `repo:tag@sha256:...`) is there, saying
 * so in the deploy log. If it is not there the deploy stops with one worded error. POSIX sh, quoted references only; names, never credentials,
 * reach the log.
 */

import { isLocalExactRef } from "../importer/exact-image";
import { IMAGE_NOT_YOURS_FMT, registryPull } from "./private-images";

/** Printed when a failed pull was replaced by the copy already on the server. */
export const IMAGE_LOCAL_MARK = "TUGRA_IMAGE_LOCAL";
/** Printed when an image can neither be downloaded nor be found on the server (the deploy exits 1). */
export const IMAGE_UNAVAILABLE_MARK = "TUGRA_IMAGE_UNAVAILABLE";

const LOCAL_FMT = `${IMAGE_LOCAL_MARK}: the image "%s" could not be downloaded, so this deploy uses the copy already on this server.\\n`;
const UNAVAILABLE_FMT = `${IMAGE_UNAVAILABLE_MARK}: the image "%s" can no longer be downloaded and is not on this server, so it cannot be deployed. Load the image onto the server again, or choose an image that can be downloaded.\\n`;

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

export interface PullOrLocalOpts {
  /** `docker pull -q`. */
  quiet?: boolean;
  /** Nothing of the pull is printed (`>/dev/null 2>&1`), for a script whose own output is parsed. */
  silent?: boolean;
  /** The exit code when the image can neither be downloaded nor be found (default 1). */
  exitCode?: number;
  /** The worded lines go to stderr. */
  stderr?: boolean;
  /** Another project's private image (private-images.ts): the copy on the server counts only when this shell test says it is what the app has. */
  copyIsOwn?: string | null;
}

/**
 * `docker pull <ref>` that falls back to the local image (see the file header). Lines for a script that runs under `set -e`.
 * A Tugra-owned local tag (`localhost/tugra-exact/...`: the exact image id a takeover kept for an item) is not a registry ref: it is never pulled,
 * it must be on the server, or the worded error stops the script.
 */
export function pullOrLocalSteps(ref: string, opts: PullOrLocalOpts = {}): string[] {
  const q = shq(ref);
  const to = opts.stderr ? " >&2" : "";
  const fail = [`  printf '${UNAVAILABLE_FMT}' ${q}${to}`, `  exit ${opts.exitCode ?? 1}`];
  if (isLocalExactRef(ref)) return [`if ! docker image inspect ${q} >/dev/null 2>&1; then`, ...fail, "fi"];
  const out = opts.silent ? " >/dev/null 2>&1" : "";
  return [
    `if ${opts.copyIsOwn ? registryPull(q, out, opts.quiet) : `docker pull ${opts.quiet ? "-q " : ""}${q}${out}`}; then`,
    "  :",
    ...(opts.copyIsOwn ? [`elif ! ${opts.copyIsOwn}; then`, `  printf '${IMAGE_NOT_YOURS_FMT}' ${q}${to}`, `  exit ${opts.exitCode ?? 1}`] : []),
    `elif docker image inspect ${q} >/dev/null 2>&1; then`,
    `  printf '${LOCAL_FMT}' ${q}${to}`,
    "else",
    ...fail,
    "fi",
  ];
}

/** awk: `key(ref)` is the one spelling of an image reference Docker reads the same (`app`, `app:latest` and `docker.io/library/app` are one image). */
export const IMAGE_KEY_AWK = [
  "function key(r){",
  "sub(/^(docker\\.io|index\\.docker\\.io|registry-1\\.docker\\.io)\\//, \"\", r);",
  "if (r ~ /^library\\/[^\\/]*$/) sub(/^library\\//, \"\", r);",
  "if (r !~ /[:@][^\\/]*$/) r = r \":latest\";",
  "return r }",
].join(" ");

/**
 * The images of a stack that are PULLED (a service without a `build:` section), one per line, read from `docker compose config` (the normalized
 * YAML: 2-space service keys, 4-space service fields). A service that is built keeps its `image:` name only as the tag of what the build makes: that
 * name is no registry's to refuse, so it is never pulled here and never counts as "missing", nor when another service runs it (printed as `-`).
 * Anything the awk cannot read prints nothing, and the plain `--pull always` stays.
 */
const PULLED_IMAGES_AWK = [
  IMAGE_KEY_AWK,
  "function flush(){ if (img != \"\" && b) built[key(img)] = 1; if (img != \"\" && !b) list[++n] = img; img = \"\"; b = 0 }",
  "/^services:/ { s = 1; next }",
  "/^[^ #]/ { if (s) flush(); s = 0 }",
  "s && /^  [^ ]/ { flush() }",
  "s && /^    build:/ { b = 1 }",
  "s && /^    image:/ { img = $0; sub(/^    image:[ ]*/, \"\", img); gsub(/\"/, \"\", img) }",
  "END { if (s) flush(); for (i = 1; i <= n; i++) print ((key(list[i]) in built) ? \"-\" : list[i]) }",
].join(" ");

/**
 * Compose with `--pull always` (a forced deploy): before `up`, every pulled image of the stack is pulled on its own. An image the registry refuses
 * but that is on the server is kept (and `up` then no longer asks for a pull, which it could not get); one that is neither pullable nor on the
 * server is remembered, and if `up` then fails, {@link composeUpGuard} names it. `configCmd` prints the rendered stack (`docker compose ... config`,
 * the same files and variables `up` uses); when it cannot be read the plain `--pull always` stays, exactly as before. `$TUGRA_PULL` is the flag for `up`.
 * `upPulls`: that flag goes to an `up` that pulls by itself, which must then not ask a registry for a name the stack builds.
 */
export function composeRefreshSteps(configCmd: string, opts: { upPulls?: boolean } = {}): string[] {
  return [
    'TUGRA_PULL="--pull always"; TUGRA_MISSING=""',
    `TUGRA_IMGS=$(${configCmd} 2>/dev/null | awk '${PULLED_IMAGES_AWK}') || TUGRA_IMGS=""`,
    'for TUGRA_I in $TUGRA_IMGS; do',
    // a Tugra-owned local tag is no registry's: never pulled, it must be on the server (and `up` must not ask for a pull of it either)
    '  case "$TUGRA_I" in',
    `    -) ${opts.upPulls ? 'TUGRA_PULL=""; ' : ""}continue;;`,
    '    localhost/tugra-exact/*)',
    '      docker image inspect "$TUGRA_I" >/dev/null 2>&1 || TUGRA_MISSING="$TUGRA_MISSING $TUGRA_I"',
    '      TUGRA_PULL=""',
    "      continue;;",
    "  esac",
    '  if docker pull -q "$TUGRA_I" >/dev/null; then',
    "    :",
    '  elif docker image inspect "$TUGRA_I" >/dev/null 2>&1; then',
    `    printf '${LOCAL_FMT}' "$TUGRA_I"`,
    '    TUGRA_PULL=""',
    "  else",
    '    TUGRA_MISSING="$TUGRA_MISSING $TUGRA_I"',
    "  fi",
    "done",
  ];
}

/** `up` followed by the worded error for an image {@link composeRefreshSteps} could neither pull nor find; `up`'s own exit code is kept. */
export function composeUpGuard(upCmd: string): string {
  return [
    `${upCmd} || {`,
    "  TUGRA_RC=$?",
    '  for TUGRA_I in $TUGRA_MISSING; do',
    `    docker image inspect "$TUGRA_I" >/dev/null 2>&1 || printf '${UNAVAILABLE_FMT}' "$TUGRA_I"`,
    "  done",
    '  exit "$TUGRA_RC"',
    "}",
  ].join("\n");
}
