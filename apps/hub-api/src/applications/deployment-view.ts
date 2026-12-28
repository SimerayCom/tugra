import { z } from "zod";
import { asBuildWait } from "./build-slots";
import { asGateWait } from "../deploy-gates/claim";
import type { Deployment } from "@prisma/client";
import { diffSnapshots, type ConfigSnapshot } from "../deploy/config-snapshot";
import { asStageTimings } from "../deploy/stage-timings";
import { INTERRUPTED_DEPLOY_NOTE } from "./deployment-reconcile.service";

/**
 * The deployment rows the API returns (list + detail), built by ONE mapper so the two can never drift, plus
 * the pure helpers behind the detail view's derived facts. Everything here is deterministic and tested; the
 * browser never has to regex log text to learn what happened.
 */

const ROLLOUT_MARKER = /^TUGRA_ROLLOUT:\s*(\S+)/;
/** Every state the deploy scripts emit (deploy-script.ts / swarm). The log is user build output, so anything else
 *  after the marker is ignored — a build cannot inject an arbitrary token into API rows (or the MCP tool result). */
export const ROLLOUT_STATES: ReadonlySet<string> = new Set([
  "healthy", "unverified", "converged", "paused", "failed", "rolled_back", "rollback_failed", "reverted", "revert_failed",
  "soak_failed_no_prev", "relabel_failed", "rename_failed", "create_failed",
]);

/** The LAST known `TUGRA_ROLLOUT: <state>` marker the deploy script printed, or null. Mirrors the web's
 *  summarizeDeployLog so list and UI agree. */
export function parseRolloutState(logs: string | null | undefined): string | null {
  if (!logs) return null;
  let state: string | null = null;
  for (const line of logs.split("\n")) {
    const m = ROLLOUT_MARKER.exec(line.trim());
    if (m && ROLLOUT_STATES.has(m[1])) state = m[1];
  }
  return state;
}

export type DeploymentNote = "interrupted" | "recovering" | "auto_rollback" | "cancelled";

/** Honest one-word note about HOW a deploy ended (or is going), for the UI banner. null = nothing special. */
export function classifyNote(row: Pick<Deployment, "status" | "kind" | "exitCode" | "logs" | "phase">): DeploymentNote | null {
  if (row.status === "RUNNING" && row.phase === "RECOVERING") return "recovering";
  if (row.status === "CANCELLED") return "cancelled";
  if (row.status === "FAILED" && row.kind === "AUTO_ROLLBACK") return "auto_rollback";
  if (row.status === "FAILED" && row.exitCode === -1 && (row.logs ?? "").startsWith(INTERRUPTED_DEPLOY_NOTE)) return "interrupted";
  return null;
}

export type ActorKind = "user" | "webhook" | "preview" | "rollout" | "system" | "unknown";

/** Who asked for this deploy. `requestedBy` is a userId | "webhook" | "webhook:pr" | "system"; a rollout dispatch
 *  is recognised by its trigger. The user's display name is resolved by the caller (never the raw id). */
export function classifyActor(row: Pick<Deployment, "requestedBy" | "trigger">, userName: string | null): { kind: ActorKind; name: string | null } {
  if (row.trigger === "rollout") return { kind: "rollout", name: null };
  const r = row.requestedBy;
  if (!r) return { kind: "unknown", name: null };
  if (r === "webhook") return { kind: "webhook", name: null };
  if (r === "webhook:pr") return { kind: "preview", name: null };
  if (r === "system") return { kind: "system", name: null };
  return { kind: "user", name: userName };
}

/** Derived end time: (startedAt ?? createdAt) + durationMs. null while running / for legacy rows without a duration. */
export function finishedAtOf(row: Pick<Deployment, "startedAt" | "createdAt" | "durationMs" | "status">): Date | null {
  if (row.status === "QUEUED" || row.status === "RUNNING" || row.durationMs == null) return null;
  const from = row.startedAt ?? row.createdAt;
  return new Date(new Date(from).getTime() + row.durationMs);
}

/** Only an IMAGE app's deploy pulls a published image, so only its rows have an image digest; GIT and COMPOSE apps are built here. */
export function pullsPublishedImage(source: string | null | undefined): boolean {
  return source !== "GIT" && source !== "COMPOSE";
}

