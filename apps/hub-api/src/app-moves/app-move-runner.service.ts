import { randomUUID } from "node:crypto";
import { Injectable, Logger, OnModuleDestroy, Optional } from "@nestjs/common";
import { DEFAULT_PART_BYTES, MAX_PART_MIB } from "./part-size";
import { Prisma, type AppMove, type AppMovePhase, type AppStatus, type Application } from "@prisma/client";
import { APP_MOVE_TERMINAL_PHASES, type AppMoveFailureReason, type AppMoveWarningCode } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { ApplicationsService } from "../applications/applications.service";
import { DeployLeaseService } from "../applications/deploy-lease.service";
import { PortAllocatorService } from "../applications/port-allocator.service";
import { DnsAutomationService } from "../dns/dns-automation.service";
import { NotificationsService } from "../notifications/notifications.service";
import { buildCustomCertRemoveScript } from "../deploy/deploy-script";
import { composeProject } from "../deploy/compose-script";
import { parseCommit } from "../deploy/deploy-script";
import type { MovePin } from "../applications/move-build";
import { APP_MOVE_TERMINAL } from "../common/app-move-guard";
import { lockServer } from "../common/cleanup-hold";
import {
  MOVE_TIMEOUTS,
  moveDir,
  buildMoveApplyScript,
  buildMoveCleanupScript,
  buildMoveFenceApplyScript,
  buildMoveFenceReadScript,
  buildMoveFenceRestoreScript,
  buildMovePackScript,
  buildMovePartStatScript,
  buildMovePrepareScript,
  buildMoveSourcePartDropScript,
  buildMoveVerifyStoppedScript,
  hasMarker,
  parseMoveApplyOk,
  parseMoveFence,
  parseMovePacked,
  parseMovePart,
  parseMovePrepare,
  parseMoveVolResults,
  scrubMoveOutput,
} from "./app-move-scripts";
import { MovePreflightService } from "./move-preflight.service";
import { buildMoveDeltaApplyScript, buildMoveDeltaPackScript, buildMovePrecopyDropScript, buildMovePrecopyPackScript, parseMoveDeltaApplied, parseMoveDeltaPacked } from "./app-move-delta";
import { describeBuildFailure } from "./build-failure";
import { WARM_BUILD_STALE_MS, parseWarmBuild, warmBuildDiskShort, warmBuildRequest, warmBuildVersion, type WarmBuildReason, type WarmBuildState } from "./warm-build";
import { DAEMON_ARCH_SCRIPT, adoptCarriedScript, adoptStagedScript, builtImageIdScript, carryRefFor, dropSourceBuildScript, gib, moveBuildHost, parseBuiltImageId, parseDaemonArch, parseRunningFacts, runningFactsScript, tagForCarryScript, tagRunningImageScript } from "./move-build-carry";
import { decideImageStrategy, normArch, type ImageStrategy } from "./move-preflight-fit";
import { ImageCarryError, ImageCarryService, MAX_IMAGE_BYTES, imageIdx } from "../image-carry/image-carry.service";
import { carryComposeImages, dropComposeCarryScript } from "./move-compose-images";
import { parseCarryServices, withoutCreated } from "../deploy/compose-carry";
import { movePrebuildEligible, movePrebuildVersion, stagedPrebuildVersion } from "../applications/move-build";
import { warmBuildBlocker, type WarmBuildBlocker } from "../applications/warm-build-slot";
import { PartTransferService, type PartTransferHandle } from "./part-transfer.service";
import { MAX_AGENT_DROPS, transferPartResilient } from "./part-retry";
import { collectReservedPorts, parseExtraPorts } from "./move-preflight";
import { CutoverAckMissing, isValidSnapshot, planCutover, restoreData, type CutoverColumn } from "./move-cutover";
import { parseReport } from "./move-domain-plan";
import { captureDomainBaseline, finalizeDomains, makeDomainsDeps, probeTempAddress, recordNotServing, reportDomainsAfterRollback, type DomainsDeps, type MoveWarningOut } from "./move-domains";
import { purgeMoveSource, targetLeftovers } from "./app-move-archive";
import { asArray, type MoveWarning, type StoredVolume } from "./move-types";
import type { MoveAckInput } from "./dto";
import type { RollbackRemainingItem } from "@tugra/shared";

const HOUR_MS = 3600_000;
/** Whole-move ceiling: 12 h plus the time to push the data at a pessimistic 5 MiB/s. */
const BASE_DEADLINE_MS = 12 * HOUR_MS;
const FLOOR_BYTES_PER_SEC = 5 * 1024 * 1024;
const LOG_TAIL_MAX = 16 * 1024;

