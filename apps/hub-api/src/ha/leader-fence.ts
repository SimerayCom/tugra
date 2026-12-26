/**
 * The last question before work leaves this process: is this copy still the leader?
 *
 * Without HUB_HA nothing arms the fence and the answer is always yes. With it, a copy whose lease ran out (the process was paused, the
 * database was out of reach) must not send another command: a second copy may already run the app. A timer ends such a process, but
 * after a pause other callbacks can run before that timer does, so the places where work leaves (agent frames, queue jobs, requests)
 * ask here first. The answer comes from the local clock and never waits.
 *
 * After a "no" the caller does nothing at all. It must not throw: the process is about to end, and an error would be written down as the
 * failure of a deploy or a backup that the next copy is already looking after.
 */
export class LeaderFence {
  private isValid: (() => boolean) | null = null;
  private onLost: (() => void) | null = null;

  /** From now on work leaves only while `isValid` says so; the first refusal calls `onLost` (which ends the process). */
  arm(isValid: () => boolean, onLost: () => void): void {
    this.isValid = isValid;
    this.onLost = onLost;
  }

  /** No more work leaves, whatever the lease says: used right before the lease is given back. */
  shut(): void {
    this.isValid = () => false;
    this.onLost = null;
  }

  /** Back to a hub that runs alone (tests). */
  disarm(): void {
    this.isValid = null;
    this.onLost = null;
  }

  open(): boolean {
    if (this.isValid === null || this.isValid()) return true;
    this.onLost?.();
    return false;
  }
}

/** One per process, like the process that it guards. */
export const leaderFence = new LeaderFence();
