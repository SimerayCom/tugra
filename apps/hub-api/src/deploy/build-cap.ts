import { createHash } from "node:crypto";
import { onHostNamespaces } from "../common/host-exec";

/**
 * The build guard: what runs on the host around every `docker build`, so a build can never take a server down.
 *
 *  - Disk: before the build, the free space of Docker's data root is checked against what the build needs (twice the app's last image,
 *    at least 5 GiB). Short of it, the unused build cache and the untagged images are removed (never a volume, never a container, never
 *    a tagged image: an app's rollback images are kept by its own keep-N) and the space is checked again; still short, the deploy stops
 *    before the build with the numbers in its log. The running app is untouched.
 *  - Memory: every RUN step goes into the build's own cgroup, `tugrabuild.slice/b<build>`, through `--cgroup-parent`. The host's systemd
 *    caps the slice (all builds together) at what is free now (MemAvailable plus what the slice already holds, minus a headroom), with no
 *    swap and a low CPU and IO weight. A build that needs more fails with "cannot allocate memory" in its own log; the box stays up (on
 *    3 Dec 2026 two unbounded Nuxt builds on a 4 GiB server ran it out of memory and every site on it went down).
 *  - Layer cache: BuildKit makes the cgroup parent part of the cache key of every RUN step, so a name that changes per deploy means
 *    no RUN step is ever reused. Each app therefore has ONE stable name ({@link stableCgroupName}), held with a lock for the time of
 *    the build and reset before it (peak and OOM counters start at zero). The name is per app, so one app never reuses the RUN layers
 *    of another. A second build of the same app running at the same time takes a name of its own and builds without that reuse: two
 *    builds never share a cgroup.
 *  - Measure: after the build, the peak memory of the build's own cgroup (`memory.peak`) and the image size are printed as markers. The
 *    hub keeps them on the deployment and sizes the next build of the app from them (build-slots.ts admits it only when it fits).
 *
 * The slice name has no dash on purpose: systemd reads a dash in a slice name as nesting (`a-b.slice` lives under `a.slice`), while
 * BuildKit puts the steps at `/sys/fs/cgroup/<parent>/buildkit` literally. A dash-free name gives both the same directory (checked on
 * Docker 29 / cgroup v2 / systemd driver, as is the per-build child and its `memory.peak`).
 *
 *  - Out of memory: when the build FAILED, the build's own cgroup `memory.events` is read. `oom_kill` above zero proves the kernel killed
 *    a process of THIS build, not that the kill is why it failed (an optional subprocess may have been killed while the build went on).
 *    So the kill is the CAUSE (`TUGRA_FAILURE=build_oom:<nonce>`, the hub's `failureReason`) only when the build's own exit status is the kill
 *    (137); with any other exit status it is only EVIDENCE (`TUGRA_EVIDENCE=oom_kill:<nonce>`, `failureEvidence`) and the log says "a
 *    process was killed for memory during the build". `oom` alone (the limit was hit, no kill recorded) only says "hit its memory limit".
 *    The markers carry a per-deploy nonce the build cannot know, so build output cannot forge them. The exit code of the build is passed
 *    on untouched, and the diagnostic never stops the cleanup or the exit.
 *
 * Fail-open for the cap and the measure: on a box where they cannot be set (cgroup v1, the cgroupfs driver, no systemd, the helper cannot
 * enter the host) the build runs as before and the log says why. The disk check stops a build only when it really read the free space.
 */
export const BUILD_SLICE = "tugrabuild.slice";
/** Memory left to the rest of the box when the cap is computed. */
export const BUILD_HEADROOM_MIB = 320;
/** The cap never goes below this, so a build on a box that is already short of memory still gets a fair try. */
export const BUILD_FLOOR_MIB = 768;
/** The largest limit an operator can set for a server's builds (1 TiB). */
export const BUILD_LIMIT_MAX_MIB = 1024 * 1024;
/** systemd's default CPUWeight/IOWeight is 100: a build gets a fifth of what a running app gets when both want the CPU or disk. */
export const BUILD_WEIGHT = 20;
/** The disk a build needs when the app has no image size on record yet. */
export const DEFAULT_BUILD_DISK_BYTES = 5 * 1024 ** 3;
/** The log line of a build the kernel killed for memory (the numbers, when known, go between the two halves). */
const OOM_LOG_LEAD = "TUGRA: the build ran out of memory";
const OOM_LOG_TAIL = "; move the build to a build server or free memory";
/** The log line of a build in which a process was killed for memory but whose own exit status is not the kill (evidence, not cause). */
const KILL_LOG_LEAD = "TUGRA: a process was killed for memory during the build";
/** The log line of a build that hit its memory limit with no kill recorded for it. */
const LIMIT_LOG_LEAD = "TUGRA: the build hit its memory limit";
/**
 * Why a deploy failed: named by the deploy log itself (`TUGRA_FAILURE=<reason>:<nonce>`) or read from what git, Docker or BuildKit said in
 * the step that failed (failure-reason.ts). The list is closed and short on purpose; a failure outside it has no reason.
 */
