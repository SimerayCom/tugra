import { MonitorStatus } from "@prisma/client";

export interface MonitorState {
  status: MonitorStatus;
  failCount: number;
  downCount: number;
  /** Consecutive good checks seen while DOWN (recovery hysteresis); 0 whenever the monitor is not recovering. */
  recoverCount: number;
}

export interface Transition extends MonitorState {
  important: boolean;
}

/** Default number of consecutive good checks that confirm a recovery (the column default). */
export const DEFAULT_RECOVERY_CHECKS = 2;
export const MAX_RECOVERY_CHECKS = 10;

/**
 * Uptime-Kuma-style state machine: a failure becomes PENDING until `retries`
 * are exhausted, then DOWN. Only UP↔DOWN edges are "important" (notify-worthy);
 * resendEvery re-flags long-running DOWNs.
 *
 * Recovery is symmetric to going down: a DOWN monitor only becomes UP (and only then sends
 * "recovered") after `recoveryChecks` consecutive good checks. Until then it stays DOWN — no new public
 * state — with its failure counters untouched, so a failure in the middle of a recovery restarts the
 * count silently instead of re-announcing DOWN. `recoveryChecks: 1` is the old single-check recovery.
 * `freshEvidence: false` marks a good result that repeats evidence already counted: it leaves a recovery where it was.
 */
export function nextState(
  prev: MonitorState,
  up: boolean,
  opts: { retries: number; resendEvery: number; recoveryChecks: number; freshEvidence?: boolean },
): Transition {
  if (up) {
    if (prev.status === MonitorStatus.DOWN) {
      // The same evidence seen again (a metric check that reads the sample an earlier check already judged) is no new good check.
      if (opts.freshEvidence === false) return { ...prev, important: false };
      const recoverCount = prev.recoverCount + 1;
      if (recoverCount < Math.max(1, opts.recoveryChecks)) {
        // Still recovering: keep DOWN and the failure counters, not notify-worthy.
        return {
          status: MonitorStatus.DOWN,
          failCount: prev.failCount,
          downCount: prev.downCount,
          recoverCount,
          important: false,
        };
      }
      return { status: MonitorStatus.UP, failCount: 0, downCount: 0, recoverCount: 0, important: true };
    }
    return { status: MonitorStatus.UP, failCount: 0, downCount: 0, recoverCount: 0, important: false };
  }

  const failCount = prev.failCount + 1;
  // A DOWN monitor stays DOWN on a failure (even if `retries` was raised meanwhile): falling back to PENDING
  // would announce a second DOWN later.
  if (failCount > opts.retries || prev.status === MonitorStatus.DOWN) {
    const downCount = prev.downCount + 1;
    let important = prev.status !== MonitorStatus.DOWN; // first time down
    if (!important && opts.resendEvery > 0 && downCount % opts.resendEvery === 0) {
      important = true;
    }
    return { status: MonitorStatus.DOWN, failCount, downCount, recoverCount: 0, important };
  }

  return {
    status: MonitorStatus.PENDING,
    failCount,
    downCount: prev.downCount,
    recoverCount: 0,
    important: false,
  };
}

export function uptimePercent(upCount: number, total: number): number {
  return total > 0 ? Math.round((upCount / total) * 10000) / 100 : 0;
}
