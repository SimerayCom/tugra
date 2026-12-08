import { SHA256_HEX } from "./update-manifest";
import { DIAG_TEXT, redactDiagnostic, type ConvergeReason, type HelperTrace, type ServiceObs } from "./updater-converge-state";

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
 *   2. in the NEW updater image (which bakes the scripts of its release) runs the one-shot
 *      `update.sh --apply-host-files <version> <digest>` against the checkout: signature + hash verified, backed up,
 *      validated, atomically replaced — the same code path as an in-app update;
 *   3. starts a detached one-shot helper (the new updater image has docker + compose) that, a few seconds later,
 *      recreates ONLY the lagging services with `up -d --no-deps` — a container cannot recreate itself, and the agent
 *      running this very script is one of the targets. Once they are up the helper runs
 *      `update.sh --prune-images <version>`, which removes Tugra's own old release images (the running release and
 *      the newest older one stay; the old update.sh of such an install never pruned anything).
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

/** Bash that classifies what a failing command printed into a FIXED vocabulary (DIAG_TEXT); the raw text is never forwarded unless nothing matched. */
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

const SAFE_EXCERPT_TR = `tr '\\r\\n' '  ' | tr -cd 'A-Za-z0-9 ._:/@+,=()-' | tail -c 200`;

/**
 * What version is each stack service running, and what did the restart helpers leave behind? One `TUGRA_PROBE key=value`
 * line per fact. Read-only: it removes nothing (a helper's trace is recorded by the hub first, then reaped by
 * buildReapScript). Helpers are found by their labels only.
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
    ...CLASSIFY_FN,
    // Restart helpers: owned = labelled with this project. One id:attempt:status:exit line each, a fixed code the helper printed,
    // and a class of whatever it logged (an excerpt only when nothing in the fixed vocabulary matched).
    `for H in $(docker ps -aq --filter "label=${HELPER_LABEL}=1" --filter "label=${HELPER_PROJECT_LABEL}=$P"); do`,
    `  echo "TUGRA_PROBE helper=$H:$(docker inspect -f '{{index .Config.Labels "${HELPER_ATTEMPT_LABEL}"}}' "$H" 2>/dev/null | tr -d '[:space:]'):$(docker inspect -f '{{.State.Status}}' "$H" 2>/dev/null | tr -d '[:space:]'):$(docker inspect -f '{{.State.ExitCode}}' "$H" 2>/dev/null | tr -d '[:space:]')"`,
    `  HL="$(docker logs --tail 12 "$H" 2>&1)"`,
    `  HC="$(printf '%s\\n' "$HL" | grep '^TUGRA_HELPER ' | tail -n1 | tr -cd 'A-Za-z0-9 =_.-')"`,
    `  [ -z "$HC" ] || echo "TUGRA_PROBE helpercode=$H:$HC"`,
    `  K="$(classify "$HL")"`,
    `  echo "TUGRA_PROBE helperdiag=$H:$K"`,
    `  if [ "$K" = unknown ]; then echo "TUGRA_PROBE helperlog=$H:$(printf '%s' "$HL" | tail -n 2 | ${SAFE_EXCERPT_TR})"; fi`,
    `done`,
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
}

const SAFE_VALUE = /^[A-Za-z0-9._:/@+,-]*$/;
/** Free text a container printed, already reduced to these characters by the scripts; anything else is dropped here too, then redacted. */
const SAFE_TEXT = /^[A-Za-z0-9 ._:/@+,=()-]*$/;
const cleanText = (v: string): string => (SAFE_TEXT.test(v) ? redactDiagnostic(v) : "");
const PLAIN_VERSION = /^v?\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]+)?$/;

function plainVersion(v: string | undefined): string | null {
  const x = v && v !== "<no value>" ? v : null;
  return x && PLAIN_VERSION.test(x) ? x.replace(/^v/, "") : null;
}

