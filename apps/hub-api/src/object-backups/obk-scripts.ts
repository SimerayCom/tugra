import { composeMembersCmd } from "../common/compose-members";
import { mcHostEnvFor, shq } from "../backups/destination";
import { BUCKET_RE } from "../object-migrations/dto";
import { OBK_HELPER_SCRIPT } from "./obk-helper-script";
import type { MinioTarget } from "./minio-source";

/**
 * Hub-built bash for the object-storage backup. Pure string builders: the SOURCE server's agent runs them (capability `backup`)
 * and the runner parses the marker lines they print. Same hardening as the object migration:
 *
 *  - every interpolated value is charset-validated AND goes through shq();
 *  - credentials exist ONLY in `export` lines of the host script (sent over the agent channel like every other backup script)
 *    and in the helper container's environment (`-e NAME`, never on an argv, no env-file, no file on the host disk). The gpg
 *    passphrase is the destination's own backup key; inside the helper it is written once to a memory-only tmpfs file;
 *  - the helper is a container of the agent's OWN image ($TUGRA_AGENT_IMAGE: mc, gpg, jq, coreutils), every capability dropped,
 *    read-only root, a small noexec tmpfs, pids/memory/cpu limits, no docker socket, no host mount, no host network;
 *  - the helper joins the MinIO container's own docker network (discovered at start by label/name) so the MinIO needs no published
 *    port; a host-network MinIO is reached through host.docker.internal instead. The destination is reached through the normal
 *    egress of that network;
 *  - mc output never travels raw: the foreground probe base64-wraps it, the detached helper prints only fixed marker lines.
 */

export const OBK_ID_RE = /^[a-z0-9]{20,32}$/;
const SVC_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PREFIX_RE = /^(?:[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*\/){0,8}$/;

export interface ObkSource {
  target: MinioTarget;
  port: number;
  accessKey: string;
  secretKey: string;
}
export interface ObkDest {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  prefix: string;
  /** The destination's gpg passphrase (symmetric AES256), the SAME key the database backups use. */
  passphrase: string;
  limitMiBps: number;
}

/** Lifecycle of the backup bucket (Hetzner supports NoncurrentDays only, not NewerNoncurrentVersions). Object Lock is never enabled. */
export const OBK_LIFECYCLE = {
  Rules: [
    { ID: "tugra-noncurrent-30d", Status: "Enabled", Filter: { Prefix: "" }, NoncurrentVersionExpiration: { NoncurrentDays: 30 } },
    { ID: "tugra-abort-multipart-7d", Status: "Enabled", Filter: { Prefix: "" }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } },
    { ID: "tugra-expired-delete-markers", Status: "Enabled", Filter: { Prefix: "" }, Expiration: { ExpiredObjectDeleteMarker: true } },
  ],
};
export const OBK_LIFECYCLE_JSON = JSON.stringify(OBK_LIFECYCLE);

/** Flags every helper container gets (foreground probe and detached run). Exported for the hardening assertions. */
export const OBK_BASE_FLAGS =
  "--pull never --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --pids-limit 256 --add-host host.docker.internal:host-gateway -e HOME=/tmp -e MC_HOST_src -e MC_HOST_dst";
export const OBK_FG_FLAGS = `${OBK_BASE_FLAGS} --memory 512m`;
/** The detached run: a big enough memory ceiling for mc's multipart buffer, one CPU, a disk work volume for the key lists
 *  (bigger than any tmpfs we could afford) and the passphrase by name. */
export const OBK_RUN_FLAGS = `${OBK_BASE_FLAGS} -e GNUPGHOME=/tmp/gnupg -e OBK_PASS --memory 1536m --cpus 1`;

const OUT_FN = `out() { printf 'TUGRA_OBK_OUT %s %s\\n' "$1" "$(head -c 65536 | base64 | tr -d '\\n')"; }`;

export const obkContainerName = (runId: string): string => `tugra-objbk-${assertId(runId)}`;
export const obkVolumeName = (runId: string): string => `tugra-objbk-w-${assertId(runId)}`;