export const FAILURE_REASONS = [
  "build_oom",
  "build_failed",
  "app_exited",
  "source_not_found",
  "registry_login",
  "health_check",
  "port_problem",
  "missing_env",
  "disk_full",
  "interrupted",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];
/**
 * What was observed during a failed deploy without being proven to be why it failed: `oom_kill` (a process killed for memory during the
 * build, `TUGRA_EVIDENCE=<kind>:<nonce>`) or a reason the output only points at. Shown as "probably", never as the cause.
 */
export const FAILURE_EVIDENCE = ["oom_kill", ...FAILURE_REASONS] as const;
export type FailureEvidence = (typeof FAILURE_EVIDENCE)[number];
/** What a failed deploy's output says about why: the proven cause and/or the evidence seen on the way. */
export interface FailureInfo {
  reason: FailureReason | null;
  evidence: FailureEvidence | null;
}

/** A per-build cgroup left behind (a failed or killed build) is removed once it is this old and idle. */
const STALE_CG_MIN = 360;

/** A per-deploy marker nonce / uniqueness suffix: lower-case hex, 16 to 64 characters. */
const NONCE_RE = /^[0-9a-f]{16,64}$/;
export const isMarkNonce = (n: unknown): n is string => typeof n === "string" && NONCE_RE.test(n);

/**
 * The per-build cgroup name: `b` + the build's version, letters and digits only (a cuid, `carry-<id>`, a move's version), then `uniq`
 * (12 hex of the invocation's own nonce) when given, so two builds that share a version (every early build is `prebuild`) never share a cgroup.
 */
export function buildCgroupName(version: string, uniq?: string): string {
  const suffix = isMarkNonce(uniq) ? uniq.slice(0, 12) : "";
  const v = version.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, suffix ? 34 : 48);
  return `b${v || "x"}${suffix}`;
}

/** The app's stable build cgroup: `c` + 24 hex of its id. */
export function stableCgroupName(appId: string): string {
  return `c${createHash("sha256").update(appId).digest("hex").slice(0, 24)}`;
}

const CG_NAME_RE = /^[bc][a-z0-9]{1,48}$/;

/**
 * The shell lines that name the build's cgroup directory for a host script: a fixed name (`cg`), or, with null, the one the deploy
 * shell chose at run time and forwards as `TUGRA_BCG` (anything that is not a plain build cgroup name ends the script).
 */
function cgroupDir(cg: string | null, root: string): { pre: string[]; dir: string } {
  if (cg !== null) {
    if (!CG_NAME_RE.test(cg)) throw new Error("build-cap: invalid cgroup name");
    return { pre: [], dir: `${root}/${BUILD_SLICE}/${cg}` };
  }
  return {
    pre: [`cg="\${TUGRA_BCG:-}"`, `case "$cg" in *[!a-z0-9]*) exit 0 ;; b?*|c?*) ;; *) exit 0 ;; esac`],
    dir: `${root}/${BUILD_SLICE}/$cg`,
  };
}

/**
 * What the host runs before a build: print the free space of Docker's data root, reset the app's own cgroup, then cap the slice. Markers
 * only, never a value. `limitMib` is the operator's own limit: the cap is that or what is free, whichever is less.
 */
