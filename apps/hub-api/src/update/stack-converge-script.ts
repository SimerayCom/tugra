import { SHA256_HEX } from "./update-manifest";
import { DIAG_TEXT, type ConvergeReason, type HelperTrace, type ServiceObs } from "./updater-converge-state";

/**
 * Shell for the hub's "converge the local stack" step, run on the LOCAL agent (the one container besides the updater
 * that has docker.sock, and the only one that survives the hub being recreated). Pure string builders + parsers, so
 * the decisions and the exact commands are unit-tested without docker.
 *
 * WHY THIS EXISTS: the updater sidecar runs the checkout's scripts/update.sh. An install that was last installed on a
 * release before the updater learned to refresh itself (and to apply a release's compose/scripts) keeps an old
 * updater image AND an old update.sh forever: those old scripts ignore the job's host-files digest and never recreate
 * the updater, so only an operator running scripts/install.sh by hand could ever bring it forward. After an update
 * the NEW hub notices the lag and, once per release and never mid-job, asks the local agent to run the script below.
 *
 * What the script does (each step only when needed):
 *   1. pulls the release's updater image (by the signed INDEX digest when the verified manifest carries one) and
 *      the bundled agent image (by the signed per-arch manifest digest — never the tag's index, whose attestation
 *      entries are what `docker compose pull` choked on, see scripts/lib/images.sh); both must carry the release's
 *      version label; the tag the compose file resolves is pointed at them;
 *   2. starts ONE labelled, detached helper from the NEW updater image (docker + compose + scripts/lib baked in) and waits
 *      until it reports `locked` and `verified`. The helper takes the host stack lock itself (a kernel flock, released when
 *      it dies), re-checks the install is consistent, applies the signed host files (`update.sh --apply-host-files`), then
 *      recreates ONLY the lagging services with `up -d --no-deps` - a container cannot recreate itself, and the agent
 *      running this very script is one of the targets - and finally prunes Tugra's old release images. Its output is a
 *      fixed vocabulary (scripts/lib/refreshhelper.sh): no raw docker/compose output ever reaches a log or the hub.
 */

/** The compose project the hub stack runs under (same default the hub backup uses). */
export const DEFAULT_COMPOSE_PROJECT = "tugra";
export const UPDATER_IMAGE_REPO = "ghcr.io/simeraycom/tugra-updater";
export const AGENT_IMAGE_REPO = "ghcr.io/simeraycom/tugra-agent";
export const VERSION_LABEL = "org.opencontainers.image.version";
/** Every restart helper carries these labels: the only way the hub or a script recognises (and removes) one as its own. */
export const HELPER_LABEL = "io.tugra.refresh";
export const HELPER_PROJECT_LABEL = "io.tugra.project";
export const HELPER_ATTEMPT_LABEL = "io.tugra.attempt";
/** The release a helper was started for and the exact services it recreates (so a helper found after a Redis loss is adopted as it was started). */
export const HELPER_TARGET_LABEL = "io.tugra.target";
export const HELPER_SERVICES_LABEL = "io.tugra.services";
/** The fixed name the updater's own helper had up to beta.89 (unlabelled, no host lock). */
export const LEGACY_HELPER_NAME = "tugra-updater-refresh";
/** The helper of attempt <id> is named `tugra-updater-refresh-<id>`: unique per attempt, so nothing ever has to be force-removed to start one. */
export const HELPER_NAME_PREFIX = "tugra-updater-refresh-";

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
const PROJECT_RE = /^[a-z0-9][a-z0-9_-]*$/;
const REPO_RE = /^[a-z0-9][a-z0-9._-]*(:[0-9]+)?(\/[a-z0-9._-]+)+$/;
const ATTEMPT_RE = /^[a-f0-9]{8,32}$/;
const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

