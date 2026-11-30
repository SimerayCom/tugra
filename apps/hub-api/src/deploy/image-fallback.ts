/**
 * A registry that no longer serves an image (401/403/404, a timeout, a network error) must not stop a deploy of an image that is already on
 * the server. Every pull a deploy makes goes through here: pull first (an image that CAN be pulled is refreshed exactly as before), and when the
 * pull fails for any reason, carry on with the copy on the server if the exact reference (or its pinned `repo:tag@sha256:...`) is there, saying
 * so in the deploy log. If it is not there the deploy stops with one worded error. POSIX sh, quoted references only; names, never credentials,
 * reach the log.
 */

/** Printed when a failed pull was replaced by the copy already on the server. */
export const IMAGE_LOCAL_MARK = "TUGRA_IMAGE_LOCAL";
/** Printed when an image can neither be downloaded nor be found on the server (the deploy exits 1). */
export const IMAGE_UNAVAILABLE_MARK = "TUGRA_IMAGE_UNAVAILABLE";

const LOCAL_FMT = `${IMAGE_LOCAL_MARK}: the image "%s" could not be downloaded, so this deploy uses the copy already on this server.\\n`;
const UNAVAILABLE_FMT = `${IMAGE_UNAVAILABLE_MARK}: the image "%s" can no longer be downloaded and is not on this server, so it cannot be deployed. Load the image onto the server again, or choose an image that can be downloaded.\\n`;

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** `docker pull <ref>` that falls back to the local image (see the file header). Lines for a script that runs under `set -e`. */
export function pullOrLocalSteps(ref: string, opts: { quiet?: boolean } = {}): string[] {
  const q = shq(ref);
  return [
    `if docker pull ${opts.quiet ? "-q " : ""}${q}; then`,
    "  :",
    `elif docker image inspect ${q} >/dev/null 2>&1; then`,
    `  printf '${LOCAL_FMT}' ${q}`,
    "else",
    `  printf '${UNAVAILABLE_FMT}' ${q}`,
    "  exit 1",
    "fi",
  ];
}

/**
 * Compose with `--pull always` (a forced deploy): before `up`, every image of the stack is pulled on its own. An image the registry refuses but
 * that is on the server is kept (and `up` then no longer asks for a pull, which it could not get); one that is neither pullable nor on the server
 * is remembered, and if `up` then fails, {@link composeUpGuard} names it. `configImagesCmd` prints the stack's images one per line (the same
 * files and variables `up` uses); when it cannot be read the plain `--pull always` stays, exactly as before. `$TUGRA_PULL` is the flag for `up`.
 */
export function composeRefreshSteps(configImagesCmd: string): string[] {
  return [
    'TUGRA_PULL="--pull always"; TUGRA_MISSING=""',
    `TUGRA_IMGS=$(${configImagesCmd} 2>/dev/null) || TUGRA_IMGS=""`,
    'for TUGRA_I in $TUGRA_IMGS; do',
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