/** Parse the probe output. Anything unexpected yields "unknown" (version null), never a guess. */
export function parseProbeOutput(out: string): StackProbe {
  const kv: Record<string, string> = {};
  const helperRows: Array<{ id: string; attempt: string; status: string; exit: number | null }> = [];
  const code = new Map<string, string>();
  const diag = new Map<string, string>();
  const log = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^TUGRA_PROBE ([a-z]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === "helper") {
      const h = /^([a-f0-9]{12,64}):([A-Za-z0-9-]*):([a-z]*):(\d{0,3})$/.exec(m[2]);
      if (h) helperRows.push({ id: h[1], attempt: h[2], status: h[3], exit: h[4] === "" ? null : Number(h[4]) });
      continue;
    }
    if (m[1] === "helpercode" || m[1] === "helperdiag" || m[1] === "helperlog") {
      const x = /^([a-f0-9]{12,64}):(.*)$/.exec(m[2]);
      if (x) (m[1] === "helpercode" ? code : m[1] === "helperdiag" ? diag : log).set(x[1], x[2]);
      continue;
    }
    kv[m[1]] = SAFE_VALUE.test(m[2]) ? m[2] : "";
  }
  const helpers: HelperTrace[] = helperRows.map((h) => {
    const c = /error=(no-lock|stack-mismatch)\b/.exec(code.get(h.id) ?? "")?.[1] ?? (/up=[1-9]/.test(code.get(h.id) ?? "") ? "up-failed" : null);
    const d = diag.get(h.id);
    const text = d && DIAG_TEXT[d] ? DIAG_TEXT[d] : cleanText(log.get(h.id) ?? "");
    return { id: h.id, attempt: h.attempt || null, status: h.status, exitCode: h.exit, code: c, log: text };
  });
  const present = kv.updater === "present";
  const agent: ServiceObs | null = kv.agent ? { present: kv.agent === "present", running: kv.agentrunning === "true", version: plainVersion(kv.agentversion) } : null;
  if (!present) return { present: false, version: null, image: null, running: false, agent, helpers };
  const image = kv.image || null;
  let version: string | null = plainVersion(kv.version);
  if (!version && image) {
    const tag = image.includes("@") ? undefined : /:([^:/]+)$/.exec(image)?.[1];
    version = plainVersion(tag);
  }
  return { present: true, version, image, running: kv.running === "true", agent, helpers };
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

/** Runs a snippet of the release image's own library (docker socket + the checkout at its host path) and passes the arguments through. */
const IN_IMAGE = [
  `inimg() { local code="$1"; shift; docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$SRC:$SRC" -w "$SRC" --entrypoint bash "$UPD_REPO:$VERSION" -c "$code" _ "$@"; }`,
];