/** A deployment row as a rollback may use it: without a digest unless the app's source records one. */
export function trustedRow<T extends { imageDigest: string | null }>(source: string | null | undefined, row: T): T {
  return pullsPublishedImage(source) ? row : { ...row, imageDigest: null };
}

/** Is a SUCCESS row a rollback target? Its artifact must still exist: the compose YAML snapshot for compose apps
 *  (recorded at deploy START, hence the status gate), else a local tag / registry ref / pinned digest. */
export function isRollbackable(
  row: Pick<Deployment, "status" | "imageTag" | "registryImage" | "imageDigest"> & { runServerId?: string | null },
  snapshot: ConfigSnapshot | null,
  isCompose: boolean,
  currentServerId?: string | null,
): boolean {
  if (row.status !== "SUCCESS") return false;
  if (isCompose) return !!snapshot?.composeFile;
  return !!(row.imageTag || row.registryImage || row.imageDigest) && !predatesMove(row, currentServerId);
}

/** A non-compose deploy that ran on ANOTHER server than the app's current one and left only a local image tag there
 *  (no registry ref, no pinned digest) cannot be re-run after an app move. NULL runServerId (every legacy row, every
 *  deploy since the last move) means "the current server" and never predates a move. */
export function predatesMove(
  row: Pick<Deployment, "registryImage" | "imageDigest"> & { runServerId?: string | null },
  currentServerId: string | null | undefined,
): boolean {
  return row.runServerId != null && !!currentServerId && row.runServerId !== currentServerId && !row.registryImage && !row.imageDigest;
}

/**
 * Where a rollback to `row` takes its image from on the app's CURRENT server, or null when nowhere: the retained local tag only when the
 * row ran on this server (a tag left on the previous server of a moved app is not here), else the recorded upstream digest, else the
 * pushed registry image when the app still has a registry to pull it with. The rollout's baseline pick and the rollback itself both ask
 * this, so a baseline is never a row the rollback would then refuse (B5) and a moved app's digest is used instead of a foreign tag (V03).
 */
export function rollbackSourceKind(
  row: Pick<Deployment, "imageTag" | "registryImage" | "imageDigest"> & { runServerId?: string | null },
  currentServerId: string | null | undefined,
  registryReady: boolean,
): "local" | "digest" | "registry" | null {
  const ranHere = row.runServerId == null || !currentServerId || row.runServerId === currentServerId;
  if (row.imageTag && ranHere) return "local";
  if (row.imageDigest) return "digest";
  if (row.registryImage && registryReady) return "registry";
  return null;
}

/**
 * The deployment columns the API may return: an ALLOWLIST, so a column added to the table later (a lease field, a dispatch plan, a nonce, a
 * fingerprint, a serving timestamp) stays inside the hub until someone puts it here on purpose. Everything else on a row is internal
 * bookkeeping: the lease and recovery columns (`ownerId`, `heartbeatAt`, `phase`, `agentReqId`, `agentServerId`, `deadlineAt`), the frozen
 * `dispatchPlan` (it carries the deploy's marker nonce and input fingerprint), `inputFingerprint`, `servedOriginPull`, `liveAt`, the raw `configSnapshot` and `waitReason`
 * (the latter is returned in its own shape, only while queued).
 */
export const PUBLIC_DEPLOYMENT_FIELDS = [
  "id", "appId", "status", "kind", "logs", "exitCode", "imageTag", "registryImage", "imageDigest", "durationMs", "runServerId", "trigger", "noCache",
  "requestedBy", "startedAt", "commitSha", "commitMessage", "treeSha", "idempotencyKey", "buildPeakBytes", "imageBytes", "imageContentBytes", "imageEngine", "failureReason", "failureEvidence", "createdAt", "buildFinishedAt", "stageTimings",
] as const;

/** A deployment row reduced to {@link PUBLIC_DEPLOYMENT_FIELDS}: what every endpoint that returns a deployment row (deploy, an idempotent replay,
 *  rollback, cancel, the tools) gives back. null stays null. */
