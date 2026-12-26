import type { Deployment } from "@prisma/client";

/** What the time line of an app's versions is read from. */
export type SegmentRow = Pick<Deployment, "id" | "status" | "kind" | "createdAt" | "startedAt" | "buildFinishedAt" | "liveAt" | "durationMs" | "failureReason">;

/** From `from` (inclusive) to `to` (exclusive), ISO times: what the app's containers wrote then belongs to this deployment. */
export interface LogSegment {
  deploymentId: string;
  from: string;
  to: string;
}

/** Failures before any new container was started: the version that was serving wrote every line meanwhile. */
const BEFORE_START = new Set(["build_oom", "build_failed", "source_not_found", "registry_login"]);

const startOf = (d: SegmentRow): number => (d.startedAt ?? d.createdAt).getTime();
/** When a deployment ended (the end of time for one that still runs). */
export const deploymentEnd = (d: SegmentRow, now: Date): number => (d.status === "RUNNING" ? now.getTime() : (d.liveAt?.getTime() ?? startOf(d) + (d.durationMs ?? 0)));

/** The time a deployment's own containers can have written from and to, or null when it never started one. */
function ownTime(d: SegmentRow, builds: boolean, now: Date): { from: number; to: number } | null {
  if (d.status === "QUEUED") return null;
  // the new version starts when its build is over; until then the lines are the serving version's
  if (d.buildFinishedAt) return { from: d.buildFinishedAt.getTime(), to: deploymentEnd(d, now) };
  if (d.status !== "SUCCESS" && ((builds && d.kind !== "ROLLBACK") || BEFORE_START.has(d.failureReason ?? ""))) return null;
  return { from: startOf(d), to: deploymentEnd(d, now) };
}

/**
 * Which deployment the app's running lines belong to, over time. A version that went live owns the lines from its start until the next
 * one's; a deployment that failed owns only its own try, and the version before it has the lines again after that (when there was none, the
 * failed one keeps them: nothing else can be running). While two versions overlap in a cutover, the lines count as the newer one's: the
 * store does not say which of the two wrote a line. `rows` in any order; `builds`: the app's deployments build an image first.
 */
export function logSegments(rows: readonly SegmentRow[], builds: boolean, now: Date): LogSegment[] {
  const own = rows
    .map((d) => ({ d, t: ownTime(d, builds, now) }))
    .filter((x): x is { d: SegmentRow; t: { from: number; to: number } } => x.t !== null)
    .sort((a, b) => a.t.from - b.t.from || a.d.createdAt.getTime() - b.d.createdAt.getTime());
  const end = now.getTime() + 1;
  const cuts = [...new Set(own.flatMap((x) => [x.t.from, Math.min(x.t.to, end)]).concat(end))].sort((a, b) => a - b);
  const out: { deploymentId: string; from: number; to: number }[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const [from, to] = [cuts[i]!, cuts[i + 1]!];
    const begun = own.filter((x) => x.t.from <= from);
    const live = begun.filter((x) => x.d.status === "SUCCESS").at(-1);
    const attempt = begun.filter((x) => x.d.status !== "SUCCESS" && x.t.to > from).at(-1);
    const owner = attempt && (!live || attempt.t.from >= live.t.from) ? attempt : (live ?? begun.at(-1));
    if (!owner) continue;
    const id = owner.d.id;
    const last = out.at(-1);
    if (last && last.deploymentId === id && last.to === from) last.to = to;
    else out.push({ deploymentId: id, from, to });
  }
  return out.map((s) => ({ deploymentId: s.deploymentId, from: new Date(s.from).toISOString(), to: new Date(s.to).toISOString() }));
}

/** The deployment a stored line belongs to (compared as text, like the search on the server does); null = before the first one known. */
export function deploymentAt(segments: readonly LogSegment[], time: string): string | null {
  return segments.find((s) => s.from <= time && time < s.to)?.deploymentId ?? null; // segments never overlap
}