/**
 * The refresh script (bash, run by the local agent). Order: find the checkout, pull + label-check the release images, refuse
 * while another refresh helper of this project is still working, take the HOST stack lock (shared with update.sh), verify the
 * install is consistent (live hub, compose project, service images and .env all the same release - otherwise change nothing),
 * apply the signed host files, start the labelled detached helper and hand the lock to it. Exit codes: 0 helper scheduled,
 * 3 the install cannot be handled (no updater container / no checkout path), 4 a pull, label check or lock failure (nothing
 * was changed), 5 refused: another refresh/update holds the host (lock-busy, refresh-running) or the install is inconsistent
 * (stack-mismatch). Each outcome prints a `TUGRA_STEP` line with FIXED codes (diag classes, exit codes); free text only
 * when nothing matched, and it is redacted by the hub before it is kept.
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
    // note <key> <text>: a fixed class of what a failing command printed; the excerpt only when nothing matched.
    `note() { local c; c="$(classify "$2")"; echo "TUGRA_STEP \${1%detail}diag=$c"; if [ "$c" = unknown ]; then echo "TUGRA_STEP $1=$(printf '%s' "$2" | tail -n 2 | ${SAFE_EXCERPT_TR})"; fi; }`,
    // pull_release <repo> <digest-or-empty>: by signed digest + label check + local tag, else a plain tag pull.
    `pull_release() {`,
    `  repo="$1"; d="$2"`,
    `  if [ -n "$d" ]; then`,
    `    pout="$(docker pull "$repo@sha256:$d" 2>&1)" || { note detail "$pout"; return 1; }`,
    `    have="$(docker image inspect -f '{{index .Config.Labels "${VERSION_LABEL}"}}' "$repo@sha256:$d" 2>/dev/null | tr -d '[:space:]')"`,
    `    [ "\${have#v}" = "\${VERSION#v}" ] || { echo "TUGRA_STEP error=version-mismatch:$repo:\${have:-none}"; return 1; }`,
    `    id="$(docker image inspect -f '{{.Id}}' "$repo@sha256:$d" 2>/dev/null | tr -d '[:space:]')"`,
    `    [ -n "$id" ] && docker tag "$id" "$repo:$VERSION"`,
    `  else`,
    `    pout="$(docker pull "$repo:$VERSION" 2>&1)" || { note detail "$pout"; return 1; }`,
    `  fi`,
    `}`,
    // The updater image first: it is also the helper's image and carries the host-files bootstrap and the lock/check libraries.
    `pull_release "$UPD_REPO" ${shq(plan.updaterDigest ?? "")} || { echo "TUGRA_STEP error=pull-updater"; exit 4; }`,
  ];
  if (plan.refreshAgent) {
    lines.push(`pull_release "$AGENT_REPO" ${shq(plan.agentDigest ?? "")} || { echo "TUGRA_STEP error=pull-agent"; exit 4; }`);
  }
  lines.push(
    ...IN_IMAGE,
    // Never touch a helper that is still working, whoever started it: only OUR labelled containers are looked at, and none is removed here
    // unless it has exited and is a day old (docker's own prune, label-filtered).
    `[ -z "$(docker ps -q --filter "label=${HELPER_LABEL}=1" --filter "label=${HELPER_PROJECT_LABEL}=$P" --filter status=running | head -n1)" ] || { echo "TUGRA_STEP error=refresh-running"; exit 5; }`,
    `docker container prune -f --filter "label=${HELPER_LABEL}=1" --filter "label=${HELPER_PROJECT_LABEL}=$P" --filter until=24h >/dev/null 2>&1 || true`,
    // The HOST stack lock (shared with update.sh and the helper): this script holds it until it hands it to the helper.
    `LOCKDIR="$SRC/backups/.tugra-stack.lock"`,
    `SELF="$(hostname | tr -d '[:space:]')"`,
    `HANDED=0`,
    `release_lock() { [ "$HANDED" = 1 ] || inimg 'source /opt/tugra/scripts/lib/stacklock.sh; stacklock_release "$1" "$2"' "$LOCKDIR" "$SELF" >/dev/null 2>&1 || true; }`,
    `inimg 'source /opt/tugra/scripts/lib/stacklock.sh && stacklock_acquire "$1" "$2" refresh 0' "$LOCKDIR" "$SELF" >/dev/null 2>&1`,
    `LK=$?`,
    `if [ "$LK" -eq 1 ]; then echo "TUGRA_STEP error=lock-busy"; exit 5; elif [ "$LK" -ne 0 ]; then echo "TUGRA_STEP error=lock-error"; exit 4; fi`,
    `trap release_lock EXIT`,
    // Consistency under the lock, before anything is changed: the live hub, the compose project, the service images and .env are one release.
    `PRE="$(inimg 'source /opt/tugra/scripts/lib/stackcheck.sh && stackcheck_verify "$1" "$2" "$3"' "$SRC" "$P" "$VERSION" 2>&1)" || { printf '%s\\n' "$PRE" | grep -m1 '^TUGRA_STEP error=stack-mismatch:[a-z]*$' || echo "TUGRA_STEP error=stack-mismatch:unknown"; exit 5; }`,
  );
  if (plan.hostFilesDigest) {
    // Foreground: its result is reported. A failure does not stop the refresh (the image refresh still helps).
    lines.push(
      `if hfout="$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$SRC:$SRC" -w "$SRC" -e TUGRA_REPO_DIR="$SRC" -e ENV_FILE="$SRC/.env" --entrypoint bash "$UPD_REPO:$VERSION" /opt/tugra/scripts/update.sh --apply-host-files "$VERSION" ${shq(plan.hostFilesDigest)} 2>&1)"; then echo "TUGRA_STEP hostfiles=applied"; else echo "TUGRA_STEP hostfiles=failed"; note hfdetail "$hfout"; fi`,
    );
  }
  lines.push(
    // Detached + delayed: this very script runs inside the agent, which is one of the services being recreated. The helper
    // takes over the host lock (handed over below), re-checks the install, recreates, then drops Tugra's old release images
    // (update.sh --prune-images; never the serving release or the rollback target) and releases the lock. No --rm: if the
    // recreate fails, its log is the only record of why; the hub reads it, records it, then reaps the container.
    `if hrun="$(docker run -d --name "$HNAME" --label ${HELPER_LABEL}=1 --label "${HELPER_PROJECT_LABEL}=$P" --label "${HELPER_ATTEMPT_LABEL}=$ATTEMPT" -v /var/run/docker.sock:/var/run/docker.sock -v "$SRC:$SRC" -w "$SRC" -e TUGRA_REPO_DIR="$SRC" -e ENV_FILE="$SRC/.env" --entrypoint bash "$UPD_REPO:$VERSION" -c 'source /opt/tugra/scripts/lib/stacklock.sh; source /opt/tugra/scripts/lib/stackcheck.sh; source /opt/tugra/scripts/lib/refreshhelper.sh; refreshhelper_run "$@"' _ "$SRC" "$P" "$VERSION" "$LOCKDIR" "$HNAME" ${services.join(" ")} 2>&1)"; then`,
    `  if inimg 'source /opt/tugra/scripts/lib/stacklock.sh && stacklock_handoff "$1" "$2" "$3"' "$LOCKDIR" "$SELF" "$HNAME" >/dev/null 2>&1; then HANDED=1; else echo "TUGRA_STEP error=lock-error"; docker rm -f "$HNAME" >/dev/null 2>&1 || true; exit 4; fi`,
    `  echo "TUGRA_STEP container=$(printf '%s' "$hrun" | tail -n1 | tr -cd 'a-f0-9' | head -c 64)"`,
    `  echo "TUGRA_STEP scheduled=${services.join(",")}"`,
    `else note detail "$hrun"; echo "TUGRA_STEP error=helper-start"; exit 4; fi`,
  );
  return lines.join("\n");
}

export interface RefreshResult {
  ok: boolean;
  scheduled: string[];
  hostFiles: "applied" | "failed" | null;
  error: string | null;
  /** The failing command's class in words (fixed vocabulary), else a redacted excerpt; never raw output. */
  detail: string | null;
  /** Why the host files were not applied (only when `hostFiles` is "failed"). */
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

