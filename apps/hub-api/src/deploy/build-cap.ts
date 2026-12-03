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
 *  - Measure: after the build, the peak memory of the build's own cgroup (`memory.peak`) and the image size are printed as markers. The
 *    hub keeps them on the deployment and sizes the next build of the app from them (build-slots.ts admits it only when it fits).
 *
 * The slice name has no dash on purpose: systemd reads a dash in a slice name as nesting (`a-b.slice` lives under `a.slice`), while
 * BuildKit puts the steps at `/sys/fs/cgroup/<parent>/buildkit` literally. A dash-free name gives both the same directory (checked on
 * Docker 29 / cgroup v2 / systemd driver, as is the per-build child and its `memory.peak`).
 *
 * Fail-open for the cap and the measure: on a box where they cannot be set (cgroup v1, the cgroupfs driver, no systemd, the helper cannot
 * enter the host) the build runs as before and the log says why. The disk check stops a build only when it really read the free space.
 */
export const BUILD_SLICE = "tugrabuild.slice";
/** Memory left to the rest of the box when the cap is computed. */
export const BUILD_HEADROOM_MIB = 320;
/** The cap never goes below this, so a build on a box that is already short of memory still gets a fair try. */
export const BUILD_FLOOR_MIB = 768;
/** systemd's default CPUWeight/IOWeight is 100: a build gets a fifth of what a running app gets when both want the CPU or disk. */
export const BUILD_WEIGHT = 20;
/** The disk a build needs when the app has no image size on record yet. */
export const DEFAULT_BUILD_DISK_BYTES = 5 * 1024 ** 3;
/** A per-build cgroup left behind (a failed or killed build) is removed once it is this old and idle. */
const STALE_CG_MIN = 360;

/** The per-build cgroup name: `b` + the build's version, letters and digits only (a cuid, `carry-<id>`, a move's version). */
export function buildCgroupName(version: string): string {
  const v = version.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 48);
  return `b${v || "x"}`;
}

/** What the host runs before a build: print the free space of Docker's data root, then cap the slice. Markers only, never a value. */
export function buildGuardHostScript(): string {
  return [
    `root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null); [ -n "$root" ] || root=/var/lib/docker`,
    `da=$(df -P -k "$root" 2>/dev/null | awk 'NR==2{printf "%.0f", $4*1024}'); [ -n "$da" ] && echo "TUGRA_DISK avail=$da"`,
    `[ "$(docker info --format '{{.CgroupDriver}}/{{.CgroupVersion}}' 2>/dev/null)" = "systemd/2" ] || { echo "TUGRA_BUILDCAP skip=docker-cgroups"; exit 0; }`,
    `command -v systemctl >/dev/null 2>&1 || { echo "TUGRA_BUILDCAP skip=no-systemd"; exit 0; }`,
    `avail=$(awk '/^MemAvailable:/{printf "%.0f", $2*1024}' /proc/meminfo)`,
    `[ -n "$avail" ] || { echo "TUGRA_BUILDCAP skip=no-meminfo"; exit 0; }`,
    // a per-build cgroup of a build that failed or was killed: gone once old and idle (rmdir refuses a busy one)
    `for c in /sys/fs/cgroup/${BUILD_SLICE}/b*; do [ -d "$c" ] && [ -n "$(find "$c" -maxdepth 0 -mmin +${STALE_CG_MIN} 2>/dev/null)" ] && find "$c" -depth -type d -exec rmdir {} \\; 2>/dev/null; done; true`,
    `cur=$(cat /sys/fs/cgroup/${BUILD_SLICE}/memory.current 2>/dev/null || echo 0)`,
    `max=$((avail + cur - ${BUILD_HEADROOM_MIB} * 1048576))`,
    `[ "$max" -ge $((${BUILD_FLOOR_MIB} * 1048576)) ] || max=$((${BUILD_FLOOR_MIB} * 1048576))`,
    `systemctl set-property --runtime ${BUILD_SLICE} MemoryMax=$max MemorySwapMax=0 CPUWeight=${BUILD_WEIGHT} IOWeight=${BUILD_WEIGHT} >/dev/null 2>&1 || { echo "TUGRA_BUILDCAP skip=systemctl"; exit 0; }`,
    `echo "TUGRA_BUILDCAP ok max=$max"`,
  ].join("\n");
}

/** What the host runs after a build: the build cgroup's peak memory, then the cgroup is removed. */
export function buildPeakHostScript(cg: string): string {
  if (!/^b[a-z0-9]{1,48}$/.test(cg)) throw new Error("build-cap: invalid cgroup name");
  const dir = `/sys/fs/cgroup/${BUILD_SLICE}/${cg}`;
  return [
    `p=$(cat ${dir}/memory.peak 2>/dev/null); case "$p" in ''|*[!0-9]*) ;; *) echo "TUGRA_PEAK $p" ;; esac`,
    `[ -d ${dir} ] && find ${dir} -depth -type d -exec rmdir {} \\; 2>/dev/null; true`,
  ].join("\n");
}

