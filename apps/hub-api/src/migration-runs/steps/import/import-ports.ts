/**
 * The port the import-side steps (PREFLIGHT, IMPORT, REMAP_ENV, DEPLOY_DARK) use to reach the existing importer, the apps
 * and databases services and the target server. One production adapter (`import-port.service.ts`) binds it to the real
 * services; `testing/run-world.ts` ships a scripted fake. Every method is called AS the run's actor and re-checks
 * permissions in the service it wraps.
 */
import type { RunSettingsReport } from "../../../importer/settings/import-settings.service";
import type { HeldSettingsReport } from "../../../importer/settings/move-held-settings.service";
import type { OutsideConsumer } from "./baseline/outside-consumers";
import type { ImportApplyInput, ImportMappingResolveInput, RemoteSourceKind, ServiceChoice } from "../../../importer/dto";
import type { ImportPlanResponse } from "../../../importer/importer.service";
import type { ResolvedMapping } from "../../../importer/import-mapping";
import type { ServicePreview } from "../../../importer/service-preview";
import type { RollbackOptions } from "../../../importer/import-executor.service";
import type { SourceHealthRow } from "../../../importer/import-source";
import type { RunImportPort } from "../../core/run-ports";

/** Nest token of the {@link ImportStepsPort} (the same adapter also serves the core's {@link RunImportPort} token). */
export const IMPORT_STEPS_PORT = Symbol("MIGRATION_RUN_IMPORT_STEPS");

export type SessionState = "active" | "expired" | "missing";

/** One task of an import op as the steps see it (secret-free: ids, names, statuses). */
export interface OpTask {
  itemRef: string | null;
  kind: string;
  status: string;
  resourceType: string | null;
  resourceId: string | null;
  name: string | null;
  /** Git link outcome of a git app (`needs_source`, `linked`, ...). */
  gitStatus: string | null;
}

/** The import op the run currently points at. */
export interface OpSnapshot {
  id: string;
  /** `meta.rolledBackAt` is set: the op's resources were torn down. */
  rolledBack: boolean;
  cancelRequested: boolean;
  tasks: OpTask[];
  /**
   * The plan captured at apply time: itemRef -> the items it depends on (a stateless app has none). `domain` (the primary
   * host, null = none) and `image` (the declared image ref of an image app) are what the safety logic (held workers, image
   * pins) needs; both are absent when the port cannot say, which every consumer reads as "unknown", never as "none".
   */
  planItems: Array<{ itemRef: string; kind: string; dependsOn: string[]; domain?: string | null; image?: string | null }>;
}

/** One env key that the rewrite cannot settle by itself: the app, the key (the name, never the value) and why (the importer's reason code). */
export interface RemapManualKey {
  app: string;
  key: string;
  reason: string;
}

export interface RemapSummary {
  /** The 64-hex confirm token of the reviewed preview. */
  planHash: string;
  /** Apps with at least one automatic rewrite. */
  appsToWrite: number;
  /** Variables that need a manual remap (apps x keys). */
  needsManualKeys: number;
  needsManualApps: number;
  /** The keys behind `needsManualKeys`, by app and key name (never a value). Capped; absent = the port did not say. */
  manual?: RemapManualKey[];
  /** In-place only: keys the importer listed that the takeover leaves exactly as Coolify had them (so nothing changes for them): shown, never asked about. */
  infoKeys?: number;
}

export interface RemapApplyResult {
  applied: boolean;
  failed: number;
  linkFailed: number;
}

export interface DeploymentRef {
  id: string;
  key: string;
  status: string;
  trigger: string | null;
  requestedBy: string | null;
}

export interface ResourceState {
  exists: boolean;
  /** `AppStatus` (NEW|RUNNING|STOPPED|FAILED) or `DbStatus` (NEW|PROVISIONING|RUNNING|STOPPED|FAILED). */
  status: string;
  name: string | null;
}

/** What PREFLIGHT knows about the target server (read-only). */
/** One image of the plan and whether a deploy can pull it: `auth` = the registry wants a login; `teamLogin` = the team has one for it. */
export interface RegistryPull {
  image: string;
  registry: string;
  state: "ok" | "auth" | "unknown";
  teamLogin: boolean;
}