/** A move step failed in a way that must roll the move back. `reason` is the stable code the UI translates. */
export class MoveAbort extends Error {
  constructor(
    public readonly reason: AppMoveFailureReason,
    public readonly phase: AppMovePhase,
    public readonly detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

/** The rollback cannot finish right now (an agent it needs is offline): leave the move ROLLING_BACK for recovery. */
export class MoveDefer extends Error {}

/** Timing knobs (tests shrink them; production uses the defaults). */
export interface RunnerTiming {
  heartbeatMs: number;
  deployPollMs: number;
  partRetryBackoffMs: number;
  /** The ceiling of the exponential back-off between attempts of one part. */
  partRetryBackoffMaxMs: number;
  busyBackoffMs: number;
  busyBackoffMaxMs: number;
  cancelWaitMs: number;
  /** How long the rollback waits for its `move:<id>:rb` deploy (independent of the move's own, possibly spent, deadline). */
  rollbackDeployWaitMs: number;
  /** How long a step waits for a dropped (or rebooting) agent to come back before it gives up: an idempotent step then continues, any other rolls the move back. */
  agentReconnectWaitMs: number;
  /** Poll interval of that wait. */
  agentPollMs: number;
  /** How long PRECHECK waits for a user deploy that is RUNNING to finish before it gives up (rolls back, source untouched). It also waits that long for a cleanup, then goes on. */
  userDeployWaitMs: number;
  /** How long the build after a move waits for a server on which nothing builds or moves, and how often it looks (also while it runs, to give way). */
  warmBuildWaitMs: number;
  warmBuildPollMs: number;
}

interface MoveRun {
  moveId: string;
  cancelled: boolean;
  handles: Set<PartTransferHandle>;
  reqs: Map<string, { serverId: string; reqId: string }>;
  log: string[];
  heartbeat?: NodeJS.Timeout;
  /** Restore ids whose snapshot must NOT be removed by this run's cleanup even if the flag could not be written (the outcome is uncertain). */
  keptIds?: Set<string>;
}

/**
 * The phase machine of an app move. The AppMove row is the source of truth; the in-memory MoveRun is only a cache for
 * cancellation handles. Every phase is persisted BEFORE its side effect and every step is idempotent, so a crash at any
 * point is recoverable (see AppMoveRecoveryService). Invariants the tests assert at every crash point:
 *   - the app is runnable on exactly one server;
 *   - the source volumes are never removed before COMPLETED (and then only by the archive purge);
 *   - Application.serverId changes ONLY inside the cutover transaction (and its inverse in the rollback).
 */
/** How far an image carried to the target has travelled: parts sent of all its parts, and the bytes sent (see ImageCarryService). */
export type CarryProgress = (done: number, total: number, bytes: number) => void;
/** How long a rollback waits for the deploy that restarts the source: the longest deploy an app can have (an owner may set up to 3600 s,
 *  and an app Tugra builds gets 1800 s by default) plus the hub's dispatch slack, so the wait never ends before the deploy itself does. */
export const ROLLBACK_DEPLOY_WAIT_MS = 3600_000 + 5 * 60_000;

/** Where a pre-built image is staged on the target, and who hears how far it has travelled. */
type CarryTarget = { stagingId: string; idx: number; onProgress?: CarryProgress };

@Injectable()
export class AppMoveRunnerService implements OnModuleDestroy {
  private readonly logger = new Logger(AppMoveRunnerService.name);
  private readonly runs = new Map<string, MoveRun>();
  /** The builds after a move, one at a time per server: the server runs the apps meanwhile. */
  private readonly warming = new Map<string, Promise<void>>();
  /** The moves whose build waits or runs in this process. */
  private readonly warmIds = new Set<string>();
  /** Test seam for the domain work (DNS lookups, page reads, agent scripts). */
  domainOverrides: Partial<DomainsDeps> = {};
  /** Moves whose probe could not be kept in this process: shared with every domain step, and read before the source is cleaned (fail closed). */
  private readonly probeLost = new Set<string>();
  timing: RunnerTiming = { heartbeatMs: 10_000, deployPollMs: 2_000, partRetryBackoffMs: 2_000, partRetryBackoffMaxMs: 60_000, busyBackoffMs: 1_000, busyBackoffMaxMs: 15_000, cancelWaitMs: 60_000, rollbackDeployWaitMs: ROLLBACK_DEPLOY_WAIT_MS, agentReconnectWaitMs: 10 * 60_000, agentPollMs: 3_000, userDeployWaitMs: 10 * 60_000, warmBuildWaitMs: 3600_000, warmBuildPollMs: 3_000 };

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly apps: ApplicationsService,
    private readonly preflights: MovePreflightService,
    private readonly transfers: PartTransferService,
    private readonly portAlloc: PortAllocatorService,
    private readonly dns: DnsAutomationService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly lease: DeployLeaseService,
    @Optional() private readonly images?: ImageCarryService,
  ) {}

  onModuleDestroy(): void {
    for (const r of this.runs.values()) if (r.heartbeat) clearInterval(r.heartbeat);
  }

  // ───────────────────────────── entry points ─────────────────────────────

  isRunning(moveId: string): boolean {
    return this.runs.has(moveId);
  }

  /** Drive a move: a fresh one from QUEUED, or an orphaned one (a restarted hub) from wherever it stopped. Never throws. */
  async run(moveId: string): Promise<void> {
    if (this.runs.has(moveId)) return;
    const run: MoveRun = { moveId, cancelled: false, handles: new Set(), reqs: new Map(), log: [] };
    this.runs.set(moveId, run);
    try {
      const claimed = await this.prisma.appMove.updateMany({
        where: { id: moveId, phase: { notIn: APP_MOVE_TERMINAL } },
        data: { ownerId: this.lease.bootId, heartbeatAt: new Date() },
      });
      if (claimed.count !== 1) return;
      run.heartbeat = setInterval(() => void this.beat(moveId), this.timing.heartbeatMs);
      run.heartbeat.unref?.();
      const move = await this.load(moveId);
      await this.dispatch(run, move);
    } catch (e) {
      if (e instanceof MoveDefer) {
        // an agent we need is offline: release the move; the recovery loop retries until its deadline
        await this.prisma.appMove.updateMany({ where: { id: moveId, ownerId: this.lease.bootId }, data: { ownerId: null } }).catch(() => undefined);
      } else {
        this.logger.error(`move ${moveId} crashed: ${e instanceof Error ? e.message : String(e)}`);
        await this.crashed(moveId, e).catch(() => undefined);
      }
    } finally {
      if (run.heartbeat) clearInterval(run.heartbeat);
      this.runs.delete(moveId);
    }
  }

  /** Where a move resumes, by the phase it was left in (the row decides, never the process). */
  private async dispatch(run: MoveRun, move: AppMove): Promise<void> {
    switch (move.phase) {
      case "QUEUED":
        return this.forward(run, move);
      case "PRECHECK":
      case "STOPPING_SOURCE":
      case "TRANSFERRING":
        // A part stream cannot be picked up where the dead hub left it, and an apply that was under way has an unknown outcome: the move
        // rolls back (cleanup is idempotent; the source was never modified), always the same way. The snapshot of an archive an apply
        // may have wiped is the only intact copy of it, so it is kept first.
        if (move.phase === "TRANSFERRING") await this.keepUnknownApplySnapshots(run, move);
        return this.rollback(run, move.id, "hub_restarted", move.phase);
      case "DEPLOYING":
        return this.resumeDeploying(run, move.id);
      case "FINALIZING":
        return this.finalize(run, move.id);
      case "ROLLING_BACK":
        return this.rollback(run, move.id, (move.failureReason as AppMoveFailureReason | null) ?? "hub_restarted", move.failurePhase ?? "TRANSFERRING");
      default:
        return;
    }
  }

  /** Ask a running move to stop: only meaningful before the cutover. Kills in-flight agent commands + relays. */
  requestCancel(moveId: string): void {
    const run = this.runs.get(moveId);
    if (!run) return;
    run.cancelled = true;
    for (const h of run.handles) h.cancel(new Error("move cancelled"));
    for (const r of run.reqs.values()) this.agentWs.cancelCommand(r.serverId, r.reqId);
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async load(id: string): Promise<AppMove> {
    const m = await this.prisma.appMove.findUnique({ where: { id } });
    if (!m) throw new Error(`move ${id} not found`);
    return m;
  }

  private async beat(id: string): Promise<void> {
    await this.prisma.appMove.updateMany({ where: { id, ownerId: this.lease.bootId, phase: { notIn: APP_MOVE_TERMINAL } }, data: { heartbeatAt: new Date() } }).catch(() => undefined);
  }

  private async setPhase(id: string, phase: AppMovePhase, data: Prisma.AppMoveUpdateInput = {}): Promise<void> {
    await this.prisma.appMove.update({ where: { id }, data: { phase, ...data } });
  }

  private async setVolumes(id: string, vols: StoredVolume[]): Promise<void> {
    await this.prisma.appMove.update({ where: { id }, data: { volumes: vols as unknown as Prisma.InputJsonValue } });
  }

  private note(run: MoveRun, line: string): void {
    run.log.push(`${new Date().toISOString()} ${scrubMoveOutput(line)}`.slice(0, 600));
  }

  private async flushLog(run: MoveRun): Promise<void> {
    let tail = run.log.join("\n");
    if (tail.length > LOG_TAIL_MAX) tail = tail.slice(tail.length - LOG_TAIL_MAX);
    await this.prisma.appMove.update({ where: { id: run.moveId }, data: { logTail: tail } }).catch(() => undefined);
  }

  /** Persist a warning once (same code + details are not repeated). */
  private async warn(id: string, code: AppMoveWarningCode, details?: Record<string, unknown>): Promise<void> {
    const m = await this.prisma.appMove.findUnique({ where: { id }, select: { warnings: true } });
    const list = asArray<MoveWarning>(m?.warnings);
    const key = JSON.stringify({ code, details: details ?? null });
    if (list.some((w) => JSON.stringify({ code: w.code, details: w.details ?? null }) === key)) return;
    await this.prisma.appMove.update({ where: { id }, data: { warnings: [...list, { code, ...(details ? { details } : {}) }] as unknown as Prisma.InputJsonValue } });
  }

  /** The move's domain work (src/app-moves/move-domains.ts): what it found becomes warnings; it never throws. */
  private async domainWork(id: string, fn: (d: DomainsDeps, moveId: string) => Promise<MoveWarningOut[]>): Promise<void> {
    try {
      for (const w of await fn({ ...makeDomainsDeps({ prisma: this.prisma, dns: this.dns, agentWs: this.agentWs }), ...this.domainOverrides, probeLost: this.probeLost }, id)) await this.warn(id, w.code, w.details);
    } catch {
      /* the report is evidence, not a step the move depends on */
    }
  }

  /**
   * The domain work of a move whose app a project move had stopped: asked of the project after it started the app again on the target
   * (probe first, then DNS, certificates and the page by address). Idempotent: names already done are not planned again.
   */
  async finishDeferredDomains(id: string, opts: { notServing?: boolean } = {}): Promise<void> {
    // a writer the project could not show running is recorded as a failed probe, without asking the proxy about a name with no app behind it
    await this.domainWork(id, opts.notServing ? recordNotServing : probeTempAddress);
    await this.domainWork(id, finalizeDomains);
    // the old container goes now (its own move left it for this moment), or is kept when the probe failed
    const run: MoveRun = { moveId: id, cancelled: false, handles: new Set(), reqs: new Map(), log: [] };
    await this.cleanSource(run, id);
  }

  /** Stamp a moment into the move's stored plan, once (a resumed run keeps the first). */
  private async stampPlan(id: string, key: "sourceStoppedAt" | "targetServedAt" | "imageReadyAt"): Promise<void> {
    const m = await this.load(id);
    const plan = this.plan(m) as Record<string, unknown>;
    if (typeof plan[key] === "string") return;
    await this.prisma.appMove.update({ where: { id }, data: { plan: { ...plan, [key]: new Date().toISOString() } as unknown as Prisma.InputJsonValue } });
  }

  /**
   * The old container (and the uploaded certificate) on the source are removed once the app runs on the target. When the new server did not
   * answer for the app through its own address, they are kept exactly as they are: the names still point at the old server, and an undo has
   * more to go back to. The move says so, and the archive purge removes them later like the archived volumes.
   */
  private async cleanSource(run: MoveRun, id: string): Promise<void> {
    const move = await this.load(id);
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (!app) return;
    if (this.probeLost.has(id) || parseReport(move.domainsReport)?.domains.some((x) => x.probe && !x.probe.ok)) {
      await this.keepSourceContainer(id);
      return;
    }
    try {
      const life = await this.apps.moveLifecycle(app);
      const script = [app.certPem ? buildCustomCertRemoveScript(app.id) : "", life.removeContainer].filter(Boolean).join("\n");
      const r = await this.cmd(run, move.sourceServerId, script, "deploy", life.timeoutMs);
      if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}`);
    } catch {
      await this.warn(id, "source_cleanup_failed");
    }
  }

  private async keepSourceContainer(id: string): Promise<void> {
    const m = await this.load(id);
    await this.prisma.appMove.update({ where: { id }, data: { plan: { ...(this.plan(m) as Record<string, unknown>), sourceContainerKept: true } as unknown as Prisma.InputJsonValue } });
    await this.warn(id, "source_container_kept");
    // a move that had finished already (its domain work was deferred): the archive clock starts now for what is kept
    if (m.phase === "COMPLETED") {
      const days = Math.max(m.retainDays, 1);
      await this.prisma.appMove.update({ where: { id }, data: { sourcePurgedAt: null, archiveUntil: m.archiveUntil ?? new Date(Date.now() + days * 24 * HOUR_MS) } });
    }
  }

  /** One agent command, tracked so a cancel can kill it. Rejects (never resolves a failure silently) on transport errors. */
  private async cmd(run: MoveRun, serverId: string, script: string, capability: "deploy" | "backup", timeoutMs: number, opts?: { reqId: string; beforeSend: (reqId: string) => Promise<void> }): Promise<{ exitCode: number; output: string }> {
    let reqId: string | undefined;
    try {
      return await this.agentWs.sendCommand(serverId, script, capability, timeoutMs, undefined, (id) => {
        reqId = id;
        run.reqs.set(id, { serverId, reqId: id });
      }, opts);
    } finally {
      if (reqId) run.reqs.delete(reqId);
    }
  }

  /** Called between steps: stop for a cancel request or an exceeded deadline (only before the cutover). */
  private async checkpoint(run: MoveRun, id: string, phase: AppMovePhase): Promise<void> {
    if (run.cancelled) throw new MoveAbort("cancelled", phase);
    const m = await this.prisma.appMove.findUnique({ where: { id }, select: { cancelRequested: true, deadlineAt: true } });
    if (m?.cancelRequested) throw new MoveAbort("cancelled", phase);
    if (m?.deadlineAt && m.deadlineAt.getTime() < Date.now()) throw new MoveAbort("deadline_exceeded", phase);
  }

  /**
   * A command's time limit, cut to what is left before the move's own deadline (the app stays stopped for as long as the transfer runs):
   * one that would not have a useful minute left is not started. An apply that is killed at the deadline is an unknown outcome - the held
   * snapshot and the apply's replay protocol cover it - and one that ran on past it would keep the app down.
   */
  private async withinDeadline(run: MoveRun, id: string, limitMs: number): Promise<number> {
    const m = await this.prisma.appMove.findUnique({ where: { id }, select: { deadlineAt: true } });
    if (!m?.deadlineAt) return limitMs;
    const left = m.deadlineAt.getTime() - Date.now();
    if (left < 60_000) throw new MoveAbort("deadline_exceeded", "TRANSFERRING");
    return Math.min(limitMs, left);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      t.unref?.();
    });
  }

  private acksOf(m: AppMove): Partial<MoveAckInput> {
    return (m.acks && typeof m.acks === "object" ? (m.acks as Partial<MoveAckInput>) : {}) ?? {};
  }

  private plan(m: AppMove): { precopy?: boolean; fence?: Array<{ name: string; policy: "no" | "always" | "unless-stopped" | "on-failure" }>; cheap: boolean; totalBytes: number; partBytes?: number; hostPort?: { from: number | null; to: number | null }; domain?: { to: string | null }; volumes?: { dockerName: string; state: string }[] } {
    return (m.plan && typeof m.plan === "object" ? (m.plan as never) : { cheap: false, totalBytes: 0 }) as never;
  }

  // ───────────────────────────── forward path ─────────────────────────────

  private async forward(run: MoveRun, move: AppMove): Promise<void> {
    const id = move.id;
    const cheap = this.plan(move).cheap === true;
    try {
      await this.precheck(run, id);
      await this.domainWork(id, captureDomainBaseline);
      if (!cheap) {
        // A Git app's image is built on the target BEFORE the source is stopped: a failed build rolls back with the app
        // never having stopped, and the downtime window holds only the data sync + start + switch.
        await this.prebuild(run, id);
        // matrix row 97 (opt-in): the volumes travel once while the app still serves; only the delta waits for the stop
        if (this.plan(move).precopy === true) {
          await this.stampPlan(id, "imageReadyAt"); // a cleanup need not wait for the volumes
          await this.precopyVolumes(run, id);
        }
        await this.stopSource(run, id);
        await this.transfer(run, id);
      }
      if (!cheap) await this.assertFence(run, id); // the last look before the switch
      await this.cutover(run, id);
    } catch (e) {
      let abort = this.asAbort(e, cheap ? "PRECHECK" : (await this.load(id)).phase);
      // a cancel kills the in-flight command, which then looks like a failure: report what actually happened
      if (abort.reason !== "cancelled" && (run.cancelled || (await this.load(id)).cancelRequested)) abort = new MoveAbort("cancelled", abort.phase);
      await this.rollback(run, id, abort.reason, abort.phase, abort.detail);
      return;
    }
    if (cheap) return; // the cheap cutover completed the move in its transaction
    await this.deployPhase(run, id);
  }

  private asAbort(e: unknown, phase: AppMovePhase): MoveAbort {
    if (e instanceof MoveAbort) return e;
    if (e instanceof MoveDefer) throw e;
    this.logger.warn(`move step failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`);
    return new MoveAbort("internal_error", phase, e instanceof Error ? scrubMoveOutput(e.message) : undefined);
  }

  private async precheck(run: MoveRun, id: string): Promise<void> {
    let move = await this.load(id);
    const plan = this.plan(move);
    const deadline = new Date(Date.now() + BASE_DEADLINE_MS + Math.ceil((plan.totalBytes ?? 0) / FLOOR_BYTES_PER_SEC) * 1000);
    await this.setPhase(id, "PRECHECK", { startedAt: new Date(), deadlineAt: deadline });
    move = await this.load(id);
    await this.checkpoint(run, id, "PRECHECK");

    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (!app || app.serverId !== move.sourceServerId) throw new MoveAbort("changed_under_us", "PRECHECK");
    const target = await this.prisma.server.findUnique({ where: { id: move.targetServerId } });
    if (!target || target.teamId !== move.teamId) throw new MoveAbort("preflight_changed", "PRECHECK", "target server is gone");

    // A queued user deploy waits for the move (claimNext holds it) and is never a reason to abort. One that is already
    // RUNNING is waited out for a bounded time first, so the preflight below only fails for a deploy that will not end.
    await this.waitForRunningDeploy(run, id, move.appId);

    // Re-probe both agents and rebuild the plan; any structural difference or new blocker rolls back before a byte moves.
    const fresh = await this.preflights.computePreflight(app, target, this.acksOf(move), move.requestedBy, false, id, { undo: typeof (move.plan as { undoOf?: unknown } | null)?.undoOf === "string" });
    if (!fresh.ok) throw new MoveAbort("preflight_changed", "PRECHECK", fresh.blockers.map((b) => b.code).join(","));
    const shape = (v: { dockerName: string; state: string }[] | undefined): string => JSON.stringify((v ?? []).map((x) => [x.dockerName, x.state]));
    // The volume set, whether the host port changes and the derived domain must match; sizes and the exact reallocated
    // port may legitimately drift while the app runs, so they are not compared.
    const portChanges = (h: { from?: number | null; to?: number | null } | undefined): boolean => (h?.from ?? null) !== (h?.to ?? null);
    if (shape(fresh.plan.volumes) !== shape(plan.volumes) || portChanges(fresh.plan.hostPort) !== portChanges(plan.hostPort) || fresh.plan.domain.to !== plan.domain?.to) {
      throw new MoveAbort("preflight_changed", "PRECHECK", "plan differs from the preflight");
    }
    this.note(run, "precheck ok");
    if (plan.cheap) return;

    // Create the labelled destination volumes (and the staging dir) on the target.
    const vols = asArray<StoredVolume>(move.volumes);
    const toPrepare = vols.filter((v) => v.state === "PENDING");
    const script = buildMovePrepareScript(
      id,
      toPrepare.map((v) => ({ dockerName: v.dockerName, ...(v.kind === "compose" ? { compose: { project: composeProject(app), key: v.name } } : {}) })),
    );
    let r: { exitCode: number; output: string };
    try {
      r = await this.cmd(run, move.targetServerId, script, "backup", MOVE_TIMEOUTS.prepare);
    } catch (e) {
      throw new MoveAbort(this.offline(e) ? "agent_offline" : "prepare_failed", "PRECHECK");
    }
    const created = r.exitCode === 0 ? parseMovePrepare(r.output, toPrepare.map((v) => v.dockerName)) : null;
    if (!created) throw new MoveAbort("prepare_failed", "PRECHECK", scrubMoveOutput(r.output).slice(-200));
    // a volume that already existed here is an archive of an earlier move of this app: remember until when that archive is wanted
    const prior = await this.prisma.appMove
      .findFirst({ where: { appId: move.appId, id: { not: id }, phase: "COMPLETED", sourcePurgedAt: null, sourceServerId: move.targetServerId }, orderBy: { createdAt: "desc" }, select: { archiveUntil: true } })
      .catch(() => null);
    await this.setVolumes(
      id,
      vols.map((v) =>
        v.state === "PENDING"
          ? { ...v, createdOnTarget: created[v.dockerName] === true, archiveOverwritten: created[v.dockerName] === false, ...(created[v.dockerName] === false ? { priorArchiveUntil: prior?.archiveUntil ? new Date(prior.archiveUntil).toISOString() : null } : {}) }
          : v,
      ),
    );
    await this.flushLog(run);
  }

  /**
   * Build the app's image on the target at the commit it runs now (no container is started, nothing is routed, the source
   * keeps serving). Runs in PRECHECK, before STOPPING_SOURCE: a failure here aborts the move with the source untouched.
   * The image is tagged `tugra_<id>:mv<moveId>`; the move's deploy after the cutover retags it instead of building again.
   * An app with no known running commit is not built here (today's behaviour: the deploy builds the branch head) and the
   * move says so.
   */
  private async prebuild(run: MoveRun, id: string): Promise<void> {
    await this.checkpoint(run, id, "PRECHECK");
    const move = await this.load(id);
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (!app || app.serverId !== move.sourceServerId) throw new MoveAbort("changed_under_us", "PRECHECK");
    if (app.source !== "IMAGE") await this.waitForCleanup(run, id, [move.sourceServerId, move.targetServerId]);
    if (app.source === "COMPOSE") await this.carryComposeRunning(run, app, id, move.sourceServerId, move.targetServerId, 0, true);
    const bp = await this.apps.moveBuildPlan(app, id);
    if (bp.git && !bp.pin) await this.warn(id, "move_build_unpinned");
    if (!bp.prebuild || !bp.pin) return;
    const pin = bp.pin;
    // a project move may have built this exact commit already, before any of its apps stopped: name that image as this move's and build nothing
    const staged = stagedPrebuildVersion(pin.sha);
    if (staged) {
      const adopt = await this.cmd(run, move.targetServerId, adoptStagedScript(app, staged, movePrebuildVersion(id)), "deploy", MOVE_TIMEOUTS.stat).catch(() => null);
      if (adopt && adopt.exitCode === 0 && adopt.output.includes("TUGRA_STAGED_OK")) {
        this.note(run, `using the image of ${pin.sha.slice(0, 12)} built before the project's apps stopped`);
        await this.flushLog(run);
        return;
      }
    }
    await this.buildFor(run, app, id, move.sourceServerId, move.targetServerId, pin, movePrebuildVersion(id), { stagingId: id, idx: 0 });
  }