export function buildGuardHostScript(limitMib?: number | null): string {
  const limit = limitMib == null ? null : Math.round(limitMib);
  if (limit !== null && !(limit >= BUILD_FLOOR_MIB && limit <= BUILD_LIMIT_MAX_MIB)) throw new Error("build-cap: invalid memory limit");
  return [
    `root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null); [ -n "$root" ] || root=/var/lib/docker`,
    `da=$(df -P -k "$root" 2>/dev/null | awk 'NR==2{printf "%.0f", $4*1024}'); [ -n "$da" ] && echo "TUGRA_DISK avail=$da"`,
    `[ "$(docker info --format '{{.CgroupDriver}}/{{.CgroupVersion}}' 2>/dev/null)" = "systemd/2" ] || { echo "TUGRA_BUILDCAP skip=docker-cgroups"; exit 0; }`,
    `command -v systemctl >/dev/null 2>&1 || { echo "TUGRA_BUILDCAP skip=no-systemd"; exit 0; }`,
    `avail=$(awk '/^MemAvailable:/{printf "%.0f", $2*1024}' /proc/meminfo)`,
    `[ -n "$avail" ] || { echo "TUGRA_BUILDCAP skip=no-meminfo"; exit 0; }`,
    // a per-build cgroup of a build that failed or was killed: gone once old and idle (rmdir refuses a busy one)
    `for c in /sys/fs/cgroup/${BUILD_SLICE}/[bc]*; do [ -d "$c" ] && [ -n "$(find "$c" -maxdepth 0 -mmin +${STALE_CG_MIN} 2>/dev/null)" ] && find "$c" -depth -type d -exec rmdir {} \\; 2>/dev/null; done; true`,
    // the app's stable cgroup, which this deploy holds the lock of: removed so peak and OOM counters start at zero. One that cannot
    // be removed still has processes in it, and the build then takes a name of its own.
    `cg="\${TUGRA_BCG:-}"; case "$cg" in *[!a-z0-9]*) ;; c?*) d=/sys/fs/cgroup/${BUILD_SLICE}/$cg; [ -d "$d" ] && find "$d" -depth -type d -exec rmdir {} \\; 2>/dev/null; [ -d "$d" ] && echo "TUGRA_CGBUSY" ;; esac; true`,
    `cur=$(cat /sys/fs/cgroup/${BUILD_SLICE}/memory.current 2>/dev/null || echo 0)`,
    `max=$((avail + cur - ${BUILD_HEADROOM_MIB} * 1048576))`,
    ...(limit === null ? [] : [`[ "$max" -le $((${limit} * 1048576)) ] || max=$((${limit} * 1048576))`]),
    `[ "$max" -ge $((${BUILD_FLOOR_MIB} * 1048576)) ] || max=$((${BUILD_FLOOR_MIB} * 1048576))`,
    `systemctl set-property --runtime ${BUILD_SLICE} MemoryMax=$max MemorySwapMax=0 CPUWeight=${BUILD_WEIGHT} IOWeight=${BUILD_WEIGHT} >/dev/null 2>&1 || { echo "TUGRA_BUILDCAP skip=systemctl"; exit 0; }`,
    `echo "TUGRA_BUILDCAP ok max=$max"`,
  ].join("\n");
}

/** What the host runs after a build: the build cgroup's peak memory, then the cgroup is removed. */
export function buildPeakHostScript(cg: string | null): string {
  const { pre, dir } = cgroupDir(cg, "/sys/fs/cgroup");
  return [
    ...pre,
    `p=$(cat ${dir}/memory.peak 2>/dev/null); case "$p" in ''|*[!0-9]*) ;; *) echo "TUGRA_PEAK $p" ;; esac`,
    `[ -d ${dir} ] && find ${dir} -depth -type d -exec rmdir {} \\; 2>/dev/null; true`,
  ].join("\n");
}

/**
 * What the host runs after a FAILED build: the build cgroup's OOM counters, its peak and the slice's cap as one marker line
 * `TUGRA_BUILD_MEM oom_kill=<n> oom=<n> max=<bytes> peak=<bytes>` (a value that is not a number is left empty), then the cgroup is
 * removed. `root` is the cgroup mount (a parameter only so a test can point it at a directory it made).
 */
