import { endpointUrlStrict, mcHostEnvFor, shq } from "../backups/destination";
import { BUCKET_RE } from "./dto";

/**
 * Hub-built bash for the object (S3 -> S3) migration. Pure string builders: the agent runs them (capability `backup`)
 * and the runner parses the marker lines they print. Every interpolated value goes through {@link shq} AND is
 * charset-validated first (bucket, glob, id, idx, tag), so a hostile value fails before it reaches a script.
 *
 * Credentials: they exist ONLY in the two `export MC_HOST_*` lines of the prelude and in the helper container's
 * environment (`-e NAME`, never argv, no env-file on disk). The helper is a container of the agent's OWN image
 * (`$TUGRA_AGENT_IMAGE`, the trusted env the agent learned at install/update), run with every capability dropped,
 * a read-only root, a noexec tmpfs, pids/memory limits and NO docker socket / host mount / host network. mc runs via
 * argv; there is no shell inside the helper. mc text never travels raw: it leaves the host base64-wrapped.
 */

export const OBJ_ID_RE = /^[a-z0-9]{20,32}$/; // a cuid
const IDX_MAX = 100_000;
const TAG_RE = /^[A-Za-z0-9._:/@+ -]{1,128}$/;
const GLOB_RE = /^[A-Za-z0-9._*?/ -]{1,200}$/;

export interface ObjS3Side {
  endpoint: string;
  accessKey: string;
  secretKey: string;
}
export interface ObjSides {
  src: ObjS3Side;
  dst: ObjS3Side;
}
export interface ObjStartBucket {
  idx: number;
  src: string;
  dst: string;
  exclude: string[];
}

function assertBucket(b: string): string {
  if (!BUCKET_RE.test(b)) throw new Error("invalid bucket name");
  return b;
}
function assertId(id: string): string {
  if (!OBJ_ID_RE.test(id)) throw new Error("invalid migration id");
  return id;
}
function assertIdx(i: number): number {
  if (!Number.isInteger(i) || i < 0 || i > IDX_MAX) throw new Error("invalid bucket index");
  return i;
}

/** `export MC_HOST_<alias>='<url>'` with the credentials URL-encoded into the userinfo and the whole value shq()-quoted. */
function exportHost(alias: "src" | "dst", s: ObjS3Side): string {
  const raw = mcHostEnvFor(alias, { endpoint: endpointUrlStrict(s.endpoint), accessKey: s.accessKey, secretKey: s.secretKey });
  const eq = raw.indexOf("=");
  return `export ${raw.slice(0, eq)}=${shq(raw.slice(eq + 1))}`;
}

/** Flags of EVERY helper container (foreground and detached). Exported for the hardening assertions in the tests. */
export const HELPER_FLAGS =
  "--pull never --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --pids-limit 256 --memory 1g --add-host host.docker.internal:host-gateway -e HOME=/tmp -e MC_HOST_src -e MC_HOST_dst";

/** base64-wrap up to 64 KiB of mc text so it can never be interpreted by the transport or the parser. */
const OUT_FN = `out() { printf 'TUGRA_OBJ_OUT %s %s\\n' "$1" "$(head -c 65536 | base64 | tr -d '\\n')"; }`;

/** The shared prelude: strict-ish shell, the trusted agent image, the two credential exports, `mcr` (foreground mc in a
 *  helper) and `out` (base64-wrap up to 64 KiB of mc text so it can never be interpreted by the transport or the parser). */
export function objPrelude(sides: ObjSides): string {
  return [
    "set -u; umask 077",
    'IMG="${TUGRA_AGENT_IMAGE:-}"; [ -n "$IMG" ] || { echo "TUGRA_OBJ_ERR no-agent-image"; exit 3; }',
    exportHost("src", sides.src),
    exportHost("dst", sides.dst),
    `HELPER_FLAGS='${HELPER_FLAGS}'`,
    'mcr() { timeout "${MCT:-120}" docker run --rm -i $HELPER_FLAGS --entrypoint mc "$IMG" "$@"; }',
    OUT_FN,
  ].join("\n");
}