  /**
   * A project move's first step, before anything stops: build this app's image for the commit it runs, on the target (or on the source and
   * carry it, for a small target), under the commit-keyed tag its own move then takes over. Nothing is built for an app that is not built
   * from Git on its deploy server, or whose running commit is unknown. Throws {@link MoveAbort} (reason, detail) when the build fails.
   */
  async stagePrebuild(appId: string, srcServerId: string, dstServerId: string, stagingId: string, idx: number, onStaged?: (tags: string[]) => Promise<void> | void, onCarry?: CarryProgress): Promise<"built" | "skipped"> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) return "skipped";
    const run: MoveRun = { moveId: stagingId, cancelled: false, handles: new Set(), reqs: new Map(), log: [] };
    if (app.source !== "IMAGE") await this.waitForCleanup(run, stagingId, [srcServerId, dstServerId], true);
    if (app.source === "COMPOSE") {
      return (await this.carryComposeRunning(run, app, stagingId, srcServerId, dstServerId, idx, false, onStaged, onCarry)) > 0 ? "built" : "skipped";
    }
    const bp = await this.apps.moveBuildPlan(app, stagingId);
    if (!bp.prebuild || !bp.pin) return "skipped";
    const version = stagedPrebuildVersion(bp.pin.sha);
    if (!version) return "skipped";
    await this.buildFor(run, app, stagingId, srcServerId, dstServerId, bp.pin, version, { stagingId, idx, ...(onCarry ? { onProgress: onCarry } : {}) });
    return "built";
  }

  /**
   * A cleanup that runs on one of the servers would remove what the image is made with. The move is on record by now, so no new one starts
   * (see takeCleanupHold); one that had started is waited for. One that takes very long is not: a build that fails then ends the move with
   * the app still serving on the source. `project`: `id` is a project move's.
   */
  private async waitForCleanup(run: MoveRun, id: string, serverIds: readonly string[], project = false): Promise<void> {
    const until = Date.now() + this.timing.userDeployWaitMs;
    let noted = false;
    for (const serverId of new Set(serverIds)) {
      while (await this.prisma.$transaction((tx) => lockServer(tx, serverId))) {
        if (!noted) {
          noted = true;
          this.note(run, "waiting for a disk cleanup on the server to finish");
          await this.flushLog(run);
        }
        await this.checkpoint(run, id, "PRECHECK");
        if (project && (await this.prisma.projectMove.findUnique({ where: { id }, select: { cancelRequested: true } }))?.cancelRequested) throw new MoveAbort("cancelled", "PRECHECK");
        if (Date.now() > until) return;
        await this.sleep(this.timing.deployPollMs);
      }
    }
  }

  /** Build `tugra_<app>:<version>` at `pin` where the memory is (see moveBuildHost) and make sure the target ends up holding it. */
  private async buildFor(
    run: MoveRun,
    app: Application,
    moveId: string,
    srcServerId: string,
    dstServerId: string,
    pin: MovePin,
    version: string,
    carry: CarryTarget,
  ): Promise<void> {
    const [src, dst] = await Promise.all([
      this.prisma.server.findUnique({ where: { id: srcServerId }, select: { name: true, memTotalBytes: true, arch: true } }),
      this.prisma.server.findUnique({ where: { id: dstServerId }, select: { name: true, memTotalBytes: true, arch: true } }),
    ]);
    // THE image strategy (decideImageStrategy, the preflight's own rule), asked again NOW with what the hosts say at this moment: the running image
    // travels only when it is readable, within the carry limit and built for the target's CPU; otherwise it is built, on the target when the two CPUs
    // differ (only it makes an image it can run), else where the memory is (a small target builds nothing: the source builds and the image travels).
    let strategy: ImageStrategy | null = null;
    let archDiffers = false;
    if (app.source === "GIT" && this.images) {
      const [facts, srcArch, dstArch] = await Promise.all([
        this.cmd(run, srcServerId, runningFactsScript(app), "deploy", MOVE_TIMEOUTS.stat).then((r) => parseRunningFacts(r.output), (e: unknown) => { if (this.offline(e)) throw new MoveAbort("agent_offline", "PRECHECK"); return null; }),
        this.cmd(run, srcServerId, DAEMON_ARCH_SCRIPT, "deploy", MOVE_TIMEOUTS.stat).then((r) => parseDaemonArch(r.output), () => null),
        this.cmd(run, dstServerId, DAEMON_ARCH_SCRIPT, "deploy", MOVE_TIMEOUTS.stat).then((r) => parseDaemonArch(r.output), () => null),
      ]);
      const sourceArch = normArch(srcArch) ?? normArch(src?.arch);
      const targetArch = normArch(dstArch) ?? normArch(dst?.arch);
      archDiffers = !!sourceArch && !!targetArch && sourceArch !== targetArch;
      // an image the source cannot describe (unreadable) decides nothing: the carry decides as before (it names the container's image by id)
      strategy = facts && facts.state !== "unknown"
        ? decideImageStrategy({ source: "GIT", prebuildEligible: true, running: facts, sourceArch, targetArch, sourceMemBytes: src?.memTotalBytes, targetMemBytes: dst?.memTotalBytes, maxImageBytes: MAX_IMAGE_BYTES })
        : // no readable answer about the running image (an older agent's output): the carry decides as before, but two hosts of different CPUs
          // never carry - the target builds
          sourceArch && targetArch && sourceArch !== targetArch
          ? { mode: "build", buildHost: "target", why: "arch", sizeBytes: null }
          : !sourceArch || !targetArch
            ? { mode: "build", buildHost: "target", why: "platform_unknown", sizeBytes: null } // fail-closed: a CPU nobody could name never carries
            : null;
      if (strategy?.mode === "build" && strategy.why === "arch") this.note(run, "the image the app runs is built for another CPU than the target's: building it on the target instead of carrying it");
      if (strategy?.mode === "build" && strategy.why === "too_large") this.note(run, "the image the app runs is over the carry limit: building it instead");
      if (strategy?.mode === "build" && strategy.why === "platform_unknown") this.note(run, "the CPU architecture of the image the app runs or of the target could not be read: building it on the target instead of carrying it");
    }
    // What runs today travels as it is (its exact image id): nothing is rebuilt, and a commit the branch no longer has does not matter.
    // A build is only the fallback, when no container of the app runs on the source or its image cannot (or must not) be carried.
    if (app.source !== "COMPOSE" && this.images && (strategy === null || strategy.mode === "carry") && (await this.carryRunningImage(run, app, version, srcServerId, dstServerId, carry))) return;
    // the build host: the strategy's; after a carry that failed, still the target when the two CPUs differ (only it builds an image it can run)
    const host = strategy?.mode === "build" && strategy.buildHost ? strategy.buildHost : archDiffers ? "target" : this.images && app.source === "GIT" ? moveBuildHost(src?.memTotalBytes, dst?.memTotalBytes) : "target";
    const buildServerId = host === "source" ? srcServerId : dstServerId;
    const buildServer = host === "source" ? src : dst;
    this.note(
      run,
      host === "source"
        ? `building ${pin.sha.slice(0, 12)} on the source (the target has ${gib(dst?.memTotalBytes)} GB of memory, the source ${gib(src?.memTotalBytes)} GB), then carrying the image to the target`
        : `building ${pin.sha.slice(0, 12)} on the target before the app is stopped`,
    );
    await this.flushLog(run);
    let build: { script: string; timeoutMs: number; nonce?: string };
    try {
      build = await this.apps.moveBuildScript(app, moveId, pin, version, buildServerId);
    } catch (e) {
      throw new MoveAbort("prebuild_failed", "PRECHECK", e instanceof Error ? scrubMoveOutput(e.message) : undefined);
    }
    let r: { exitCode: number; output: string };
    try {
      r = await this.cmd(run, buildServerId, build.script, "deploy", build.timeoutMs);
    } catch (e) {
      throw new MoveAbort(this.offline(e) ? "agent_offline" : "prebuild_failed", "PRECHECK");
    }
    if (r.exitCode !== 0) {
      if (/pinned commit not found|reference is not a tree/i.test(r.output)) {
        throw new MoveAbort(
          "prebuild_failed",
          "PRECHECK",
          `the commit this app runs (${pin.sha.slice(0, 12)}) is no longer in the branch's history, and no running image of the app could be carried instead. Deploy the app from the branch's latest commit, then start the move again.`,
        );
      }
      throw new MoveAbort("prebuild_failed", "PRECHECK", describeBuildFailure((await this.apps.logForStorage(app.id))(r.output), { serverName: buildServer?.name, memBytes: buildServer?.memTotalBytes }, build.nonce));
    }
    const built = parseCommit(r.output);
    if (!built || !(built.sha.toLowerCase().startsWith(pin.sha.toLowerCase()) || pin.sha.toLowerCase().startsWith(built.sha.toLowerCase()))) {
      throw new MoveAbort("prebuild_failed", "PRECHECK", "the build used a different commit than the one the app runs");
    }
    if (host === "source") await this.carryPrebuilt(run, app, version, srcServerId, dstServerId, carry);
    this.note(run, host === "source" ? "image built on the source and carried to the target" : "image built on the target");
    await this.flushLog(run);
  }

  /**
   * A compose app moves with the images its containers run (see move-compose-images.ts), carried before anything stops. Nothing to carry,
   * no carrier in this hub or an image that cannot travel leaves the stack to pull as it always did; an agent that goes offline aborts
   * the move while the source still serves. Returns how many images travelled. With `record`, the move keeps which move-owned ref each service
   * must run from (AppMove.composeCarry): the target's deploy reads it. A project move's staging step (no AppMove of its own yet) records nothing;
   * each app's own move asks again and finds the image already on the target.
   */
  private async carryComposeRunning(run: MoveRun, app: Application, id: string, srcServerId: string, dstServerId: string, idx: number, record: boolean, onStaged?: (tags: string[]) => Promise<void> | void, onCarry?: CarryProgress): Promise<number> {
    const images = this.images;
    if (!images) return 0;
    try {
      const r = await carryComposeImages(
        {
          cmd: (server, script) => this.cmd(run, server, script, "deploy", MOVE_TIMEOUTS.stat),
          ensure: (ref, n) => images.ensureOnTarget({ moveId: id, idx: imageIdx(n), srcServerId, dstServerId, ref, ...(onCarry ? { onProgress: onCarry } : {}) }).then(() => undefined),
          note: (line) => this.note(run, line),
          created: (tag) => onStaged?.([tag]),
        },
        app,
        srcServerId,
        dstServerId,
        idx,
      );
      if (record && r.carried > 0) await this.prisma.appMove.update({ where: { id }, data: { composeCarry: r.refs as unknown as Prisma.InputJsonValue } });
      await this.flushLog(run);
      return r.carried;
    } catch (e) {
      if (this.offline(e) || (e as { reason?: unknown }).reason === "agent_offline") throw new MoveAbort("agent_offline", "PRECHECK");
      this.note(run, "the stack's running images could not be carried: the target pulls them");
      await this.flushLog(run);
      return 0;
    }
  }

  /** Carry the image the app's container runs on the source to the target, named as the move's pre-built image. False when there is
   *  nothing running to carry or the carry failed for a reason a build can still get past (then the caller builds). */
  private async carryRunningImage(
    run: MoveRun,
    app: Application,
    version: string,
    srcServerId: string,
    dstServerId: string,
    carry: CarryTarget,
  ): Promise<boolean> {
    let tagged: { exitCode: number; output: string };
    try {
      tagged = await this.cmd(run, srcServerId, tagRunningImageScript(app, version), "deploy", MOVE_TIMEOUTS.stat);
    } catch (e) {
      if (this.offline(e)) throw new MoveAbort("agent_offline", "PRECHECK");
      return false;
    }
    if (tagged.exitCode !== 0 || !/TUGRA_RUNNING_TAGGED sha256:/.test(tagged.output)) {
      this.note(run, "no running container of the app on the source: building its image instead");
      await this.flushLog(run);
      return false;
    }
    this.note(run, "carrying the image the app runs on the source to the target (no rebuild)");
    await this.flushLog(run);
    try {
      await this.carryPrebuilt(run, app, version, srcServerId, dstServerId, carry);
    } catch (e) {
      if (e instanceof MoveAbort && e.reason === "agent_offline") throw e;
      this.note(run, `the running image could not be carried (${e instanceof MoveAbort ? (e.detail ?? e.reason) : "error"}): building it instead`);
      await this.flushLog(run);
      return false;
    }
    this.note(run, "the running image is on the target");
    await this.flushLog(run);
    return true;
  }

  /** The source built the image: give it the travel tag, carry it to the target, name it there under `version`, tidy the source. */
  private async carryPrebuilt(
    run: MoveRun,
    app: Application,
    version: string,
    srcServerId: string,
    dstServerId: string,
    carry: CarryTarget,
  ): Promise<void> {
    const images = this.images;
    if (!images) throw new MoveAbort("prebuild_failed", "PRECHECK", "no image carrier in this hub");
    let ref: string | null = null;
    try {
      const idOut = await this.cmd(run, srcServerId, builtImageIdScript(app, version), "deploy", MOVE_TIMEOUTS.stat);
      const imageId = idOut.exitCode === 0 ? parseBuiltImageId(idOut.output) : null;
      ref = imageId ? carryRefFor(app, imageId) : null;
      if (!ref) throw new MoveAbort("prebuild_failed", "PRECHECK", "the image built on the source could not be found to carry");
      const tagged = await this.cmd(run, srcServerId, tagForCarryScript(app, version, ref), "deploy", MOVE_TIMEOUTS.stat);
      if (tagged.exitCode !== 0) throw new MoveAbort("prebuild_failed", "PRECHECK", scrubMoveOutput(tagged.output).slice(-200));
      this.note(run, "carrying the built image to the target");
      await this.flushLog(run);
      try {
        await images.ensureOnTarget({ moveId: carry.stagingId, idx: imageIdx(carry.idx), srcServerId, dstServerId, ref, ...(carry.onProgress ? { onProgress: carry.onProgress } : {}) });
      } catch (e) {
        if (e instanceof ImageCarryError) throw new MoveAbort(e.reason === "agent_offline" ? "agent_offline" : "prebuild_failed", "PRECHECK", `carrying the built image failed: ${e.message}`);
        throw e;
      }
      const adopted = await this.cmd(run, dstServerId, adoptCarriedScript(app, version, ref), "deploy", MOVE_TIMEOUTS.stat);
      if (adopted.exitCode !== 0) throw new MoveAbort("prebuild_failed", "PRECHECK", scrubMoveOutput(adopted.output).slice(-200));
    } catch (e) {
      if (e instanceof MoveAbort) throw e;
      throw new MoveAbort(this.offline(e) ? "agent_offline" : "prebuild_failed", "PRECHECK");
    } finally {
      // the source keeps serving from its own image; the build's tags there are only clutter
      await this.agentWs.sendCommand(srcServerId, dropSourceBuildScript(app, version, ref), "deploy", MOVE_TIMEOUTS.stat).catch(() => undefined);
    }
  }

  /** The commit a move deploys for this app (the one it runs now), or null: see ApplicationsService.moveBuildPlan. */
  private async runningCommit(id: string, appId: string): Promise<MovePin | null> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    return app ? (await this.apps.moveBuildPlan(app, id)).pin : null;
  }

  private async waitForRunningDeploy(run: MoveRun, id: string, appId: string): Promise<void> {
    const where = { appId, status: "RUNNING" as const, OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: "move:" } } }] };
    if ((await this.prisma.deployment.count({ where })) === 0) return;
    this.note(run, "waiting for a running deployment of the app to finish");
    const until = Date.now() + this.timing.userDeployWaitMs;
    for (;;) {
      await this.checkpoint(run, id, "PRECHECK");
      if ((await this.prisma.deployment.count({ where })) === 0) return;
      if (Date.now() > until) throw new MoveAbort("preflight_changed", "PRECHECK", "deploy_active: a deployment of the app was still running");
      await this.sleep(this.timing.deployPollMs);
    }
  }

  private offline(e: unknown): boolean {
    return /offline|disconnect|not connected/i.test(e instanceof Error ? e.message : String(e));
  }

  /**
   * Wait (bounded by `agentReconnectWaitMs`) until every agent in `servers` is connected. `true` = they are, `false` = the wait ran out.
   * With `phase` set the wait honours a cancel and the move's deadline between polls (a rollback passes none: it must finish).
   */
  private async waitForAgents(run: MoveRun, id: string, phase: AppMovePhase | null, servers: string[]): Promise<boolean> {
    const up = (): boolean => servers.every((s) => this.agentWs.isOnline(s));
    if (up()) return true;
    this.note(run, `waiting for a server's agent to reconnect (up to ${Math.round(this.timing.agentReconnectWaitMs / 1000)} s)`);
    await this.flushLog(run);
    const until = Date.now() + this.timing.agentReconnectWaitMs;
    while (!up()) {
      if (phase) await this.checkpoint(run, id, phase);
      if (Date.now() >= until) return false;
      await this.sleep(this.timing.agentPollMs);
    }
    this.note(run, "the agent is back");
    return true;
  }

  /** The app's Compose project (its adopted one, else tugra_<id>): the fence and the stopped check also find its services by that label. */
  private async projectOf(appId: string): Promise<string> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    return composeProject({ id: appId, composeAdopt: app?.composeAdopt });
  }

  /**
   * The write fence of the source: the app is proven stopped NOW. A source that rebooted (or whose agent dropped) can bring the app back
   * up by itself (a restart policy), and then everything packed or copied before that is a stale snapshot: the move never goes on to apply
   * or cut over with it - it stops and rolls back. Checked after every reconnect, before each apply and before the cutover.
   */
  private async assertFence(run: MoveRun, id: string): Promise<void> {
    const move = await this.load(id);
    let r: { exitCode: number; output: string };
    try {
      r = await this.cmd(run, move.sourceServerId, buildMoveVerifyStoppedScript(move.appId, await this.projectOf(move.appId)), "deploy", 60_000);
    } catch (e) {
      throw new MoveAbort(this.offline(e) ? "agent_offline" : "stop_unverified", "TRANSFERRING");
    }
    if (r.exitCode !== 0 || !hasMarker(r.output, "TUGRA_VX_QUIESCED")) {
      throw new MoveAbort("source_restarted", "TRANSFERRING", "the app is running on the source again: the data copied so far may be stale");
    }
  }

  /**
   * A step that is safe to run twice (a read, a stop, a repack, a part the target overwrites): when an agent drops while it runs, wait for
   * the agent and run it again, a bounded number of times. When the agent does not come back the original error surfaces and the
   * caller rolls the move back. Never used for a step that changes the target's data in place (prepare, apply).
   */
  private async idempotent<T>(run: MoveRun, id: string, phase: AppMovePhase, servers: string[], step: () => Promise<T>): Promise<T> {
    for (let drops = 0; ; drops++) {
      try {
        return await step();
      } catch (e) {
        if (!this.offline(e) || drops >= MAX_AGENT_DROPS) throw e;
        if (!(await this.waitForAgents(run, id, phase, servers))) throw e;
        // the source may have rebooted and started the app again while the agent was away
        if (phase === "TRANSFERRING") await this.assertFence(run, id);
        this.note(run, "continuing the step after the agent reconnected");
      }
    }
  }

  private async stopSource(run: MoveRun, id: string): Promise<void> {
    await this.checkpoint(run, id, "PRECHECK");
    await this.setPhase(id, "STOPPING_SOURCE");
    const move = await this.load(id);
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (!app || app.serverId !== move.sourceServerId) throw new MoveAbort("changed_under_us", "STOPPING_SOURCE");
    const life = await this.apps.moveLifecycle(app);
    const stop = async (): Promise<void> => {
      let r: { exitCode: number; output: string };
      try {
        r = await this.idempotent(run, id, "STOPPING_SOURCE", [move.sourceServerId], () => this.cmd(run, move.sourceServerId, life.stop, "deploy", life.timeoutMs));
      } catch (e) {
        if (e instanceof MoveAbort) throw e;
        throw new MoveAbort(this.offline(e) ? "agent_offline" : "stop_failed", "STOPPING_SOURCE");
      }
      if (r.exitCode !== 0) throw new MoveAbort("stop_failed", "STOPPING_SOURCE", scrubMoveOutput(r.output).slice(-200));
    };
    const verify = async (): Promise<boolean> => {
      try {
        const r = await this.idempotent(run, id, "STOPPING_SOURCE", [move.sourceServerId], () => this.cmd(run, move.sourceServerId, buildMoveVerifyStoppedScript(app.id, composeProject(app)), "deploy", 60_000));
        return r.exitCode === 0 && hasMarker(r.output, "TUGRA_VX_QUIESCED");
      } catch (e) {
        if (e instanceof MoveAbort) throw e;
        throw new MoveAbort(this.offline(e) ? "agent_offline" : "stop_unverified", "STOPPING_SOURCE");
      }
    };
    if (move.prevStatus === "RUNNING") await stop();
    let quiet = await verify();
    if (!quiet && move.prevStatus !== "RUNNING") {
      // the app was recorded STOPPED/FAILED yet something of it runs: stop it, then prove it
      await stop();
      quiet = await verify();
    }
    if (!quiet) throw new MoveAbort("stop_unverified", "STOPPING_SOURCE");
    if (move.prevStatus === "RUNNING") {
      // intentional: monitors/alerts treat STOPPED as expected during the move
      await this.prisma.application.updateMany({ where: { id: app.id, serverId: move.sourceServerId }, data: { status: "STOPPED" as AppStatus } });
    }
    // when the app stopped serving on the source: the project move's downtime reads it
    if (move.prevStatus === "RUNNING") await this.stampPlan(id, "sourceStoppedAt");
    this.note(run, "source stopped and verified quiescent");
    await this.flushLog(run);
  }

  /**
   * The write fence that holds through the cutover: the app's containers get `--restart=no`, so a reboot of the source (or anything Docker
   * does by itself) cannot start the app again after the last look. The original policies are recorded in the move BEFORE they are
   * changed, and put back when the move rolls back (unfenceSource). Done once per move (a resumed run keeps the record it already has).
   */
  private async fenceSource(run: MoveRun, id: string): Promise<void> {
    const move = await this.load(id);
    if (this.plan(move).fence) return;
    let read: { exitCode: number; output: string };
    try {
      read = await this.cmd(run, move.sourceServerId, buildMoveFenceReadScript(move.appId, await this.projectOf(move.appId)), "deploy", MOVE_TIMEOUTS.stat);
    } catch (e) {
      throw new MoveAbort(this.offline(e) ? "agent_offline" : "stop_unverified", "STOPPING_SOURCE");
    }
    const entries = read.exitCode === 0 ? parseMoveFence(read.output) : null;
    if (!entries) throw new MoveAbort("stop_unverified", "STOPPING_SOURCE", "the app's restart policies could not be read");
    await this.prisma.appMove.update({ where: { id }, data: { plan: { ...this.plan(move), fence: entries } as unknown as Prisma.InputJsonValue } }); // recorded BEFORE it is changed
    if (entries.length === 0) return;
    let applied: { exitCode: number; output: string };
    try {
      applied = await this.cmd(run, move.sourceServerId, buildMoveFenceApplyScript(entries), "deploy", MOVE_TIMEOUTS.stat);
    } catch (e) {
      throw new MoveAbort(this.offline(e) ? "agent_offline" : "stop_unverified", "STOPPING_SOURCE");
    }
    if (applied.exitCode !== 0 || !hasMarker(applied.output, "TUGRA_VX_FENCE_DONE")) throw new MoveAbort("stop_unverified", "STOPPING_SOURCE", "the app could not be fenced against a restart");
    this.note(run, "source fenced: its containers will not restart by themselves");
  }

  /** The rollback gives the source's containers their own restart policies back (best effort: a failure is a warning, the app still runs). */
  private async unfenceSource(run: MoveRun, move: AppMove): Promise<void> {
    const fence = this.plan(move).fence;
    if (!fence || fence.length === 0) return;
    try {
      const r = await this.cmd(run, move.sourceServerId, buildMoveFenceRestoreScript(fence), "deploy", MOVE_TIMEOUTS.stat);
      if (r.exitCode === 0 && hasMarker(r.output, "TUGRA_VX_FENCE_RESTORED")) return;
    } catch {
      /* warned below */
    }
    await this.warn(move.id, "restart_policy_not_restored", { containers: fence.map((f) => f.name).join(", ") });
  }

  private async transfer(run: MoveRun, id: string): Promise<void> {
    await this.checkpoint(run, id, "STOPPING_SOURCE");
    await this.setPhase(id, "TRANSFERRING");
    await this.fenceSource(run, id);
    const move = await this.load(id);
    const vols = asArray<StoredVolume>(move.volumes);
    const src = move.sourceServerId;
    const dst = move.targetServerId;
    const partBytes = Math.min(this.plan(move).partBytes ?? DEFAULT_PART_BYTES, MAX_PART_MIB * 1024 * 1024); // a plan made before the cap is cut down too

    for (let i = 0; i < vols.length; i++) {
      const vol = vols[i];
      if (vol.state === "SKIPPED" || vol.state === "APPLIED") continue;
      const size = vol.sizeBytes ?? 0;
      await this.checkpoint(run, id, "TRANSFERRING");

      // 0. a pre-copied volume: only the delta travels, and the target must prove equal to the stopped source; otherwise the full copy below
      if (vol.precopied && vol.state === "PENDING") {
        if (await this.deltaVolume(run, id, vols, i, partBytes)) continue;
        // the full copy replaces it: the pre-copied content goes first, so the full apply's snapshot holds nothing and two copies never need room
        let dr: { exitCode: number; output: string };
        try {
          dr = await this.cmd(run, dst, buildMovePrecopyDropScript(id, i, vol.dockerName), "backup", await this.withinDeadline(run, id, MOVE_TIMEOUTS.apply(vol.sizeBytes ?? 0)));
        } catch (e) {
          throw new MoveAbort(this.offline(e) ? "agent_offline" : "apply_failed", "TRANSFERRING");
        }
        if (dr.exitCode !== 0 || !dr.output.includes("TUGRA_VX_EMPTIED")) throw new MoveAbort("apply_failed", "TRANSFERRING", "the pre-copied volume could not be emptied for the full copy");
        vols[i] = { ...vols[i], precopied: false };
        await this.setVolumes(id, vols);
      }

      // 1. pack on the source
      if (vol.state === "PENDING") {
        let r: { exitCode: number; output: string };
        try {
          // a pack starts from an empty staging dir: running it again after a dropped agent is safe
          const packLimit = await this.withinDeadline(run, id, MOVE_TIMEOUTS.pack(size));
          r = await this.idempotent(run, id, "TRANSFERRING", [src], () => this.cmd(run, src, buildMovePackScript({ moveId: id, idx: i, dockerVolume: vol.dockerName, partBytes }), "backup", packLimit));
        } catch (e) {
          if (e instanceof MoveAbort) throw e;
          throw new MoveAbort(this.offline(e) ? "agent_offline" : "pack_failed", "TRANSFERRING");
        }
        const packed = r.exitCode === 0 ? parseMovePacked(r.output) : null;
        if (!packed) throw new MoveAbort("pack_failed", "TRANSFERRING", scrubMoveOutput(r.output).slice(-200));
        vols[i] = { ...vol, state: "PACKED", parts: packed.parts, partsDone: 0, bytesDone: 0, entries: packed.entries, manifest: [] };
        await this.setVolumes(id, vols);
      }

      // 2. every part: stat -> relay (retried) -> drop
      for (let p = vols[i].partsDone; p < vols[i].parts; p++) {
        await this.checkpoint(run, id, "TRANSFERRING");
        let st: { exitCode: number; output: string };
        try {
          st = await this.idempotent(run, id, "TRANSFERRING", [src], () => this.cmd(run, src, buildMovePartStatScript(id, i, p), "backup", MOVE_TIMEOUTS.stat));
        } catch (e) {
          if (e instanceof MoveAbort) throw e;
          throw new MoveAbort(this.offline(e) ? "agent_offline" : "part_stat_failed", "TRANSFERRING");
        }
        const info = st.exitCode === 0 ? parseMovePart(st.output) : null;
        if (!info) throw new MoveAbort("part_stat_failed", "TRANSFERRING");
        await this.transferPart(run, id, i, p, info, src, dst);
        // freed ONLY after both ends succeeded; a failed drop is harmless (cleanup removes the staging dir)
        await this.cmd(run, src, buildMoveSourcePartDropScript(id, i, p), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
        const manifest = [...(vols[i].manifest ?? [])];
        manifest[p] = { size: info.size, sha256: info.sha256 };
        vols[i] = { ...vols[i], partsDone: p + 1, bytesDone: vols[i].bytesDone + info.size, manifest };
        await this.setVolumes(id, vols);
      }
      vols[i] = { ...vols[i], state: "TRANSFERRED" };
      await this.setVolumes(id, vols);

      // 3. apply on the target (verify -> snapshot -> wipe -> extract -> count). The source must STILL be stopped: a copy of a source that
      //    ran again in between is stale and is never applied.
      await this.checkpoint(run, id, "TRANSFERRING");
      await this.assertFence(run, id);
      const applyLimit = await this.withinDeadline(run, id, MOVE_TIMEOUTS.apply(size)); // before anything is sent
      let ap: { exitCode: number; output: string };
      try {
        ap = await this.cmd(
          run,
          dst,
          buildMoveApplyScript({
            moveId: id,
            idx: i,
            dockerVolume: vol.dockerName,
            restoreId: `${id}_${i}`,
            expectedEntries: vols[i].entries ?? 0,
            // the sender's own sizes and hashes: nothing but these exact parts is read, and all are checked before the wipe
            ...(vols[i].manifest && vols[i].manifest!.length === vols[i].parts ? { parts: vols[i].manifest } : {}),
            // an archive of an earlier move is replaced: its snapshot is HELD through the verification and the durable record below
            ...(vol.archiveOverwritten ? { hold: true } : {}),
          }),
          "backup",
          applyLimit,
        );
      } catch (e) {
        // timeout / kill / lost agent: the wipe may have happened with no way to tell. The snapshot of a volume that held an
        // earlier move's archive is then the only intact copy of it: keep it (an empty snapshot of a fresh volume is not).
        if (vol.archiveOverwritten) await this.keepSnapshot(run, id, vols, i);
        throw new MoveAbort(this.offline(e) ? "agent_offline" : "apply_failed", "TRANSFERRING");
      }
      if (ap.exitCode !== 0) {
        // 72 = aborted before the wipe, 71 = rolled back from the snapshot, 68 = count wrong and the original put back: the volume holds
        // its old data and the script says so. ANY other code (70 = extract and rollback both failed; a failed count command; a signal)
        // leaves an outcome nobody has proven: the snapshot is the only intact copy of what the apply may have wiped, so it is kept.
        if (vol.archiveOverwritten && ![72, 71, 68].includes(ap.exitCode)) await this.keepSnapshot(run, id, vols, i);
        else if (ap.exitCode === 70) await this.keepSnapshot(run, id, vols, i);
        const reason: AppMoveFailureReason = ({ 72: "apply_aborted", 71: "apply_rolled_back", 70: "apply_rollback_failed", 68: "entry_count_mismatch" } as Record<number, AppMoveFailureReason>)[ap.exitCode] ?? "apply_failed";
        throw new MoveAbort(reason, "TRANSFERRING", `exit ${ap.exitCode}: ${scrubMoveOutput(ap.output).slice(-200)}`);
      }
      const entries = parseMoveApplyOk(ap.output);
      if (entries == null || entries !== vols[i].entries) {
        if (vol.archiveOverwritten) await this.keepSnapshot(run, id, vols, i); // an answer nobody can trust: the snapshot is not let go
        throw new MoveAbort("entry_count_mismatch", "TRANSFERRING");
      }
      // The apply is verified (the script compared the count while the snapshot was still held). Record it - and, for an archive the apply
      // replaced, that its previous generation is kept - in ONE durable write; the snapshot is never released by this move.
      if (vol.archiveOverwritten) (run.keptIds ??= new Set()).add(`${id}_${i}`); // even if this write fails, no cleanup may remove it
      vols[i] = { ...vols[i], state: "APPLIED", ...(vol.archiveOverwritten ? { priorArchiveKept: true } : {}) };
      await this.setVolumes(id, vols);
      if (vol.archiveOverwritten) await this.warn(id, "prior_archive_kept", { volume: vol.name, snapshot: `tugra_restore_rb_${id}_${i}`, until: vols[i].priorArchiveUntil ?? null }).catch(() => undefined);
      this.note(run, `volume ${vol.name} applied (${entries} entries)`);
      await this.flushLog(run);
    }
  }

  /**
   * Matrix row 97: copy each volume once while the app still runs (see app-move-delta.ts). Best effort: a volume that cannot be pre-copied (a name
   * with a newline, a failed pack, transfer or apply) is simply copied in full after the stop. A volume that would overwrite an earlier move's archive
   * is never pre-copied (its held snapshot belongs to the full apply). An agent that is gone ends the move as it would at any other step.
   */
  private async precopyVolumes(run: MoveRun, id: string): Promise<void> {
    await this.checkpoint(run, id, "PRECHECK");
    const move = await this.load(id);
    const vols = asArray<StoredVolume>(move.volumes);
    const src = move.sourceServerId;
    const dst = move.targetServerId;
    const partBytes = Math.min(this.plan(move).partBytes ?? DEFAULT_PART_BYTES, MAX_PART_MIB * 1024 * 1024);
    for (let i = 0; i < vols.length; i++) {
      const vol = vols[i];
      // only a volume this move created: its content is the move's own to replace (an existing one, or an earlier move's archive, is not)
      if (vol.state !== "PENDING" || vol.archiveOverwritten || !vol.createdOnTarget || vol.precopied) continue;
      await this.checkpoint(run, id, "PRECHECK");
      try {
        const r = await this.cmd(run, src, buildMovePrecopyPackScript({ moveId: id, idx: i, dockerVolume: vol.dockerName, partBytes }), "backup", MOVE_TIMEOUTS.pack(vol.sizeBytes ?? 0));
        const packed = r.exitCode === 0 ? parseMovePacked(r.output) : null;
        if (!packed) {
          this.note(run, `volume ${vol.name}: no copy while the app runs (${r.exitCode === 75 ? "a name the delta cannot list" : "the pack failed"}); it is copied in full after the stop`);
          continue;
        }
        const manifest: Array<{ size: number; sha256: string }> = [];
        for (let p = 0; p < packed.parts; p++) {
          const st = await this.cmd(run, src, buildMovePartStatScript(id, i, p), "backup", MOVE_TIMEOUTS.stat);
          const info = st.exitCode === 0 ? parseMovePart(st.output) : null;
          if (!info) throw new Error("part stat failed");
          await this.transferPart(run, id, i, p, info, src, dst);
          await this.cmd(run, src, buildMoveSourcePartDropScript(id, i, p), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
          manifest[p] = { size: info.size, sha256: info.sha256 };
        }
        const ap = await this.cmd(run, dst, buildMoveApplyScript({ moveId: id, idx: i, dockerVolume: vol.dockerName, restoreId: `${id}_${i}_pre`, expectedEntries: packed.entries, parts: manifest }), "backup", MOVE_TIMEOUTS.apply(vol.sizeBytes ?? 0));
        if (ap.exitCode !== 0 || parseMoveApplyOk(ap.output) !== packed.entries) {
          this.note(run, `volume ${vol.name}: the copy made while the app runs did not apply; it is copied in full after the stop`);
          continue;
        }
        vols[i] = { ...vols[i], precopied: true };
        await this.setVolumes(id, vols);
        this.note(run, `volume ${vol.name} copied while the app runs (${packed.entries} entries); only what changes from here travels after the stop`);
      } catch (e) {
        // what ends the move ends it here too; anything else only costs the optimisation (a part that failed, a reconnect check made for a
        // stopped source): the volume is copied in full after the stop
        if (e instanceof MoveAbort && (e.reason === "cancelled" || e.reason === "agent_offline" || e.reason === "deadline_exceeded")) throw e;
        if (this.offline(e)) throw new MoveAbort("agent_offline", "PRECHECK");
        this.note(run, `volume ${vol.name}: the copy while the app runs failed; it is copied in full after the stop`);
      }
      await this.flushLog(run);
    }
  }

  /**
   * Matrix row 97, after the stop: the delta of a pre-copied volume (the changed and deleted paths only) is packed, carried and applied, and the target
   * must prove equal to the stopped source (see app-move-delta.ts). True when it did; false when the full copy must run instead (nothing here is ever
   * accepted without the proof). An agent that is gone, a cancel and the deadline end the move as at any other step.
   */
  private async deltaVolume(run: MoveRun, id: string, vols: StoredVolume[], i: number, partBytes: number): Promise<boolean> {
    const move = await this.load(id);
    const src = move.sourceServerId;
    const dst = move.targetServerId;
    const vol = vols[i];
    try {
      await this.assertFence(run, id);
      const packLimit = await this.withinDeadline(run, id, MOVE_TIMEOUTS.pack(vol.sizeBytes ?? 0));
      const r = await this.cmd(run, src, buildMoveDeltaPackScript({ moveId: id, idx: i, dockerVolume: vol.dockerName, partBytes }), "backup", packLimit);
      const packed = r.exitCode === 0 ? parseMoveDeltaPacked(r.output) : null;
      if (!packed) return false;
      const manifest: Array<{ size: number; sha256: string }> = [];
      for (let p = 0; p < packed.parts; p++) {
        await this.checkpoint(run, id, "TRANSFERRING");
        const st = await this.cmd(run, src, buildMovePartStatScript(id, i, p), "backup", MOVE_TIMEOUTS.stat);
        const info = st.exitCode === 0 ? parseMovePart(st.output) : null;
        if (!info) return false;
        await this.transferPart(run, id, i, p, info, src, dst);
        await this.cmd(run, src, buildMoveSourcePartDropScript(id, i, p), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
        manifest[p] = { size: info.size, sha256: info.sha256 };
      }
      await this.assertFence(run, id); // the source must still be stopped: a delta of a source that ran again is stale
      const applyLimit = await this.withinDeadline(run, id, MOVE_TIMEOUTS.apply(vol.sizeBytes ?? 0));
      let ap: { exitCode: number; output: string };
      try {
        ap = await this.cmd(run, dst, buildMoveDeltaApplyScript({ moveId: id, idx: i, dockerVolume: vol.dockerName, parts: manifest, verify: packed.verify }), "backup", applyLimit);
      } catch (e) {
        // no answer (a timeout, a lost agent): its helper may still be writing, so nothing else may write the volume now - the move ends here
        if (e instanceof MoveAbort) throw e;
        throw new MoveAbort(this.offline(e) ? "agent_offline" : "apply_failed", "TRANSFERRING", "the delta's apply did not answer: its outcome is unknown");
      }
      const entries = ap.exitCode === 0 ? parseMoveDeltaApplied(ap.output) : null;
      if (entries === null || entries !== packed.entries) {
        this.note(run, `volume ${vol.name}: the delta did not prove equal to the source (exit ${ap.exitCode}); copying it in full`);
        await this.flushLog(run);
        return false;
      }
      vols[i] = { ...vols[i], state: "APPLIED", entries };
      await this.setVolumes(id, vols);
      this.note(run, `volume ${vol.name}: ${packed.changed} changed and ${packed.deleted} deleted paths sent after the stop; the target equals the source (${entries} entries)`);
      await this.flushLog(run);
      return true;
    } catch (e) {
      // the fence lost, a cancel, a lost agent, the deadline: as at any other step. A part that failed only costs the delta (the full copy runs)
      if (e instanceof MoveAbort && ["cancelled", "agent_offline", "deadline_exceeded", "source_restarted", "stop_unverified", "apply_failed"].includes(e.reason)) throw e;
      if (this.offline(e)) throw new MoveAbort("agent_offline", "TRANSFERRING");
      return false;
    }
  }

  /** A volume whose parts all arrived but whose apply was not recorded as done: the apply may have wiped the target volume. If that volume held an
   *  earlier move's archive, its rollback snapshot is the only intact copy: keep it (a fresh volume's snapshot is not worth keeping). */
  private async keepUnknownApplySnapshots(run: MoveRun, move: AppMove): Promise<void> {
    const vols = asArray<StoredVolume>(move.volumes);
    for (let i = 0; i < vols.length; i++) {
      const v = vols[i];
      if (v && v.state === "TRANSFERRED" && v.archiveOverwritten && !v.rollbackKept) await this.keepSnapshot(run, move.id, vols, i);
    }
  }

  /** Flag the apply rollback snapshot of volume `i` as kept (automatic cleanup never removes it) and say so. */
  private async keepSnapshot(run: MoveRun, id: string, vols: StoredVolume[], i: number): Promise<void> {
    // Whatever happens to the write below, THIS run's cleanup must not remove the snapshot: the outcome of the apply is uncertain.
    (run.keptIds ??= new Set()).add(`${id}_${i}`);
    vols[i] = { ...vols[i], rollbackKept: true };
    await this.setVolumes(id, vols); // a failed write is an error, never silently dropped: the flag is what protects the snapshot after a restart
    await this.warn(id, "apply_snapshot_kept", { volume: vols[i].name, snapshot: `tugra_restore_rb_${id}_${i}` }).catch(() => undefined);
    this.note(run, `apply rollback snapshot of volume ${vols[i].name} kept for manual recovery`);
  }

  /**
   * One part through the relay (see transferPartResilient): exponential back-off, a growing time budget per attempt, more tries for a
   * stalled or timed-out link than for a corrupted part, a busy seat waits without costing an attempt. The caller has recorded every part
   * the target confirmed (`partsDone`), so a retry - or a resumed move - only ever repeats THIS part.
   */
  private async transferPart(run: MoveRun, id: string, idx: number, part: number, info: { size: number; sha256: string }, src: string, dst: string): Promise<void> {
    // the writers are stopped for as long as this takes: no attempt may run past the move's deadline (in flight either: its budget is cut to what is left)
    const dl = (await this.prisma.appMove.findUnique({ where: { id }, select: { deadlineAt: true } }))?.deadlineAt;
    const out = await transferPartResilient(
      this.transfers,
      { moveId: id, idx, part, size: info.size, sha256: info.sha256, srcServerId: src, dstServerId: dst },
      {
        sleep: (ms) => this.sleep(ms),
        backoffMs: this.timing.partRetryBackoffMs,
        backoffMaxMs: this.timing.partRetryBackoffMaxMs,
        busyBackoffMs: this.timing.busyBackoffMs,
        busyBackoffMaxMs: this.timing.busyBackoffMaxMs,
        busyMaxWaitMs: 12 * HOUR_MS, // the move's own deadline ends a wait that never frees
        ...(dl ? { deadlineMs: dl.getTime() } : {}),
        beforeAttempt: () => this.checkpoint(run, id, "TRANSFERRING"),
        onHandle: (h) => run.handles.add(h),
        isCancelled: () => run.cancelled,
        waitForAgents: async () => {
          if (!(await this.waitForAgents(run, id, "TRANSFERRING", [src, dst]))) return false;
          await this.assertFence(run, id);
          return true;
        },
        onFailure: (f) => this.note(run, `part ${part} of volume ${idx} failed (attempt ${f.attempt}${f.stalled ? ", stalled" : ""}): ${f.detail}`),
      },
    );
    run.handles.clear();
    if (out.ok) return;
    if (run.cancelled) throw new MoveAbort("cancelled", "TRANSFERRING");
    if (out.reason === "deadline") throw new MoveAbort("deadline_exceeded", "TRANSFERRING", out.detail);
    const reason: AppMoveFailureReason = out.reason === "agent_offline" ? "agent_offline" : out.reason === "stalled" ? "transfer_stalled" : out.reason === "sha_mismatch" ? "sha_mismatch" : out.reason === "size_mismatch" ? "size_mismatch" : "transfer_failed";
    throw new MoveAbort(reason, "TRANSFERRING", out.detail);
  }

  // ───────────────────────────── cutover ─────────────────────────────

  private async cutover(run: MoveRun, id: string): Promise<void> {
    await this.checkpoint(run, id, "TRANSFERRING");
    const move = await this.load(id);
    const cheap = this.plan(move).cheap === true;
    const prev = move.phase;
    const target = await this.prisma.server.findUnique({ where: { id: move.targetServerId } });
    if (!target) throw new MoveAbort("changed_under_us", prev);
    const source = await this.prisma.server.findUnique({ where: { id: move.sourceServerId } });
    if (!source) throw new MoveAbort("changed_under_us", prev);
    // The live listening ports on the target (best effort, OUTSIDE the transaction: a network round trip).
    const app0 = await this.prisma.application.findUnique({ where: { id: move.appId } });
    const live = app0?.hostPort != null && !cheap ? await this.portAlloc.probeUsedPorts(target.id).catch(() => new Set<number>()) : new Set<number>();
    const localDestIds = (await this.prisma.backupDestination.findMany({ where: { teamId: move.teamId, type: "LOCAL" }, select: { id: true } }).catch(() => [])).map((d) => d.id);
    const defaultMagicSuffix = process.env.MAGIC_DOMAIN_SUFFIX ?? "sslip.io";

    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${move.appId} FOR UPDATE`;
          const cur = await tx.application.findUnique({ where: { id: move.appId } });
          if (!cur || cur.serverId !== move.sourceServerId) throw new MoveAbort("changed_under_us", prev);

          const [apps, dbs] = await Promise.all([
            tx.application.findMany({ where: { serverId: target.id }, select: { id: true, hostPort: true, portMappings: true, extraPorts: true } }),
            tx.database.findMany({ where: { serverId: target.id }, select: { hostPort: true } }),
          ]);
          const used = collectReservedPorts(apps, dbs, cur.id);
          for (const p of live) used.add(p);
          // The replacement port follows the preflight's rules: free of every reservation on the target (other apps'
          // hostPort / portMappings / extraPorts, databases, live listeners) AND of the ports this app itself bakes in.
          const baked = new Set<number>([...parseExtraPorts(cur.extraPorts), ...parseExtraPorts(cur.portMappings)].map((p) => p.hostPort));
          const taken = new Set<number>([...used, ...baked]);
          const newHostPort = cur.hostPort != null && used.has(cur.hostPort) ? (await this.portAlloc.allocate(target.id, 1, tx, taken))[0] ?? null : null;

          let cp;
          try {
            cp = planCutover({ app: cur, source, target, acks: this.acksOf(move), defaultMagicSuffix, targetUsedPorts: used, newHostPort, bakedPorts: baked });
          } catch (e) {
            if (e instanceof CutoverAckMissing) throw new MoveAbort("changed_under_us", prev, e.message);
            throw e;
          }

          const drains = await tx.logDrain.findMany({ where: { appId: cur.id, serverId: move.sourceServerId }, select: { id: true, serverId: true } });
          const domains = await tx.domain.findMany({ where: { applicationId: cur.id }, select: { id: true, hostname: true } });
          const snapshot = { ...cp.before, logDrains: drains, domains };

          // The move row flips with the app row, atomically: a cancel that landed first (cancelRequested) wins.
          const flipped = await tx.appMove.updateMany({
            where: { id, phase: { in: ["PRECHECK", "STOPPING_SOURCE", "TRANSFERRING"] }, cancelRequested: false },
            data: cheap
              ? { phase: "COMPLETED", cutoverAt: new Date(), finishedAt: new Date(), sourcePurgedAt: new Date(), ownerId: null, snapshotBefore: snapshot as unknown as Prisma.InputJsonValue }
              : { phase: "DEPLOYING", cutoverAt: new Date(), snapshotBefore: snapshot as unknown as Prisma.InputJsonValue },
          });
          if (flipped.count !== 1) throw new MoveAbort("cancelled", prev);

          const upd = await tx.application.updateMany({ where: { id: cur.id, serverId: move.sourceServerId }, data: this.toData(cp.data) });
          if (upd.count !== 1) throw new MoveAbort("changed_under_us", prev);
          if (cheap) await this.writeComposeCarry(tx, move); // a cheap move is COMPLETED by this very commit: the carry record goes with it
          if (drains.length) await tx.logDrain.updateMany({ where: { id: { in: drains.map((d) => d.id) } }, data: { serverId: target.id } });
          // These rows record where their DATA physically lives (legacy NULL = "the current server").
          await tx.deployment.updateMany({ where: { appId: cur.id, runServerId: null }, data: { runServerId: move.sourceServerId } });
          await tx.volumeBackup.updateMany({
            where: { appId: cur.id, hostServerId: null, OR: [{ destinationId: null }, { destinationId: { in: localDestIds } }] },
            data: { hostServerId: move.sourceServerId },
          });
        },
        { timeout: 30_000 },
      );
    } catch (e) {
      if (e instanceof MoveAbort) throw e;
      throw new MoveAbort("cutover_failed", prev, e instanceof Error ? scrubMoveOutput(e.message) : undefined);
    }
    await this.audit.log({ actor: move.requestedBy, action: "app.move.cutover", target: move.appId, meta: { moveId: id, from: move.sourceServerId, to: move.targetServerId } });
    this.note(run, "cutover committed");
    if (cheap) {
      await this.afterTerminal(run, id, "COMPLETED");
      await this.apps.syncAfterMove(move.appId, [move.sourceServerId, move.targetServerId]).catch(() => undefined);
    } else {
      await this.flushLog(run);
    }
  }

  /** Cutover column values -> a Prisma update payload (JSON columns need an explicit null marker). */
  private toData(d: Partial<Record<CutoverColumn, unknown>>): Prisma.ApplicationUpdateManyMutationInput & { serverId?: string } {
    const out: Record<string, unknown> = { ...d };
    if ("configMounts" in out) out.configMounts = out.configMounts == null ? Prisma.DbNull : (out.configMounts as Prisma.InputJsonValue);
    return out as never;
  }

  // ───────────────────────────── deploy on the target ─────────────────────────────

  private async deployPhase(run: MoveRun, id: string): Promise<void> {
    const move = await this.load(id);
    const failedSyncs = await this.apps.syncAfterMove(move.appId, [move.sourceServerId, move.targetServerId]).catch(() => ["sync"]);
    if (failedSyncs.length) await this.warn(id, "post_cutover_sync_failed", { steps: failedSyncs });
    let depId = move.deploymentId;
    if (!depId) {
      const dep = await this.apps.submitMoveDeploy(move.appId, move.requestedBy, `move:${id}`, await this.runningCommit(id, move.appId));
      depId = dep.id;
      await this.prisma.appMove.update({ where: { id }, data: { deploymentId: depId } });
    }
    await this.finishDeploying(run, id, depId);
  }

  /** Recovery entry for DEPLOYING: find/enqueue the move's deploy by its key and wait for it. */
  private async resumeDeploying(run: MoveRun, id: string): Promise<void> {
    const move = await this.load(id);
    let dep = await this.prisma.deployment.findUnique({ where: { appId_idempotencyKey: { appId: move.appId, idempotencyKey: `move:${id}` } } });
    if (!dep) {
      dep = await this.apps.submitMoveDeploy(move.appId, move.requestedBy, `move:${id}`, await this.runningCommit(id, move.appId));
    }
    if (move.deploymentId !== dep.id) await this.prisma.appMove.update({ where: { id }, data: { deploymentId: dep.id } });
    await this.finishDeploying(run, id, dep.id);
  }

  private async finishDeploying(run: MoveRun, id: string, depId: string): Promise<void> {
    const outcome = await this.awaitDeployment(id, depId);
    const move = await this.load(id);
    if (outcome === "SUCCESS") {
      // the app serves on the target from here (the project move's downtime reads it)
      if (move.prevStatus === "RUNNING") await this.stampPlan(id, "targetServedAt");
      if (move.prevStatus === "STOPPED" || move.prevStatus === "FAILED") await this.stopOnTarget(run, id);
      await this.finalize(run, id);
      return;
    }
    if (move.prevStatus === "FAILED") {
      // the app was already failing before the move: leave it on the target, say so, do not roll back
      await this.warn(id, "deploy_failed_after_move");
      await this.prisma.application.updateMany({ where: { id: move.appId, serverId: move.targetServerId }, data: { status: "FAILED" } });
      await this.finalize(run, id);
      return;
    }
    await this.rollback(run, id, outcome === "TIMEOUT" ? "deploy_timeout" : "deploy_failed", "DEPLOYING");
  }

  /**
   * Poll a deployment until it ends. The forward deploy is bounded by the move's deadline; the rollback's fallback deploy
   * passes its own absolute `untilMs` instead - a rollback for deadline_exceeded / deploy_timeout starts with the move
   * deadline already spent, and judging its deploy TIMEOUT on the first poll would fail a rollback that is about to work.
   */
  private async awaitDeployment(id: string, depId: string, untilMs?: number): Promise<"SUCCESS" | "FAILED" | "TIMEOUT"> {
    for (;;) {
      const dep = await this.prisma.deployment.findUnique({ where: { id: depId }, select: { status: true } });
      if (!dep) return "FAILED";
      if (dep.status === "SUCCESS") return "SUCCESS";
      if (dep.status === "FAILED" || dep.status === "CANCELLED") return "FAILED";
      if (untilMs !== undefined) {
        if (Date.now() > untilMs) return "TIMEOUT";
      } else {
        const m = await this.prisma.appMove.findUnique({ where: { id }, select: { deadlineAt: true } });
        if (m?.deadlineAt && m.deadlineAt.getTime() < Date.now()) return "TIMEOUT";
      }
      await this.sleep(this.timing.deployPollMs);
    }
  }

  /** A move of a STOPPED/FAILED app deploys it on the target (to prove it runs there), then stops it again. */
  private async stopOnTarget(run: MoveRun, id: string): Promise<void> {
    const move = await this.load(id);
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (!app) return;
    try {
      const life = await this.apps.moveLifecycle(app);
      const r = await this.cmd(run, move.targetServerId, life.stop, "deploy", life.timeoutMs);
      if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}`);
      await this.prisma.application.updateMany({ where: { id: app.id, serverId: move.targetServerId }, data: { status: "STOPPED" } });
    } catch {
      await this.warn(id, "target_stop_failed");
    }
  }

  // ───────────────────────────── finalize ─────────────────────────────

  private async finalize(run: MoveRun, id: string): Promise<void> {
    await this.setPhase(id, "FINALIZING");
    const move = await this.load(id);
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });

    // A writer a project move stopped is not serving yet (the project starts it again once its database is relinked): its domain work is the
    // project's to run then (finishDeferredDomains), so the probe asks a running app and DNS never moves ahead of it.
    const deferred = (move.plan as { deferDomains?: unknown } | null)?.deferDomains === true;
    if (app && !deferred) {
      // (0) the new server is asked once for the app's name by its address, before any DNS record is touched
      await this.domainWork(id, probeTempAddress);
      // (1) DNS, certificates and the page by address, per name (a failure is a report line and a warning, never a rollback)
      await this.domainWork(id, finalizeDomains);
    }

    // (2) the source: remove the app's CONTAINER only (its volumes are the archive) and its uploaded cert; kept when the new server did not
    // answer for the app. A deferred move leaves this to finishDeferredDomains: the probe has not been asked yet.
    if (app && !deferred) await this.cleanSource(run, id);

    // (3) staging dirs on both hosts
    for (const server of [move.sourceServerId, move.targetServerId]) {
      try {
        const r = await this.cmd(run, server, buildMoveCleanupScript(id, { honorApplyLock: true }), "backup", MOVE_TIMEOUTS.prepare);
        if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}`);
      } catch {
        await this.warn(id, "staging_cleanup_failed", { serverId: server });
      }
    }

    // (4) done: the archive clock starts now
    await this.afterTerminal(run, id, "COMPLETED");
  }

  /** Terminal bookkeeping shared by the cheap path and finalize: row, audit, notification, queue drain. */
  private async afterTerminal(run: MoveRun, id: string, phase: "COMPLETED" | "ROLLED_BACK" | "FAILED"): Promise<void> {
    const move = await this.load(id);
    const moved = asArray<StoredVolume>(move.volumes).some((v) => v.state === "APPLIED");
    const now = new Date();
    // a container kept on the source (see cleanSource) is held like an archived volume: for the retention, and at least a day
    const keptContainer = (move.plan as { sourceContainerKept?: unknown } | null)?.sourceContainerKept === true;
    const archiveUntil = (moved || keptContainer) && phase === "COMPLETED" ? new Date(now.getTime() + (keptContainer ? Math.max(move.retainDays, 1) : move.retainDays) * 24 * HOUR_MS) : null;
    if (phase === "COMPLETED") {
      // ONE commit: the move is COMPLETED together with the app's carry record. A failed record write fails the completion (recovery
      // does not revisit a terminal move, so a record lost after COMPLETED would be lost for good).
      await this.prisma.$transaction(async (tx) => {
        await tx.appMove.update({
          where: { id },
          data: { phase: "COMPLETED", finishedAt: move.finishedAt ?? now, ownerId: null, archiveUntil, ...(moved || keptContainer ? {} : { sourcePurgedAt: move.sourcePurgedAt ?? now }) },
        });
        await this.writeComposeCarry(tx, move);
      });
    }
    await this.flushLog(run);
    const [src, dst] = await Promise.all([
      this.prisma.server.findUnique({ where: { id: move.sourceServerId }, select: { name: true } }),
      this.prisma.server.findUnique({ where: { id: move.targetServerId }, select: { name: true } }),
    ]);
    const ctx = { appId: move.appId, appName: move.appName, sourceName: src?.name ?? move.sourceServerId, targetName: dst?.name ?? move.targetServerId, reason: move.failureReason ?? "", archiveUntil: archiveUntil?.toISOString() ?? "" };
    const event = phase === "COMPLETED" ? "app_move_completed" : phase === "ROLLED_BACK" ? "app_move_rolled_back" : "app_move_failed";
    await this.audit.log({ actor: move.requestedBy, action: phase === "COMPLETED" ? "app.move.complete" : phase === "ROLLED_BACK" ? "app.move.rollback" : "app.move.fail", target: move.appId, meta: { moveId: id, reason: move.failureReason ?? undefined } }).catch(() => undefined);
    await this.notifications.fireForEvent(move.teamId, event, ctx).catch(() => undefined);
    void this.apps.drainApp(move.appId).catch(() => undefined);
    if (phase === "COMPLETED" && moved && !keptContainer && move.retainDays === 0) {
      void this.purgeArchiveNow(id).catch(() => undefined);
    }
    // a project's apps wait until the whole project has moved: nothing builds while its writers are stopped
    if (phase === "COMPLETED" && !move.parentId) this.startWarmBuild(move);
  }

  /** Build on the new server for the cache it leaves there, when the owner asked for it. Never awaited: the move is over, and its result does not depend on this. */
  startWarmBuild(move: Pick<AppMove, "id" | "targetServerId" | "warmBuild">): void {
    if (parseWarmBuild(move.warmBuild)?.state !== "asked" || this.warmIds.has(move.id)) return;
    this.warmIds.add(move.id);
    const before = this.warming.get(move.targetServerId) ?? Promise.resolve();
    const mine = before
      .then(() => this.warmBuild(move.id))
      .catch((e: unknown) => this.logger.warn(`the build after move ${move.id} failed: ${e instanceof Error ? e.constructor.name : "unknown"}`))
      .finally(() => {
        this.warmIds.delete(move.id);
        if (this.warming.get(move.targetServerId) === mine) this.warming.delete(move.targetServerId);
      });
    this.warming.set(move.targetServerId, mine);
  }

  /**
   * The builds after a move that nobody in this process works on (the recovery loop calls it): one that waits is started, one whose project
   * move did not complete is left out, and one that a restart of the hub or a lost connection cut off is stopped (an agent keeps a command
   * running without the hub), marked so, and its image removed.
   */
  async settleWarmBuilds(now = Date.now()): Promise<void> {
    const rows = await this.prisma.appMove.findMany({
      where: { phase: { in: APP_MOVE_TERMINAL }, OR: [{ warmBuild: { path: ["state"], equals: "asked" } }, { warmBuild: { path: ["state"], equals: "running" } }] },
      select: { id: true, appId: true, phase: true, parentId: true, finishedAt: true, targetServerId: true, warmBuild: true },
    });
    for (const m of rows) {
      if (this.warmIds.has(m.id) || this.runs.has(m.id)) continue;
      // read again: an earlier one of this pass may have taken long enough for this one to end
      const stored = (await this.prisma.appMove.findUnique({ where: { id: m.id }, select: { warmBuild: true } }))?.warmBuild;
      const w = parseWarmBuild(stored);
      if (!w || (w.state !== "asked" && w.state !== "running") || this.warmIds.has(m.id)) continue;
      if (w.state === "running") {
        const stale = now - Date.parse(w.at) > WARM_BUILD_STALE_MS;
        if (!this.agentWs.isOnline(m.targetServerId) && !stale) continue; // it can only be stopped, and its image removed, there
        const reqId = warmBuildRequest(stored);
        if (reqId) this.agentWs.cancelCommand(m.targetServerId, reqId);
        await this.setWarmBuild(m.id, "failed", "interrupted");
        void this.apps.redriveBuildHost(m.targetServerId).catch(() => undefined);
        const app = await this.prisma.application.findUnique({ where: { id: m.appId } });
        if (app) await this.dropWarmImage({ moveId: m.id, cancelled: false, handles: new Set(), reqs: new Map(), log: [] }, app, m.targetServerId);
        continue;
      }
      if (m.phase !== "COMPLETED") {
        await this.setWarmBuild(m.id, "skipped", "move_unfinished");
        continue;
      }
      if (m.parentId) {
        const parent = await this.prisma.projectMove.findUnique({ where: { id: m.parentId }, select: { phase: true } });
        if (parent && !["COMPLETED", "ROLLED_BACK", "FAILED"].includes(parent.phase)) continue; // starts when the whole project has moved
        if (parent && parent.phase !== "COMPLETED") {
          await this.setWarmBuild(m.id, "skipped", "move_unfinished");
          continue;
        }
      } else if (m.finishedAt && now - m.finishedAt.getTime() > WARM_BUILD_STALE_MS) {
        await this.setWarmBuild(m.id, "failed", "interrupted");
        continue;
      }
      this.startWarmBuild(m);
    }
  }

  private async setWarmBuild(id: string, state: WarmBuildState, reason?: WarmBuildReason): Promise<void> {
    await this.prisma.appMove.update({ where: { id }, data: { warmBuild: { state, at: new Date().toISOString(), ...(reason ? { reason } : {}) } } });
  }

  private async dropWarmImage(run: MoveRun, app: Application, serverId: string): Promise<void> {
    await this.cmd(run, serverId, dropSourceBuildScript(app, warmBuildVersion(run.moveId), null), "deploy", MOVE_TIMEOUTS.stat).catch(() => undefined);
  }

  /**
   * Wait until nothing builds or moves on the server, then take it: the state turns `running` in the transaction that looked, under the lock a
   * deploy's claim takes too. False: it was left out (and the row says why).
   */
  private async takeWarmSlot(id: string, host: string, appId: string): Promise<boolean> {
    const until = Date.now() + this.timing.warmBuildWaitMs;
    for (;;) {
      const blocker = await this.prisma.$transaction(async (tx) => {
        const held = await lockServer(tx, host);
        const b = (await warmBuildBlocker(tx, host, appId)) ?? (held ? "server_busy" : null); // a cleanup is soon over
        if (!b) await tx.appMove.update({ where: { id }, data: { warmBuild: { state: "running", at: new Date().toISOString(), owner: this.lease.bootId } } });
        return b;
      });
      if (!blocker) return true;
      if (blocker === "deploy_active" || Date.now() >= until) {
        await this.setWarmBuild(id, "skipped", blocker);
        return false;
      }
      await this.sleep(this.timing.warmBuildPollMs);
    }
  }

  private async warmBuild(id: string): Promise<void> {
    const move = await this.load(id);
    if (parseWarmBuild(move.warmBuild)?.state !== "asked") return;
    const host = move.targetServerId;
    let app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (!app || app.serverId !== host) return this.setWarmBuild(id, "skipped", "app_elsewhere");
    if (!movePrebuildEligible(app)) return this.setWarmBuild(id, "skipped", "not_built_here");
    if (app.disableBuildCache) return this.setWarmBuild(id, "skipped", "cache_off");
    if (!this.agentWs.isOnline(host)) return this.setWarmBuild(id, "failed", "agent_offline");
    if (!(await this.takeWarmSlot(id, host, app.id))) return;

    // from here deploys that build on this server wait for us: whatever happens, the state is settled and their queue is driven again
    const run: MoveRun = { moveId: id, cancelled: false, handles: new Set(), reqs: new Map(), log: move.logTail ? move.logTail.split("\n") : [] };
    let result: { state: WarmBuildState; reason?: WarmBuildReason; built?: boolean } = { state: "failed", reason: "build_failed" };
    try {
      app = await this.prisma.application.findUnique({ where: { id: move.appId } }); // it may have changed while this waited
      result = app && app.serverId === host ? await this.runWarmBuild(run, app, id, host) : { state: "skipped", reason: "app_elsewhere" };
    } finally {
      // still running: the connection to the server is gone, the build there may not be. settleWarmBuilds ends it once the server is back.
      if (result.state !== "running") {
        await this.setWarmBuild(id, result.state, result.reason).finally(() => void this.apps.redriveBuildHost(host).catch(() => undefined));
      }
    }
    if (result.state === "running") return this.flushLog(run);
    if (app && result.built) await this.dropWarmImage(run, app, host);
    await this.flushLog(run);
    await this.audit.log({ actor: move.requestedBy, action: "app.move.warm_build", target: move.appId, meta: { moveId: id, state: result.state, ...(result.reason ? { reason: result.reason } : {}) } }).catch(() => undefined);
  }

  /** The build itself, on a server it holds. It stops as soon as a deploy or a move wants the server. */
  private async runWarmBuild(run: MoveRun, app: Application, id: string, host: string): Promise<{ state: WarmBuildState; reason?: WarmBuildReason; built?: boolean }> {
    const { pin } = await this.apps.moveBuildPlan(app, id);
    if (!pin) return { state: "skipped", reason: "commit_unknown" };
    const disk = await this.prisma.metric.findFirst({ where: { serverId: host }, orderBy: { ts: "desc" }, select: { ts: true, diskUsed: true, diskTotal: true } });
    if (warmBuildDiskShort(disk, await this.apps.buildDiskNeed(app.id))) return { state: "skipped", reason: "disk_short" };
    this.note(run, `building ${pin.sha.slice(0, 12)} once more on the new server for its build cache`);
    let gaveWay: WarmBuildBlocker | null = null;
    const giveWay = async (): Promise<void> => {
      gaveWay ??= await warmBuildBlocker(this.prisma, host, app.id).catch(() => null);
      if (gaveWay) for (const r of run.reqs.values()) this.agentWs.cancelCommand(r.serverId, r.reqId);
    };
    const watch = setInterval(() => void giveWay(), this.timing.warmBuildPollMs);
    watch.unref?.();
    const wayGiven = (built: boolean): { state: WarmBuildState; reason?: WarmBuildReason; built: boolean } => {
      this.note(run, "stopped: the server is needed for a deployment or a move");
      return { state: "skipped", reason: gaveWay ?? "server_busy", built };
    };
    try {
      const build = await this.apps.moveBuildScript(app, id, pin, warmBuildVersion(id), host);
      if (gaveWay) return wayGiven(false);
      const r = await this.cmd(run, host, build.script, "deploy", build.timeoutMs, {
        reqId: randomUUID(),
        beforeSend: async (reqId) => void (await this.prisma.appMove.update({ where: { id }, data: { warmBuild: { state: "running", at: new Date().toISOString(), owner: this.lease.bootId, reqId } } })),
      });
      if (r.exitCode === 0) return { state: "done", built: true };
      if (gaveWay) return wayGiven(true);
      const hide = await this.apps.logForStorage(app.id);
      this.note(run, describeBuildFailure(hide(r.output), {}, build.nonce) ?? "the build failed");
      return { state: "failed", reason: "build_failed", built: true };
    } catch (e) {
      if (this.offline(e)) return { state: "running" };
      for (const r of run.reqs.values()) this.agentWs.cancelCommand(r.serverId, r.reqId); // one that outlived its time limit
      if (gaveWay) return wayGiven(true);
      return { state: "failed", reason: "build_failed", built: true };
    } finally {
      clearInterval(watch);
    }
  }

  /**
   * The images this move carried stay in use: later deploys of the app on the target (and a second move) must find them. The record lives on
   * the app (Application.composeCarry: {serverId, services}), so it does not depend on the move row surviving, and it is written INSIDE the
   * transaction that completes the move (errors propagate). The move's own deploy already recorded what it actually applied (a service whose
   * image was edited before the move is not in it): a record for the target is kept as it is. A compose move that carried nothing clears
   * any older record, which pointed at tags on a server the app has left.
   */
  private async writeComposeCarry(tx: Prisma.TransactionClient, move: AppMove): Promise<void> {
    const app = await tx.application.findUnique({ where: { id: move.appId }, select: { source: true, composeCarry: true } });
    if (app?.source !== "COMPOSE") return;
    const cur = app.composeCarry as { serverId?: unknown } | null;
    if (cur && typeof cur === "object" && cur.serverId === move.targetServerId) return;
    const services = withoutCreated(parseCarryServices(move.composeCarry));
    const data = Object.keys(services).length ? ({ serverId: move.targetServerId, services } as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
    await tx.application.update({ where: { id: move.appId }, data: { composeCarry: data } });
  }

  /**
   * A project move that is rolled back after its staging step: the move-owned tags that staging itself put on the target (recorded in the
   * project move's plan) are taken off, and only those. Never forced; best effort.
   */
  async dropStagedCarry(dstServerId: string, tags: string[]): Promise<void> {
    if (tags.length === 0 || !this.agentWs.isOnline(dstServerId)) return;
    const run: MoveRun = { moveId: "drop-staged", cancelled: false, handles: new Set(), reqs: new Map(), log: [] };
    await this.cmd(run, dstServerId, dropComposeCarryScript(tags), "deploy", MOVE_TIMEOUTS.prepare);
  }

  /** retainDays = 0: remove the archive right away (the sweeper would do it next tick; this just does not wait). */
  private async purgeArchiveNow(id: string): Promise<void> {
    const move = await this.load(id);
    await purgeMoveSource({ prisma: this.prisma as never, agentWs: this.agentWs as never }, move, { stampWhenLive: true });
  }

  // ───────────────────────────── rollback ─────────────────────────────

  /**
   * Undo a move. Idempotent and re-entrant: every step checks what is already done. Source volumes are never touched
   * before COMPLETED, so a failure before the cutover is always recoverable; after the cutover the app row is restored
   * from `snapshotBefore` with a compare-and-set on the server id.
   */
  private async rollback(run: MoveRun, id: string, reason: AppMoveFailureReason, failurePhase: AppMovePhase, detail?: string): Promise<void> {
    let move = await this.load(id);
    if (move.phase !== "ROLLING_BACK") {
      await this.setPhase(id, "ROLLING_BACK", { failureReason: reason, failurePhase, ownerId: this.lease.bootId });
      // the why travels with the record (the last lines of the failed step, scrubbed): "prebuild_failed" alone says nothing
      this.note(run, `rolling back: ${reason}${detail ? ` - ${detail.replace(/\s+/g, " ").trim().slice(-400)}` : ""}`);
      move = await this.load(id);
    }
    const afterCutover = move.cutoverAt != null;
    const stoppedByUs = (move.failurePhase ?? failurePhase) !== "QUEUED" && (move.failurePhase ?? failurePhase) !== "PRECHECK";

    // 1. kill anything still in flight (commands, relays)
    run.cancelled = true;
    for (const h of run.handles) h.cancel(new Error("rolling back"));
    for (const r of run.reqs.values()) this.agentWs.cancelCommand(r.serverId, r.reqId);

    // 2. the target's move deploy must not run: cancel it (and wait for the RUNNING slot to free up)
    if (afterCutover) await this.cancelMoveDeploys(id, move.appId);

    // 3. FENCE the target BEFORE anything is pointed or started back at the source: two live copies that both accept writes are
    //    worse than a move that stays unfinished. The source is only restarted after the target's container is proven gone; while the
    //    target's state is unknown (its agent is away, a deploy of the move is still live) the move stays ROLLING_BACK with both copies
    //    untouched, and the recovery loop runs this again when the agent is back.
    let containerRemoved = true; // nothing ran on the target before the cutover
    if (afterCutover) {
      if (!(await this.fenceTarget(run, move))) {
        this.note(run, "the new server's copy of the app is not confirmed stopped: the rollback waits and keeps both copies");
        await this.flushLog(run);
        throw new MoveDefer();
      }
      const restored = await this.restoreApp(id);
      if (!restored) return this.markFailed(run, id, "internal_error", "the app row could not be restored", { targetDone: false, containerRemoved: false });
      const failedSyncs = await this.apps.syncAfterMove(move.appId, [move.sourceServerId, move.targetServerId]).catch(() => ["sync"]);
      if (failedSyncs.length) await this.warn(id, "post_cutover_sync_failed", { steps: failedSyncs });
    }

    // 4. target + source staging cleanup (target leftovers retried by the sweeper when an agent is offline). The
    //    "target is clean" stamp is only written with the ROLLED_BACK row below: a FAILED move must keep needing attention.
    const targetDone = await this.cleanupHosts(run, move);

    // 5. bring the app back
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (app) {
      // the source's own restart policies come back BEFORE the app is started again (a reachable source is needed for either)
      if (this.agentWs.isOnline(move.sourceServerId)) await this.unfenceSource(run, move);
      if (move.prevStatus === "RUNNING" && stoppedByUs) {
        if (!this.agentWs.isOnline(move.sourceServerId)) throw new MoveDefer();
        const ok = await this.restartSource(run, move, app);
        if (!ok) return this.markFailed(run, id, "source_restart_failed", "the app could not be restarted on the source", { targetDone, containerRemoved });
      } else {
        await this.prisma.application.updateMany({ where: { id: app.id, serverId: move.sourceServerId }, data: { status: move.prevStatus as AppStatus } });
      }
    }

    // 5b. DNS this move wrote is put back BEFORE the row turns terminal: the active-move lock stays held until it is done
    await this.domainWork(id, reportDomainsAfterRollback);

    // 6. done. What the rollback could not remove (an agent stayed away, a volume was in use) is written down with the move: the
    //    sweeper retries the volumes; a container that is still there is for the owner (steps in the report).
    const left = await this.remainingItems(move, { targetDone, containerRemoved }, false);
    await this.prisma.appMove.update({
      where: { id },
      data: {
        phase: "ROLLED_BACK",
        finishedAt: new Date(),
        ownerId: null,
        ...(targetDone ? { targetPurgedAt: new Date() } : {}),
        ...(left.length ? { rollbackRemaining: { cause: move.failureReason ?? reason, items: left } as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    await this.afterTerminal(run, id, "ROLLED_BACK");
  }

  private async cancelMoveDeploys(id: string, appId: string): Promise<void> {
    const deps = await this.prisma.deployment.findMany({
      where: { appId, idempotencyKey: `move:${id}`, status: { in: ["QUEUED", "RUNNING"] } },
      select: { id: true },
    });
    for (const d of deps) await this.apps.cancelMoveDeployment(d.id, "Cancelled: the app move was rolled back").catch(() => false);
    const until = Date.now() + this.timing.cancelWaitMs;
    for (;;) {
      const live = await this.prisma.deployment.count({ where: { appId, idempotencyKey: `move:${id}`, status: { in: ["QUEUED", "RUNNING"] } } });
      if (live === 0 || Date.now() > until) return;
      await this.sleep(Math.min(this.timing.deployPollMs, 500));
    }
  }

  /** Inverse of the cutover: one transaction, CAS serverId = target. Returns false when the row is in no known state. */
  private async restoreApp(id: string): Promise<boolean> {
    const move = await this.load(id);
    const snap = move.snapshotBefore as Record<string, unknown> | null;
    if (!snap || typeof snap !== "object") return false;
    // the pre-image columns, apart from the side tables recorded next to them
    const { logDrains, domains: _domains, ...rest } = snap;
    void _domains;
    if (!isValidSnapshot(rest)) return false;
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${move.appId} FOR UPDATE`;
        const cur = await tx.application.findUnique({ where: { id: move.appId }, select: { serverId: true } });
        if (!cur) return true; // the app was deleted meanwhile: nothing to restore
        if (cur.serverId === move.sourceServerId) return true; // already restored (idempotent re-entry)
        if (cur.serverId !== move.targetServerId) return false;
        const upd = await tx.application.updateMany({ where: { id: move.appId, serverId: move.targetServerId }, data: this.toData(restoreData(rest as never) as never) });
        if (upd.count !== 1) return false;
        const drains = asArray<{ id: string; serverId: string }>(logDrains);
        for (const d of drains) await tx.logDrain.updateMany({ where: { id: d.id }, data: { serverId: d.serverId } });
        return true;
      },
      { timeout: 30_000 },
    );
  }

  /**
   * Positive confirmation that the app is NOT running on the target: no move deploy of it is still live, the target's agent answered, its
   * container was removed AND a second look finds nothing of the app running. False for anything less (an offline agent included).
   */
  private async fenceTarget(run: MoveRun, move: AppMove): Promise<boolean> {
    const live = await this.prisma.deployment.count({ where: { appId: move.appId, idempotencyKey: `move:${move.id}`, status: { in: ["QUEUED", "RUNNING"] } } });
    if (live > 0) return false;
    if (!(await this.waitForAgents(run, move.id, null, [move.targetServerId]).catch(() => false))) return false;
    if (!(await this.removeTargetContainer(run, move))) return false;
    try {
      const r = await this.cmd(run, move.targetServerId, buildMoveVerifyStoppedScript(move.appId, await this.projectOf(move.appId)), "deploy", 60_000);
      return r.exitCode === 0 && hasMarker(r.output, "TUGRA_VX_QUIESCED");
    } catch {
      return false;
    }
  }

  /** True when the target no longer has the app's container (or never had one). */
  private async removeTargetContainer(run: MoveRun, move: AppMove): Promise<boolean> {
    if (!this.agentWs.isOnline(move.targetServerId)) {
      await this.warn(move.id, "source_cleanup_failed", { serverId: move.targetServerId });
      return false;
    }
    try {
      const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
      if (!app) return true;
      const life = await this.apps.moveLifecycle(app);
      const r = await this.cmd(run, move.targetServerId, life.removeContainer, "deploy", life.timeoutMs);
      if (r.exitCode === 0) return true;
    } catch {
      /* reported below */
    }
    await this.warn(move.id, "source_cleanup_failed", { serverId: move.targetServerId });
    return false;
  }

  /**
   * Everything a rollback that did not finish leaves behind, as fixed kinds and names (never output): the app that was not restarted or
   * whose record still points at the new server, the container still on the new server, and the volumes, kept copies and staging the
   * cleanup could not remove. The owner's step-by-step instructions are generated from exactly this list (see rollbackSteps).
   */
  private async remainingItems(move: AppMove, st: { targetDone: boolean; containerRemoved: boolean }, appMayBeDown: boolean): Promise<RollbackRemainingItem[]> {
    const names = new Map<string, string>();
    for (const sid of new Set([move.sourceServerId, move.targetServerId])) {
      const srv = await this.prisma.server.findUnique({ where: { id: sid }, select: { name: true } }).catch(() => null);
      names.set(sid, srv?.name ?? sid);
    }
    const src = names.get(move.sourceServerId) ?? move.sourceServerId;
    const dst = names.get(move.targetServerId) ?? move.targetServerId;
    const items: RollbackRemainingItem[] = [];
    const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
    if (app) {
      if (app.serverId !== move.sourceServerId) {
        const where = names.get(app.serverId) ?? app.serverId;
        items.push({ kind: "app_on_target", server: where, name: app.name });
      } else if (appMayBeDown && move.prevStatus === "RUNNING") {
        items.push({ kind: "app_not_restarted", server: src, name: app.source === "COMPOSE" ? `compose project ${composeProject(app)}` : `tugra_${app.id}` });
      }
      if (!st.containerRemoved && move.cutoverAt) items.push({ kind: "container", server: dst, name: app.source === "COMPOSE" ? `compose project ${composeProject(app)}` : `tugra_${app.id}` });
    }
    if (!st.targetDone) {
      const lo = targetLeftovers(move);
      for (const v of lo.removeVolumes) items.push({ kind: "volume", server: dst, name: v });
      for (const r of lo.removeRollbackFor) items.push({ kind: "snapshot", server: dst, name: `tugra_restore_rb_${r}` });
      items.push({ kind: "staging", server: dst, name: moveDir(move.id) });
    }
    return items;
  }

  /** Returns true when the target is provably clean (everything this move left there is gone). Stamps nothing itself. */
  private async cleanupHosts(run: MoveRun, move: AppMove): Promise<boolean> {
    // target: staging + the volumes THIS move created + apply rollback snapshots (label-checked in-script)
    let targetDone = false;
    // a target that rebooted or dropped is waited for (bounded) so its leftovers are removed now, not left to the sweeper
    await this.waitForAgents(run, move.id, null, [move.targetServerId]).catch(() => false);
    if (this.agentWs.isOnline(move.targetServerId)) {
      try {
        const lo = targetLeftovers(move);
        lo.removeRollbackFor = lo.removeRollbackFor.filter((x) => !run.keptIds?.has(x));
        const r = await this.cmd(run, move.targetServerId, buildMoveCleanupScript(move.id, { ...lo, honorApplyLock: true }), "backup", MOVE_TIMEOUTS.prepare);
        const parsed = parseMoveVolResults(r.output, [...lo.removeVolumes, ...lo.removeRollbackFor.map((x) => `tugra_restore_rb_${x}`)]);
        targetDone = r.exitCode === 0 && parsed.complete && parsed.leftover.length === 0;
        // the image a Git app's pre-build left behind (best effort: only an untag of an image nothing runs)
        const app = await this.prisma.application.findUnique({ where: { id: move.appId } });
        const rm = app ? this.apps.movePrebuildRemoveScript(app, move.id) : null;
        if (rm) await this.cmd(run, move.targetServerId, rm, "deploy", MOVE_TIMEOUTS.prepare).catch(() => undefined);
        // the images a compose stack's move carried stay on the target under the move's own tags while the move lives; a move that did not complete takes them off (never forced)
        const carry = [...new Set(Object.values(parseCarryServices(move.composeCarry)).filter((r) => r.created === true).map((r) => r.exact))]; // only the tags THIS move put there
        if (carry.length) await this.cmd(run, move.targetServerId, dropComposeCarryScript(carry), "deploy", MOVE_TIMEOUTS.prepare).catch(() => undefined);
      } catch {
        targetDone = false;
      }
    }
    // source staging dir (the volumes are never touched)
    if (this.agentWs.isOnline(move.sourceServerId)) {
      await this.cmd(run, move.sourceServerId, buildMoveCleanupScript(move.id, { honorApplyLock: true }), "backup", MOVE_TIMEOUTS.prepare).catch(() => undefined);
    }
    return targetDone;
  }

  /** `docker start` the stopped source; when that is not possible (container gone, compose) deploy it there normally. */
  private async restartSource(run: MoveRun, move: AppMove, app: Application): Promise<boolean> {
    try {
      const life = await this.apps.moveLifecycle(app);
      const r = await this.cmd(run, move.sourceServerId, life.start, "deploy", life.timeoutMs);
      if (r.exitCode === 0) {
        await this.prisma.application.updateMany({ where: { id: app.id, serverId: move.sourceServerId }, data: { status: "RUNNING" } });
        return true;
      }
    } catch (e) {
      if (this.offline(e)) throw new MoveDefer();
    }
    try {
      const dep = await this.apps.submitMoveDeploy(app.id, move.requestedBy, `move:${move.id}:rb`, await this.runningCommit(move.id, app.id));
      const outcome = await this.awaitDeployment(move.id, dep.id, Date.now() + this.timing.rollbackDeployWaitMs);
      return outcome === "SUCCESS";
    } catch {
      return false;
    }
  }

  /** The rollback itself failed: the app needs a human. The source volumes were never touched. `targetPurgedAt` is
   *  cleared so the needs-attention predicate (FAILED with neither purge stamp) holds; only purge-source lifts it. */
  private async markFailed(run: MoveRun, id: string, reason: AppMoveFailureReason, detail: string, st: { targetDone: boolean; containerRemoved: boolean } = { targetDone: false, containerRemoved: false }): Promise<void> {
    this.note(run, `rollback failed: ${detail}`);
    await this.domainWork(id, reportDomainsAfterRollback); // before the row turns terminal and frees the lock
    const move = await this.load(id);
    // the state is rollback_incomplete: what is left, exactly, travels with the move (and the owner's steps are made from it)
    const left = await this.remainingItems(move, st, true);
    await this.prisma.appMove.update({
      where: { id },
      data: {
        phase: "FAILED",
        failureReason: move.failureReason ?? reason,
        finishedAt: new Date(),
        ownerId: null,
        targetPurgedAt: null,
        rollbackRemaining: { cause: move.failureReason ?? reason, items: left } as unknown as Prisma.InputJsonValue,
      },
    });
    await this.prisma.application.updateMany({ where: { id: move.appId }, data: { status: "FAILED" } });
    await this.afterTerminal(run, id, "FAILED");
  }

  /** An unexpected exception outside the abort paths: put the move in a state a human can act on. */
  private async crashed(id: string, e: unknown): Promise<void> {
    const move = await this.prisma.appMove.findUnique({ where: { id } });
    if (!move || (APP_MOVE_TERMINAL_PHASES as readonly string[]).includes(move.phase)) return;
    // release it: the recovery loop re-drives (rollback for pre-cutover phases, resume after)
    await this.prisma.appMove.update({ where: { id }, data: { ownerId: null, logTail: `${move.logTail ?? ""}\ninternal error: ${e instanceof Error ? scrubMoveOutput(e.message) : ""}`.slice(-LOG_TAIL_MAX) } });
  }

  /** Recovery gave up (an agent stayed offline past the deadline): FAILED, app marked failed, humans notified. */
  async failNeedsAttention(id: string, reason: AppMoveFailureReason): Promise<void> {
    const run: MoveRun = { moveId: id, cancelled: false, handles: new Set(), reqs: new Map(), log: [`${new Date().toISOString()} gave up: ${reason}`] };
    const move = await this.prisma.appMove.findUnique({ where: { id } });
    if (!move || (APP_MOVE_TERMINAL_PHASES as readonly string[]).includes(move.phase)) return;
    await this.markFailed(run, id, reason, "deadline passed while an agent stayed offline");
  }
}
