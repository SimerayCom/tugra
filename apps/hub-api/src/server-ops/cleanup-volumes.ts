import { ANONYMOUS_LABEL, VOLUME_CREATED_RE } from "./volume-script";

/**
 * The unused volumes a person approves by name. `docker volume prune` removes whatever is unused at that moment, which can be another volume
 * than the ones on the list, so an approved cleanup removes the listed volumes one by one, each only while it is still the one that was seen.
 */

export interface CleanupVolume {
  name: string;
  /** Docker's own text for the time it was made; with the name it tells this volume from a later one. */
  createdAt: string;
}

/** The most volumes one approval holds; the rest waits for the next look. */
export const CLEANUP_VOLUMES_MAX = 200;
const MARK = "TUGRA_VOL_CANDS";
const NAME_RE = /^[0-9a-f]{64}$/;

/** Read-only: the anonymous local volumes that no container has, with the time each was made. */
export function buildCleanupVolumesScript(): string {
  return [
    // an inspect also fails for a volume that went away since it was listed: read again
    `n=0; while :; do`,
    `  n=$((n+1)); [ $n -le 3 ] || exit 1`,
    `  V=$(docker volume ls -q --filter dangling=true --filter driver=local --filter label=${ANONYMOUS_LABEL}) || exit 1`,
    `  L=; [ -z "$V" ] || L=$(docker volume inspect -f '{{.Name}} {{.CreatedAt}}' $V 2>/dev/null) || continue`,
    `  break`,
    `done`,
    `L=$(printf '%s\\n' "$L" | grep -E '^[0-9a-f]{64} [0-9]{4}-')`,
    `echo "${MARK} $(printf '%s' "$L" | grep -c .)"`,
    `printf '%s\\n' "$L" | head -n ${CLEANUP_VOLUMES_MAX}`,
    `echo ${MARK}_END`,
  ].join("\n");
}

/** null: the list is missing or was cut, which is never a shorter list. */
export function parseCleanupVolumes(output: string): { total: number; candidates: CleanupVolume[] } | null {
  const lines = output.split("\n").map((l) => l.trim());
  const from = lines.findIndex((l) => new RegExp(`^${MARK} \\d+$`).test(l));
  const to = lines.indexOf(`${MARK}_END`);
  if (from < 0 || to < from) return null;
  const total = Number(lines[from]!.slice(MARK.length + 1));
  const rows = lines.slice(from + 1, to).filter(Boolean);
  if (rows.length !== Math.min(total, CLEANUP_VOLUMES_MAX)) return null;
  const candidates = rows
    .map((row) => {
      const [name = "", createdAt = ""] = row.split(" ");
      return { name, createdAt };
    })
    .filter((v) => NAME_RE.test(v.name) && VOLUME_CREATED_RE.test(v.createdAt)); // one that cannot be told apart later is not offered
  return { total, candidates };
}