export function buildMemoryHostScript(cg: string | null, root = "/sys/fs/cgroup"): string {
  if (!/^[A-Za-z0-9_./-]+$/.test(root)) throw new Error("build-cap: invalid cgroup root");
  const { pre, dir } = cgroupDir(cg, root);
  return [
    ...pre,
    `num() { case "$1" in ''|*[!0-9]*) ;; *) printf %s "$1" ;; esac; }`,
    `ev=$(cat ${dir}/memory.events 2>/dev/null)`,
    `k=$(num "$(printf '%s\\n' "$ev" | awk '$1=="oom_kill"{print $2; exit}')")`,
    `o=$(num "$(printf '%s\\n' "$ev" | awk '$1=="oom"{print $2; exit}')")`,
    `pk=$(num "$(cat ${dir}/memory.peak 2>/dev/null)")`,
    `mx=$(num "$(cat ${root}/${BUILD_SLICE}/memory.max 2>/dev/null)")`,
    `echo "TUGRA_BUILD_MEM oom_kill=\${k:-0} oom=\${o:-0} max=$mx peak=$pk"`,
    `[ -d ${dir} ] && find ${dir} -depth -type d -exec rmdir {} \\; 2>/dev/null; true`,
  ].join("\n");
}

const helperB64 = (script: string): string => Buffer.from(onHostNamespaces(script, { deadlineSec: 30, forwardEnv: ["TUGRA_BCG"] }), "utf8").toString("base64");

/**
 * `tugra_build_failed`, defined before the build and called by {@link buildFailedTail} when `docker build` exits non-zero: with no
 * cap on this box it does nothing; with one it reads THIS build's cgroup counters through the host helper.
 *  - `oom_kill` above zero: the kernel killed a step of this build. The log says it ran out of memory (this build's peak, the SHARED build
 *    limit of the host: other builds can move it) and `TUGRA_FAILURE=build_oom:<nonce>` is printed (only with a nonce).
 *  - `oom` above zero without a kill: the limit was hit, nothing says a step was killed. The log says only that; no reason is recorded.
 * Every command in it is best-effort: it always returns 0 and never touches the build's exit code.
 */
function buildFailedFunction(nonce?: string): string[] {
  const helper = helperB64(buildMemoryHostScript(null));
  const mark = isMarkNonce(nonce);
  return [
    "tugra_build_failed() {",
    `  [ -n "$TUGRA_CGP" ] || return 0`,
    `  TUGRA_RC="\${1:-}"`,
    `  TUGRA_MEM=$(printf %s '${helper}' | base64 -d | bash 2>&1 | sed -n 's/^TUGRA_BUILD_MEM //p' | head -n 1) || true`,
    `  tugra_mf() { printf %s "$TUGRA_MEM" | sed -n "s/.*$1=\\([0-9]*\\).*/\\1/p" | head -n 1; }`,
    `  TUGRA_OK=$(tugra_mf oom_kill) || true; TUGRA_OO=$(tugra_mf oom) || true; TUGRA_MX=$(tugra_mf max) || true; TUGRA_PK=$(tugra_mf peak) || true`,
    `  TUGRA_D=""; [ -z "$TUGRA_PK" ] || TUGRA_D="peak $((TUGRA_PK / 1048576)) MiB"; [ -z "$TUGRA_MX" ] || TUGRA_D="\${TUGRA_D:+$TUGRA_D, }shared build limit $((TUGRA_MX / 1048576)) MiB"`,
    `  if [ "\${TUGRA_OK:-0}" -gt 0 ] && [ "$TUGRA_RC" = 137 ]; then`,
    `    echo "${OOM_LOG_LEAD}\${TUGRA_D:+ ($TUGRA_D)}${OOM_LOG_TAIL}"`,
    ...(mark ? [`    echo "TUGRA_FAILURE=build_oom:${nonce}"`] : []),
    `  elif [ "\${TUGRA_OK:-0}" -gt 0 ]; then`,
    `    echo "${KILL_LOG_LEAD}\${TUGRA_D:+ ($TUGRA_D)}; the build itself failed with exit status \${TUGRA_RC:-unknown}, so the kill may not be why"`,
    ...(mark ? [`    echo "TUGRA_EVIDENCE=oom_kill:${nonce}"`] : []),
    `  elif [ "\${TUGRA_OO:-0}" -gt 0 ]; then`,
    `    echo "${LIMIT_LOG_LEAD}\${TUGRA_D:+ ($TUGRA_D)}${OOM_LOG_TAIL}"`,
    "  fi",
    "  return 0",
    "}",
  ];
}