/** 1. Reachability + tool probe. An old agent image without mc prints `TUGRA_OBJ_TOOL mc 0 -` and stops (fail closed). */
export function buildObjProbeScript(sides: ObjSides): string {
  return [
    objPrelude(sides),
    'echo "TUGRA_OBJ_PROBE v1"',
    `VER="$(MCT=30 mcr --version 2>/dev/null | grep -o 'RELEASE\\.[0-9A-Za-z-]*Z' | head -n1)"`,
    '[ -n "$VER" ] || { echo "TUGRA_OBJ_TOOL mc 0 -"; echo "TUGRA_OBJ_PROBE_END"; exit 0; }',
    'echo "TUGRA_OBJ_TOOL mc 1 $VER"',
    "for SIDE in src dst; do",
    "  T0=$(date +%s%3N 2>/dev/null || echo 0)",
    '  LS="$(MCT=60 mcr ls --json "$SIDE" 2>/dev/null)"; RC=$?',
    "  T1=$(date +%s%3N 2>/dev/null || echo 0)",
    '  if [ "$RC" -eq 0 ]; then echo "TUGRA_OBJ_REACH $SIDE ok $((T1-T0))"; else echo "TUGRA_OBJ_REACH $SIDE fail $((T1-T0))"; fi',
    '  printf \'%s\' "$LS" | out "ls_$SIDE"',
    "done",
    // Informational only: mc streams source -> destination through the helper's memory, so the target host's disk is
    // not used by the copy itself. A same-host destination MinIO keeps its data under the docker root.
    // The docker root is a HOST path the agent's own filesystem does not have: measured through a helper with it bound read-only.
    `DR="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)"; [ -n "$DR" ] || DR=/var/lib/docker`,
    `DFK="$(docker run --rm --pull never --network none --cap-drop ALL --mount "type=bind,src=$DR,dst=/x,readonly" --entrypoint df "$IMG" -Pk /x 2>/dev/null | awk 'NR==2{print $4}')"`,
    'echo "TUGRA_OBJ_DF ${DFK:--}"',
    'echo "TUGRA_OBJ_PROBE_END"',
  ].join("\n");
}

export interface ObjDuBucket {
  src: string;
  dst: string;
  dstExists: boolean;
}

/** 2. Sizes (du) + read-only config export, per bucket (the hub calls it with <= 3 buckets, 600 s timeout). */
export function buildObjDuScript(sides: ObjSides, buckets: ObjDuBucket[]): string {
  const lines = [objPrelude(sides)];
  for (const b of buckets) {
    const s = assertBucket(b.src);
    const d = assertBucket(b.dst);
    lines.push(
      `MCT=240 mcr du --json ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`du_src_${s}`)}`,
      b.dstExists ? `MCT=240 mcr du --json ${shq(`dst/${d}`)} 2>/dev/null | out ${shq(`du_dst_${s}`)}` : `printf '' | out ${shq(`du_dst_${s}`)}`,
      `MCT=60 mcr version info ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`ver_${s}`)}`,
      `MCT=60 mcr retention info --default --json ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`lock_${s}`)}`,
      `MCT=60 mcr anonymous get-json ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`cfg_policy_${s}`)}`,
      `MCT=60 mcr ilm rule export ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`cfg_ilm_${s}`)}`,
      `MCT=60 mcr tag list --json ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`cfg_tags_${s}`)}`,
      `echo ${shq(`TUGRA_OBJ_DU_BUCKET ${s}`)}`,
    );
  }
  lines.push("echo TUGRA_OBJ_DU_END");
  return lines.join("\n");
}

/** 3. Start (detached) one helper per bucket. `--overwrite` and `--remove` appear ONLY in phase `final` (`--remove` only
 *  when `remove`): a seed copies missing keys only and never clobbers a newer destination object. Excludes only (no
 *  `--include`: not verified to exist for mirror). */
