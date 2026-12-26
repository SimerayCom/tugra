import type { UpdateProgress } from "./dto";

export const UPDATE_STATUS_KEY = "instance:update:status";
/** Held from the moment an update is queued until the helper's last word (its TTL is only a backstop, shorter than a slow update). */
export const UPDATE_LOCK_KEY = "instance:update:lock";
export const UPDATE_QUEUE_KEY = "instance:update:queue";
/** `<token of the lease> <server id>`: that lease only replaces the agent of this server (none: only the updater). Absent or of another lease: everything may stop. */
export const UPDATE_SCOPE_KEY = "instance:update:scope";

const EMPTY_PROGRESS_FIELDS = { code: null, needBytes: null, haveBytes: null, path: null } as const;

/** Parse the Redis status blob into a UpdateProgress; "idle" when absent or unparseable. Pure. */
export function mapStatus(raw: string | null): UpdateProgress {
  if (!raw) return { phase: "idle", targetVersion: null, error: null, ...EMPTY_PROGRESS_FIELDS };
  try {
    const p = JSON.parse(raw) as Partial<Record<keyof UpdateProgress, unknown>>;
    const phases: UpdateProgress["phase"][] = ["idle", "queued", "pulling", "recreating", "done", "failed", "recovery_required"];
    const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    return {
      phase: typeof p.phase === "string" && (phases as string[]).includes(p.phase) ? (p.phase as UpdateProgress["phase"]) : "idle",
      targetVersion: str(p.targetVersion),
      error: str(p.error),
      code: str(p.code),
      needBytes: num(p.needBytes),
      haveBytes: num(p.haveBytes),
      path: str(p.path),
    };
  } catch {
    return { phase: "idle", targetVersion: null, error: null, ...EMPTY_PROGRESS_FIELDS };
  }
}