export interface TargetFacts {
  serverName: string;
  agentOnline: boolean;
  capabilities: string[];
  /** The proxy's ACME email is a real address (a placeholder counts as not ok). */
  acmeEmailOk: boolean;
  proxyBind: string | null;
  /**
   * Names of the target's apps locked to Cloudflare ("Only through Cloudflare"). A swap-proxy run makes the target's proxy dark (bind none),
   * which would refuse every visitor of such an app. `undefined` = the port cannot say (nothing is checked); `null` = the read failed.
   */
  cloudflareLocked?: string[] | null;
  /** A usable team DNS credential exists (pinned or the server's own). */
  dnsCredential: boolean;
  /** Per primary host: the Cloudflare zone coverage and SSL mode (empty when no credential). */
  zones: Array<{ host: string; zone: string | null; sslMode: string | null; lookupFailed: boolean }>;
  /**
   * Free space on the server's disk as its agent last reported it (R7). `undefined` = the port cannot say (nothing is checked);
   * `null` = the server has no reading, or the read failed (the gate says so, it never reads that as free).
   */
  disk?: { freeBytes: number; totalBytes: number; ageSec: number } | null;
  /** The OS the agent reported (`ubuntu` and `26.04`); null = not reported. Left out by a port that cannot say. */
  os?: string | null;
  osVersion?: string | null;
  /** How many backup destinations the server's team has (R7). `undefined` = the port cannot say; `null` = the read failed (the gate says so). */
  backupDestinations?: number | null;
}

/**
 * One imported compose SERVICE of an op as DEPLOY_DARK needs it (secret-free): the Tugra app behind it, whether it is an object store,
 * which of the op's apps depend on it and whether its data has arrived.
 */
export interface ServiceLink {
  /** `service:<serverRef|_>:<uuid>`. */
  itemRef: string;
  /** The Tugra application id of the service's compose app. */
  appId: string;
  name: string | null;
  /** The service is a MinIO object store (its buckets move through Object migration, not through the volume copy). */
  objectStore: boolean;
  /** Ids of the op's apps that joined the service's private network: the apps that need it. */
  dependants: string[];
  /** The service carries public domains of its own (cutover hosts) and is not held: no private network exists for it, so `dependants` cannot name its users. */
  public?: boolean;
  /** The import created the service on HOLD (a tunnel connector such as cloudflared by default): it must stay stopped until the cutover, because a second connector on the live tunnel splits production traffic with the source. */
  hold?: boolean;
  /** A data volume of the service has no finished copy yet (starting it would put its first deploy on an empty volume). */
  dataPending: boolean;
}

/** An earlier import operation that holds live records for items of a run: who holds it, what it holds and whether it is settled. */
export interface PriorOp {
  opId: string;
  /** The user who made the operation (only they may use it again). */
  actorId: string;
  /** Some of its tasks are still pending or running. */
  running: boolean;
  /** Every other run that points at it (now or in its history), `current` = it is that run's present operation. */
  runs: Array<{ id: string; status: string; current: boolean }>;
  /** The requested items that have a live record in it. */
  refs: string[];
  /** Live app, database and service records it holds on these servers for items the run does not ask for. */
  extra: number;
}

/** The result of {@link ImportStepsPort.adoptOp}. */
export type AdoptOutcome = { ok: true; moved: number } | { ok: false; reason: "gone" | "running" | "live-run" | "not-yours"; run?: string; status?: string };