export function buildObjStartScript(
  sides: ObjSides,
  opts: { id: string; phase: "seed" | "final"; remove: boolean; preserve: boolean; buckets: ObjStartBucket[] },
): string {
  const id = assertId(opts.id);
  if (opts.phase !== "seed" && opts.phase !== "final") throw new Error("invalid phase");
  const lines = [objPrelude(sides)];
  for (const b of opts.buckets) {
    const idx = assertIdx(b.idx);
    const src = assertBucket(b.src);
    const dst = assertBucket(b.dst);
    const flags = ["mirror", "--json"];
    if (opts.preserve) flags.push("--preserve");
    if (opts.phase === "final") {
      flags.push("--overwrite");
      if (opts.remove) flags.push("--remove");
    }
    for (const g of b.exclude) {
      if (!GLOB_RE.test(g) || g.includes("..")) throw new Error("invalid exclude glob");
      flags.push("--exclude", shq(g));
    }
    const name = `tugra-objmig-${id}-${idx}`;
    lines.push(
      `docker rm -f ${name} >/dev/null 2>&1 || true`,
      `CID=$(docker run -d --name ${name} --label tugra.role=objmig --label tugra.objmig=${id} --label tugra.objmig.idx=${idx} \\`,
      `  $HELPER_FLAGS --log-driver json-file --log-opt max-size=10m --log-opt max-file=2 --entrypoint mc "$IMG" \\`,
      `  ${flags.join(" ")} ${shq(`src/${src}`)} ${shq(`dst/${dst}`)}) \\`,
      `  && printf 'TUGRA_OBJ_STARTED %s %.12s\\n' ${idx} "$CID" || echo "TUGRA_OBJ_ERR ${idx} run-failed"`,
    );
  }
  lines.push("echo TUGRA_OBJ_START_END");
  return lines.join("\n");
}

/** 4. Poll the helpers. The status script needs no credentials (docker inspect/logs only), so it carries no prelude. */
export function buildObjStatusScript(opts: { id: string; idxs: number[] }): string {
  const id = assertId(opts.id);
  const lines = ["set -u", OUT_FN];
  for (const raw of opts.idxs) {
    const idx = assertIdx(raw);
    const name = `tugra-objmig-${id}-${idx}`;
    lines.push(
      `ST="$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' ${name} 2>/dev/null)" || ST="absent 0"`,
      `echo "TUGRA_OBJ_STATE ${idx} $ST"`,
      // progress = the highest cumulative totals among the last lines (mc reports them out of order across workers)
      `docker logs --tail 200 ${name} 2>&1 | awk 'match($0,/"totalCount":[0-9]+/){c=substr($0,RSTART+13,RLENGTH-13)+0; if(c>mc)mc=c} match($0,/"totalSize":[0-9]+/){s=substr($0,RSTART+12,RLENGTH-12)+0; if(s>ms)ms=s} match($0,/"transferred":[0-9]+/){t=substr($0,RSTART+14,RLENGTH-14)+0; if(t>ms)ms=t} END{printf "TUGRA_OBJ_PROG ${idx} %d %d\\n", mc+0, ms+0}'`,
      `docker logs --tail 1 ${name} 2>&1 | out ${shq(`last_${idx}`)}`,
      `E=$(docker logs ${name} 2>&1 | grep -c '"status":"error"' || true); echo "TUGRA_OBJ_ERRS ${idx} \${E:-0}"`,
    );
  }
  lines.push("echo TUGRA_OBJ_STATUS_END");
  return lines.join("\n");
}

/** How many objects the content check reads per bucket, and the largest one it reads (each is streamed twice: source and destination). */
export const SAMPLE_COUNT = 20;
export const SAMPLE_MAX_BYTES = 256 * 1024 * 1024;
/** When every object of a bucket is over that cap: how many of them are read, and how many bytes from the start of each. */
export const SAMPLE_LARGE_COUNT = 4;
export const SAMPLE_LARGE_BYTES = 64 * 1024 * 1024;
/**
 * The content check, run as `bash -c` inside one helper: $1 source bucket, $2 destination bucket, $3 count, $4 size cap, $5 count and
 * $6 bytes for a bucket that holds only larger objects (the first $6 bytes of $5 of them are compared; their sizes are compared by the key
 * diff). Prints `<checked> <mismatched> <errors>`. A listing that fails, or an object that cannot be read on either side, is an error (the
 * verdict is then "verify-failed", never clean). `0 0 0` is only printed for a bucket without a single object.
 */