function assertSafe(project: string, version?: string, repos: string[] = [], digests: Array<string | undefined> = []): void {
  if (!PROJECT_RE.test(project)) throw new Error("invalid compose project name");
  if (version !== undefined && (version.length > 64 || !VERSION_RE.test(version))) throw new Error("invalid release version");
  for (const r of repos) if (r.length > 200 || !REPO_RE.test(r)) throw new Error("invalid image repository");
  for (const d of digests) if (d !== undefined && !SHA256_HEX.test(d)) throw new Error("invalid digest");
}

/** `CID=…` of the updater container of the project, shared by the probe and the refresh script. */
function findUpdater(project: string): string[] {
  return [
    `P=${shq(project)}`,
    `CID="$(docker ps -aq --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=tugra-updater" | head -n1)"`,
  ];
}

/** Bash that classifies what a failing command printed into a FIXED vocabulary (DIAG_TEXT); raw text is never forwarded. */
const CLASSIFY_FN = [
  `classify() { case "$(printf '%s' "$1" | tr 'A-Z' 'a-z')" in`,
  `  *"no space left"*) echo disk_full ;;`,
  `  *denied*|*unauthorized*|*"authentication required"*) echo registry_denied ;;`,
  `  *"manifest unknown"*|*"no such image"*|*"not found"*) echo image_missing ;;`,
  `  *"port is already allocated"*) echo port_in_use ;;`,
  `  *"already in use"*|*conflict*) echo name_conflict ;;`,
  `  *timeout*|*"connection refused"*|*"no such host"*|*tls*|*"temporary failure"*) echo network ;;`,
  `  *) echo unknown ;; esac; }`,
];

/**
 * What version is each stack service running, what did the restart helpers leave behind, and is a helper of an OLDER updater (no
 * labels, no lock) still around? One `TUGRA_PROBE key=value` line per fact. Read-only: it removes nothing (a helper's trace is
 * recorded by the hub first, then reaped by buildReapScript). Helpers are found by their labels only. Everything a helper
 * printed is already a fixed vocabulary (scripts/lib/refreshhelper.sh), filtered here to its allowlisted characters again.
 */
export function buildProbeScript(project: string): string {
  assertSafe(project);
  const obs = (svc: string, flag: string, pfx: string) => [
    `C="$(docker ps -aq --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=${svc}" | head -n1)"`,
    `if [ -z "$C" ]; then echo "TUGRA_PROBE ${flag}=absent"; else`,
    `  echo "TUGRA_PROBE ${flag}=present"`,
    `  echo "TUGRA_PROBE ${pfx}version=$(docker inspect -f '{{index .Config.Labels "${VERSION_LABEL}"}}' "$C" 2>/dev/null | tr -d '\\r\\n')"`,
    `  echo "TUGRA_PROBE ${pfx}image=$(docker inspect -f '{{.Config.Image}}' "$C" 2>/dev/null | tr -d '\\r\\n')"`,
    `  echo "TUGRA_PROBE ${pfx}running=$(docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null | tr -d '\\r\\n')"`,
    `fi`,
  ];
  return [
    "set -u",
    `P=${shq(project)}`,
    // Restart helpers: owned = labelled with this project. One id:attempt:status:exit line each, the release and exact services it was
    // started for (its labels), and its own fixed-vocabulary log lines.
    `for H in $(docker ps -aq --filter "label=${HELPER_LABEL}=1" --filter "label=${HELPER_PROJECT_LABEL}=$P"); do`,
    `  echo "TUGRA_PROBE helper=$H:$(docker inspect -f '{{index .Config.Labels "${HELPER_ATTEMPT_LABEL}"}}' "$H" 2>/dev/null | tr -d '[:space:]'):$(docker inspect -f '{{.State.Status}}' "$H" 2>/dev/null | tr -d '[:space:]'):$(docker inspect -f '{{.State.ExitCode}}' "$H" 2>/dev/null | tr -d '[:space:]')"`,
    `  echo "TUGRA_PROBE helperlabels=$H:$(docker inspect -f '{{index .Config.Labels "${HELPER_TARGET_LABEL}"}}' "$H" 2>/dev/null | tr -cd 'A-Za-z0-9.+-'):$(docker inspect -f '{{index .Config.Labels "${HELPER_SERVICES_LABEL}"}}' "$H" 2>/dev/null | tr -cd 'a-z,-')"`,
    `  echo "TUGRA_PROBE helperlines=$H:$(docker logs --tail 20 "$H" 2>&1 | grep '^TUGRA_HELPER ' | sed 's/^TUGRA_HELPER //' | tr -cd 'A-Za-z0-9 =_.:\\n-' | tr '\\n' ';' | tail -c 300)"`,
    `done`,
    // A helper of an older updater (beta.89 and before): unlabelled, fixed name. It is not ours to read or remove, only to wait for.
    `L="$(docker ps -aq --filter "name=^/?${LEGACY_HELPER_NAME}$" | head -n1)"`,
    `if [ -n "$L" ] && [ -z "$(docker inspect -f '{{index .Config.Labels "${HELPER_LABEL}"}}' "$L" 2>/dev/null)" ]; then echo "TUGRA_PROBE legacyhelper=$(docker inspect -f '{{.State.Status}}' "$L" 2>/dev/null | tr -cd 'a-z')"; fi`,
    ...obs("tugra-updater", "updater", ""),
    ...obs("agent", "agent", "agent"),
  ].join("\n");
}

