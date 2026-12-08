/**
 * Is "skip the rebuild when a push brings no change" offered by this release? It is NOT: while this is false
 *  - the webhook never asks for a skip decision, so every push deploys;
 *  - `PUT /apps/:id/skip-unchanged-push` answers 409 "not available yet";
 *  - the app view still returns `skipUnchangedPush`, but as false, with `skipUnchangedPushAvailable: false`, and the web checkbox is hidden.
 * All the supporting work stays (the serving pointer, the finalizer locks, the per-invocation checkout, the dispatched-spec fingerprint and the
 * decision itself in ApplicationsService.pushMatchesRunning): only the switch is off. What must be done before it is turned on again is tracked
 * in the Tugra master plan, "Tugra ana plan G-Akış" (Mizan): cancelled-rollout fingerprint invalidation, commit-identity detection for unproven
 * context mounts and uninspected (repository) Dockerfiles, proxy reconciliation before a skip, and a failed certificate lookup in the comparison render.
 */
export const SKIP_UNCHANGED_PUSH_AVAILABLE = false;

/** The one place the switch is read (a function, so a test can turn the decision on to exercise it). */
export function isSkipUnchangedPushAvailable(): boolean {
  return SKIP_UNCHANGED_PUSH_AVAILABLE;
}