export const SAMPLE_INNER = [
  "set -o pipefail",
  "n=0; bad=0; err=0",
  // $1 = a jq condition on the size, $2 = how many: random keys, base64-encoded one per line
  `pick() { mc ls --recursive --json "src/$SRC" 2>/dev/null | jq -r --argjson max "$MAX" "select(.type == \\"file\\" and ((.size // 0) $1 \\$max)) | .key | @base64" | shuf -n "$2" > /tmp/keys; }`,
  // the hash of an object, or of its first $HEAD bytes: there mc is cut off by head, so the byte count says whether the read got that far
  'whole() { mc cat "$1" 2>/dev/null | sha256sum; }',
  'first() { local r; r=$( { mc cat "$1" 2>/dev/null | head -c "$HEAD" | tee >(sha256sum >&3) | wc -c | tr -d " " >&3; } 3>&1 | sort); printf "%s\\n" "$r" | grep -qx "$HEAD" && printf "%s\\n" "$r"; }',
  'SRC=$1; MAX=$4; HEAD=$6; rd=whole',
  'if ! pick "<=" "$3"; then echo "0 0 1"; exit 0; fi',
  'if [ ! -s /tmp/keys ]; then rd=first; if ! pick ">" "$5"; then echo "0 0 1"; exit 0; fi; fi',
  "while IFS= read -r b; do",
  // the x keeps a key's own trailing newline, which $( ) would drop
  '  k=$(printf %s "$b" | base64 -d && printf x) || { err=$((err+1)); continue; }; k=${k%x}',
  '  a=$($rd "src/$1/$k") || { err=$((err+1)); continue; }',
  '  z=$($rd "dst/$2/$k") || { err=$((err+1)); continue; }',
  '  n=$((n+1)); [ "$a" = "$z" ] || bad=$((bad+1))',
  "done < /tmp/keys",
  'echo "$n $bad $err"',
].join("\n");

/** 5. Verify (`mc diff`): counts are tallied IN the script, so no object key ever leaves the host and a huge diff can
 *  never be truncated into a false "ok". Non-JSON lines and `"status":"error"` lines count as errors; the exit code of mc
 *  itself is reported too. */
export function buildObjDiffScript(sides: ObjSides, buckets: Array<{ src: string; dst: string }>): string {
  const lines = [objPrelude(sides)];
  for (const b of buckets) {
    const s = assertBucket(b.src);
    const d = assertBucket(b.dst);
    lines.push(
      `RES=$(MCT=540 mcr diff --json ${shq(`src/${s}`)} ${shq(`dst/${d}`)} 2>&1 | awk '` +
        `/"status":"error"/{x++; next} /^\\{/ {` +
        `if ($0 ~ /"diff":(5|"only-in-first")/) m++; ` +
        `else if ($0 ~ /"diff":(6|"only-in-second")/) e++; ` +
        `else if ($0 ~ /"diff":(2|3|4|"size"|"type"|"metadata"|"different")/) f++; ` +
        `next} NF {x++} ` +
        `END{printf "%d %d %d %d", m+0, f+0, e+0, x+0}'; echo " \${PIPESTATUS[0]}")`,
      `echo ${shq(`TUGRA_OBJ_DIFF ${s}`)} "$RES"`,
      // the content check: up to SAMPLE_COUNT random objects (each at most SAMPLE_MAX_BYTES; the start of a few when all are larger) read on both
      // sides and hashed, in one helper. Keys go from jq to the loop base64-encoded (no key is ever parsed by the shell or printed); counts only.
      `SMP=$(timeout 900 docker run --rm -i $HELPER_FLAGS --entrypoint bash "$IMG" -c ${shq(SAMPLE_INNER)} sample ${shq(s)} ${shq(d)} ${SAMPLE_COUNT} ${SAMPLE_MAX_BYTES} ${SAMPLE_LARGE_COUNT} ${SAMPLE_LARGE_BYTES} 2>/dev/null) || SMP="0 0 1"`,
      `echo ${shq(`TUGRA_OBJ_SAMPLE ${s}`)} "$SMP"`,
      `MCT=240 mcr du --json ${shq(`src/${s}`)} 2>/dev/null | out ${shq(`du_src_${s}`)}`,
      `MCT=240 mcr du --json ${shq(`dst/${d}`)} 2>/dev/null | out ${shq(`du_dst_${s}`)}`,
    );
  }
  lines.push("echo TUGRA_OBJ_DIFF_END");
  return lines.join("\n");
}

/** Objects one worker of the full content check takes at a time, and how many workers read at once (each reads one object at a time). */
export const CONTENT_BATCH = 20;
export const CONTENT_WORKERS = 4;
/**
 * One worker of the full content check: $1 source bucket, $2 destination bucket, $3 exclude globs (one per line), then base64 keys. Prints
 * `<compared> <different> <unread> <excluded>`. A read that fails is tried once more, then the object counts as unread. An object that is not
 * at the destination, or is another one there, because the copy left it out (an exclude glob) is counted apart: the copy never meant to write it.
 */