/**
 * Appended to the `docker build` line, with the build's own cleanup (a shell command list, or none). The build's exit status is saved
 * first, the cleanup runs BEFORE the diagnostic (a stalled helper never delays it), both are best-effort (`|| true`: under `set -e` a
 * failing `rm` or helper must not replace the status), and the deploy always exits with the saved build status.
 */
export function buildFailedTail(cleanup = ""): string {
  return ` || { rc=$?; ${cleanup ? `{ ${cleanup}; } || true; ` : ""}tugra_build_failed "$rc" || true; exit $rc; }`;
}

/**
 * The deploy-script lines BEFORE `docker build`: run the host check, clean up and re-check when the disk is short (stopping the deploy
 * when it stays short), and set `$TUGRA_CGP` to the `--cgroup-parent` flag (with a trailing space) or to "". The host helper travels
 * base64 (piped to bash), so none of its text (its own `docker run`, `docker rm -f`, labels) shows up as a line of the deploy script.
 */
export function buildGuardSteps(version: string, diskNeedBytes: number = DEFAULT_BUILD_DISK_BYTES, nonce?: string, uniq: string | undefined = nonce, stable?: string, lockDir = "/etc/tugra/builds", limitMib?: number | null): string[] {
  const need = Math.max(1, Math.round(diskNeedBytes));
  const own = buildCgroupName(version, uniq);
  if (stable !== undefined && !/^c[a-f0-9]{24}$/.test(stable)) throw new Error("build-cap: invalid stable cgroup name");
  if (!/^[A-Za-z0-9_./-]+$/.test(lockDir)) throw new Error("build-cap: invalid lock directory");
  // fd 8 holds the app's slot until the build is measured (fd 9 is the checkout's own lock). No flock, no lock directory or a slot
  // that is taken: this build gets its own cgroup.
  const choose = stable
    ? [
        `if command -v flock >/dev/null 2>&1 && mkdir -p ${lockDir} 2>/dev/null; then exec 8>>${lockDir}/.cg-${stable}.lock; if flock -n 8; then TUGRA_BCG=${stable}; else exec 8>&-; echo "TUGRA: another build of this app is running; this one does not reuse cached build steps"; fi; fi`,
      ]
    : [];
  const guard = `printf %s '${helperB64(buildGuardHostScript(limitMib))}' | base64 -d | bash 2>&1`;
  const disk = `printf %s "$TUGRA_BC" | sed -n 's/.*TUGRA_DISK avail=\\([0-9]*\\).*/\\1/p' | head -n 1`;
  const gib = (v: string) => `$(tugra_gb ${v})`;
  return [
    `TUGRA_BCG=${own}`,
    ...choose,
    "export TUGRA_BCG",
    `TUGRA_CGP=""; tugra_gb() { awk -v b="$1" 'BEGIN{printf "%.1f", b/1073741824}'; }`,
    `TUGRA_BC=$([ -n "\${TUGRA_AGENT_IMAGE:-}" ] && ${guard}) || true`,
    `TUGRA_DA=$(${disk})`,
    `if [ -n "$TUGRA_DA" ] && [ "$TUGRA_DA" -lt ${need} ]; then echo "TUGRA: low disk: ${gib('"$TUGRA_DA"')} GB free, the build needs ~${gib(String(need))} GB; removing the unused build cache and untagged images (no volumes, no containers, no tagged images)"; docker builder prune -af >/dev/null 2>&1 || true; docker image prune -f >/dev/null 2>&1 || true; TUGRA_BC=$(${guard}) || true; TUGRA_DA=$(${disk}); if [ -n "$TUGRA_DA" ] && [ "$TUGRA_DA" -lt ${need} ]; then echo "TUGRA: not enough disk space to build: needs ~${gib(String(need))} GB, ${gib('"$TUGRA_DA"')} GB free after cleanup. Free some space on the server and deploy again."; exit 1; fi; echo "TUGRA: ${gib('"$TUGRA_DA"')} GB free after cleanup"; fi`,
    `case "$TUGRA_BC" in *TUGRA_CGBUSY*) echo "TUGRA: an earlier build of this app is still running processes; this one does not reuse cached build steps"; TUGRA_BCG=${own} ;; esac`,
    `case "$TUGRA_BC" in *"TUGRA_BUILDCAP ok max="*) TUGRA_CGP="--cgroup-parent=${BUILD_SLICE}/$TUGRA_BCG "; TUGRA_BM=$(printf %s "$TUGRA_BC" | sed -n 's/.*TUGRA_BUILDCAP ok max=\\([0-9]*\\).*/\\1/p' | head -n 1); echo "TUGRA: build memory capped at $((\${TUGRA_BM:-0} / 1048576)) MiB, low CPU and disk priority" ;; *) echo "TUGRA: build limits not applied ($(printf %s "$TUGRA_BC" | grep -oE 'TUGRA_BUILDCAP skip=[a-z0-9-]*|TUGRA_HOST_UNAVAILABLE reason=[a-z-]*' | head -n 1))" ;; esac`,
    ...buildFailedFunction(nonce),
  ];
}