/**
 * Remove EXITED restart helpers by id, after the hub has recorded their trace. Only a container that carries the helper
 * label and this project's label is touched, and only when it is not running: nothing foreign is ever removed.
 */
export function buildReapScript(project: string, ids: string[]): string {
  assertSafe(project);
  for (const id of ids) if (!CONTAINER_ID_RE.test(id)) throw new Error("invalid container id");
  return [
    "set -u",
    `P=${shq(project)}`,
    `for H in ${ids.map(shq).join(" ")}; do`,
    `  [ "$(docker inspect -f '{{index .Config.Labels "${HELPER_LABEL}"}}' "$H" 2>/dev/null)" = "1" ] || continue`,
    `  [ "$(docker inspect -f '{{index .Config.Labels "${HELPER_PROJECT_LABEL}"}}' "$H" 2>/dev/null)" = "$P" ] || continue`,
    `  case "$(docker inspect -f '{{.State.Status}}' "$H" 2>/dev/null)" in exited|dead) docker rm "$H" >/dev/null 2>&1 && echo "TUGRA_REAP removed=$H" ;; esac`,
    `done`,
  ].join("\n");
}

export interface StackProbe {
  present: boolean;
  /** The release the updater container runs, from its image's version label (or a version-looking tag). */
  version: string | null;
  image: string | null;
  running: boolean;
  /** The bundled agent container as docker sees it (null when the probe did not say). */
  agent: ServiceObs | null;
  /** The restart helpers of this project (owned by label), newest first as docker lists them. */
  helpers: HelperTrace[];
  /** State of a helper of an OLDER updater (unlabelled `tugra-updater-refresh`), or null when there is none. */
  legacyHelper: string | null;
}

const SAFE_VALUE = /^[A-Za-z0-9._:/@+,-]*$/;
const PLAIN_VERSION = /^v?\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]+)?$/;

function plainVersion(v: string | undefined): string | null {
  const x = v && v !== "<no value>" ? v : null;
  return x && PLAIN_VERSION.test(x) ? x.replace(/^v/, "") : null;
}