export const CONTENT_WORKER = [
  "set -o pipefail",
  "S=$1; D=$2; X=$3; shift 3; n=0; bad=0; err=0; skip=0",
  'sum() { local r; r=$(mc cat "$1" 2>/dev/null | sha256sum) || { sleep 2; r=$(mc cat "$1" 2>/dev/null | sha256sum) || return 1; }; printf %s "$r"; }',
  // unquoted on the right of ==, so the glob is matched as a pattern; its characters are validated by the hub
  'left_out() { local g; while IFS= read -r g; do [ -n "$g" ] || continue; [[ $1 == $g || /$1 == $g ]] && return 0; done <<< "$X"; return 1; }',
  "for b in \"$@\"; do",
  // the x keeps a key's own trailing newline, which $( ) would drop
  '  k=$(printf %s "$b" | base64 -d && printf x) || { err=$((err+1)); continue; }; k=${k%x}',
  '  a=$(sum "src/$S/$k") || { err=$((err+1)); continue; }',
  '  z=$(sum "dst/$D/$k") || { if left_out "$k"; then skip=$((skip+1)); else err=$((err+1)); fi; continue; }',
  '  if [ "$a" != "$z" ]; then if left_out "$k"; then skip=$((skip+1)); continue; fi; bad=$((bad+1)); fi; n=$((n+1))',
  "done",
  'echo "$n $bad $err $skip"',
].join("\n");
/**
 * The full content check, run as `bash -c` in one detached helper: $1 source bucket, $2 destination bucket, $3 exclude globs, $4 the worker.
 * The listing is streamed (no key list on the helper's small tmpfs). `TUGRA_OBJ_HASH <compared> <different> <unread> <excluded>` is the running
 * total; `TUGRA_OBJ_HASH_END <rc>` is only printed at the end, and rc is not 0 when the listing itself failed.
 */
export const CONTENT_INNER = [
  // GOMAXPROCS: a few mc at once stay inside the helper's process limit, also on a server with many cores
  "set -o pipefail; export GOMAXPROCS=2",
  'echo "TUGRA_OBJ_HASH 0 0 0 0"',
  'mc ls --recursive --json "src/$1" 2>/dev/null | jq -r \'select(.type == "file") | .key | @base64\' ' +
    `| xargs -r -P ${CONTENT_WORKERS} -n ${CONTENT_BATCH} bash -c "$4" worker "$1" "$2" "$3" ` +
    '| { n=0; bad=0; err=0; skip=0; while read -r a b c d; do n=$((n+a)); bad=$((bad+b)); err=$((err+c)); skip=$((skip+d)); echo "TUGRA_OBJ_HASH $n $bad $err $skip"; done; }',
  'rc=$?; echo "TUGRA_OBJ_HASH_END $rc"; exit "$rc"',
].join("\n");

/** 5b. Start (detached) the full content check of these buckets: read-only on both sides, one helper per bucket. */
export function buildObjContentStartScript(sides: ObjSides, opts: { id: string; buckets: ObjStartBucket[] }): string {
  const id = assertId(opts.id);
  const lines = [objPrelude(sides)];
  for (const b of opts.buckets) {
    const idx = assertIdx(b.idx);
    for (const g of b.exclude) if (!GLOB_RE.test(g) || g.includes("..")) throw new Error("invalid exclude glob");
    const name = `tugra-objmig-${id}-${idx}-content`;
    lines.push(
      `docker rm -f ${name} >/dev/null 2>&1 || true`,
      `CID=$(docker run -d --name ${name} --label tugra.role=objmig --label tugra.objmig=${id} --label tugra.objmig.idx=${idx} \\`,
      `  $HELPER_FLAGS --log-driver json-file --log-opt max-size=10m --log-opt max-file=2 --entrypoint bash "$IMG" \\`,
      `  -c ${shq(CONTENT_INNER)} content ${shq(assertBucket(b.src))} ${shq(assertBucket(b.dst))} ${shq(b.exclude.join("\n"))} ${shq(CONTENT_WORKER)}) \\`,
      `  && printf 'TUGRA_OBJ_STARTED %s %.12s\\n' ${idx} "$CID" || echo "TUGRA_OBJ_ERR ${idx} run-failed"`,
    );
  }
  lines.push("echo TUGRA_OBJ_START_END");
  return lines.join("\n");
}