export function toPublicDeployment<T extends object>(row: T | null | undefined): Partial<Pick<Deployment, (typeof PUBLIC_DEPLOYMENT_FIELDS)[number]>> | null {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_DEPLOYMENT_FIELDS) if (k in row) out[k] = (row as Record<string, unknown>)[k];
  return out as Partial<Pick<Deployment, (typeof PUBLIC_DEPLOYMENT_FIELDS)[number]>>;
}

export interface DeploymentRowOpts {
  isCompose: boolean;
  /** The app's source: decides whether a row's image digest counts as an artifact. */
  source?: string;
  /** The nearest OLDER snapshot to diff against (null = none → empty change list). */
  prevSnapshot: ConfigSnapshot | null;
  /** Omit `logs` (the list's heavy column) — `rollout` and `hasLogs` are computed before it is dropped. */
  slim?: boolean;
  /** The app's CURRENT server: a row that ran elsewhere (an earlier app move) and only has a local tag is not rollbackable. */
  currentServerId?: string | null;
}

/** The ONE row mapper shared by the list and the detail endpoint. */
export function toDeploymentRow(d: Deployment, opts: DeploymentRowOpts) {
  const snapshot = (d.configSnapshot as ConfigSnapshot | null) ?? null;
  const rest = toPublicDeployment(d) as Pick<Deployment, (typeof PUBLIC_DEPLOYMENT_FIELDS)[number]>;
  const row = {
    ...rest,
    configChanges: snapshot ? diffSnapshots(opts.prevSnapshot, snapshot) : [],
    rollbackable: isRollbackable(trustedRow(opts.source, d), snapshot, opts.isCompose, opts.currentServerId),
    rollbackPredatesMove: !opts.isCompose && d.status === "SUCCESS" && predatesMove(trustedRow(opts.source, d), opts.currentServerId),
    rollout: parseRolloutState(d.logs),
    hasLogs: !!d.logs,
    // the build guard's measurements stay as columns; why a queued build waits is shown only while it is queued
    buildPeakBytes: d.buildPeakBytes ?? null,
    imageBytes: d.imageBytes ?? null,
    imageContentBytes: d.imageContentBytes ?? null,
    imageEngine: d.imageEngine ?? null,
    buildFinishedAt: d.buildFinishedAt ?? null,
    stageTimings: asStageTimings(d.stageTimings),
    failureReason: d.failureReason ?? null,
    failureEvidence: d.failureEvidence ?? null,
    waitReason: d.status === "QUEUED" ? asBuildWait((d as { waitReason?: unknown }).waitReason) : null,
    gate: d.status === "QUEUED" ? (asGateWait((d as { waitReason?: unknown }).waitReason)?.waits ?? null) : null,
  };
  if (opts.slim) row.logs = null;
  return row;
}

export type DeploymentRow = ReturnType<typeof toDeploymentRow>;

// ── OpenAPI response shapes ──

export const ConfigChangeSchema = z.object({
  field: z.string(),
  kind: z.enum(["added", "removed", "changed"]),
  before: z.string().optional(),
  after: z.string().optional(),
});