/**
 * Print how big the image `tag` is. `docker image inspect .Size` does not mean the same on every server: the unpacked layers with Docker's classic
 * image store, the packed (compressed) content with the containerd one, so it jumps when a server changes store. The unpacked size is read from
 * the layers of the image's history, which both stores answer alike; the packed one is printed only where the server keeps it.
 */
export function imageMeasureSteps(tag: string): string[] {
  return [
    `TUGRA_IB=$(docker history --human=false --format '{{.Size}}' ${tag} 2>/dev/null | awk '/^[0-9]+$/ { n += $1 } END { printf "%.0f", n }') || true; case "$TUGRA_IB" in ''|0|*[!0-9]*) ;; *) echo "TUGRA_IMAGE_BYTES=$TUGRA_IB" ;; esac`,
    `TUGRA_IE=$(docker info --format '{{.ServerVersion}} {{json .DriverStatus}}' 2>/dev/null) || true`,
    `case "$TUGRA_IE" in *io.containerd.snapshotter*) TUGRA_IS=containerd; TUGRA_IC=$(docker image inspect -f '{{.Size}}' ${tag} 2>/dev/null) || true; case "$TUGRA_IC" in ''|*[!0-9]*) ;; *) echo "TUGRA_IMAGE_CONTENT_BYTES=$TUGRA_IC" ;; esac ;; *) TUGRA_IS=classic ;; esac`,
    `if [ -n "$TUGRA_IE" ]; then echo "TUGRA_IMAGE_ENGINE=\${TUGRA_IE%% *}/$TUGRA_IS"; fi`,
  ];
}

/**
 * The deploy-script lines AFTER a successful build of `tag`: print the build's peak memory and the image size as markers, then
 * (with the deploy's nonce, which build output cannot know) that the build is over, so the hub frees the host's build slot while the deploy
 * goes on to cut over, soak and check health.
 */
export function buildMeasureSteps(tag: string, nonce?: string): string[] {
  return [
    `if [ -n "$TUGRA_CGP" ]; then TUGRA_PK=$(printf %s '${helperB64(buildPeakHostScript(null))}' | base64 -d | bash 2>&1 | sed -n 's/^TUGRA_PEAK \\([0-9]*\\)$/\\1/p' | head -n 1) || true; [ -z "$TUGRA_PK" ] || echo "TUGRA_BUILD_PEAK=$TUGRA_PK"; fi`,
    ...imageMeasureSteps(tag),
    "exec 8>&-", // the app's slot is free for its next build: the rest of the deploy builds nothing
    ...(isMarkNonce(nonce) ? [`echo "TUGRA_BUILD_DONE=${nonce}"`] : []),
  ];
}