const helperB64 = (script: string): string => Buffer.from(onHostNamespaces(script, { deadlineSec: 30 }), "utf8").toString("base64");

/**
 * The deploy-script lines BEFORE `docker build`: run the host check, clean up and re-check when the disk is short (stopping the deploy
 * when it stays short), and set `$TUGRA_CGP` to the `--cgroup-parent` flag (with a trailing space) or to "". The host helper travels
 * base64 (piped to bash), so none of its text (its own `docker run`, `docker rm -f`, labels) shows up as a line of the deploy script.
 */
export function buildGuardSteps(version: string, diskNeedBytes: number = DEFAULT_BUILD_DISK_BYTES): string[] {
  const need = Math.max(1, Math.round(diskNeedBytes));
  const cg = buildCgroupName(version);
  const guard = `printf %s '${helperB64(buildGuardHostScript())}' | base64 -d | bash 2>&1`;
  const disk = `printf %s "$TUGRA_BC" | sed -n 's/.*TUGRA_DISK avail=\\([0-9]*\\).*/\\1/p' | head -n 1`;
  const gib = (v: string) => `$(tugra_gb ${v})`;
  return [
    `TUGRA_CGP=""; tugra_gb() { awk -v b="$1" 'BEGIN{printf "%.1f", b/1073741824}'; }`,
    `TUGRA_BC=$([ -n "\${TUGRA_AGENT_IMAGE:-}" ] && ${guard}) || true`,
    `TUGRA_DA=$(${disk})`,
    `if [ -n "$TUGRA_DA" ] && [ "$TUGRA_DA" -lt ${need} ]; then echo "TUGRA: low disk: ${gib('"$TUGRA_DA"')} GB free, the build needs ~${gib(String(need))} GB; removing the unused build cache and untagged images (no volumes, no containers, no tagged images)"; docker builder prune -af >/dev/null 2>&1 || true; docker image prune -f >/dev/null 2>&1 || true; TUGRA_BC=$(${guard}) || true; TUGRA_DA=$(${disk}); if [ -n "$TUGRA_DA" ] && [ "$TUGRA_DA" -lt ${need} ]; then echo "TUGRA: not enough disk space to build: needs ~${gib(String(need))} GB, ${gib('"$TUGRA_DA"')} GB free after cleanup. Free some space on the server and deploy again."; exit 1; fi; echo "TUGRA: ${gib('"$TUGRA_DA"')} GB free after cleanup"; fi`,
    `case "$TUGRA_BC" in *"TUGRA_BUILDCAP ok max="*) TUGRA_CGP="--cgroup-parent=${BUILD_SLICE}/${cg} "; TUGRA_BM=$(printf %s "$TUGRA_BC" | sed -n 's/.*TUGRA_BUILDCAP ok max=\\([0-9]*\\).*/\\1/p' | head -n 1); echo "TUGRA: build memory capped at $((\${TUGRA_BM:-0} / 1048576)) MiB, low CPU and disk priority" ;; *) echo "TUGRA: build limits not applied ($(printf %s "$TUGRA_BC" | grep -oE 'TUGRA_BUILDCAP skip=[a-z0-9-]*|TUGRA_HOST_UNAVAILABLE reason=[a-z-]*' | head -n 1))" ;; esac`,
  ];
}

/** The deploy-script lines AFTER a successful `docker build` of `tag`: print the build's peak memory and the image size as markers. */
export function buildMeasureSteps(version: string, tag: string): string[] {
  const cg = buildCgroupName(version);
  return [
    `if [ -n "$TUGRA_CGP" ]; then TUGRA_PK=$(printf %s '${helperB64(buildPeakHostScript(cg))}' | base64 -d | bash 2>&1 | sed -n 's/^TUGRA_PEAK \\([0-9]*\\)$/\\1/p' | head -n 1) || true; [ -z "$TUGRA_PK" ] || echo "TUGRA_BUILD_PEAK=$TUGRA_PK"; fi`,
    `TUGRA_IB=$(docker image inspect -f '{{.Size}}' ${tag} 2>/dev/null || true); case "$TUGRA_IB" in ''|*[!0-9]*) ;; *) echo "TUGRA_IMAGE_BYTES=$TUGRA_IB" ;; esac`,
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

/** The built image's size from a deploy's output (the LAST marker). */
export function parseImageBytes(output: string): number | null {
  return lastNumber(/^TUGRA_IMAGE_BYTES=(\d{1,15})\s*$/, output ?? "");
}
