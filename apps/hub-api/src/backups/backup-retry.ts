/**
 * When a scheduled backup is tried again, and when it waits for maintenance to end.
 *
 * A scheduled backup that fails is tried again after {@link BACKUP_RETRY_DELAYS_MIN} (one delay per retry). The failure notice says
 * when the next try is, and the first success afterwards sends the usual recovery notice, worded as "retried and succeeded".
 *
 * A scheduled backup that comes due while its server is in maintenance (a reboot under way, the agent away, or the host back from a
 * reboot only moments ago) is not run and not recorded as failed: it waits {@link MAINTENANCE_WAIT_MIN} and looks again, up to
 * {@link MAINTENANCE_MAX_WAITS} times. After that it runs anyway, so a server that never leaves "maintenance" still gets its
 * backup tried, and fails loudly if it cannot.
 */
export const BACKUP_RETRY_DELAYS_MIN = [10, 30] as const;
export const MAINTENANCE_WAIT_MIN = 10;
export const MAINTENANCE_MAX_WAITS = 12;
/** A host that came back from a reboot this recently is still starting its containers. */
export const SETTLE_AFTER_BOOT_MS = 5 * 60_000;

/** Minutes until the next try after the `attempt`-th failed run (0 = the scheduled run itself), or null when none is left. */
export function retryDelayMin(attempt: number): number | null {
  return attempt >= 0 && attempt < BACKUP_RETRY_DELAYS_MIN.length ? BACKUP_RETRY_DELAYS_MIN[attempt] : null;
}

export type MaintenanceHold = "agent_offline" | "reboot" | "settling";

/** Why a server should not take a backup right now, or null. Pure: the caller reads the facts. */
export function maintenanceHold(
  facts: { online: boolean; rebootActive: boolean; lastAgentBackAt: Date | null },
  now = new Date(),
): MaintenanceHold | null {
  if (facts.rebootActive) return "reboot";
  if (!facts.online) return "agent_offline";
  if (facts.lastAgentBackAt && now.getTime() - facts.lastAgentBackAt.getTime() < SETTLE_AFTER_BOOT_MS) return "settling";
  return null;
}

/** What a scheduled run carries from one try to the next. */
export interface RetryState {
  attempt: number;
  waits: number;
}

export function retryState(data: { attempt?: unknown; waits?: unknown } | undefined): RetryState {
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
  return { attempt: n(data?.attempt), waits: n(data?.waits) };
}