/** Parse the refresh script's output + exit code. */
export function parseRefreshOutput(exitCode: number, out: string): RefreshResult {
  let scheduled: string[] = [];
  let hostFiles: RefreshResult["hostFiles"] = null;
  let error: string | null = null;
  let detail: string | null = null;
  let hostFilesDetail: string | null = null;
  let container: string | null = null;
  const diag: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = /^TUGRA_STEP ([a-z-]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    const value = SAFE_VALUE.test(m[2]) ? m[2] : "";
    if (m[1] === "scheduled") scheduled = value.split(",").filter(Boolean);
    else if (m[1] === "hostfiles") hostFiles = value === "applied" ? "applied" : "failed";
    // the FIRST error is the specific one (a version mismatch is printed before the generic "pull-updater")
    else if (m[1] === "error") error = error ?? (value || "failed");
    else if (m[1] === "detail") detail = cleanText(m[2]) || null;
    else if (m[1] === "hfdetail") hostFilesDetail = cleanText(m[2]) || null;
    else if (m[1] === "diag" || m[1] === "hfdiag") diag[m[1]] = value;
    else if (m[1] === "container" && /^[a-f0-9]{12,64}$/.test(value)) container = value;
  }
  const ok = exitCode === 0 && scheduled.length > 0;
  return {
    ok,
    scheduled,
    hostFiles,
    error: ok ? null : (error ?? `exit ${exitCode}`),
    detail: ok ? null : (DIAG_TEXT[diag.diag] ?? detail),
    hostFilesDetail: DIAG_TEXT[diag.hfdiag] ?? hostFilesDetail,
    container,
  };
}
