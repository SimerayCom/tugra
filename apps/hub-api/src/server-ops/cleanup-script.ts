/**
 * Pure builder for the server-wide Docker cleanup command.
 *
 * Scoped and rollback-safe by design. It NEVER runs `docker system prune` and NEVER prunes containers,
 * networks or tagged images, because each of those strands something Tugra still needs:
 *   - `docker system prune`/container prune removes stopped managed containers → a later Start fails.
 *   - `docker network prune` removes a network whose members are all stopped → Start fails "network not found".
 *   - `docker image prune -a` (even age-filtered) removes unused TAGGED images; an app's retained rollback
 *     tags (tugra_<id>:<deployId>) are unused and the `until=` filter keys on the image's *build* date
 *     (an IMAGE app's upstream is often months old), so it would delete rollback targets the DB still lists.
 *
 * App image retention is the hub's job (keep-5 pruneImages per deploy + removal on app delete), NOT this
 * host-wide sweep. So the sweep only reclaims the generic, always-safe hogs:
 *   1. `docker image prune -f`        — dangling (untagged) layers from rebuilds; never a tagged rollback image.
 *   2. `docker builder prune -af`     — BuildKit cache older than the retention window; the big reclaim on a
 *      `--filter until`                 build host (only cost is a slower next build).
 * `volumes` (opt-in, default off) also prunes unused anonymous volumes (only what carries
 * docker's own label for them, so a named/managed volume stays on every engine) — destructive, so it stays an explicit choice. Only the automatic
 * runs use it: a cleanup a person approves removes the volumes on its list one by one (cleanup-volumes.ts).
 *
 * Steps run best-effort (each `|| rc=1`), so one hiccup (a concurrent prune, an unsupported builder) never
 * aborts the rest; the overall exit is non-zero only if a step actually failed.
 */
import { LOG_STORE_ROOT } from "@tugra/shared";

const DEFAULT_RETENTION_HOURS = 168; // keep BuildKit cache from the last 7 days (recent apps' build speed)
const MAX_RETENTION_HOURS = 24 * 365;
/** BuildKit cache kept by size after the age sweep (GB). */
export const BUILD_CACHE_KEEP_GB = 10;
/** systemd journal kept on the host (MB). */
export const JOURNAL_KEEP_MB = 500;

/**
 * Host-side journal trim (runs in the host namespaces: the agent container has no journalctl). Rotating first matters: vacuum
 * only drops archived files, so without it the active journal (often all of it) is never touched. Best effort.
 */
export function buildJournalVacuumScript(keepMb: number | null = JOURNAL_KEEP_MB): string {
  const mb = keepMb == null || !Number.isFinite(keepMb) ? JOURNAL_KEEP_MB : Math.min(JOURNAL_KEEP_MB_MAX, Math.max(JOURNAL_KEEP_MB_MIN, Math.floor(keepMb)));
  return `command -v journalctl >/dev/null 2>&1 || exit 0; journalctl --rotate >/dev/null 2>&1; journalctl --vacuum-size=${mb}M 2>&1 | tail -1`;
}

/** The argument of the agent's `host.journal-vacuum` catalog operation (protocol v3): the same limit buildJournalVacuumScript would use. */
export function journalVacuumArgs(keepMb: number | null = JOURNAL_KEEP_MB): Record<string, string> {
  const mb = keepMb == null || !Number.isFinite(keepMb) ? JOURNAL_KEEP_MB : Math.min(JOURNAL_KEEP_MB_MAX, Math.max(JOURNAL_KEEP_MB_MIN, Math.floor(keepMb)));
  return { keepMb: String(mb) };
}

/**
 * Give a Tugra container's image its tag back when the tag went missing while the image stayed (4 Dec 2026: the Docker 29
 * engine upgrade dropped the second tag of images that also had their old Coolify name, so rollback and recreate found
 * "no such image"). Only `docker tag <the container's own image id> <the name it was started with>`: it adds a name,
 * never removes or changes an image, and only for names in Tugra's own `tugra_<id>:<version>` namespace.
 */
export const RETAG_RUNNING_IMAGES =
  "for c in $(docker ps -aq --filter name=tugra_); do ref=$(docker inspect -f '{{.Config.Image}}' \"$c\" 2>/dev/null) || continue; " +
  "case \"$ref\" in tugra_*:*) ;; *) continue;; esac; docker image inspect \"$ref\" >/dev/null 2>&1 && continue; " +
  "id=$(docker inspect -f '{{.Image}}' \"$c\") && docker tag \"$id\" \"$ref\" && echo \"TUGRA_RETAGGED $ref\"; done; true";

/**
 * The arguments of the agent's `cleanup.prune` catalog operation (protocol v3) for the same choices buildCleanupScript takes: the agent builds
 * that very script from them (agent/internal/opcatalog; both builders are held to packages/shared/fixtures/op-cleanup-prune.json).
 */
export function cleanupPruneArgs({ volumes, retentionHours = DEFAULT_RETENTION_HOURS, cacheKeepGb }: { volumes: boolean; retentionHours?: number; cacheKeepGb?: number | null }): Record<string, string> {
  const keepGb = cacheKeepGb == null || !Number.isFinite(cacheKeepGb) ? BUILD_CACHE_KEEP_GB : Math.min(BUILD_CACHE_KEEP_GB_MAX, Math.max(BUILD_CACHE_KEEP_GB_MIN, Math.floor(cacheKeepGb)));
  const hours = Number.isFinite(retentionHours) ? Math.min(MAX_RETENTION_HOURS, Math.max(1, Math.floor(retentionHours))) : DEFAULT_RETENTION_HOURS;
  return { volumes: volumes ? "true" : "false", retentionHours: String(hours), cacheKeepGb: String(keepGb) };
}