function assertId(id: string): string {
  if (!OBK_ID_RE.test(id)) throw new Error("invalid run id");
  return id;
}
function assertBucket(b: string): string {
  if (!BUCKET_RE.test(b)) throw new Error("invalid bucket name");
  return b;
}
function assertPort(p: number): number {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("invalid port");
  return p;
}

/** `export MC_HOST_<alias>=...` with the credentials URL-encoded into the userinfo and the whole value shq()-quoted. */
function exportHost(alias: "dst", endpoint: string, accessKey: string, secretKey: string): string {
  const raw = mcHostEnvFor(alias, { endpoint, accessKey, secretKey });
  const eq = raw.indexOf("=");
  return `export ${raw.slice(0, eq)}=${shq(raw.slice(eq + 1))}`;
}

/** Find the MinIO container, its network and its address, then export MC_HOST_src. Fails closed with a fixed code. */
function discoverLines(src: ObkSource): string[] {
  const t = src.target;
  const lines: string[] = ['CID=""'];
  if (t.kind === "compose") {
    if (!PROJECT_RE.test(t.project)) throw new Error("invalid compose project");
    if (t.service !== null && !SVC_RE.test(t.service)) throw new Error("invalid compose service");
    const awk =
      'svc != "" { if ($3 == svc) { print $1; exit } next } (tolower($2) ~ /(^|\\/)mahzen([:@]|$)/ || (tolower($2) ~ /minio/ && tolower($2) !~ /(^|\\/)mc([:@]|$)/ && tolower($2) !~ /console/)) { print $1; exit }';
    lines.push(
      `L="$(docker ps --filter ${shq(`label=com.docker.compose.project=${t.project}`)} --format '{{.ID}} {{.Image}} {{.Label "com.docker.compose.service"}}' 2>/dev/null)"`,
      // only what is a container of this project by its name too (see composeMembersCmd): the labels may be those of an image
      `OWN=" $(${composeMembersCmd(t.project)} | tr '\\n' ' ') "`,
      `CID="$(printf '%s\\n' "$L" | awk -v own="$OWN" 'index(own, " " $1 " ")' | awk -v svc=${shq(t.service ?? "")} ${shq(awk)})"`,
    );
  } else {
    if (!CONTAINER_RE.test(t.name)) throw new Error("invalid container name");
    lines.push(`CID="$(docker ps --filter ${shq(`name=^${t.name}$`)} --format '{{.ID}}' 2>/dev/null | head -n1)"`);
  }
  lines.push(
    '[ -n "$CID" ] || { echo "TUGRA_OBK_ERR minio-not-found"; exit 4; }',
    '[ "$(docker inspect -f \'{{.State.Running}}\' "$CID" 2>/dev/null)" = true ] || { echo "TUGRA_OBK_ERR minio-not-running"; exit 4; }',
    `NETLINE="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}{{"\\n"}}{{end}}' "$CID" 2>/dev/null | awk '$2 != "" && $1 != "host" && $1 != "none" { print; exit }')"`,
    // A network name / address that is not plain charset is refused, never spliced into the docker run line.
    'if [ -n "$NETLINE" ]; then NET="${NETLINE%% *}"; IP="${NETLINE##* }"; NETFLAG="--network $NET"; else NET=""; IP="host.docker.internal"; NETFLAG=""; fi',
    'case "$NET" in *[!A-Za-z0-9_.-]*) echo "TUGRA_OBK_ERR bad-network"; exit 4;; esac',
    'case "$IP" in *[!A-Za-z0-9_.-]*) echo "TUGRA_OBK_ERR bad-address"; exit 4;; esac',
    `export MC_HOST_src=${shq(`http://${encodeURIComponent(src.accessKey)}:${encodeURIComponent(src.secretKey)}@`)}"$IP:${assertPort(src.port)}"`,
  );
  return lines;
}

