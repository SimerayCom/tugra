import { gunzipSync } from "node:zlib";
import { composeMembersCmd } from "../common/compose-members";
import { NextDeployReportSchema, type NextDeployReport } from "./next-deploy";
import type { UncheckedReason } from "./dto";
import { SHA256_HEX } from "./update-manifest";

/** Shell the hub sends its LOCAL agent to prepare the "Review update" page. Both scripts only read; the second one downloads the release's hub image. */

export const HUB_IMAGE_REPO = "ghcr.io/simeraycom/tugra-hub";
export const NEXT_DEPLOY_MARKER = "TUGRA_NEXT_DEPLOY ";
/** A finished command's output is cut at 64 KB by the agent. */
export const NEXT_DEPLOY_MAX = 48_000;
const VERSION_LABEL = "org.opencontainers.image.version";
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/**
 * What the update helper itself will measure and do, by its own functions (scripts/lib of the checkout it runs): the room an update needs,
 * where its restore point goes and which one is the newest. One `TUGRA_FACT key=value` line each.
 */
export function buildUpdateFactsScript(project: string, current: string): string {
  if (!VERSION_RE.test(current)) throw new Error("invalid version");
  const inner = [
    "{ set -u", // read whole before it runs: the script comes on stdin, and a command inside (compose exec) reads stdin too
    "REPO_DIR=/repo; ENV_FILE=/repo/.env; COMPOSE_FILE=/repo/deploy/docker-compose.yml; DRY=0; TUGRA_SNAPSHOT_DRY=0",
    "log() { :; }",
    'compose() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }',
    ". /repo/scripts/lib/snapshot.sh && . /repo/scripts/lib/images.sh || exit 3",
    'fact() { printf "TUGRA_FACT %s=%s\\n" "$1" "$(printf %s "$2" | tr -d "\\r\\n")"; }',
    'if snapshot_disabled; then fact snapshot off; else fact snapshot on; fi',
    'DIR="$(_snap_cfg TUGRA_BACKUP_DIR /repo/backups)"; fact dir "$DIR"',
    'LAST="$(ls -1t "$DIR"/pre-update-*.dump 2>/dev/null | head -n1)"',
    'if [ -n "$LAST" ]; then fact last "$LAST"; fact lastbytes "$(stat -c %s "$LAST" 2>/dev/null)"; fact lastat "$(stat -c %Y "$LAST" 2>/dev/null)"; fi',
    'if [ "$(_snap_cfg TUGRA_DISK_CHECK 1)" = 0 ]; then fact disk off; exit 0; fi',
    'DISK_BACKUP_BYTES="$(snap_dump_estimate)"',
    'IMG="$(docker inspect -f "{{.Image}}" "$(hostname)" 2>/dev/null)"',
    'ROOT="$(docker_root_dir)"',
    `if _disk_check_once '${current}' "$REPO_DIR" "$IMG"; then`,
    `  HAVE="$(docker_root_free_bytes "$ROOT" "$IMG")" || exit 0`,
    `  fact need "$(($(disk_need_bytes '${current}') + DISK_BACKUP_BYTES))"; fact have "$HAVE"; fact path "$ROOT"; fact disk ok`,
    'else fact need "$DISK_NEED"; fact have "$DISK_HAVE"; fact path "$DISK_PATH"; fact disk short; fi',
    "} </dev/null",
  ].join("\n");
  return [
    "set -u",
    `CID="$(${composeMembersCmd(project, { service: "tugra-updater" })} | head -n1)"`,
    `[ -n "$CID" ] || { echo "TUGRA_FACT error=no-updater"; exit 0; }`,
    `echo "TUGRA_FACT checkout=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/repo"}}{{.Source}}{{end}}{{end}}' "$CID" 2>/dev/null | tr -d '\\r\\n')"`,
    `docker exec -i "$CID" bash -s <<'TUGRA_FACTS'`,
    inner,
    "TUGRA_FACTS",
  ].join("\n");
}

export interface UpdateFacts {
  /** The install's folder on the server; the paths below are inside it. */
  checkout: string | null;
  snapshotOn: boolean | null;
  snapshotDir: string | null;
  lastSnapshot: { path: string; bytes: number | null; at: string | null } | null;
  disk: { state: "ok" | "short" | "off"; needBytes: number | null; haveBytes: number | null; path: string | null } | null;
}

/**
 * The updater sees the install under /repo; people read the path on the server. Where the install is not known the path is given from its
 * folder: every command shown with it starts by going there, and "/repo" exists nowhere on the server.
 */
export function hostPath(p: string | null | undefined, checkout: string | null | undefined): string | null {
  if (!p) return null;
  if (p !== "/repo" && !p.startsWith("/repo/")) return p;
  return checkout ? `${checkout.replace(/\/+$/, "")}${p.slice("/repo".length)}` : p.slice("/repo/".length) || ".";
}