/** Parse the probe output. Anything unexpected yields "unknown" (version null), never a guess. */
export function parseProbeOutput(out: string): StackProbe {
  const kv: Record<string, string> = {};
  const helperRows: Array<{ id: string; attempt: string; status: string; exit: number | null }> = [];
  const labels = new Map<string, { target: string | null; services: string[] }>();
  const lines = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^TUGRA_PROBE ([a-z]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === "helper") {
      const h = /^([a-f0-9]{12,64}):([A-Za-z0-9-]*):([a-z]*):(\d{0,3})$/.exec(m[2]);
      if (h) helperRows.push({ id: h[1], attempt: h[2], status: h[3], exit: h[4] === "" ? null : Number(h[4]) });
      continue;
    }
    if (m[1] === "helperlabels") {
      const x = /^([a-f0-9]{12,64}):([A-Za-z0-9.+-]*):([a-z,-]*)$/.exec(m[2]);
      if (x) labels.set(x[1], { target: x[2] || null, services: x[3].split(",").filter((v) => v === "tugra-updater" || v === "agent") });
      continue;
    }
    if (m[1] === "helperlines") {
      const x = /^([a-f0-9]{12,64}):([A-Za-z0-9 =_.:;-]*)$/.exec(m[2]);
      if (x) lines.set(x[1], x[2]);
      continue;
    }
    kv[m[1]] = SAFE_VALUE.test(m[2]) ? m[2] : "";
  }
  const helpers: HelperTrace[] = helperRows.map((h) => {
    const l = (lines.get(h.id) ?? "").split(";").map((v) => v.trim());
    const err = l.map((v) => /^error=(lock-busy|no-flock|stack-mismatch)\b/.exec(v)?.[1]).find(Boolean) ?? null;
    const up = l.map((v) => /^up=(\d+) diag=([a-z_]+)$/.exec(v)).find(Boolean) ?? null;
    const failedUp = up && up[1] !== "0";
    const code = err ?? (failedUp ? "up-failed" : null);
    const diag = up?.[2];
    const lab = labels.get(h.id);
    return { id: h.id, attempt: h.attempt || null, status: h.status, exitCode: h.exit, code, log: failedUp && diag ? (DIAG_TEXT[diag] ?? "an error the hub does not recognise") : "", target: lab?.target ?? null, services: lab?.services ?? [] };
  });
  const present = kv.updater === "present";
  const agent: ServiceObs | null = kv.agent ? { present: kv.agent === "present", running: kv.agentrunning === "true", version: plainVersion(kv.agentversion) } : null;
  const legacyHelper = kv.legacyhelper && /^[a-z]+$/.test(kv.legacyhelper) ? kv.legacyhelper : null;
  if (!present) return { present: false, version: null, image: null, running: false, agent, helpers, legacyHelper };
  const image = kv.image || null;
  let version: string | null = plainVersion(kv.version);
  if (!version && image) {
    const tag = image.includes("@") ? undefined : /:([^:/]+)$/.exec(image)?.[1];
    version = plainVersion(tag);
  }
  return { present: true, version, image, running: kv.running === "true", agent, helpers, legacyHelper };
}

export interface ConvergeInputs {
  /** The running hub release. */
  own: string;
  /** What the updater container runs (null = unknown or absent). */
  updaterVersion: string | null;
  updaterPresent: boolean;
  /** The local agent's reported version (null = unknown). */
  agentVersion: string | null;
}

/** Is `candidate` strictly older than `own`? Unparseable on either side = not behind (never act on a guess). */
export type IsBehind = (own: string, other: string | null) => boolean;

export interface ConvergeDecision {
  refreshUpdater: boolean;
  refreshAgent: boolean;
}

/** What needs to move onto the hub's release. Pure. */
export function decideConverge(i: ConvergeInputs, isBehind: IsBehind): ConvergeDecision {
  return {
    refreshUpdater: i.updaterPresent && isBehind(i.own, i.updaterVersion),
    refreshAgent: isBehind(i.own, i.agentVersion),
  };
}

export interface RefreshPlan {
  project: string;
  /** The hub's own release: what every pulled image must be labelled with. */
  version: string;
  /** This attempt's id (hex): names and labels its helper container. */
  attemptId: string;
  refreshUpdater: boolean;
  refreshAgent: boolean;
  /** Signed INDEX digest of the updater image (bare hex), when the verified manifest is for this release. */
  updaterDigest?: string;
  /** Signed per-platform manifest digest of the agent image for the local engine's arch (bare hex). */
  agentDigest?: string;
  /** Signed host-files digest: when present the checkout's compose/scripts are brought to the release too. */
  hostFilesDigest?: string;
  updaterRepo?: string;
  agentRepo?: string;
}