function preludeLines(src: ObkSource, dest: ObkDest | null): string[] {
  const l = [
    "set -u; umask 077",
    'IMG="${TUGRA_AGENT_IMAGE:-}"; [ -n "$IMG" ] || { echo "TUGRA_OBK_ERR no-agent-image"; exit 3; }',
    ...discoverLines(src),
  ];
  if (dest) l.push(exportHost("dst", dest.endpoint, dest.accessKey, dest.secretKey), `export OBK_PASS=${shq(dest.passphrase)}`);
  return l;
}

/** The probe needs the destination's S3 side only (no passphrase). */
export type ObkProbeDest = Pick<ObkDest, "endpoint" | "accessKey" | "secretKey">;

/**
 * 1. Foreground probe + bucket listing (<= 120 s per mc call): the agent image has mc/gpg/jq, the MinIO container is found and
 * reachable with the app's credentials (bucket names come back base64-wrapped), and the destination answers. `dest` may be null
 * (the form lists buckets before a destination is chosen): the destination side is then skipped.
 */
export function buildObkProbeScript(src: ObkSource, dest: ObkProbeDest | null): string {
  const lines = [...preludeLines(src, null)];
  if (dest) lines.push(exportHost("dst", dest.endpoint, dest.accessKey, dest.secretKey));
  lines.push(
    `FG_FLAGS=${shq(OBK_FG_FLAGS)}`,
    'mcr() { timeout "${MCT:-120}" docker run --rm -i $FG_FLAGS $NETFLAG --entrypoint mc "$IMG" "$@"; }',
    OUT_FN,
    'echo "TUGRA_OBK_PROBE v1"',
    `VER="$(MCT=30 mcr --version 2>/dev/null | grep -o 'RELEASE\\.[0-9A-Za-z-]*Z' | head -n1)"`,
    '[ -n "$VER" ] || { echo "TUGRA_OBK_TOOL mc 0 -"; echo "TUGRA_OBK_PROBE_END"; exit 0; }',
    'echo "TUGRA_OBK_TOOL mc 1 $VER"',
    `MISS="$(docker run --rm --pull never --cap-drop ALL --read-only --entrypoint bash "$IMG" -c 'for t in gpg jq shuf md5sum base64 comm sort awk; do command -v $t >/dev/null 2>&1 || printf "%s " $t; done' 2>/dev/null)"`,
    'echo "TUGRA_OBK_TOOLS missing=${MISS:-none}"',
    'LS="$(MCT=60 mcr ls --json src 2>/dev/null)"; RC=$?',
    'if [ "$RC" -eq 0 ]; then echo "TUGRA_OBK_REACH src ok"; else echo "TUGRA_OBK_REACH src fail"; fi',
    'printf \'%s\' "$LS" | out ls_src',
  );
  if (dest) {
    lines.push('if MCT=60 mcr ls dst >/dev/null 2>&1; then echo "TUGRA_OBK_REACH dst ok"; else echo "TUGRA_OBK_REACH dst fail"; fi');
  }
  lines.push('echo "TUGRA_OBK_PROBE_END"');
  return lines.join("\n");
}

export interface ObkRunSpec {
  runId: string;
  source: ObkSource;
  dest: ObkDest;
  /** Buckets to back up (empty = every bucket the source lists). */
  buckets: string[];
  /** Present for a RESTORE run. */
  restore?: { bucket: string; targetBucket: string; prefix: string; overwrite: boolean };
}

/**
 * 2. Start the DETACHED helper (one container per run; survives hub restarts and agent reconnects). The run script is the constant
 * {@link OBK_HELPER_SCRIPT}, handed over base64-encoded and expanded on the host into ONE `bash -c` argument; everything that varies
 * is an environment value.
 */
