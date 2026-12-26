import { DEPLOYMENT_STAGES, type Deployment, type DeploymentDetail, type DeploymentStage, type DeploymentStageTimings } from "./types";

export type TimelineStepKey = "queued" | "started" | "built" | "finished";
export type TimelineStepState = "done" | "active" | "pending" | "skipped";

export interface TimelineStep {
  key: TimelineStepKey;
  /** ISO timestamp when the step happened; null when it has not (yet) happened. */
  at: string | null;
  state: TimelineStepState;
}

export interface DeploymentTimeline {
  steps: TimelineStep[];
  /** createdAt → startedAt; null while still queued or when startedAt is unknown (legacy rows). */
  queueWaitMs: number | null;
  /** startedAt → finishedAt (durationMs); null while not finished. */
  runMs: number | null;
  /** startedAt → the image build was over; null when nothing was built or it is not known. */
  buildMs: number | null;
  /** The image build was over → finishedAt: starting the new version, its health check and the switch. Null until both are known. */
  rolloutMs: number | null;
  /** From the moment it was asked for to the end (queue wait + run); null until both are known. */
  totalMs: number | null;
}

/** The measured stages in the order they run, each with its share of the longest one (at least 1, so a short stage still shows). */
export function stageRows(t: DeploymentStageTimings | null | undefined): { stage: DeploymentStage; ms: number; percent: number }[] {
  const rows = DEPLOYMENT_STAGES.flatMap((stage) => {
    const ms = t?.ms?.[stage];
    return typeof ms === "number" ? [{ stage, ms }] : [];
  });
  const longest = Math.max(1, ...rows.map((r) => r.ms));
  return rows.map((r) => ({ ...r, percent: Math.max(1, Math.round((r.ms / longest) * 100)) }));
}

const TERMINAL = new Set(["SUCCESS", "FAILED", "CANCELLED"]);

/**
 * The status timeline of a deployment (queued → started → image built, when one was → finished), as pure data for the
 * detail page. Deterministic; a legacy row without startedAt shows the start step as skipped (unknown), never as a
 * fake timestamp, and a cancelled-while-queued row ends without a start.
 */
export function buildTimeline(d: Pick<Deployment, "status" | "createdAt" | "startedAt" | "durationMs" | "buildFinishedAt"> & Partial<Pick<DeploymentDetail, "finishedAt">>): DeploymentTimeline {
  const terminal = TERMINAL.has(d.status);
  const startedAt = d.startedAt ?? null;
  const finishedAt = d.finishedAt ?? null;
  const started: TimelineStep = {
    key: "started",
    at: startedAt,
    state: startedAt ? "done" : d.status === "QUEUED" ? "active" : terminal ? "skipped" : "active",
  };
  // A terminal row without a derivable finish time (cancelled while queued, hub-restart reap, legacy) shows the
  // step as unknown rather than a green "done" with no timestamp.
  const finished: TimelineStep = {
    key: "finished",
    at: finishedAt,
    state: terminal ? (finishedAt ? "done" : "skipped") : d.status === "RUNNING" ? "active" : "pending",
  };
  const createdMs = Date.parse(d.createdAt);
  const startedMs = startedAt ? Date.parse(startedAt) : NaN;
  const queueWaitMs = Number.isFinite(createdMs) && Number.isFinite(startedMs) ? Math.max(0, startedMs - createdMs) : null;
  const runMs = terminal && d.durationMs != null ? d.durationMs : null;
  const totalMs = queueWaitMs != null && runMs != null ? queueWaitMs + runMs : null;
  // Only a time inside this run counts: a deploy that was put back on the queue and started again may carry the earlier run's.
  const builtMs = d.buildFinishedAt ? Date.parse(d.buildFinishedAt) : NaN;
  const buildMs = builtMs >= startedMs && (runMs == null || builtMs - startedMs <= runMs) ? builtMs - startedMs : null;
  const rolloutMs = buildMs != null && runMs != null ? runMs - buildMs : null;
  const built: TimelineStep[] = buildMs != null ? [{ key: "built", at: d.buildFinishedAt ?? null, state: "done" }] : [];
  return { steps: [{ key: "queued", at: d.createdAt, state: "done" }, started, ...built, finished], queueWaitMs, runMs, buildMs, rolloutMs, totalMs };
}