/** The compose services the detached helper recreates. */
export function plannedServices(p: Pick<RefreshPlan, "refreshUpdater" | "refreshAgent">): string[] {
  return [...(p.refreshUpdater ? ["tugra-updater"] : []), ...(p.refreshAgent ? ["agent"] : [])];
}

/**
 * The refresh script (bash, run by the local agent). It pulls and label-checks the release images, refuses while another owned
 * helper is still working, then starts ONE labelled detached helper from the release's updater image and waits for it to report
 * `locked` + `verified` (or to exit). The helper does everything that changes the host - host lock, consistency check, host files,
 * recreate, prune - under the lock it takes itself (scripts/lib/refreshhelper.sh), so nothing here is "handed over".
 * Exit codes: 0 helper running and verified, 3 the install cannot be handled (no updater container / no checkout path), 4 a pull,
 * label check or helper start failure (nothing was changed), 5 refused: another refresh/update holds the host (lock-busy,
 * refresh-running) or the install is inconsistent (stack-mismatch). Each outcome prints a `TUGRA_STEP` line with FIXED codes
 * (diag classes, exit codes) - never raw command output.
 */
export function buildRefreshScript(plan: RefreshPlan): string {
  const updaterRepo = plan.updaterRepo ?? UPDATER_IMAGE_REPO;
  const agentRepo = plan.agentRepo ?? AGENT_IMAGE_REPO;
  assertSafe(plan.project, plan.version, [updaterRepo, agentRepo], [plan.updaterDigest, plan.agentDigest, plan.hostFilesDigest]);
  if (!ATTEMPT_RE.test(plan.attemptId)) throw new Error("invalid attempt id");
  const services = plannedServices(plan);
  if (services.length === 0) throw new Error("nothing to refresh");
  // The agent is only ever pulled by its signed per-platform digest: the tag's index is exactly what failed to pull.
  if (plan.refreshAgent && !plan.agentDigest) throw new Error("the agent refresh needs a signed platform digest");
  const hname = `${HELPER_NAME_PREFIX}${plan.attemptId}`;

  const lines: string[] = [
    "set -u",
    `VERSION=${shq(plan.version)}`,
    `UPD_REPO=${shq(updaterRepo)}`,
    `AGENT_REPO=${shq(agentRepo)}`,
    `ATTEMPT=${shq(plan.attemptId)}`,
    `HNAME=${shq(hname)}`,
    ...findUpdater(plan.project),
    // A lagging updater needs its container (its /repo mount is the checkout). An AGENT-only refresh (an install
    // without an updater container) takes the checkout from the agent's own compose working-dir label instead
    // (<checkout>/deploy); the helper image is the release's updater image, pulled below either way.
    ...(plan.refreshUpdater ? [`[ -n "$CID" ] || { echo "TUGRA_STEP error=no-updater-container"; exit 3; }`] : []),
    `SRC=""`,
    `if [ -n "$CID" ]; then SRC="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/repo"}}{{.Source}}{{end}}{{end}}' "$CID" 2>/dev/null | tr -d '\\r\\n')"; fi`,
    `case "$SRC" in /*) ;; *)`,
    `  SRC=""`,
    `  ACID="$(docker ps -aq --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=agent" | head -n1)"`,
    `  if [ -n "$ACID" ]; then WD="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$ACID" 2>/dev/null | tr -d '\\r\\n')"; case "$WD" in /*/deploy) SRC="\${WD%/deploy}" ;; esac; fi`,
    `  ;; esac`,
    `case "$SRC" in /*) ;; *) echo "TUGRA_STEP error=no-checkout-path"; exit 3 ;; esac`,
    ...CLASSIFY_FN,
    // note <text>: a FIXED class of what a failing command printed - never the text itself.
    `note() { echo "TUGRA_STEP diag=$(classify "$1")"; }`,
    // pull_release <repo> <digest-or-empty>: by signed digest + label check + local tag, else a plain tag pull.
    `pull_release() {`,
    `  repo="$1"; d="$2"`,
    `  if [ -n "$d" ]; then`,
    `    pout="$(docker pull "$repo@sha256:$d" 2>&1)" || { note "$pout"; return 1; }`,
    `    have="$(docker image inspect -f '{{index .Config.Labels "${VERSION_LABEL}"}}' "$repo@sha256:$d" 2>/dev/null | tr -d '[:space:]')"`,
    `    [ "\${have#v}" = "\${VERSION#v}" ] || { echo "TUGRA_STEP error=version-mismatch"; return 1; }`, // a fixed code: the image's own label text never leaves the script
    `    id="$(docker image inspect -f '{{.Id}}' "$repo@sha256:$d" 2>/dev/null | tr -d '[:space:]')"`,
    `    [ -n "$id" ] && docker tag "$id" "$repo:$VERSION"`,
    `  else`,
    `    pout="$(docker pull "$repo:$VERSION" 2>&1)" || { note "$pout"; return 1; }`,
    `  fi`,
    `}`,
    // The updater image first: it is also the helper's image and carries the host-files bootstrap and the lock/check libraries.
    `pull_release "$UPD_REPO" ${shq(plan.updaterDigest ?? "")} || { echo "TUGRA_STEP error=pull-updater"; exit 4; }`,
  ];
  if (plan.refreshAgent) {
    lines.push(`pull_release "$AGENT_REPO" ${shq(plan.agentDigest ?? "")} || { echo "TUGRA_STEP error=pull-agent"; exit 4; }`);
  }
  lines.push(
    // Never touch a helper that is still working, whoever started it: only OUR labelled containers are looked at, and none is removed here
    // unless it has exited and is a day old (docker's own prune, label-filtered).
    `[ -z "$(docker ps -q --filter "label=${HELPER_LABEL}=1" --filter "label=${HELPER_PROJECT_LABEL}=$P" --filter status=running | head -n1)" ] || { echo "TUGRA_STEP error=refresh-running"; exit 5; }`,
    `docker container prune -f --filter "label=${HELPER_LABEL}=1" --filter "label=${HELPER_PROJECT_LABEL}=$P" --filter until=24h >/dev/null 2>&1 || true`,
    // The detached helper: labelled with its attempt, the release and the EXACT services (adoption after a Redis loss reads them),
    // from the release's own image. It takes the host stack lock itself and does all the changing; this script only waits for it to
    // say it holds the lock and the install is consistent. Its output is a fixed vocabulary.
    `if hrun="$(docker run -d --name "$HNAME" --label ${HELPER_LABEL}=1 --label "${HELPER_PROJECT_LABEL}=$P" --label "${HELPER_ATTEMPT_LABEL}=$ATTEMPT" --label "${HELPER_TARGET_LABEL}=$VERSION" --label "${HELPER_SERVICES_LABEL}=${services.join(",")}" -v /var/run/docker.sock:/var/run/docker.sock -v "$SRC:$SRC" -w "$SRC" -e TUGRA_REPO_DIR="$SRC" -e ENV_FILE="$SRC/.env" --entrypoint bash "$UPD_REPO:$VERSION" -c 'source /opt/tugra/scripts/lib/stacklock.sh; source /opt/tugra/scripts/lib/stackcheck.sh; source /opt/tugra/scripts/lib/refreshhelper.sh; refreshhelper_run "$@"' _ "$SRC" "$P" "$VERSION" "$SRC/backups/.tugra-stack.flock" ${shq(plan.hostFilesDigest ?? "")} ${services.join(" ")} 2>&1)"; then`,
    `  echo "TUGRA_STEP container=$(printf '%s' "$hrun" | tail -n1 | tr -cd 'a-f0-9' | head -c 64)"`,
    `else note "$hrun"; echo "TUGRA_STEP error=helper-start"; exit 4; fi`,
    // Wait (bounded) for the helper to hold the lock and verify the install, or to give up.
    `n=0; while [ "$n" -lt "\${TUGRA_REFRESH_WAIT:-45}" ]; do`,
    `  hl="$(docker logs "$HNAME" 2>&1 | grep '^TUGRA_HELPER ' | tr -cd 'A-Za-z0-9 =_.:\\n-')"`,
    `  case "$hl" in *"TUGRA_HELPER verified"*) echo "TUGRA_STEP scheduled=${services.join(",")}"; exit 0 ;; esac`,
    `  hs="$(docker inspect -f '{{.State.Status}}' "$HNAME" 2>/dev/null | tr -d '[:space:]')"`,
    `  case "$hs" in running|created|"") ;; *)`,
    `    case "$hl" in`,
    `      *"error=lock-busy"*) echo "TUGRA_STEP error=lock-busy"; exit 5 ;;`,
    `      *"error=stack-mismatch:"*) echo "TUGRA_STEP error=stack-mismatch:$(printf '%s' "$hl" | sed -n 's/.*error=stack-mismatch:\\([a-z]*\\).*/\\1/p' | head -n1)"; exit 5 ;;`,
    `      *"error=no-flock"*) echo "TUGRA_STEP error=lock-error"; exit 4 ;;`,
    `    esac; echo "TUGRA_STEP error=helper-start"; exit 4 ;;`,
    `  esac`,
    `  n=$((n+1)); sleep 1`,
    `done`,
    `echo "TUGRA_STEP error=helper-start"; exit 4`,
  );
  return lines.join("\n");
}

