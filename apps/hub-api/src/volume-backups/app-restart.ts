import type { QuiesceReport } from "./volume-backup-script";

/**
 * What became of the containers a volume backup stopped, kept apart from how the backup itself ended. On the row, null: nothing was stopped,
 * or the row is older than this.
 *  - WAITING: the run was sent and nobody has said yet whether they are up again;
 *  - STARTED: they are up;
 *  - DOWN: at least one of them did not start;
 *  - CLOSED: the server has nothing left to start for this run, and did not say who started them;
 *  - SKIPPED: left alone on purpose: the app was stopped, deployed again or moved since.
 */
export const APP_RESTART = ["WAITING", "STARTED", "DOWN", "CLOSED", "SKIPPED"] as const;
export type AppRestart = (typeof APP_RESTART)[number];
/** Still to be looked after. */
export const RESTART_OPEN: AppRestart[] = ["WAITING", "DOWN"];

/** The stored word as this hub knows it; anything else (a newer hub's) says nothing. */
export const appRestartOf = (v: string | null | undefined): AppRestart | null => APP_RESTART.find((s) => s === v) ?? null;

/** The state after a run that ended by itself with exit 0: every container it had stopped is up again, or it would have ended with another code. */
export const restartAfterSuccess = (r: QuiesceReport): AppRestart | null => (r.stopped === 0 ? null : "STARTED");

/** The state after the recovery of a failed run answered: `run` is what the run itself had said. */
export function restartAfterRecovery(run: QuiesceReport, recovery: QuiesceReport, runId: string): AppRestart | null {
  const own = recovery.recovered.get(runId);
  if (own !== undefined) return own ? "STARTED" : "DOWN";
  return run.stopped ? "STARTED" : null; // no marker is left: the run had started them itself, or never came to stop anything
}