export function buildObkStartScript(spec: ObkRunSpec): string {
  const id = assertId(spec.runId);
  const d = spec.dest;
  if ((!PREFIX_RE.test(d.prefix) && d.prefix !== "") || d.prefix.split("/").some((seg) => seg === "." || seg === "..")) throw new Error("invalid prefix");
  assertBucket(d.bucket);
  if (!Number.isInteger(d.limitMiBps) || d.limitMiBps < 1 || d.limitMiBps > 1000) throw new Error("invalid rate limit");
  if (!d.passphrase) throw new Error("empty passphrase");
  const buckets = spec.buckets.map(assertBucket);
  const env: Array<[string, string]> = [
    ["OBK_MODE", spec.restore ? "restore" : "backup"],
    ["OBK_BUCKETS", buckets.join(" ")],
    ["OBK_DST_BUCKET", d.bucket],
    ["OBK_PREFIX", d.prefix],
    ["OBK_LIMIT", String(d.limitMiBps)],
    ["OBK_ILM_B64", Buffer.from(OBK_LIFECYCLE_JSON, "utf8").toString("base64")],
    ["OBK_W", "/work/w"],
  ];
  if (spec.restore) {
    env.push(
      ["OBK_RS_BUCKET", assertBucket(spec.restore.bucket)],
      ["OBK_RS_TARGET", assertBucket(spec.restore.targetBucket)],
      ["OBK_RS_PFX_B64", Buffer.from(spec.restore.prefix, "utf8").toString("base64")],
      ["OBK_RS_OVERWRITE", spec.restore.overwrite ? "1" : "0"],
    );
  }
  const name = obkContainerName(id);
  const vol = obkVolumeName(id);
  return [
    ...preludeLines(spec.source, d),
    `RUN_FLAGS=${shq(OBK_RUN_FLAGS)}`,
    `docker rm -f ${name} >/dev/null 2>&1 || true`,
    `docker volume rm -f ${vol} >/dev/null 2>&1 || true`,
    `docker volume create --label tugra.objbk=${id} ${vol} >/dev/null || { echo "TUGRA_OBK_ERR run-failed"; exit 5; }`,
    `SCRIPT="$(printf %s ${shq(Buffer.from(OBK_HELPER_SCRIPT, "utf8").toString("base64"))} | base64 -d)"`,
    `CID2=$(docker run -d --name ${name} --label tugra.role=objbk --label tugra.objbk=${id} \\`,
    `  $RUN_FLAGS $NETFLAG -v ${vol}:/work ${env.map(([k, v]) => `-e ${k}=${shq(v)}`).join(" ")} \\`,
    `  --log-driver json-file --log-opt max-size=10m --log-opt max-file=2 --entrypoint bash "$IMG" -c "$SCRIPT") \\`,
    `  && printf 'TUGRA_OBK_STARTED %.12s\\n' "$CID2" || echo "TUGRA_OBK_ERR run-failed"`,
    "echo TUGRA_OBK_START_END",
  ].join("\n");
}

/**
 * 3. Poll the helper. Needs no credential (docker inspect/logs only). Prints the container state, every `BUCKET`/`SETUP`/`ERR`/
 * `RESTORED`/`DONE` marker the helper wrote (they are few and small) and the LAST progress line.
 */
export function buildObkStatusScript(runId: string): string {
  const name = obkContainerName(runId);
  return [
    "set -u",
    `ST="$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' ${name} 2>/dev/null)" || ST="absent 0"`,
    'echo "TUGRA_OBK_STATE $ST"',
    `docker logs ${name} 2>&1 | grep -a -E '^TUGRA_OBK (BUCKET|SETUP|ERR|RESTORED|DONE)( |$)' | tail -n 250`,
    `docker logs --tail 300 ${name} 2>&1 | grep -a '^TUGRA_OBK PROG ' | tail -n 1`,
    "echo TUGRA_OBK_STATUS_END",
  ].join("\n");
}

/** 4. Remove the helper container and its work volume (no credentials). */
export function buildObkCleanupScript(runId: string): string {
  const id = assertId(runId);
  return [
    "set -u",
    `docker ps -aq --filter label=tugra.objbk=${id} | xargs -r docker rm -f >/dev/null 2>&1 || true`,
    `docker volume rm -f ${obkVolumeName(id)} >/dev/null 2>&1 || true`,
    "echo TUGRA_OBK_CLEAN_END",
  ].join("\n");
}