/** The bounds a server's own build cache limit is held to (GB). 0 would empty the cache on every run. */
export const BUILD_CACHE_KEEP_GB_MIN = 1;
export const BUILD_CACHE_KEEP_GB_MAX = 500;
/** The bounds a server's own journal limit is held to (MB). */
export const JOURNAL_KEEP_MB_MIN = 50;
export const JOURNAL_KEEP_MB_MAX = 20_000;

export function buildCleanupScript({
  volumes,
  retentionHours = DEFAULT_RETENTION_HOURS,
  cacheKeepGb,
}: {
  volumes: boolean;
  retentionHours?: number;
  /** The server's own build cache limit (GB); null or absent = {@link BUILD_CACHE_KEEP_GB}. */
  cacheKeepGb?: number | null;
}): string {
  const keepGb = cacheKeepGb == null || !Number.isFinite(cacheKeepGb) ? BUILD_CACHE_KEEP_GB : Math.min(BUILD_CACHE_KEEP_GB_MAX, Math.max(BUILD_CACHE_KEEP_GB_MIN, Math.floor(cacheKeepGb)));
  const hours = Number.isFinite(retentionHours)
    ? Math.min(MAX_RETENTION_HOURS, Math.max(1, Math.floor(retentionHours)))
    : DEFAULT_RETENTION_HOURS;
  const steps = [
    RETAG_RUNNING_IMAGES,
    "docker image prune -f",
    `docker builder prune -af --filter until=${hours}h`,
    // A size cap on top of the age filter: a server that builds every day never has cache older than the window, so the age
    // filter alone let it grow to 40-70 GB (4 Dec 2026). The newest cache up to the cap stays (fast rebuilds), the rest goes.
    `docker builder prune -af --keep-storage ${keepGb}GB`,
  ];
  // By the label docker gives a volume without a name: engines before 23 would remove unused named volumes as well. Those engines do not
  // set the label, so nothing is removed there.
  if (volumes) steps.push("docker volume prune -f --filter label=com.docker.volume.anonymous");
  return `rc=0; ${steps.map((s) => `${s} || rc=1`).join("; ")}; exit $rc`;
}

/** One row of `docker system df` — docker's own human sizes are surfaced as-is (no re-parsing to bytes). */
export interface DiskUsageRow {
  totalCount: number;
  active: number;
  size: string;
  reclaimable: string;
}
export interface DiskUsage {
  images: DiskUsageRow;
  containers: DiskUsageRow;
  volumes: DiskUsageRow;
  buildCache: DiskUsageRow;
  /** Bytes of logs on the server (containers, system journal, the app logs Tugra keeps), or null when they could not be measured. */
  logsBytes: number | null;
}

/** `docker system df` as one JSON object per line (Images / Containers / Local Volumes / Build Cache). Fixed
 *  command, no user input → no injection surface; single-quoted so the shell leaves the Go-template braces. */
export function buildDiskUsageScript(): string {
  return "docker system df --format '{{json .}}'";
}

/**
 * (on the host) What logs take: the container log files, the journal and the app logs Tugra keeps. Prints nothing when Docker's containers
 * directory is not there, so a server that keeps its logs elsewhere is "not measured" and never "0".
 */
export function buildLogsUsageScript(): string {
  return [
    `root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null); [ -n "$root" ] || root=/var/lib/docker`,
    `[ -d "$root/containers" ] || exit 0`,
    `kb=$({ find "$root/containers" -type f -name '*-json.log*' -exec du -k {} + ; for d in /var/log/journal /run/log/journal ${LOG_STORE_ROOT}; do [ -d "$d" ] && du -sk "$d"; done; } 2>/dev/null | awk '{ s += $1 } END { printf "%.0f", s }')`,
    `echo "TUGRA_LOGS kb=$kb"`,
  ].join("\n");
}

export function parseLogsUsage(output: string): number | null {
  const m = /^TUGRA_LOGS kb=(\d{1,15})$/m.exec(output);
  return m ? Number(m[1]) * 1024 : null;
}

const ZERO_ROW: DiskUsageRow = { totalCount: 0, active: 0, size: "0B", reclaimable: "0B" };

/** Parse `docker system df --format '{{json .}}'`. Each line is a JSON object of STRING fields
 *  (TotalCount/Active/Size/Reclaimable; Reclaimable like "800MB (66%)"). Bad lines are skipped and any
 *  missing category defaults to zero, so the result always has all four rows. */
export function parseDiskUsage(output: string): DiskUsage {
  const result: DiskUsage = { images: { ...ZERO_ROW }, containers: { ...ZERO_ROW }, volumes: { ...ZERO_ROW }, buildCache: { ...ZERO_ROW }, logsBytes: null };
  const byType: Record<string, Exclude<keyof DiskUsage, "logsBytes">> = { Images: "images", Containers: "containers", "Local Volumes": "volumes", "Build Cache": "buildCache" };
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const key = typeof obj.Type === "string" ? byType[obj.Type] : undefined;
    if (!key) continue;
    result[key] = {
      totalCount: toInt(obj.TotalCount),
      active: toInt(obj.Active),
      size: typeof obj.Size === "string" ? obj.Size : "0B",
      // drop docker's trailing " (NN%)" from Reclaimable → just the size.
      reclaimable: typeof obj.Reclaimable === "string" ? obj.Reclaimable.replace(/\s*\([^)]*\)\s*$/, "").trim() : "0B",
    };
  }
  return result;
}

function toInt(v: unknown): number {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : 0;
}