export interface ImportStepsPort extends RunImportPort {
  sessionState(userId: string, sessionId: string | null): Promise<SessionState>;
  /** Re-discover + plan with the session. READ-ONLY (memoized for a short while): writes nothing, not even `lastUsedAt`. */
  plan(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume"> }): Promise<ImportPlanResponse>;
  resolveMapping(userId: string, input: ImportMappingResolveInput): Promise<ResolvedMapping>;
  /** Re-discover + plan with the session, never from the short memo: what the apply about to start will compare with. READ-ONLY. */
  freshPlan?(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume"> }): Promise<ImportPlanResponse>;
  /** The runs of the team that imported with these operations (current or earlier ones), oldest first. Read-only; optional. */
  runsOfOps?(teamId: string, opIds: readonly string[]): Promise<string[]>;
  /** A non-empty saved mapping exists for the session's source scope (the apply then demands the mapping explicitly). */
  storedMappingExists(userId: string, sessionId: string): Promise<boolean>;
  previewServices(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind; choices?: Record<string, ServiceChoice> }): Promise<ServicePreview[]>;
  target(userId: string, input: { serverId: string; dnsCredentialId?: string; hosts: readonly string[] }): Promise<TargetFacts>;

  // ── IMPORT: an earlier import of the same server (in-place takeover only). OPTIONAL: a port without them reads as "cannot say". ──
  /**
   * The earlier import operations that already hold live records for these plan items on these servers (an earlier run of the same server that
   * was given back leaves them behind). One row per operation; `excludeOpId` is the run's own operation. Read-only.
   */
  priorImports?(userId: string, input: { runId: string; serverIds: readonly string[]; itemRefs: readonly string[]; excludeOpId: string | null }): Promise<PriorOp[]>;
  /**
   * Make `opId` (an earlier operation whose records still exist) the operation of this run: the run that held it lets it go (it is kept in that
   * run's history), the cancel that run's abort left on it is lifted, and, when `fromOpId` is given, the tasks of that operation that are not
   * repeats (items new since the earlier import) move into it. Creates, deletes and recreates NO record. Idempotent. The caller then points the
   * run at `opId` (`patchRun`).
   */
  adoptOp?(userId: string, input: { runId: string; opId: string; fromOpId: string | null }): Promise<AdoptOutcome>;
  /**
   * The apps the earlier run `heldRunId` switched push-to-deploy off for (the ids IMPORT recorded in its compensation), kept to the ones that
   * belong to the operation `opId` (the run now in use of it). A run that reuses the operation holds the same apps, so it restores them at the
   * point of no return. Read-only; an app the earlier run did not hold is never in the answer.
   */
  priorAutoDeployHeld?(input: { heldRunId: string; opId: string }): Promise<string[]>;

  // ── IMPORT ──
  /** `inPlace`: the run takes the machine over where it runs: each database is created with the login its Coolify container runs with. */
  apply(userId: string, input: ImportApplyInput, opts?: { inPlace?: boolean }): Promise<{ opId: string }>;
  opSnapshot(userId: string, opId: string): Promise<OpSnapshot>;
  /** Import ops of this actor on the server created at or after `since` (finds an op whose apply crashed before it was recorded). */
  opsSince(userId: string, serverId: string, since: Date): Promise<string[]>;
  cancelOp(userId: string, opId: string): Promise<void>;
  rollbackOp(userId: string, opId: string, opts: RollbackOptions): Promise<void>;

  // ── REMAP_ENV ──
  remapPending(userId: string, opId: string): Promise<boolean>;
  /** `inPlace`: the run is a takeover on the machine the source runs on (see {@link RemapSummary.infoKeys}). */
  remapPlan(userId: string, opId: string, opts?: { inPlace?: boolean }): Promise<RemapSummary>;
  remapApply(userId: string, opId: string, confirmToken: string): Promise<RemapApplyResult>;
  /** Revert the applied remap; `true` when nothing remains pending (a transient per-app failure returns false). */
  remapUndo(userId: string, opId: string): Promise<boolean>;

  // ── DEPLOY_DARK ──
  appState(userId: string, appId: string): Promise<ResourceState>;
  dbState(userId: string, dbId: string): Promise<ResourceState>;
  startDb(userId: string, dbId: string): Promise<ResourceState>;
  stopDb(userId: string, dbId: string): Promise<void>;
  stopApp(userId: string, appId: string): Promise<void>;
  /** The run's deployments of an app (idempotency key `migrun:<runId>:<appId>` plus retry suffixes), oldest first. */
  deployments(appId: string, keyPrefix: string): Promise<DeploymentRef[]>;
  /** Cancel a QUEUED deployment (or ask a running one to stop); throws when it can no longer be cancelled. */
  cancelDeployment(userId: string, appId: string, deploymentId: string): Promise<void>;
  /** Enqueue + run a deploy under the idempotency key (the finished/queued row). */
  deploy(userId: string, appId: string, key: string): Promise<DeploymentRef | null>;

  /**
   * The op's imported compose services with the apps that depend on them (DEPLOY_DARK starts those services first). OPTIONAL: a port
   * without one reads as "the world cannot say", and the step then starts no service on its own.
   */
  serviceLinks?(userId: string, opId: string): Promise<ServiceLink[]>;

  // ── safety lane (grup-7). OPTIONAL: a port without one reads as "the world cannot do that", never as an error. ──
  /** How every source resource is doing right now (the PREFLIGHT baseline). `null` = the source has no health read. Writes nothing. */
  sourceHealth?(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind }): Promise<SourceHealthRow[] | null>;
  /**
   * The move's settings carry, once the import settled: the source's scheduled tasks, database backup schedules and tags of this run's
   * resources, the tasks and backups switched off until the switch (the source still runs them). Counts and codes only.
   */
  carrySettings?(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind; opId: string }): Promise<RunSettingsReport>;
  /** Switch on what the carry held (after the point of no return); idempotent. */
  releaseHeldSettings?(userId: string, opId: string): Promise<HeldSettingsReport>;
  /** Switch them off again (the machine is given back); idempotent. */
  reholdSettings?(userId: string, opId: string): Promise<HeldSettingsReport>;
  /**
   * Can the server pull these images without a login (its agent's docker client has none), and does the team hold a login for each
   * image's registry? Read-only (a manifest read, no layer). Names and fixed states only.
   */
  registryPullCheck?(userId: string, input: { serverId: string; teamId: string; images: readonly string[] }): Promise<RegistryPull[]>;
  /**
   * The running containers on the server that are not part of the move and name one of the moved databases by its source uuid (in their
   * variables or command): they lose that database when its container stops at the switch. Names only; null = the read could not be made.
   */
  outsideConsumers?(userId: string, input: { serverId: string; dbUuids: readonly string[]; movedUuids: readonly string[] }): Promise<OutsideConsumer[] | null>;
  /** The app's push-to-deploy switch; null when the app is gone. */
  autoDeployState?(userId: string, appId: string): Promise<boolean | null>;
  /** R36: the git apps of the op whose first build the import pinned to the commit the source ran (to be released after the move). */
  commitPins?(userId: string, opId: string): Promise<Array<{ appId: string; commit: string }>>;
  /** Clear the app's commit pin when it still is `commit` (true = cleared now). Never touches a pin the owner set to another commit. */
  releaseCommitPin?(userId: string, appId: string, commit: string): Promise<boolean>;
  setAutoDeploy?(userId: string, appId: string, enabled: boolean): Promise<void>;
  /** Build the app's image on its server without starting it (early build). `built:false` = nothing to build for this app. */
  prebuild?(userId: string, appId: string): Promise<{ built: boolean }>;
  /** Pin an IMAGE app to the digest the source runs (`repo@sha256:...`); `pinned:false` when it was already pinned or is no image app. */
  pinImage?(userId: string, appId: string, digest: string): Promise<{ pinned: boolean }>;
  /**
   * Write the exact image the source runs (`repo:tag@sha256:...`) into a record the import created: an app's image, a not-yet-started
   * database's image, or the member images of a compose stack's stored compose. `pinned:false` when the record already had it, is not
   * of that repository, or cannot take it any more (a database that was started).
   */
  pinExactImage?(
    userId: string,
    target: { kind: "app" | "database"; id: string; ref: string } | { kind: "service"; id: string; members: Record<string, string> },
  ): Promise<{ pinned: boolean; /** `refused`: the record cannot run the image the source runs (another repository, a database that was started). */ state?: "pinned" | "same" | "refused" }>;
  /**
   * The owner unticked "keep the exact image": put the image the source writes back into a record that still holds the pin this run wrote.
   * `restored:false` when the record changed since (an operator's own digest), or is a database that was started.
   */
  restoreExactImage?(
    userId: string,
    target: { kind: "app" | "database"; id: string; from: string; to: string } | { kind: "service"; id: string; members: Record<string, { from: string; to: string }> },
  ): Promise<{ restored: boolean }>;
}