export function parseUpdateFacts(output: string): UpdateFacts {
  const kv: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const m = /^TUGRA_FACT ([a-z]+)=(.*)$/.exec(line.trim());
    if (m) kv[m[1]] = m[2];
  }
  const num = (v: string | undefined) => (v && /^\d{1,17}$/.test(v) ? Number(v) : null);
  const checkout = kv.checkout?.startsWith("/") ? kv.checkout : null;
  const at = num(kv.lastat);
  return {
    checkout,
    snapshotOn: kv.snapshot === "on" ? true : kv.snapshot === "off" ? false : null,
    snapshotDir: hostPath(kv.dir, checkout),
    lastSnapshot: kv.last ? { path: hostPath(kv.last, checkout)!, bytes: num(kv.lastbytes), at: at ? new Date(at * 1000).toISOString() : null } : null,
    disk: kv.disk === "ok" || kv.disk === "short" || kv.disk === "off" ? { state: kv.disk, needBytes: num(kv.need), haveBytes: num(kv.have), path: hostPath(kv.path, checkout) } : null,
  };
}

/**
 * Asks the RELEASE which apps it would refuse: its hub image, pulled by the digest the publisher signed and with the release's own version
 * label, runs next-deploy-main.js once against the database of the running hub. It gets the network of the running hub and the three
 * settings it needs to read (never on a command line), no other mount and no capability. Exit codes are the reasons in CHECK_EXIT.
 */
export function buildReleaseCheckScript(p: { project: string; version: string; digest: string; id: string; repo?: string }): string {
  if (!VERSION_RE.test(p.version) || !SHA256_HEX.test(p.digest) || !/^[a-f0-9]{8,32}$/.test(p.id)) throw new Error("invalid release");
  const repo = p.repo ?? HUB_IMAGE_REPO;
  if (!/^[a-z0-9][a-z0-9._:/-]{0,199}$/.test(repo)) throw new Error("invalid image repository");
  return [
    "set -u",
    `IMG='${repo}@sha256:${p.digest}'`,
    `CID="$(${composeMembersCmd(p.project, { service: "hub-api" })} | head -n1)"`,
    `[ -n "$CID" ] || exit 21`,
    `docker image inspect "$IMG" >/dev/null 2>&1 || docker pull -q "$IMG" >/dev/null 2>&1 || exit 22`,
    `HAVE="$(docker image inspect -f '{{index .Config.Labels "${VERSION_LABEL}"}}' "$IMG" 2>/dev/null | tr -d '[:space:]')"`,
    `[ "\${HAVE#v}" = '${p.version.replace(/^v/, "")}' ] || exit 23`,
    "umask 077",
    `E="$(mktemp)" || exit 24`,
    `N='tugra-release-check-${p.id}'`,
    `trap 'rm -f "$E"; docker rm -f "$N" >/dev/null 2>&1' EXIT`,
    `docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CID" 2>/dev/null | grep -E '^(DATABASE_URL|SECRETS_ENCRYPTION_KEY|SECRETS_ENCRYPTION_KEY_PREVIOUS)=' > "$E"`,
    `grep -q '^DATABASE_URL=' "$E" || exit 24`,
    `OUT="$(docker run --rm --name "$N" --label io.tugra.release-check=1 --network "container:$CID" --env-file "$E" --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 512m --pids-limit 128 --entrypoint sh "$IMG" -c '[ -f dist/update/next-deploy-main.js ] || exit 25; exec timeout 180 node dist/update/next-deploy-main.js' 2>/dev/null)"; RC=$?`,
    `[ "$RC" -ne 25 ] || exit 25`,
    `[ "$RC" -ne 124 ] || exit 26`,
    `[ "$RC" -eq 0 ] || exit 27`,
    `printf '%s\\n' "$OUT" | grep '^${NEXT_DEPLOY_MARKER}' | tail -n1`,
  ].join("\n");
}

export const CHECK_EXIT: Record<number, UncheckedReason> = { 21: "no_hub_container", 22: "pull_failed", 23: "wrong_image", 24: "run_failed", 25: "no_check_in_release", 26: "too_slow", 27: "run_failed" };

export function parseReleaseCheck(output: string): NextDeployReport | null {
  const line = output.split("\n").find((l) => l.startsWith(NEXT_DEPLOY_MARKER));
  if (!line) return null;
  try {
    const json = gunzipSync(Buffer.from(line.slice(NEXT_DEPLOY_MARKER.length).trim(), "base64"), { maxOutputLength: 4 * 1024 * 1024 }).toString("utf8");
    return NextDeployReportSchema.parse(JSON.parse(json));
  } catch {
    return null;
  }
}