export const DeploymentRowSchema = z.object({
  id: z.string(),
  appId: z.string(),
  status: z.enum(["QUEUED", "RUNNING", "SUCCESS", "FAILED", "CANCELLED"]),
  kind: z.string(),
  logs: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  imageTag: z.string().nullable(),
  registryImage: z.string().nullable(),
  imageDigest: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  trigger: z.string().nullable(),
  noCache: z.boolean(),
  requestedBy: z.string().nullable(),
  startedAt: z.string().datetime().nullable(),
  /** When the image build was over and the switch to the new version began; null = nothing was built, the build did not finish, or it is not known. */
  buildFinishedAt: z.string().datetime().nullable(),
  /** How long each stage took, in milliseconds (a stage that did not run, or whose end is not known, is absent); null = not measured. */
  stageTimings: z
    .object({
      v: z.literal(1),
      ms: z.object({
        source: z.number().optional(),
        pull: z.number().optional(),
        build: z.number().optional(),
        push: z.number().optional(),
        hook: z.number().optional(),
        start: z.number().optional(),
        health: z.number().optional(),
        cutover: z.number().optional(),
        soak: z.number().optional(),
      }),
      /** What BuildKit said: Dockerfile steps, how many came from the cache, time in installing packages and in writing the image. */
      build: z.object({ steps: z.number().int(), cached: z.number().int(), installMs: z.number().nullable(), exportMs: z.number().nullable() }).nullable(),
    })
    .nullable(),
  commitSha: z.string().nullable(),
  commitMessage: z.string().nullable(),
  idempotencyKey: z.string().nullable(),
  createdAt: z.string().datetime(),
  configChanges: z.array(ConfigChangeSchema),
  rollbackable: z.boolean(),
  /** A pre-move deploy that only has a local image tag on the app's old server: not rollbackable (409 `rollback_predates_move`). */
  rollbackPredatesMove: z.boolean(),
  /** Server the deploy ran on; null = the app's current server (legacy rows and every deploy since the last move). */
  runServerId: z.string().nullable(),
  rollout: z.string().nullable(),
  hasLogs: z.boolean(),
  /** Peak memory of this deploy's image build, bytes (null = not measured). */
  buildPeakBytes: z.number().nullable(),
  /** Unpacked size of the image this deploy built, bytes (null = not measured). Without an `imageEngine` it was read in an older way, whose meaning depended on the server's Docker. */
  imageBytes: z.number().nullable(),
  /** Packed (compressed) size of that image, bytes; null = not measured, or the server does not keep it. */
  imageContentBytes: z.number().nullable(),
  /** Docker version and image store of the server that built it, e.g. `29.1.3/containerd`. */
  imageEngine: z.string().nullable(),
  /** Machine-readable why a FAILED deploy failed (`build_oom`: the build was killed for memory); null = not known. */
  failureReason: z.string().nullable(),
  /** What the host saw during a FAILED build without proving it is why it failed (`oom_kill`: a process was killed for memory); null = nothing. */
  failureEvidence: z.string().nullable(),
  /** QUEUED only: why the build waits (`ram` not enough free memory, `cap` the server's limit, `unknown` no fresh memory reading, `cleanup` a cleanup has the server for the moment). */
  waitReason: z
    .object({ code: z.enum(["ram", "cap", "unknown", "cleanup"]), needBytes: z.number(), freeBytes: z.number().nullable(), running: z.number(), limit: z.number().nullable() })
    .nullable(),
  /** QUEUED only: what it waits for at the app's gate, and until when (null: nobody knows). */
  gate: z.array(z.object({ code: z.enum(["commit", "tests", "approval", "freeze"]), until: z.string().nullable() })).nullable(),
});

export const DeploymentDetailSchema = DeploymentRowSchema.extend({
  /** The row whose snapshot `configChanges` is diffed against (null = no older snapshot exists). */
  diffBase: z.object({ id: z.string(), createdAt: z.string().datetime() }).nullable(),
  /** The measured image of the nearest older deployment; null = none, or this deployment has no measurement. */
  imageBefore: z.object({ imageBytes: z.number(), imageEngine: z.string().nullable() }).nullable(),
  /** This deploy is the app's current version (latest SUCCESS). */
  isCurrent: z.boolean(),
  cancellable: z.boolean(),
  finishedAt: z.string().datetime().nullable(),
  actor: z.object({ kind: z.enum(["user", "webhook", "preview", "rollout", "system", "unknown"]), name: z.string().nullable() }),
  note: z.enum(["interrupted", "recovering", "auto_rollback", "cancelled"]).nullable(),
});

/** One past deployment of the source platform a move kept (read-only history; its build log is read on its own, see the log route). */
export const ArchivedDeploymentLogSchema = z.object({ log: z.string(), logCut: z.boolean() });
export const ArchivedDeploymentRowSchema = z.object({
  id: z.string(),
  source: z.string(),
  status: z.string(),
  commitSha: z.string().nullable(),
  commitMessage: z.string().nullable(),
  trigger: z.string().nullable(),
  pullRequest: z.number().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
  /** A build log was kept (read it with the log route). */
  hasLog: z.boolean(),
  /** Only the newest part of a long log was kept. */
  logCut: z.boolean(),
});
export type ArchivedDeploymentRow = z.infer<typeof ArchivedDeploymentRowSchema>;