export interface RefreshResult {
  ok: boolean;
  scheduled: string[];
  /** Always null: the helper applies the host files under the lock after this script has reported (the hub reads it from the helper's log). */
  hostFiles: "applied" | "failed" | null;
  error: string | null;
  /** The failing command's class in words (fixed vocabulary); never raw output. */
  detail: string | null;
  hostFilesDetail: string | null;
  /** The helper container's id (64-hex) when it was started. */
  container: string | null;
}

/** The machine reason of a failed refresh script (its first `error=` step, else the exit code). */
export function reasonOfRefresh(res: Pick<RefreshResult, "error">): ConvergeReason {
  const e = res.error ?? "";
  if (e.startsWith("version-mismatch")) return "version_mismatch";
  if (e === "pull-updater" || e === "pull-agent") return "pull_failed";
  if (e === "no-updater-container") return "no_updater_container";
  if (e === "no-checkout-path") return "no_checkout_path";
  if (e === "helper-start") return "helper_start_failed";
  if (e.startsWith("stack-mismatch")) return "stack_mismatch";
  if (e === "lock-busy") return "lock_busy";
  if (e === "refresh-running") return "refresh_running";
  return "agent_error";
}

/** Parse the refresh script's output + exit code. Only fixed codes are read; any free text is ignored. */
export function parseRefreshOutput(exitCode: number, out: string): RefreshResult {
  let scheduled: string[] = [];
  let error: string | null = null;
  let container: string | null = null;
  let diag: string | null = null;
  for (const line of out.split("\n")) {
    const m = /^TUGRA_STEP ([a-z-]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    const value = SAFE_VALUE.test(m[2]) ? m[2] : "";
    if (m[1] === "scheduled") scheduled = value.split(",").filter((v) => v === "tugra-updater" || v === "agent");
    // the FIRST error is the specific one (a version mismatch is printed before the generic "pull-updater")
    else if (m[1] === "error") error = error ?? (value || "failed");
    else if (m[1] === "diag") diag = /^[a-z_]+$/.test(value) ? value : null;
    else if (m[1] === "container" && /^[a-f0-9]{12,64}$/.test(value)) container = value;
  }
  const ok = exitCode === 0 && scheduled.length > 0;
  return {
    ok,
    scheduled,
    hostFiles: null,
    error: ok ? null : (error ?? `exit ${exitCode}`),
    detail: ok || !diag ? null : (DIAG_TEXT[diag] ?? "an error the hub does not recognise"),
    hostFilesDetail: null,
    container,
  };
}