const lastNumber = (re: RegExp, output: string): number | null => {
  let m: RegExpExecArray | null;
  let last: string | null = null;
  const g = new RegExp(re.source, "gm");
  while ((m = g.exec(output)) !== null) last = m[1];
  if (last === null) return null;
  const n = Number(last);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** The build's peak memory from a deploy's output (the LAST marker: ours comes after everything the build itself printed). */
export function parseBuildPeak(output: string): number | null {
  return lastNumber(/^TUGRA_BUILD_PEAK=(\d{1,15})\s*$/, output ?? "");
}

/** The built image's unpacked size from a deploy's output (the LAST marker). */
export function parseImageBytes(output: string): number | null {
  return lastNumber(/^TUGRA_IMAGE_BYTES=(\d{1,15})\s*$/, output ?? "");
}

/** The Docker version and image store that held the image, e.g. `29.1.3/containerd`. */
export const IMAGE_ENGINE_RE = /^TUGRA_IMAGE_ENGINE=([0-9A-Za-z][0-9A-Za-z.+~_-]{0,39}\/(?:containerd|classic))\s*$/;

/** The size columns of a deployment row (each null = not measured). */
export interface ImageMeasure {
  /** The image's unpacked layers: means the same with every Docker version and image store. */
  imageBytes: number | null;
  /** Its packed (compressed) content, where the server keeps it next to the unpacked layers. */
  imageContentBytes: number | null;
  imageEngine: string | null;
}

/** What a deploy measured. A packed size that is not smaller than the unpacked one is another kind of number: left out. */
export function imageMeasureOf(m: Partial<ImageMeasure>): ImageMeasure {
  const imageBytes = m.imageBytes ?? null;
  const packed = m.imageContentBytes ?? null;
  return { imageBytes, imageContentBytes: imageBytes !== null && packed !== null && packed < imageBytes ? packed : null, imageEngine: imageBytes !== null ? (m.imageEngine ?? null) : null };
}

/** The image measurements in a deploy's output (the LAST marker of each kind). */
export function parseImageMeasure(output: string): ImageMeasure {
  const engine = (output ?? "").split("\n").reduce<string | null>((last, l) => IMAGE_ENGINE_RE.exec(l)?.[1] ?? last, null);
  return imageMeasureOf({ imageBytes: parseImageBytes(output), imageContentBytes: lastNumber(/^TUGRA_IMAGE_CONTENT_BYTES=(\d{1,15})\s*$/, output ?? ""), imageEngine: engine });
}

const MARK_LINE = (kind: string) => new RegExp(`^TUGRA_${kind}=([a-z_]{1,32}):([0-9a-f]{16,64})\\s*$`, "gm");

/**
 * The failure reason a deploy's output names: the LAST `TUGRA_FAILURE=<reason>:<nonce>` line whose reason is known AND whose nonce is
 * this deploy's own. A line without the nonce (a build printing its own) is ignored; with no nonce to check there is no answer.
 */
export function parseFailureReason(output: string, nonce: string | null | undefined): FailureReason | null {
  if (!isMarkNonce(nonce)) return null;
  let last: FailureReason | null = null;
  for (const m of (output ?? "").matchAll(MARK_LINE("FAILURE"))) {
    if (m[2] === nonce && (FAILURE_REASONS as readonly string[]).includes(m[1])) last = m[1] as FailureReason;
  }
  return last;
}

/** The evidence a failed deploy's output names (`TUGRA_EVIDENCE=<kind>:<nonce>`, same nonce rule as {@link parseFailureReason}). */
export function parseFailureEvidence(output: string, nonce: string | null | undefined): FailureEvidence | null {
  if (!isMarkNonce(nonce)) return null;
  let last: FailureEvidence | null = null;
  for (const m of (output ?? "").matchAll(MARK_LINE("EVIDENCE"))) {
    if (m[2] === nonce && (FAILURE_EVIDENCE as readonly string[]).includes(m[1])) last = m[1] as FailureEvidence;
  }
  return last;
}

/** Both at once, parsed from the FULL output (before any display truncation). */
export function parseFailureInfo(output: string, nonce: string | null | undefined): FailureInfo {
  return { reason: parseFailureReason(output, nonce), evidence: parseFailureEvidence(output, nonce) };
}

/**
 * The deploy log of a failed deploy with its reason (or evidence) in it. The agent keeps only the head of a long build's output, so the
 * line the host printed at the END can be missing from the stored log while the live stream saw it: add the plain line (no numbers) then.
 */
export function withFailureNote(output: string, info: FailureInfo, nonce: string | null | undefined): string {
  if (!isMarkNonce(nonce)) return output;
  const have = parseFailureInfo(output, nonce);
  let out = output;
  if (info.reason === "build_oom" && have.reason !== "build_oom") out += `\n${OOM_LOG_LEAD}${OOM_LOG_TAIL}\nTUGRA_FAILURE=build_oom:${nonce}`;
  else if (!info.reason && info.evidence === "oom_kill" && have.evidence !== "oom_kill") out += `\n${KILL_LOG_LEAD}; the build failed, so the kill may not be why\nTUGRA_EVIDENCE=oom_kill:${nonce}`;
  return out;
}
