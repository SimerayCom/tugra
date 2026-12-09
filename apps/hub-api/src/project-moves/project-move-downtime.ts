import type { ProjectMoveDowntime } from "@tugra/shared";
import type { StoredDowntime, StoredPlan } from "./project-move-state";

/**
 * The outage a project move measures, kept in the stored plan as it happens (a hub restart resumes with it). All pure: the runner passes the
 * clock. The first stop and the first serve of an app stand (an app a restart policy brought back and the move stopped again keeps its first stop).
 */

const book = (plan: StoredPlan): StoredDowntime => (plan.downtime ??= { apps: {} });

/** The writers' freeze begins (the deadline was set). */
export function markFreezeStart(plan: StoredPlan, now: Date): void {
  const d = book(plan);
  d.freezeStartedAt ??= now.toISOString();
}

/** The apps are back (or were started again by a rollback): the database freeze is over. */
export function markFreezeEnd(plan: StoredPlan, now: Date): void {
  const d = plan.downtime;
  if (d?.freezeStartedAt && !d.freezeEndedAt) d.freezeEndedAt = now.toISOString();
}

/** The move confirmed this app's writers stopped. */
export function markStopped(plan: StoredPlan, appId: string, now: Date): void {
  const d = book(plan);
  d.apps[appId] ??= { stoppedAt: now.toISOString() };
}

/** The app serves again. Only an app the move stopped has an entry to close. */
export function markServed(plan: StoredPlan, appId: string, now: Date): void {
  const a = plan.downtime?.apps[appId];
  if (a && !a.servedAt) a.servedAt = now.toISOString();
}

const secondsBetween = (from: string, to: string): number => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));

/** The report's view of what was recorded; undefined when nothing was. `total` runs from the first stop to the last serve, and is null while an app is still down. */
export function downtimeOf(d: StoredDowntime | undefined, nameOf: (appId: string) => string): ProjectMoveDowntime | undefined {
  if (!d) return undefined;
  const apps = Object.entries(d.apps).map(([id, a]) => ({ itemRef: id, name: nameOf(id), stoppedAt: a.stoppedAt, servedAt: a.servedAt ?? null, seconds: a.servedAt ? secondsBetween(a.stoppedAt, a.servedAt) : null }));
  if (apps.length === 0 && !d.freezeStartedAt) return undefined;
  const allBack = apps.length > 0 && apps.every((a) => a.servedAt);
  const first = apps.map((a) => a.stoppedAt).sort()[0];
  const last = apps.map((a) => a.servedAt).sort().pop();
  return {
    apps,
    totalSeconds: allBack && first && last ? secondsBetween(first, last) : null,
    ...(d.freezeStartedAt ? { databaseFreeze: { startedAt: d.freezeStartedAt, endedAt: d.freezeEndedAt ?? null, seconds: d.freezeEndedAt ? secondsBetween(d.freezeStartedAt, d.freezeEndedAt) : null } } : {}),
  };
}