/** 5c. Poll the full content check: container state, the last running total and the end marker. No credentials needed. */
export function buildObjContentStatusScript(opts: { id: string; idxs: number[] }): string {
  const id = assertId(opts.id);
  const lines = ["set -u"];
  for (const raw of opts.idxs) {
    const idx = assertIdx(raw);
    const name = `tugra-objmig-${id}-${idx}-content`;
    lines.push(
      `ST="$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' ${name} 2>/dev/null)" || ST="absent 0"`,
      `echo "TUGRA_OBJ_CONTENT_STATE ${idx} $ST"`,
      `LOG="$(docker logs --tail 5 ${name} 2>/dev/null)"`,
      `printf '%s\\n' "$LOG" | sed -n 's/^TUGRA_OBJ_HASH \\([0-9][0-9 ]*\\)$/TUGRA_OBJ_CONTENT_SUM ${idx} \\1/p' | tail -n 1`,
      `printf '%s\\n' "$LOG" | sed -n 's/^TUGRA_OBJ_HASH_END \\([0-9][0-9]*\\)$/TUGRA_OBJ_CONTENT_RC ${idx} \\1/p' | tail -n 1`,
    );
  }
  lines.push("echo TUGRA_OBJ_CONTENT_STATUS_END");
  return lines.join("\n");
}

export interface ObjConfigApply {
  /** destination bucket */
  dst: string;
  /** validated JSON document text, already ARN-rewritten for a renamed bucket (<= 64 KiB) */
  policy?: string;
  /** validated lifecycle JSON text (<= 64 KiB) */
  ilm?: string;
  /** validated tag pairs */
  tags?: Array<[string, string]>;
}

/** 6. Apply the exported anonymous policy / lifecycle / tags to the DESTINATION bucket (after the data). Payloads travel
 *  base64-encoded on stdin, never argv. */
export function buildObjConfigApplyScript(sides: ObjSides, items: ObjConfigApply[]): string {
  const lines = [objPrelude(sides)];
  for (const it of items) {
    const d = assertBucket(it.dst);
    if (it.policy !== undefined) {
      lines.push(
        `printf %s ${shq(Buffer.from(it.policy, "utf8").toString("base64"))} | base64 -d | MCT=60 mcr anonymous set-json /dev/stdin ${shq(`dst/${d}`)} >/dev/null 2>&1 && echo ${shq(`TUGRA_OBJ_CFG ${d} policy ok`)} || echo ${shq(`TUGRA_OBJ_CFG ${d} policy fail`)}`,
      );
    }
    if (it.ilm !== undefined) {
      lines.push(
        `printf %s ${shq(Buffer.from(it.ilm, "utf8").toString("base64"))} | base64 -d | MCT=60 mcr ilm rule import ${shq(`dst/${d}`)} >/dev/null 2>&1 && echo ${shq(`TUGRA_OBJ_CFG ${d} ilm ok`)} || echo ${shq(`TUGRA_OBJ_CFG ${d} ilm fail`)}`,
      );
    }
    if (it.tags && it.tags.length) {
      for (const [k, v] of it.tags) if (!TAG_RE.test(k) || !TAG_RE.test(v)) throw new Error("invalid tag");
      const tagArg = it.tags.map(([k, v]) => `${k}=${v}`).join("&");
      lines.push(`MCT=60 mcr tag set ${shq(`dst/${d}`)} ${shq(tagArg)} >/dev/null 2>&1 && echo ${shq(`TUGRA_OBJ_CFG ${d} tag ok`)} || echo ${shq(`TUGRA_OBJ_CFG ${d} tag fail`)}`);
    }
  }
  lines.push("echo TUGRA_OBJ_CFG_END");
  return lines.join("\n");
}

/** 7. Remove the helper container(s) of a migration (all of them, or one bucket's). No credentials needed. */
export function buildObjCleanupScript(id: string, idx?: number): string {
  assertId(id);
  const idxFilter = idx === undefined ? "" : ` --filter label=tugra.objmig.idx=${assertIdx(idx)}`;
  return [`set -u`, `docker ps -aq --filter label=tugra.objmig=${id}${idxFilter} | xargs -r docker rm -f >/dev/null 2>&1 || true`, "echo TUGRA_OBJ_CLEAN_END"].join("\n");
}
