import { endpointUrl, shq, type S3Config } from "../backups/destination";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { Prisma, type ProjectMove } from "@prisma/client";
import type { ProjectMoveFailureCode, ProjectMoveItemProgress, ProjectMoveItemView, RollbackRemainingItem } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { ApplicationsService } from "../applications/applications.service";
import { AppDatabaseLinksService } from "../applications/app-database-links.service";
import { DeployLeaseService } from "../applications/deploy-lease.service";
import { AppMovesService } from "../app-moves/app-moves.service";
import { AppMoveRunnerService, MoveAbort } from "../app-moves/app-move-runner.service";
import { APP_MOVE_TERMINAL } from "../common/app-move-guard";
import { DatabasesService } from "../databases/databases.service";
import { BackupsService } from "../backups/backups.service";
import { DeadlinePassedError } from "../backups/backup-runner.service";
import { OtherDbConsistencyService, mismatchDetail } from "./db-consistency-other";
import { OtherDbCopyService } from "./db-copy-other";
import { FenceError, OtherDbFenceService, type FenceState } from "./db-fence-other";
import { XFER_POLL_MS, transferFailure, transferFailureText, watchTransferBytes } from "./db-transfer-progress";
import { isTerminalPhase } from "./project-move-plan";
import { downtimeOf, markFreezeEnd, markFreezeStart, markServed, markStopped } from "./project-move-downtime";
import { buildReport, reportOk, type ReportApp, type ReportDb } from "./project-move-report";
import { envFingerprint } from "./project-move-env";
import { gatherAppExtras } from "./project-move-extras";
import { parseItems, parsePlan, type StoredPlan } from "./project-move-state";
import { hostsOfApp, parseReport } from "../app-moves/move-domain-plan";
import { ProjectMoveVolumeCarryService, VolumeCarryError } from "./project-move-volume-carry.service";
import { dbContainerName, dbExtraVolumeName } from "../databases/database-script";
import { hasMarker } from "../app-moves/app-move-scripts";
import { classifyStorageFailure, isRetryableStorageFailure } from "./storage-failure";
import { ImageCarryError, ImageCarryService, imageIdx, localImageRefsIn } from "../image-carry/image-carry.service";
import { DbMoveService, type DbMoveCtx } from "./db-move.service";
import { DbMoveFailure } from "./db-consistency-run";

/** A step that failed for a reason the owner can read: the code is one of PROJECT_MOVE_FAILURE_CODES, never a message. */
export class StepError extends Error {
  constructor(readonly code: ProjectMoveFailureCode) {
    super(code);
  }
}

const POLL_MS = 3000;
/** How many times one run waits out a dropped agent and carries on before it gives up (a link that flaps for ever is not "back"). */
const MAX_AGENT_DROPS = 5;
/** A backup that fails for a reason a wait can heal is tried this many times. */
const BACKUP_ATTEMPTS = 3;
const APP_MOVE_DEADLINE_MS = 12 * 3600_000;
/** The undo's volume carries stage under their own indexes, apart from the forward carries of the same move (0..). */
const UNDO_VOLUME_IDX_BASE = 500;
/** The image indexes of the apps built before anything stops (apart from the carried local images, which count up from 0). */
const PREBUILD_IMAGE_IDX = 150;

/**
 * Drives one project move through its phases (lane H). It composes what the platform already does: a database's data travels by a
 * backup restored into a copy on the target, an app travels by the existing app move (volumes, domains, safety copy). All state lives in
 * the `ProjectMove` row; every step reads its stage first, so a restarted hub resumes where it stopped.
 *
 * Order: databases are copied first (the apps that use them are stopped so no write is lost), then each app is unlinked from its database,
 * moved, linked to the copy and redeployed, then the source databases are stopped and set aside as the safety copy.
 *
 * Failure: while every app is still on the source the move rolls back by itself (links put back, apps restarted, the copies removed). Once
 * an app has moved, nothing is undone on its own: the move ends FAILED with a fixed code and the items say where each one is.
 */
@Injectable()
export class ProjectMoveRunnerService {
  private readonly log = new Logger(ProjectMoveRunnerService.name);
  /** Poll interval; tests set it to 0. */
  pollMs = POLL_MS;
  /** How often the bytes of a running dump or restore are read; tests make it short. */
  xferPollMs = XFER_POLL_MS;
  /** How long a step waits for a dropped (or rebooting) agent to come back before the move rolls back / fails as it always did. */
  agentWaitMs = 10 * 60_000;
  /** How long the writers may stay frozen in all: ONE absolute deadline (`plan.freezeUntil`) over every command, retry and reconnect of the copy. */
  freezeBudgetMs = 6 * 3600_000;
  /** How long a writer's redeploy on the target may take to succeed before the project counts it as not serving (also bounded by the move's own deadline). */
  writerServeWaitMs = 30 * 60_000;
  /** The owner's undo has its OWN absolute deadline (`plan.undoUntil`), set before it stops anything and renewed each time the owner presses Undo. */
  undoBudgetMs = 6 * 3600_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly apps: ApplicationsService,
    private readonly links: AppDatabaseLinksService,
    private readonly appMoves: AppMovesService,
    private readonly databases: DatabasesService,
    private readonly backups: BackupsService,
    private readonly lease: DeployLeaseService,
    private readonly carry: ProjectMoveVolumeCarryService,
    private readonly images: ImageCarryService,
    @Optional() private readonly appMoveRunner?: AppMoveRunnerService,
    @Optional() private readonly dbx?: DbMoveService,
    @Optional() private readonly otherConsistency?: OtherDbConsistencyService,
    @Optional() private readonly otherCopy?: OtherDbCopyService,
    @Optional() private readonly otherFence?: OtherDbFenceService,
  ) {}

  /** The clock the outage is measured with; tests move it. */
  now: () => Date = () => new Date();

  private sleep(ms: number): Promise<void> {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  /** Drive the move to the end (or until another process owns it). Safe to call again after a restart. */
  async run(id: string): Promise<void> {
    if (!(await this.claim(id))) return;
    let drops = 0;
    for (let guard = 0; guard < 24; guard++) {
      const row = await this.load(id);
      if (!row || isTerminalPhase(row.phase)) return;
      await this.prisma.projectMove.update({ where: { id }, data: { heartbeatAt: new Date() } });
      try {
        await this.step(row);
      } catch (e) {
        // An agent that dropped (or a server that is rebooting) mid-step: every step reads its stage first and does only what is left, so
        // once the agents are back the loop simply runs the step again. Only when they stay away does the move fail / roll back.
        if (this.isAgentDrop(e) && drops < MAX_AGENT_DROPS && (await this.agentsBack(row))) {
          drops++;
          continue;
        }
        await this.onError(row, e);
      }
    }
  }

  /**
   * The writer's redeploy on the target: waits (within the move's time) until the deployment succeeded, then checks the app runs there. `deploy()` can answer
   * a QUEUED deployment. Anything else (it failed, it never got there, the app is not RUNNING on the target) is `false`: not serving.
   */
  private async writerServes(row: ProjectMove, plan: StoredPlan, dep: { id?: string; status?: string } | undefined, appId: string): Promise<boolean> {
    const until = Math.min(Date.now() + this.writerServeWaitMs, this.activeDeadline(plan) ?? Infinity);
    if (dep?.id && dep.status !== "SUCCESS") {
      for (;;) {
        const cur = await this.prisma.deployment.findUnique({ where: { id: dep.id }, select: { status: true } });
        if (!cur || cur.status === "FAILED" || cur.status === "CANCELLED") return false;
        if (cur.status === "SUCCESS") break;
        if (Date.now() >= until) return false;
        await this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } }).catch(() => undefined);
        await this.sleep(Math.max(this.pollMs, 1));
      }
    }
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true, serverId: true } });
    return app?.status === "RUNNING" && app.serverId === row.targetServerId;
  }

  /** The app has nothing running on this server right now (its stop is PROVEN, not just asked for). */
  private async writerQuiet(serverId: string, appId: string): Promise<boolean> {
    try {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(appId)) throw new StepError("unexpected");
      const r = await this.agentWs.sendCommand(serverId, `[ -z "$(docker ps -q --filter 'name=^/tugra_${appId}')" ] && echo TUGRA_VX_QUIESCED || { echo TUGRA_VX_RUNNING; exit 1; }`, "deploy", 60_000);
      return r.exitCode === 0 && hasMarker(r.output, "TUGRA_VX_QUIESCED");
    } catch (e) {
      if (e instanceof AgentOfflineException || e instanceof StepError) throw e;
      throw new StepError("agent_offline");
    }
  }

  /**
   * One volume carry as a persisted OPERATION: its id is written to the plan before the first dispatch and reused by every replay (after a
   * dropped agent or a restart), so the target recognises a replay of the same apply - it reuses the original snapshot and knows whether the
   * apply already took effect - and a later carry of the same volume can never be mistaken for it. `done` records the result durably and is
   * awaited BEFORE the previous content of the destination is let go.
   */
  private async carryVolume(plan: StoredPlan, save: () => Promise<unknown>, i: { idx: number; srcServerId: string; dstServerId: string; srcVolume: string; dstVolume: string }, moveId: string, done: () => Promise<void>): Promise<void> {
    const ops = (plan.carryOps ??= {});
    const key = String(i.idx);
    if (!ops[key]) {
      ops[key] = randomBytes(5).toString("hex");
      await save();
    }
    await this.carry.carry({
      moveId,
      ...i,
      ...(this.activeDeadline(plan) !== undefined ? { deadlineMs: this.activeDeadline(plan) } : {}),
      opId: ops[key],
      onApplied: async () => {
        await done();
        delete ops[key];
        await save();
      },
    });
    delete ops[key];
  }

  /** What a failed volume carry means for the move. An apply of unknown outcome is never retried blind: the move stops there. */
  private carryFailure(e: VolumeCarryError): StepError {
    if (e.reason === "agent_offline" || e.reason === "apply_busy") return new StepError("agent_offline");
    if (e.reason === "transfer_stalled") return new StepError("transfer_stalled");
    if (e.reason === "deadline") return new StepError("timeout");
    return new StepError("db_volume_failed");
  }

  /**
   * Restore a backup into a database - once. The restore is looked for first (this backup, this target, since the operation was recorded):
   * one that already succeeded is not run again. A restore that may still be running on the host (the agent dropped under it, the hub
   * restarted) is waited out, bounded; only then is it run again, over a destination it can no longer be racing with.
   */
  private async restoreReconciled(row: ProjectMove, sourceId: string, backupId: string, targetId: string, since: string, opts: { carry?: boolean; mapOrphanDefiners?: boolean } = {}): Promise<void> {
    const ok = await this.prisma.restore.findFirst({ where: { databaseId: targetId, backupId, kind: "RESTORE_TO", status: "SUCCESS", createdAt: { gte: new Date(since) } }, select: { id: true } }).catch(() => null);
    if (ok) return;
    const target = await this.prisma.database.findUnique({ where: { id: targetId }, select: { serverId: true } });
    if (target?.serverId) await this.hostRestoreQuiet(row, target.serverId, targetId);
    // the restore runs under the same absolute deadline as everything else the writers wait for (its own command timer is far longer): at the
    // deadline it is given up on - the destination is replaced wholesale by the replay, which reconciles first - and the writers are not held for it
    const until = this.activeDeadline(parsePlan((await this.load(row.id))?.plan)) ?? Infinity;
    // the restore is handed the same deadline: refused when it has passed, and it stops itself at it on the host (never runs on after the hub gave up)
    await this.beforeFreezeEnds(until, this.backups.restoreTo(row.actorId, sourceId, backupId, targetId, { ...opts, ...(Number.isFinite(until) ? { deadlineAt: until } : {}) })).catch((e: unknown) => {
      throw e instanceof DeadlinePassedError ? new StepError("timeout") : e;
    });
  }

  /** Wait (bounded) until nothing on the host is still running a command against this database's container. */
  private async hostRestoreQuiet(row: ProjectMove, serverId: string, dbId: string): Promise<void> {
    const until = Math.min(Date.now() + this.agentWaitMs, this.activeDeadline(parsePlan((await this.load(row.id))?.plan)) ?? Infinity);
    // the host's own `docker exec` clients, and what they started INSIDE the container (a killed host client leaves its import or a Mongo switch running there)
    const ctr = dbContainerName({ id: dbId });
    const script = `if ps -eo args 2>/dev/null | grep -F 'docker exec' | grep -F -- '${ctr}' | grep -v grep >/dev/null; then echo TUGRA_VX_RUNNING; exit 1; elif docker top '${ctr}' -eo comm 2>/dev/null | grep -qxE 'mysql|mariadb|mongorestore|mongosh|mongo|pg_restore|psql'; then echo TUGRA_VX_RUNNING; exit 1; else echo TUGRA_VX_QUIESCED; fi`;
    for (;;) {
      let quiet = false;
      try {
        const r = await this.agentWs.sendCommand(serverId, script, "backup", 30_000);
        quiet = r.exitCode === 0 && hasMarker(r.output, "TUGRA_VX_QUIESCED");
      } catch (e) {
        if (e instanceof AgentOfflineException) throw e;
        throw new StepError("agent_offline");
      }
      if (quiet) return;
      if (Date.now() >= until) throw new StepError("db_restore_failed");
      await this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } }).catch(() => undefined);
      await this.sleep(Math.max(this.pollMs, 1));
    }
  }

  private async freezeFailed(plan: StoredPlan, name: string, save: () => Promise<unknown>): Promise<never> {
    plan.failureInfo = { app: name, detail: "freeze: it could not be proven stopped, so its data is not copied" };
    await save();
    throw new StepError("freeze_failed");
  }

  /**
   * Stop a database and PROVE it: the stop must reach the agent (a transport failure is an error, never a recorded STOPPED - the plain stop
   * swallows it) and a second look must find the container gone. A database copied or set aside while it still runs is two truths.
   */
  private async stopDatabaseVerified(row: ProjectMove, dbId: string, serverId: string, name: string, plan: StoredPlan, save: () => Promise<unknown>): Promise<void> {
    try {
      await this.databases.stop(row.actorId, dbId, { graceSec: 60 });
      const r = await this.agentWs.sendCommand(serverId, `[ -z "$(docker ps -q --filter 'name=^/${dbContainerName({ id: dbId })}$')" ] && echo TUGRA_VX_QUIESCED`, "database", 60_000);
      if (r.exitCode === 0 && hasMarker(r.output, "TUGRA_VX_QUIESCED")) return;
    } catch (e) {
      if (e instanceof AgentOfflineException) throw e;
      if (e instanceof StepError) throw e;
      throw new StepError("agent_offline");
    }
    plan.failureInfo = { app: name, detail: "freeze: the database could not be proven stopped, so its data is not copied" };
    await save();
    throw new StepError("freeze_failed");
  }

  /**
   * What identifies the run of a database's container (docker inspect): its id and when this run started and stopped. A stop is proven for one run
   * of one container; a copy that is started again and stopped again has another StartedAt and FinishedAt.
   */
  private async containerRun(serverId: string, dbId: string): Promise<{ id: string; running: boolean; startedAt: string; finishedAt: string } | null> {
    try {
      const r = await this.agentWs.sendCommand(serverId, `docker inspect --format 'TUGRA_CI {{.Id}} {{.State.Running}} {{.State.StartedAt}} {{.State.FinishedAt}}' ${dbContainerName({ id: dbId })} 2>/dev/null || echo 'TUGRA_CI none'`, "database", 60_000);
      const m = r.output.match(/^TUGRA_CI (\S+) (true|false) (\S+) (\S+)\s*$/m);
      return m ? { id: m[1], running: m[2] === "true", startedAt: m[3], finishedAt: m[4] } : null;
    } catch (e) {
      if (e instanceof AgentOfflineException) throw e;
      return null;
    }
  }

  /** The absolute deadline (epoch ms) of what is running now: the undo's own while the owner is undoing a move, else the forward copy's freeze. */
  private activeDeadline(plan: StoredPlan): number | undefined {
    const iso = plan.ownerRollback ? plan.undoUntil : plan.freezeUntil;
    return iso ? new Date(iso).getTime() : undefined;
  }

  /** Stop at a stage boundary of an undo whose deadline has passed: the writers are down, the stages are saved, the owner presses Undo again. */
  private assertUndoTime(plan: StoredPlan): void {
    const until = plan.ownerRollback && plan.undoUntil ? new Date(plan.undoUntil).getTime() : undefined;
    if (until !== undefined && Date.now() >= until) throw new StepError("timeout");
  }

  private isAgentDrop(e: unknown): boolean {
    return (e instanceof StepError && e.code === "agent_offline") || e instanceof AgentOfflineException || (e instanceof VolumeCarryError && (e.reason === "agent_offline" || e.reason === "apply_busy"));
  }

  /**
   * Wait (bounded by `agentWaitMs`) for the source's and the target's agents to be connected. Only a move that has started copying waits
   * (a move that never started fails at once, as before). Beats the heartbeat so the recovery loop does not take the move over meanwhile.
   * True = both are back and the step can run again; false = they stayed away.
   */
  private async agentsBack(row: ProjectMove): Promise<boolean> {
    const fresh = await this.load(row.id);
    if (!fresh || !["MOVING", "VERIFYING", "ROLLING_BACK"].includes(fresh.phase)) return false;
    const both = (): boolean => this.agentWs.isOnline(fresh.sourceServerId) && this.agentWs.isOnline(fresh.targetServerId);
    const until = Math.min(Date.now() + this.agentWaitMs, this.activeDeadline(parsePlan(fresh.plan)) ?? Infinity);
    let waited = false;
    while (!both()) {
      if (!waited) {
        waited = true;
        await this.audit.log({ actor: "system", action: "project.move.agent-wait", target: row.id, meta: { phase: fresh.phase } }).catch(() => undefined);
      }
      if (Date.now() >= until) return false;
      await this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } }).catch(() => undefined);
      await this.sleep(Math.max(this.pollMs, 1));
    }
    return true;
  }

  private async claim(id: string): Promise<boolean> {
    const won = await this.prisma.projectMove.updateMany({
      where: { id, phase: { notIn: ["COMPLETED", "ROLLED_BACK", "FAILED"] }, OR: [{ ownerId: null }, { ownerId: this.lease.bootId }] },
      data: { ownerId: this.lease.bootId, heartbeatAt: new Date() },
    });
    return won.count === 1;
  }

  private load(id: string): Promise<ProjectMove | null> {
    return this.prisma.projectMove.findUnique({ where: { id } });
  }

  private async phase(id: string, phase: ProjectMove["phase"], extra: Prisma.ProjectMoveUpdateInput = {}): Promise<void> {
    await this.prisma.projectMove.update({ where: { id }, data: { phase, ...extra } });
    await this.audit.log({ actor: "system", action: "project.move.phase", target: id, meta: { phase } }).catch(() => undefined);
  }

  // ───────────────────────────── phases ─────────────────────────────

  private async step(row: ProjectMove): Promise<void> {
    switch (row.phase) {
      case "QUEUED":
        return this.phase(row.id, "PRECHECK", { startedAt: row.startedAt ?? new Date() });
      case "PRECHECK":
        if (!this.agentWs.isOnline(row.sourceServerId) || !this.agentWs.isOnline(row.targetServerId)) throw new StepError("agent_offline");
        await this.accessCheck(row);
        return this.phase(row.id, "MOVING");
      case "MOVING":
        await this.moving(row);
        return this.phase(row.id, "VERIFYING");
      case "VERIFYING":
        return this.verify(row);
      case "CUTOVER": {
        const until = row.retainDays > 0 ? new Date(Date.now() + row.retainDays * 86_400_000) : null;
        await this.phase(row.id, "COMPLETED", { finishedAt: new Date(), archiveUntil: until, ownerId: null });
        await this.audit.log({ actor: row.actorId, action: "project.move.complete", target: row.projectId, meta: { moveId: row.id, to: row.targetServerId } });
        await this.startWarmBuilds(row);
        return;
      }
      case "ROLLING_BACK": {
        await this.rollback(row);
        await this.clearRemaining(row.id);
        // an undo the owner asked for says so (the code that failed the move is replaced: it was not what ended it)
        return this.phase(row.id, "ROLLED_BACK", { finishedAt: new Date(), ownerId: null, ...(parsePlan(row.plan).ownerRollback ? { failureReason: "rolled_back_by_owner" } : {}) });
      }
      default:
        return;
    }
  }

  /** The builds the owner asked for on the new server: they start only now, with every app of the project serving again. Best effort. */
  private async startWarmBuilds(row: ProjectMove): Promise<void> {
    if (!this.appMoveRunner || !parsePlan(row.plan).warmBuild) return;
    const moves = await this.prisma.appMove.findMany({ where: { parentId: row.id, phase: "COMPLETED", targetServerId: row.targetServerId }, select: { id: true, targetServerId: true, warmBuild: true }, orderBy: { createdAt: "asc" } }).catch(() => []);
    for (const m of moves) this.appMoveRunner.startWarmBuild(m);
  }

  /** What runs the move's data steps; the fences of Redis / KeyDB databases need a keeper for as long as the move holds them. */
  private async moving(row: ProjectMove): Promise<void> {
    const keepers = new Map<string, () => void>();
    try {
      await this.movingSteps(row, keepers);
    } finally {
      for (const stop of keepers.values()) stop();
    }
  }

  /**
   * The source database is fenced against writes (see db-fence-other.ts) before its data is read, and stays so through the comparison and the apps'
   * moves. A fence that was up and held since the data was read is kept; one that was lost (a Redis pause that lapsed) or never raised is raised
   * again and the caller reads the data again. Returns whether the fence was held without a break.
   */
  private async holdFence(it: ProjectMoveItemView, st: StoredPlan["dbs"][string], save: () => Promise<void>, plan: StoredPlan, keepers: Map<string, () => void>): Promise<boolean> {
    const f = this.otherFence;
    if (!f) return true;
    try {
      if (st.engineFence?.on && (await f.verify(it.refId, st.engineFence))) {
        keepers.get(it.refId)?.();
        keepers.set(it.refId, f.keep(it.refId, st.engineFence, save));
        return true;
      }
      // what the fence will replace is read and stored FIRST: a failure or a restart in the middle of the raise still leaves what a rollback must put back
      const prepared = await f.prepare(it.refId, st.engineFence);
      if (!prepared) return true; // an engine this fence does not cover
      st.engineFence = prepared;
      await save();
      const raised = await f.raise(it.refId, prepared);
      if (!raised) return true;
      st.engineFence = raised;
      await save();
      keepers.get(it.refId)?.();
      keepers.set(it.refId, f.keep(it.refId, raised, save));
      return false;
    } catch (e) {
      plan.failureInfo = { app: it.name, detail: `fence: ${e instanceof FenceError ? e.code : "could not be raised"}` };
      await save();
      throw new StepError(e instanceof AgentOfflineException ? "agent_offline" : "db_fence_failed");
    }
  }

  /** Lift a fence of the move (the database must run for there to be one); an owner's rollback never leaves a source read-only. */
  private async liftFence(dbId: string, st: { engineFence?: FenceState }): Promise<void> {
    const f = this.otherFence;
    if (!f || !(st.engineFence?.on || st.engineFence?.intent)) return;
    const cur = await this.prisma.database.findUnique({ where: { id: dbId }, select: { status: true } });
    if (cur?.status === "RUNNING") {
      if (!(await f.release(dbId, st.engineFence))) throw new StepError("rollback_incomplete");
    }
    delete st.engineFence;
  }

  /**
   * The fence of every source database this move copies must still hold before a step that cannot be taken back is made (an app moves, the source
   * is set aside): a fence that was lost since the data was read means the copy may lack writes, and the move stops with every app still on the
   * source (the rollback lifts what is left). A source with no fence of ours (an engine this service does not cover) passes.
   */
  private async assertFences(plan: StoredPlan, ids: string[]): Promise<void> {
    const f = this.otherFence;
    if (!f) return;
    for (const id of ids) {
      const st = plan.dbs[id];
      if (!st || st.configOnly || !st.engineFence || st.sourceStopped || st.setAside) continue; // a source we stopped cannot be written to
      if (st.engineFence.broken || !(await f.verify(id, st.engineFence).catch(() => false))) {
        plan.failureInfo = { app: st.oldName ?? id, detail: "fence: the database was no longer locked against writes, so what was copied may lack them" };
        throw new StepError("db_fence_lost");
      }
    }
  }

  private async movingSteps(row: ProjectMove, keepers: Map<string, () => void>): Promise<void> {
    const plan = parsePlan(row.plan);
    const items = parseItems(row.items);
    const save = async () => {
      await this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue, items: this.refreshItems(items, plan) as unknown as Prisma.InputJsonValue } });
    };
    const cancelled = async () => (await this.load(row.id))?.cancelRequested === true && (await this.sourceAuthoritative(row, plan));
    const dbItems = items.filter((i) => i.kind === "database");
    const appItems = items.filter((i) => i.kind === "application");
    let imgSeq = 0;
    /** A dump or restore, with the bytes that moved so far reported on the move while it runs (see DbMoveService.track). */
    const track = <T>(it: ProjectMoveItemView, st: StoredPlan["dbs"][string], step: "backup" | "restore", fn: () => Promise<T>): Promise<T> => (this.dbx ? this.dbx.track(dbCtx(it, st), step, st, save, fn) : fn());
    /** Who and where a database copy is, for the steps of {@link DbMoveService} (the copy exists from the "created" stage on). */
    const dbCtx = (it: ProjectMoveItemView, st: StoredPlan["dbs"][string]): DbMoveCtx => ({ moveId: row.id, actor: row.actorId, name: it.name, srcId: it.refId, copyId: st.targetDbId!, sourceServerId: row.sourceServerId, targetServerId: row.targetServerId });
    /** A Tugra-owned local image (an adopted item keeps its exact image only on its own server) goes to the target BEFORE anything is started there. */
    const carryImages = async (refs: string[], on: { progress?: ProjectMoveItemProgress }): Promise<void> => {
      for (const ref of refs) {
        if (await cancelled()) throw new StepError("cancelled");
        // each part's progress is written in turn (never two writes racing), and the last one is awaited before it is cleared
        let writes: Promise<void> = Promise.resolve();
        const startedAt = new Date().toISOString();
        try {
          await this.images.ensureOnTarget({
            moveId: row.id,
            idx: imageIdx(imgSeq++),
            srcServerId: row.sourceServerId,
            dstServerId: row.targetServerId,
            ref,
            onProgress: (done, total, bytes) => {
              on.progress = { step: "image", bytes, total: null, parts: { done, total }, startedAt };
              writes = writes.then(() => save()).then(() => this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } })).then(() => undefined, () => undefined);
            },
          });
        } catch (e) {
          if (!(e instanceof ImageCarryError)) throw e;
          this.log.warn(`project move image carry failed (${e.reason})`);
          await this.audit.log({ actor: "system", action: "project.move.image-carry-failed", target: row.id, meta: { reason: e.reason, image: ref, detail: e.message } }).catch(() => undefined);
          throw new StepError(e.reason === "agent_offline" ? "agent_offline" : e.reason === "transfer_stalled" ? "transfer_stalled" : "image_carry_failed");
        } finally {
          await writes;
          if (on.progress) {
            delete on.progress;
            await save().catch(() => undefined);
          }
        }
      }
    };

    // 0. Every app's image, built for the commit it runs, BEFORE anything stops or is copied: an app whose build fails (a small target, a
    //    broken commit) ends the move here with every app still serving on the source. Each app's own move then takes the image as built.
    if (!plan.prebuilt) {
      if (this.appMoveRunner) {
        let n = 0;
        for (const it of appItems) {
          const st = plan.apps[it.refId];
          if (!st || st.stage !== "pending") continue;
          if (await cancelled()) throw new StepError("cancelled");
          // the screen names the app whose image is being made, and how far its carry to the target is, instead of a plain "waiting"
          const buildStarted = new Date().toISOString();
          st.progress = { step: "build", bytes: 0, total: null, startedAt: buildStarted };
          await save().catch(() => undefined);
          let writes: Promise<void> = Promise.resolve();
          let carryStarted: string | null = null;
          try {
            await this.appMoveRunner.stagePrebuild(
              it.refId,
              row.sourceServerId,
              row.targetServerId,
              row.id,
              PREBUILD_IMAGE_IDX + n++,
              async (tags) => {
                // recorded the moment they exist: a rollback (or a restart) knows exactly what staging put on the target
                (plan.stagedCarry ??= {})[it.refId] = [...new Set([...(plan.stagedCarry?.[it.refId] ?? []), ...tags])];
                await save();
              },
              (done, total, bytes) => {
                // a compose app carries one image after another: each starts its own count (its first part resets the clock)
                if (done === 1 || !carryStarted) carryStarted = new Date().toISOString();
                st.progress = { step: "image", bytes, total: null, parts: { done, total }, startedAt: carryStarted };
                writes = writes.then(() => save()).then(() => this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } })).then(() => undefined, () => undefined);
              },
            );
          } catch (e) {
            await writes;
            delete st.progress;
            await save().catch(() => undefined);
            if (!(e instanceof MoveAbort)) throw this.wrap(e, "prebuild_failed");
            if (e.reason === "cancelled") throw new StepError("cancelled"); // while it waited for a cleanup: no image failed
            plan.prebuildFailure = { app: it.name, detail: (e.detail ?? e.reason).replace(/\s+/g, " ").trim().slice(-400) };
            await save();
            await this.audit.log({ actor: "system", action: "project.move.prebuild-failed", target: row.id, meta: { app: it.name, reason: e.reason, detail: plan.prebuildFailure.detail } }).catch(() => undefined);
            throw new StepError(e.reason === "agent_offline" ? "agent_offline" : "prebuild_failed");
          }
          await writes;
          delete st.progress;
          await save().catch(() => undefined);
          await this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } }).catch(() => undefined);
        }
      }
      plan.prebuilt = true;
      await save();
    }

    // 1. Databases: a copy on the target (config only for a database never deployed). Resumable: a copy made before a restart is reused.
    for (const it of dbItems) {
      const st = plan.dbs[it.refId];
      if (!st || (st.stage !== "pending" && st.stage !== "created")) continue;
      if (st.stage === "pending" && (await cancelled())) throw new StepError("cancelled");
      try {
        if (st.configOnly) {
          // the intent is stored BEFORE the row moves: moving clears the published port, and a failure or a restart between the two steps still
          // leaves a stored database for both rollbacks to put back (server and port, from the plan's own record of the source's port)
          st.targetDbId = it.refId;
          await save();
          const at = await this.prisma.database.findUnique({ where: { id: it.refId }, select: { serverId: true } });
          if (at?.serverId !== row.targetServerId) await this.databases.moveToServer(row.actorId, it.refId, row.targetServerId);
          // moving a never-deployed database clears its published port: it gets the one the owner settled (a retry writes it again)
          if (this.dbx) await this.dbx.applyPort({ ...dbCtx(it, st), copyId: it.refId }, st);
          st.stage = "source_stopped";
        } else {
          if (st.stage === "pending") {
            // the copy keeps the source's login and answers to its names: an app's own connection string (not a link) reaches it unchanged
            const copy = await this.databases.clone(row.actorId, it.refId, { name: st.oldName, sameLogin: true, keepNames: true });
            st.targetDbId = copy.id;
            st.stage = "created";
            await save();
          }
          const copyId = st.targetDbId!;
          const cur = await this.prisma.database.findUnique({ where: { id: copyId }, select: { status: true, image: true } });
          if (cur?.status === "NEW") {
            // before the copy starts, on a fresh move and on a resumed one alike: a replica-set member's copy becomes the single node the move promised
            await this.otherCopy?.standaloneCopy(row.actorId, copyId);
            await this.databases.moveToServer(row.actorId, copyId, row.targetServerId);
            // the copy starts WITHOUT a published port: it is written, with the container recreated, only once the data on it is verified and
            // while the fence still refuses everybody (DbMoveService.afterRestore), so no client reaches the port before the fence exists
            // the copy runs the image of the source, never a re-resolved tag: a local one has to be on the target first
            await carryImages(localImageRefsIn(cur.image), st);
            const view = await this.databases.provision(row.actorId, copyId);
            if (view.status !== "RUNNING") throw new StepError("db_copy_failed");
          } else if (cur?.status !== "RUNNING") {
            throw new StepError("db_copy_failed");
          }
          // the REAL server that will receive the data, asked before anything is restored into it (an image tag says little: `latest`, a digest)
          const refused = await this.otherCopy?.checkTargetVersion(it.refId, copyId);
          if (refused) {
            plan.failureInfo = { app: it.name, detail: `version: ${refused}` };
            await save();
            throw new StepError("db_version_blocked");
          }
          st.stage = "provisioned";
        }
      } catch (e) {
        if (!plan.failureInfo) {
          plan.failureInfo = { app: it.name, detail: "copy: the new database could not be created and started on the target" };
          await save();
        }
        if (e instanceof StepError) throw e;
        throw this.wrap(e, "db_copy_failed");
      }
      // the copy refuses network clients from its first moment: its published port stays closed until the data on it is verified
      if (this.dbx && !st.configOnly && st.stage === "provisioned") await this.dbStep(it, plan, save, () => this.dbx!.fenceTarget(dbCtx(it, st), st, save));
      await save();
    }

    // 2. Freeze the writers: the running apps that use a database being copied stop, so the copy is the whole truth. Every pass proves it
    //    again (an app that restarted behind our back - a restart policy after a reboot - is stopped again), because a recorded "frozen"
    //    says only that a stop was asked for. A copy taken before such a restart is stale: it is taken again.
    const copying = new Set(Object.entries(plan.dbs).filter(([, d]) => !d.configOnly).map(([id]) => id));
    if (copying.size) {
      if (!plan.freezeUntil) {
        plan.freezeUntil = new Date(Date.now() + this.freezeBudgetMs).toISOString();
        markFreezeStart(plan, this.now());
        await save();
      }
      const used = await this.prisma.appDatabaseLink.findMany({ where: { appId: { in: appItems.map((a) => a.refId) }, databaseId: { in: [...copying] } }, select: { appId: true } });
      let restarted = false;
      for (const appId of new Set([...used.map((u) => u.appId), ...plan.frozen])) {
        const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true, serverId: true } });
        if (!app || app.serverId !== row.sourceServerId) continue; // already moved: its own move stopped it
        const wasFrozen = plan.frozen.includes(appId);
        if (app.status !== "RUNNING" && !wasFrozen) continue; // never ran
        if (wasFrozen && (await this.writerQuiet(row.sourceServerId, appId))) continue;
        if (wasFrozen) restarted = true;
        await this.apps.stop(row.actorId, appId);
        if (!wasFrozen) {
          plan.frozen.push(appId);
          markStopped(plan, appId, this.now());
        }
        await save();
        if (!(await this.writerQuiet(row.sourceServerId, appId))) await this.freezeFailed(plan, it_name(appItems, appId), save);
      }
      if (restarted) {
        // a writer ran again after (part of) the data was copied: what was copied is stale
        for (const d of Object.values(plan.dbs)) {
          if (d.configOnly || (d.stage !== "backed_up" && d.stage !== "restored")) continue;
          d.stage = "provisioned";
          delete d.backupId;
          d.volumesDone = [];
        }
        await save();
      }
    }

    // 3. Data: backup, restore into the copy.
    for (const it of dbItems) {
      const st = plan.dbs[it.refId];
      if (!st || st.configOnly) continue;
      // the fence first: a dump or a restored copy that was read when the source could still be written is read again
      const appMoved = Object.values(plan.apps).some((a) => !!a.moveId || a.stage === "moved" || a.stage === "relinked" || a.stage === "redeployed");
      if (st.stage === "provisioned" || st.stage === "backed_up" || (st.stage === "restored" && !appMoved)) {
        const held = await this.holdFence(it, st, save, plan, keepers);
        if (!held && st.stage !== "provisioned") {
          st.stage = "provisioned";
          delete st.backupId;
          delete st.consistency;
          await save();
        }
      }
      if (st.stage === "provisioned") {
        // no client, whoever holds a connection string, may commit to the source from here on (kept through cutover; both rollbacks lift it)
        if (this.dbx) {
          await this.dbStep(it, plan, save, () => this.dbx!.fenceTarget(dbCtx(it, st), st, save)); // (a restart after the copy started finds it fenced already)
          await this.dbStep(it, plan, save, () => this.dbx!.fenceSource(dbCtx(it, st), st, save));
        }
        // the bytes the dump has moved so far are shown while it runs (the pipe counts them on the source server)
        const stop = watchTransferBytes(this.agentWs, row.sourceServerId, it.refId, async (bytes) => {
          st.transfer = { stage: "backup", bytes };
          await save();
        }, this.xferPollMs);
        const b = await track(it, st, "backup", () => this.backupToStorage(row, it, plan, save)).finally(() => {
          stop();
          delete st.transfer;
        });
        st.backupId = b.id;
        st.stage = "backed_up";
        await save();
      }
      if (st.stage === "backed_up" && st.backupId && st.targetDbId) {
        // the extensions (pgvector, PostGIS…) exist on the copy before its data comes; one the image lacks stops the move here, with its name
        if (this.dbx) {
          await this.dbStep(it, plan, save, () => this.dbx!.beforeRestore(dbCtx(it, st), st));
          await save();
        }
        // The operation is recorded BEFORE it is dispatched: after a restart or a lost answer, `restoreSince` is what the restore is
        // looked for by (this backup, this target, since then) - a restore that already took effect is never run a second time.
        if (!st.restoreSince) {
          st.restoreSince = new Date().toISOString();
          await save();
        }
        const stopRestore = watchTransferBytes(this.agentWs, row.targetServerId, it.refId, async (bytes) => {
          st.transfer = { stage: "restore", bytes };
          await save();
        }, this.xferPollMs);
        await track(it, st, "restore", () => this.restoreReconciled(row, it.refId, st.backupId!, st.targetDbId!, st.restoreSince!, { carry: true, mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true })).finally(() => {
          stopRestore();
          delete st.transfer;
        }).catch(async (e: unknown) => {
          // the restore's own output is on its Restore row, which a rollback deletes with the copy: keep its words on the move now
          const last = await this.prisma.restore
            .findFirst({ where: { databaseId: st.targetDbId! }, orderBy: { createdAt: "desc" }, select: { errorTail: true } })
            .catch(() => null);
          const tf = transferFailure(last?.errorTail);
          plan.failureInfo = { app: it.name, detail: last?.errorTail ? (tf ? `restore: ${transferFailureText(tf)}` : oneLine(`restore: ${last.errorTail}`)) : "restore: the restore could not run", ...(tf ? { reason: tf } : {}) }; // the Restore row's output is scrubbed; an exception's words are not
          await save();
          throw this.wrap(e, "db_restore_failed");
        });
        // the copy against the source, before any app moves: a copy that does not hold what the source holds stops the move here
        const same = await this.otherConsistency?.check(it.refId, st.targetDbId, { mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true });
        if (same) {
          st.consistency = { countsOk: same.countsOk, schemaOk: same.schemaOk, usersOk: same.usersOk, summary: same.summary };
          if (!same.ok) {
            plan.failureInfo = { app: it.name, detail: oneLine(mismatchDetail(same)) };
            await save();
            throw new StepError("db_data_mismatch");
          }
        }
        await this.assertFences(plan, [it.refId]); // the copy was compared while the source could still be written: read again
        st.stage = "restored";
        await save();
      }
    }

    // 3a. The copy is verified against its source while both still run: roles applied, every database of the cluster compared (a difference ends the move here).
    for (const it of dbItems) {
      const st = plan.dbs[it.refId];
      if (!this.dbx || !st || st.configOnly || st.stage !== "restored" || !st.targetDbId) continue;
      await this.dbStep(it, plan, save, () => this.dbx!.verifyRestore(dbCtx(it, st), st));
      await save();
    }

    // 3b. Extra volumes of a database travel with it: both sides are stopped so the copy matches, the volumes are copied one by one, and the
    // copy is started again. Resumable: the names already copied are stored, the source stays stopped (a rollback starts it again).
    let volIdx = 0;
    for (const it of dbItems) {
      const st = plan.dbs[it.refId];
      if (!st || st.configOnly || st.stage !== "restored" || !st.targetDbId) continue;
      const vols = await this.extraVolumesOf(it.refId);
      if (vols.length === 0) continue;
      const done = new Set(st.volumesDone ?? []);
      if (vols.every((v) => done.has(v.name))) {
        volIdx += vols.length;
        continue;
      }
      try {
        // The intent is recorded before the stop (a restart in between still knows to start the database again on rollback), but the stop
        // itself is proven on EVERY pass: a database that came back after a reboot must never be copied while it runs.
        if (!st.sourceStopped) {
          st.sourceStopped = true;
          await save();
          keepers.get(it.refId)?.(); // the keeper first: a stopped server is no renewal's business
          keepers.delete(it.refId);
        }
        await this.stopDatabaseVerified(row, it.refId, row.sourceServerId, it.name, plan, save);
        delete st.engineFence; // a stopped server holds no fence, and nothing can write to it
        const copy = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { status: true } });
        if (copy?.status === "RUNNING") await this.stopDatabaseVerified(row, st.targetDbId, row.targetServerId, it.name, plan, save);
        for (const v of vols) {
          const idx = volIdx++;
          if (done.has(v.name)) continue;
          if (await cancelled()) throw new StepError("cancelled");
          const recordDone = async (): Promise<void> => {
            done.add(v.name);
            st.volumesDone = [...done];
          };
          await this.carryVolume(plan, save, { idx, srcServerId: row.sourceServerId, dstServerId: row.targetServerId, srcVolume: dbExtraVolumeName({ id: it.refId }, v.name), dstVolume: dbExtraVolumeName({ id: st.targetDbId }, v.name) }, row.id, recordDone);
          await recordDone();
          await save();
        }
        const view = await this.databases.provision(row.actorId, st.targetDbId);
        if (view.status !== "RUNNING") throw new StepError("db_copy_failed");
      } catch (e) {
        if (e instanceof StepError) throw e;
        if (e instanceof VolumeCarryError) throw this.carryFailure(e);
        throw this.wrap(e, "db_volume_failed");
      }
    }

    // 3c. Point-in-time recovery switched on again for the copy, before any app is connected. Resumable.
    for (const it of dbItems) {
      const st = plan.dbs[it.refId];
      if (!this.dbx || !st || st.configOnly || st.stage !== "restored" || !st.targetDbId) continue;
      await this.dbStep(it, plan, save, () => this.dbx!.afterRestore(dbCtx(it, st), st, save));
      await save();
    }

    // 4. Apps, one at a time.
    const sourceDbIds = dbItems.map((i) => i.refId);
    // a fence that is still valid after a restart of the hub (the pause has not lapsed) is kept again; one that is not stops the move at the first assertion
    if (this.otherFence) {
      for (const id of sourceDbIds) {
        const f0 = plan.dbs[id]?.engineFence;
        if (f0?.on && !plan.dbs[id]?.sourceStopped && !plan.dbs[id]?.setAside && !keepers.has(id) && (await this.otherFence.verify(id, f0).catch(() => false))) keepers.set(id, this.otherFence.keep(id, f0, save));
      }
    }
    for (const it of appItems) {
      const st = plan.apps[it.refId];
      if (!st) continue;
      if (st.stage === "pending") {
        if (await cancelled()) throw new StepError("cancelled");
        await this.assertFences(plan, sourceDbIds);
        const app = await this.prisma.application.findUnique({ where: { id: it.refId }, select: { status: true, dbNetwork: true, name: true } });
        if (!app) throw new StepError("unexpected");
        const links = await this.prisma.appDatabaseLink.findMany({ where: { appId: it.refId }, select: { id: true, envVar: true, databaseId: true, dbIndex: true } });
        // Record everything rollback needs BEFORE the first link is touched, in its own stage: a failure or a restart half-way through the
        // removals still leaves a stored list to put back (rollback restores any app past "pending").
        // (a Redis logical database the app uses, redis://host:port/3, travels with its link: the copy is linked with the same number)
        st.links = links.map((l) => ({ envVar: l.envVar, databaseId: l.databaseId, ...(l.dbIndex ? { dbIndex: l.dbIndex } : {}) }));
        st.env = await this.envPrintOf(it.refId); // names and a count only, taken before the first link is removed
        st.hadDbNetwork = app.dbNetwork;
        st.wasRunning = app.status === "RUNNING" || plan.frozen.includes(it.refId);
        // a writer the project froze is stopped when its own move starts, so that move would find nothing running to probe: its domain work waits for the redeploy below
        if (plan.frozen.includes(it.refId)) st.deferDomains = true;
        st.stage = "unlinking";
        await save();
      }
      if (st.stage === "unlinking") {
        // The app move refuses an app that still has database links (they are per server): take them off, and put them back on the copies.
        // Re-reads the links that remain, so a restart half-way removes only what is left.
        const left = await this.prisma.appDatabaseLink.findMany({ where: { appId: it.refId }, select: { id: true, envVar: true } });
        const mine = new Set(st.links.map((l) => l.envVar));
        for (const l of left) if (mine.has(l.envVar)) await this.links.remove(row.actorId, it.refId, l.id);
        // the database network stays on: every database the app uses is already copied to the target under the same names (see clone above),
        // so the app joins the target's database network when the app move deploys it there
        st.stage = "unlinked";
        await save();
      }
      if (st.stage === "unlinked") {
        await this.assertFences(plan, sourceDbIds); // the app moves only while every database it used is still locked against writes
        const appRow = await this.prisma.application.findUnique({ where: { id: it.refId }, select: { name: true, image: true, composeFile: true } });
        // an app (or a compose member) that runs a Tugra-owned local image gets that image on the target before the app move deploys it there
        await carryImages(localImageRefsIn(appRow?.image, appRow?.composeFile), st);
        const name = appRow?.name ?? it.name;
        const started = await this.appMoves
          .start(row.actorId, it.refId, { targetServerId: row.targetServerId, acknowledge: { ...plan.acks, ...(st.hadDbNetwork ? { dbNetworkCarried: true } : {}) } as typeof plan.acks, repointDns: row.repointDns, archiveRetainDays: row.retainDays, confirmName: name, ...(plan.warmBuild ? { warmBuild: true } : {}) }, { parentId: row.id, ...(st.deferDomains ? { deferDomains: true } : {}) }) // the project move owns the archive this leaves: marked IN the insert
          .catch((e: unknown) => {
            throw this.wrap(e, "app_move_failed");
          });
        st.moveId = started.moveId;
        st.stage = "moving";
        await save();
      }
      if (st.stage === "moving" && st.moveId) {
        const phase = await this.waitForAppMove(st.moveId, row.id);
        if (phase !== "COMPLETED") throw new StepError(phase === "ROLLED_BACK" ? "app_move_rolled_back" : "app_move_failed");
        const child = await this.prisma.appMove.findUnique({ where: { id: st.moveId }, select: { plan: true } });
        it.tempAddress = tempAddressOf(child?.plan) ?? plan.targetIp;
        // an app that ran and was NOT frozen by the project was stopped and started again by its own move: when, as that move recorded it
        if (!plan.frozen.includes(it.refId) && st.wasRunning) {
          const times = child?.plan as { sourceStoppedAt?: unknown; targetServedAt?: unknown } | null;
          if (typeof times?.sourceStoppedAt === "string") {
            markStopped(plan, it.refId, new Date(times.sourceStoppedAt));
            if (typeof times.targetServedAt === "string") markServed(plan, it.refId, new Date(times.targetServedAt));
          }
        }
        st.stage = "moved";
        await save();
      }
      if (st.stage === "moved") {
        for (const l of st.links) {
          const copy = plan.dbs[l.databaseId]?.targetDbId;
          if (!copy) continue;
          await this.links.create(row.actorId, it.refId, { databaseId: copy, envVar: l.envVar, ...(l.dbIndex ? { dbIndex: l.dbIndex } : {}) }).catch((e: unknown) => {
            throw this.wrap(e, "app_move_failed");
          });
        }
        st.stage = "relinked";
        await save();
      }
      if (st.stage === "relinked") {
        // A frozen app (it was running, we stopped it) or one whose environment just gained its links is recreated, so it starts with them.
        let served = false;
        if (st.wasRunning && st.links.length) {
          const dep = await this.apps.deploy(row.actorId, it.refId, {}, `pmove:${row.id}:${it.refId}`, { pastGate: true }).catch((e: unknown) => {
            throw this.wrap(e, "app_move_failed");
          });
          served = await this.writerServes(row, plan, dep as { id?: string; status?: string } | undefined, it.refId);
        }
        // The writer runs on the target again only when its deployment succeeded and the app is RUNNING: only then its own move asks the new server
        // for its name (a proxy answers for names with no app behind them) and touches DNS. Otherwise it is recorded as not serving: nothing automatic follows.
        if (st.deferDomains && st.moveId) await this.appMoveRunner?.finishDeferredDomains(st.moveId, served ? undefined : { notServing: true });
        st.stage = "redeployed";
        // a writer this move stopped serves again here (an app that never stopped has no entry to close)
        if (plan.downtime?.apps[it.refId] && (await this.prisma.application.findUnique({ where: { id: it.refId }, select: { status: true } }))?.status === "RUNNING") markServed(plan, it.refId, this.now());
        // the database freeze ends the moment the last writer it stopped serves again
        if (plan.frozen.length > 0 && plan.frozen.every((id) => plan.downtime?.apps[id]?.servedAt)) markFreezeEnd(plan, this.now());
        await save();
      }
    }
    // nothing was stopped, or the last of them already served (the freeze ended then): the freeze is over here at the latest
    if (plan.frozen.every((id) => plan.downtime?.apps[id]?.servedAt)) {
      markFreezeEnd(plan, this.now());
      await save();
    }

    // 5. Set the source databases aside as the safety copy: stopped, renamed, kept for `retainDays`.
    for (const it of dbItems) {
      const st = plan.dbs[it.refId];
      if (!st || st.configOnly || st.stage !== "restored") continue;
      await this.assertFences(plan, [it.refId]);
      // the source is about to be set aside: it must STILL refuse every writer right now (a commit after the last comparison would be lost with it)
      if (this.dbx && st.targetDbId) await this.dbStep(it, plan, save, () => this.dbx!.holdsFence("source", dbCtx(it, st), st));
      // the apps are on the target: the copy's recovery is anchored by a fresh base backup (the schedule it carries over is next)
      if (this.dbx && st.targetDbId) {
        await this.dbx.afterApps(dbCtx(it, st), st);
        await save();
      }
      // the copy takes over the backup schedule (it is now the database the apps use); the set-aside source stops being backed up
      if (this.dbx && st.targetDbId) await this.dbx.handOverJobs(dbCtx(it, st), st, save);
      else if (st.targetDbId) await this.handOverBackups(row, it.refId, st.targetDbId);
      await this.stopDatabaseVerified(row, it.refId, row.sourceServerId, it.name, plan, save);
      delete st.engineFence; // a stopped server holds no fence
      await this.databases.rename(row.actorId, it.refId, `${st.oldName} (before move ${row.id.slice(-6)})`.slice(0, 120));
      st.setAside = true;
      st.stage = "source_stopped";
      await save();
    }
    await save();
  }

  /**
   * Give the copy the source database's backup schedule and restore-verify drill (destination, cron or interval, retention), then turn
   * the source's off: once set aside it is stopped, and a schedule on it only fails every night. Its existing backups are kept. Best
   * effort: a schedule that cannot be set is recorded (audit) and does not fail a move whose data is already on the target.
   */
  private async handOverBackups(row: ProjectMove, srcId: string, copyId: string): Promise<void> {
    const src = await this.prisma.database.findUnique({ where: { id: srcId } });
    if (!src) return;
    try {
      if (src.backupEnabled) {
        await this.backups.setSchedule(row.actorId, copyId, {
          enabled: true,
          ...(src.backupCron ? { cron: src.backupCron } : src.backupIntervalHours ? { intervalHours: src.backupIntervalHours } : {}),
          ...(src.backupRetention ? { retention: src.backupRetention } : {}),
          ...(src.backupRetentionDays != null ? { retentionDays: src.backupRetentionDays } : {}),
          ...(src.backupMaxSizeGb != null ? { maxSizeGb: src.backupMaxSizeGb } : {}),
          destinationId: src.backupDestinationId ?? null,
        });
      }
      // its own choice about restore tests; without one the copy follows the team, as the source did
      if (src.restoreTestMode === "off") await this.backups.setVerifySchedule(row.actorId, copyId, { enabled: false });
      else if (src.restoreTestMode === "on" || src.verifyEnabled) {
        await this.backups.setVerifySchedule(row.actorId, copyId, { enabled: true, ...(src.verifyCron ? { cron: src.verifyCron } : src.verifyIntervalHours ? { intervalHours: src.verifyIntervalHours } : {}) });
      }
    } catch (e) {
      await this.audit.log({ actor: "system", action: "project.move.backup-schedule-not-carried", target: row.id, meta: { database: copyId, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" } }).catch(() => undefined);
    }
    try {
      if (src.backupEnabled) await this.backups.setSchedule(row.actorId, srcId, { enabled: false });
      if (src.verifyCron || src.verifyIntervalHours) await this.backups.setVerifySchedule(row.actorId, srcId, { enabled: false });
    } catch {
      /* the set-aside copy keeps a schedule that fails harmlessly; never block the move on it */
    }
  }

  /** The app's variables as a fingerprint (names only); undefined when this hub cannot read them (the report then has no line for it). */
  private async envPrintOf(appId: string): Promise<ReturnType<typeof envFingerprint> | undefined> {
    try {
      const reader = (this.apps as { envKeyNames?: (id: string) => Promise<string[] | null> }).envKeyNames;
      const names = reader ? await reader.call(this.apps, appId) : null;
      return names ? envFingerprint(names) : undefined;
    } catch {
      return undefined;
    }
  }

  private async waitForAppMove(moveId: string, projectMoveId: string): Promise<string> {
    const deadline = Date.now() + APP_MOVE_DEADLINE_MS;
    for (;;) {
      const m = await this.prisma.appMove.findUnique({ where: { id: moveId }, select: { phase: true } });
      if (!m) throw new StepError("app_move_failed");
      if ((APP_MOVE_TERMINAL as readonly string[]).includes(m.phase)) return m.phase;
      if (Date.now() > deadline) throw new StepError("timeout");
      await this.prisma.projectMove.update({ where: { id: projectMoveId }, data: { heartbeatAt: new Date() } });
      await this.sleep(this.pollMs);
    }
  }

  private async verify(row: ProjectMove): Promise<void> {
    const plan = parsePlan(row.plan);
    const appRows = await this.prisma.application.findMany({
      where: { id: { in: Object.keys(plan.apps) } },
      select: { id: true, name: true, serverId: true, status: true, domain: true, domainKind: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
    });
    // what each app's own move recorded for its names (DNS, certificate, page by address)
    const domainReports = new Map(await Promise.all(Object.entries(plan.apps).map(async ([id, st]) => [id, st.moveId ? parseReport((await this.prisma.appMove.findUnique({ where: { id: st.moveId }, select: { domainsReport: true } }))?.domainsReport) : null] as const)));
    const extras = await gatherAppExtras({ prisma: this.prisma, apps: this.apps }, appRows, row.targetServerId);
    const apps: ReportApp[] = appRows.map((a) => ({
      id: a.id,
      name: a.name,
      serverId: a.serverId,
      status: a.status,
      wasRunning: plan.apps[a.id]?.wasRunning ?? false,
      hostnames: hostsOfApp(a), // the one inventory the app's own move uses too (redirect pair partners included)
      domains: domainReports.get(a.id) ?? null,
      magicHost: a.domainKind === "magic" ? a.domain : null,
      envBefore: plan.apps[a.id]?.env ?? null,
      ...extras.get(a.id),
    }));
    const dbs: ReportDb[] = [];
    for (const [sourceId, st] of Object.entries(plan.dbs)) {
      const target = st.targetDbId ? await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { status: true, serverId: true, name: true } }) : null;
      const source = st.configOnly ? null : await this.prisma.database.findUnique({ where: { id: sourceId }, select: { status: true } });
      const restore = st.targetDbId && !st.configOnly ? await this.prisma.restore.findFirst({ where: { databaseId: st.targetDbId, status: "SUCCESS" }, select: { id: true } }) : null;
      const linked = await Promise.all(
        Object.entries(plan.apps).flatMap(([appId, a]) =>
          a.links.filter((l) => l.databaseId === sourceId).map(async () => !!st.targetDbId && (await this.prisma.appDatabaseLink.count({ where: { appId, databaseId: st.targetDbId } })) > 0),
        ),
      );
      dbs.push({ sourceId, name: st.oldName, configOnly: st.configOnly, target, restoreOk: st.configOnly || !!restore, relinked: linked.every(Boolean), source, setAside: st.setAside === true, ...(st.post ? { post: st.post } : {}), ...(st.consistency ? { consistency: st.consistency } : {}) });
    }
    // a writer that runs on the target only now (its redeploy had not finished when its step ended) serves again from this moment
    for (const a of appRows) if (a.serverId === row.targetServerId && a.status === "RUNNING") markServed(plan, a.id, this.now());
    if (plan.frozen.every((id) => plan.downtime?.apps[id]?.servedAt)) markFreezeEnd(plan, this.now());
    const nameOf = new Map(appRows.map((a) => [a.id, a.name]));
    const report = buildReport({ targetServerId: row.targetServerId, targetIp: plan.targetIp, apps, dbs, repointDns: row.repointDns, retainDays: row.retainDays, warnings: plan.warnings, downtime: downtimeOf(plan.downtime, (id) => nameOf.get(id) ?? id) });
    plan.report = report;
    await this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
    if (!reportOk(report)) {
      await this.phase(row.id, "FAILED", { failureReason: "verify_failed", finishedAt: new Date(), ownerId: null });
      await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code: "verify_failed" } });
      return;
    }
    await this.phase(row.id, "CUTOVER");
  }

  // ───────────────────────────── failure and rollback ─────────────────────────────

  /**
   * A step of a database copy that may end the move with words of its own ({@link DbMoveFailure}): they are kept on the move (never an
   * error's raw text), and a comparison that failed goes into the report of the move that stopped. Anything else passes through.
   */
  private async dbStep(it: ProjectMoveItemView, plan: StoredPlan, save: () => Promise<void>, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (!(e instanceof DbMoveFailure)) throw e;
      plan.failureInfo = { app: it.name, detail: e.detail };
      if (e.consistency) plan.report = { checks: [{ code: "db_consistent", itemRef: it.refId, name: it.name, ok: false }], dns: [], warnings: plan.warnings, consistency: [e.consistency] };
      await save();
      throw new StepError(e.code);
    }
  }

  private wrap(e: unknown, code: ProjectMoveFailureCode): StepError {
    if (e instanceof StepError) return e;
    if (e instanceof AgentOfflineException) return new StepError("agent_offline");
    this.log.warn(`project move step failed (${code}): ${e instanceof Error ? e.constructor.name : "unknown"}`);
    return new StepError(code);
  }

  /** Is any app move this project move started still running? Optionally asks it to cancel (best effort; only an early move can stop). */
  private async childMoveActive(row: ProjectMove, plan: StoredPlan, cancel: boolean): Promise<boolean> {
    let active = false;
    for (const [appId, st] of Object.entries(plan.apps)) {
      if (!st.moveId) continue;
      const m = await this.prisma.appMove.findUnique({ where: { id: st.moveId }, select: { phase: true } });
      if (!m || (APP_MOVE_TERMINAL as readonly string[]).includes(m.phase)) continue;
      active = true;
      if (cancel) await this.appMoves.cancel(row.actorId, appId, st.moveId).catch(() => undefined);
    }
    return active;
  }

  /** Who and where a database copy is, for the steps of {@link DbMoveService} outside the forward path (the rollbacks). */
  private ctxFor(row: ProjectMove, sourceId: string, st: StoredPlan["dbs"][string]): DbMoveCtx {
    return { moveId: row.id, actor: row.actorId, name: st.oldName, srcId: sourceId, copyId: st.targetDbId!, sourceServerId: row.sourceServerId, targetServerId: row.targetServerId };
  }

  private savePlan(row: ProjectMove, plan: StoredPlan): Promise<void> {
    return this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } }).then(() => undefined);
  }

  /** Every app of the move is still on the source server: nothing has been cut over, so the move can be undone. */
  private async sourceAuthoritative(row: ProjectMove, plan: StoredPlan): Promise<boolean> {
    // a database set aside (stopped, renamed, its jobs handed over) is no longer the source of truth, whatever its apps do: a project with no apps
    // would otherwise read as "nothing moved" and an automatic rollback would remove the only copy that runs
    if (Object.values(plan.dbs).some((d) => d.setAside || d.post?.jobsHandOver)) return false;
    const apps = await this.prisma.application.findMany({ where: { id: { in: Object.keys(plan.apps) } }, select: { serverId: true } });
    return apps.every((a) => a.serverId === row.sourceServerId);
  }

  private async onError(row: ProjectMove, e: unknown): Promise<void> {
    const code: ProjectMoveFailureCode = e instanceof StepError ? e.code : e instanceof AgentOfflineException ? "agent_offline" : "unexpected";
    if (!(e instanceof StepError)) this.log.error(`project move failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
    const fresh = (await this.load(row.id)) ?? row;
    const plan = parsePlan(fresh.plan);
    if (fresh.phase === "ROLLING_BACK") {
      // the state is rollback_incomplete: what is left, exactly, travels with the move (the owner's steps are made from it)
      await this.recordRemaining(fresh, plan);
      await this.phase(row.id, "FAILED", { failureReason: "rollback_incomplete", finishedAt: new Date(), ownerId: null });
      await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code: "rollback_incomplete" } });
      return;
    }
    // A child app move that is still running (a timeout, a failed poll) may yet land its app on the target: never remove the database copies
    // under it. Ask it to cancel, and end FAILED with the copies kept; the owner decides once it is over.
    if (await this.childMoveActive(fresh, plan, true)) {
      await this.recordRemaining(fresh, plan);
      await this.phase(row.id, "FAILED", { failureReason: code, finishedAt: new Date(), ownerId: null });
      await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code, childActive: true } });
      return;
    }
    if (await this.sourceAuthoritative(fresh, plan)) {
      await this.phase(row.id, "ROLLING_BACK", { failureReason: code });
      await this.audit.log({ actor: row.actorId, action: "project.move.rollback", target: row.projectId, meta: { moveId: row.id, code } });
      return;
    }
    // An app has moved: nothing is undone on its own. Say what is where, so the owner can undo it (or finish it by hand).
    await this.recordRemaining(fresh, plan);
    await this.phase(row.id, "FAILED", { failureReason: code === "unexpected" ? "partial_move" : code, finishedAt: new Date(), ownerId: null });
    await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code } });
  }

  /**
   * The source database's backup into its S3 storage, which is also how its data reaches the target. A failure is read from the output's
   * tail and named: a storage that is FULL or REFUSES our credentials fails the move at once with the storage named (retrying cannot help);
   * a slow, stalled or unreachable one is tried again after a growing pause (the upload resumes from a fresh dump: a backup is a whole object);
   * an agent that dropped is waited for by the caller. Only fixed words and the storage's own name/host reach the plan, never the output.
   */
  private async backupToStorage(row: ProjectMove, it: ProjectMoveItemView, plan: StoredPlan, save: () => Promise<unknown>): Promise<{ id: string; status: string }> {
    let stalled: ReturnType<typeof transferFailure> = null;
    const fail = async (code: ProjectMoveFailureCode, detail: string): Promise<never> => {
      // a run the byte watcher stopped says so in words (the watcher cannot tell the dump from the upload, so it is the dump that failed, not a guess at the storage)
      const asStall = !!stalled && (code === "storage_timeout" || code === "db_backup_failed");
      plan.failureInfo = { app: it.name, detail: asStall ? `backup: ${transferFailureText(stalled!)}` : detail, ...(asStall ? { reason: stalled! } : {}) };
      await save();
      throw new StepError(asStall ? "db_backup_failed" : code);
    };
    const where = await this.storageName(it.refId);
    // the freeze is ONE absolute deadline: no attempt starts after it, and one that is under way when it comes is given up on (the backup
    // command keeps its own 24 h timer, which is far past the point where the writers should have been running again)
    const until = plan.freezeUntil ? new Date(plan.freezeUntil).getTime() : Infinity;
    for (let attempt = 1; ; attempt++) {
      if (Date.now() >= until) await fail("timeout", "backup: the writers have been stopped for longer than the move may take, so it is given up");
      let tail = "";
      try {
        const b = await this.beforeFreezeEnds(until, this.backups.backupNow(row.actorId, it.refId, Number.isFinite(until) ? { deadlineAt: until } : {}));
        if (b.status === "SUCCESS") return b;
        tail = (b as { errorTail?: string | null }).errorTail ?? b.status;
      } catch (e) {
        if (e instanceof StepError) throw e; // the freeze deadline
        if (e instanceof AgentOfflineException) throw new StepError("agent_offline");
        if (e instanceof DeadlinePassedError) await fail("timeout", "backup: the writers have been stopped for longer than the move may take, so it is given up");
        tail = e instanceof Error ? e.message : "";
      }
      // a run that ended (whatever it said) after the deadline is the deadline's: never retried, never read as a storage failure
      if (Date.now() >= until) await fail("timeout", "backup: the writers have been stopped for longer than the move may take, so it is given up");
      stalled = transferFailure(tail);
      const kind = classifyStorageFailure(tail);
      if (kind === "agent") throw new StepError("agent_offline");
      if (kind === "quota") await fail("storage_quota", `backup: the backup storage ${where} is full or over its quota, so the database could not be uploaded`);
      if (kind === "refused") await fail("storage_refused", `backup: the backup storage ${where} refused the upload (access denied, wrong key or missing bucket)`);
      if (kind === "disk") await fail("db_backup_failed", "backup: the source server ran out of disk space while writing the dump");
      if (!isRetryableStorageFailure(kind) || attempt >= BACKUP_ATTEMPTS) {
        if (kind === "timeout") await fail("storage_timeout", `backup: the upload to ${where} timed out or stalled, even after ${attempt} tries`);
        if (kind === "unreachable") await fail("storage_timeout", `backup: the backup storage ${where} could not be reached, even after ${attempt} tries`);
        await fail("db_backup_failed", oneLine(`backup: ${tail || "the backup could not run"}`));
      }
      await this.sleep(this.pollMs * 2 ** (attempt - 1));
    }
  }

  /** The promise's result, or a StepError("timeout") when the absolute freeze deadline comes first (the timer never outlives the call). */
  private async beforeFreezeEnds<T>(untilMs: number, p: Promise<T>): Promise<T> {
    if (!Number.isFinite(untilMs)) return p;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new StepError("timeout")), Math.max(0, untilMs - Date.now()));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      p.catch(() => undefined); // a backup abandoned at the deadline may still fail later: nobody is waiting for it
    }
  }

  /** "name (host)" of the database's backup storage, for the failure's words. Never a key. */
  private async storageName(databaseId: string): Promise<string> {
    try {
      const db = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { backupDestinationId: true } });
      if (!db?.backupDestinationId) return "";
      const dests = await this.prisma.backupDestination.findMany({ where: { id: { in: [db.backupDestinationId] } }, select: { id: true, name: true, s3Endpoint: true } });
      const d = dests.find((x) => x.id === db.backupDestinationId) ?? dests[0];
      if (!d) return "";
      let host = "";
      try {
        host = d.s3Endpoint ? new URL(endpointUrl({ endpoint: d.s3Endpoint } as S3Config)).host : "";
      } catch {
        host = "";
      }
      return `"${(d as { name?: string }).name ?? "S3"}"${host ? ` (${host})` : ""}`;
    } catch {
      return "";
    }
  }

  private async serverName(id: string): Promise<string> {
    try {
      return (await this.prisma.server.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    } catch {
      return id;
    }
  }

  /**
   * What a move that did not end cleanly leaves to be done, as fixed kinds and names: apps still on the new server, links not put back,
   * apps not running again, the database copies on the new server, and the old databases still stopped or renamed. Read from the real state
   * (never guessed), so the owner's steps (rollbackSteps) match what is actually there.
   */
  private async remainingItems(row: ProjectMove, plan: StoredPlan): Promise<RollbackRemainingItem[]> {
    const items: RollbackRemainingItem[] = [];
    const touched = Object.entries(plan.apps).filter(([, a]) => a.stage !== "pending");
    const apps = touched.length ? await this.prisma.application.findMany({ where: { id: { in: touched.map(([id]) => id) } }, select: { id: true, name: true, serverId: true, status: true } }) : [];
    for (const [appId, st] of touched) {
      const app = apps.find((a) => a.id === appId);
      if (!app) continue;
      if (app.serverId !== row.sourceServerId) {
        items.push({ kind: "app_not_moved_back", server: await this.serverName(app.serverId), name: app.name });
        continue;
      }
      const have = new Set((await this.prisma.appDatabaseLink.findMany({ where: { appId }, select: { envVar: true } })).map((l) => l.envVar));
      for (const l of st.links) if (!have.has(l.envVar)) items.push({ kind: "app_link", name: `${app.name}: ${l.envVar}` });
      if (st.wasRunning && app.status !== "RUNNING") items.push({ kind: "app_not_restarted", server: await this.serverName(row.sourceServerId), name: app.name });
    }
    for (const [sourceId, st] of Object.entries(plan.dbs)) {
      if (st.configOnly) continue;
      if (st.targetDbId) {
        const copy = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { name: true } });
        if (copy) items.push({ kind: "db_copy", server: await this.serverName(row.targetServerId), name: copy.name });
      }
      if (st.setAside || st.sourceStopped) {
        const src = await this.prisma.database.findUnique({ where: { id: sourceId }, select: { name: true } });
        if (src) items.push({ kind: "db_source", server: await this.serverName(row.sourceServerId), name: src.name });
      }
    }
    return items;
  }

  private async recordRemaining(row: ProjectMove, plan: StoredPlan): Promise<void> {
    try {
      plan.rollbackRemaining = await this.remainingItems(row, plan);
      await this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
    } catch {
      /* best effort: the failure code still says what happened */
    }
  }

  private async clearRemaining(id: string): Promise<void> {
    const fresh = await this.load(id);
    if (!fresh) return;
    const plan = parsePlan(fresh.plan);
    if (!plan.rollbackRemaining) return;
    delete plan.rollbackRemaining;
    await this.prisma.projectMove.update({ where: { id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
  }

  /** The extra volumes a database declares (name and path only). */
  private async extraVolumesOf(databaseId: string): Promise<Array<{ name: string; path: string }>> {
    const row = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { volumes: true } });
    const v = (row as { volumes?: unknown } | null)?.volumes;
    return Array.isArray(v) ? v.filter((x): x is { name: string; path: string } => !!x && typeof (x as { name?: unknown }).name === "string" && typeof (x as { path?: unknown }).path === "string") : [];
  }

  /** Put everything back as it was: links to the source databases, apps restarted, the copies removed. Idempotent. */
  private async rollback(row: ProjectMove): Promise<void> {
    const plan = parsePlan(row.plan);
    if (plan.ownerRollback) return this.undoMove(row, plan);
    if (!(await this.sourceAuthoritative(row, plan))) throw new StepError("rollback_incomplete");
    if (await this.childMoveActive(row, plan, false)) throw new StepError("rollback_incomplete");
    for (const [appId, st] of Object.entries(plan.apps)) {
      if (st.stage === "pending") continue;
      const existing = await this.prisma.appDatabaseLink.findMany({ where: { appId }, select: { envVar: true } });
      const have = new Set(existing.map((l) => l.envVar));
      for (const l of st.links) {
        if (have.has(l.envVar)) continue;
        await this.links.create(row.actorId, appId, { databaseId: l.databaseId, envVar: l.envVar, ...(l.dbIndex ? { dbIndex: l.dbIndex } : {}) });
      }
      if (st.links.length === 0 && st.hadDbNetwork) await this.prisma.application.update({ where: { id: appId }, data: { dbNetwork: true } });
    }
    // The databases come first: the source runs again, a copy that may hold commits the source does not is carried back under a fence, the source's
    // fence is lifted (and the access proven) and its jobs are put back, BEFORE any app starts: an app started against a fenced database fails at
    // its first connection, and a rollback that fails here stops with the apps still frozen, never half-started.
    const runIt = async (id: string): Promise<void> => {
      const cur = await this.prisma.database.findUnique({ where: { id }, select: { status: true } });
      if (cur?.status === "RUNNING") return;
      const v = await this.databases.provision(row.actorId, id);
      if (v.status !== "RUNNING") throw new StepError("rollback_incomplete");
    };
    for (const [sourceId, st] of Object.entries(plan.dbs)) {
      if (!st.targetDbId) continue;
      // a copy that was opened to its clients but proves (by content, fenced) to hold nothing the source lacks: nothing to carry back (any engine);
      // one that differs is carried back for PostgreSQL (its fence stays up through the restore) and held for the owner otherwise
      if (!st.configOnly) {
        await this.copyHoldsNothingNew(row, plan, sourceId, st, runIt);
        await this.reverseSyncOther(row, plan, sourceId, st);
      }
      await this.liftFence(sourceId, st); // the source is writable again before anything else is put back
      if (st.configOnly) {
        await this.databases.moveToServer(row.actorId, sourceId, row.sourceServerId).catch(() => undefined);
        await this.dbx?.restorePort(sourceId, st).catch(() => undefined); // moving it cleared its published port
      } else {
        // The source database was stopped early so its extra volumes could be copied: it runs again before anything else.
        if (st.sourceStopped && !st.setAside) await this.databases.provision(row.actorId, sourceId);
        if (this.dbx) {
          const ctx = this.ctxFor(row, sourceId, st);
          const save = () => this.savePlan(row, plan);
          // the copy was opened to its clients: its data goes back first (the copy is fenced again, the source still is). A refusal keeps both
          // and says why on the move (the owner decides)
          await this.dbx.reverseSync(ctx, st, save, runIt).catch(async (e: unknown) => {
            if (e instanceof DbMoveFailure) {
              plan.failureInfo = { app: st.oldName ?? sourceId, detail: oneLine(`rollback: ${e.detail}`) };
              await save();
              throw new StepError("rollback_incomplete");
            }
            throw e;
          });
          // the source is given back: the fence is lifted (proven by a live connection) and its backup jobs are put back as they were
          await this.dbx.releaseSource(ctx, st, save);
        }
      }
    }
    for (const appId of plan.frozen) {
      const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
      if (app && app.status !== "RUNNING") await this.apps.start(row.actorId, appId);
      if (app) markServed(plan, appId, this.now()); // running on the source again
    }
    markFreezeEnd(plan, this.now());
    await this.savePlan(row, plan);
    for (const [, st] of Object.entries(plan.dbs)) {
      if (!st.targetDbId || st.configOnly) continue;
      // The copy is ours (we created it) and everything it held is back on the source: remove it.
      const exists = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { id: true } });
      if (exists) await this.databases.remove(row.actorId, st.targetDbId, { keepVolume: false });
    }
    // The move-owned image tags the staging step put on the target (compose apps carry their images under them): nothing else would ever
    // remove them for an app whose own move never started. Only the recorded tags, never the app's whole namespace.
    const staged = [...new Set(Object.values(plan.stagedCarry ?? {}).flat())];
    if (staged.length) await this.appMoveRunner?.dropStagedCarry(row.targetServerId, staged).catch(() => undefined);
    await this.audit.log({ actor: row.actorId, action: "project.move.rolled_back", target: row.projectId, meta: { moveId: row.id } });
  }

  /**
   * Before an automatic rollback discards a copy that was opened to its clients (`targetWritable`): does it hold anything the source does not?
   * Proven by CONTENT, not by who could have reached it: the copy is fenced first (nothing can write to it from here on), then compared with the
   * source (every object exactly: an estimated count proves nothing). The same: nothing to carry back, the source is never overwritten, and a
   * copy of another engine is removed right away, still fenced (a Redis pause lapses on its own). Anything else (a difference, a comparison that
   * cannot run, a fence that cannot be raised): false, and the copy goes back (PostgreSQL) or both are kept (see reverseSyncOther).
   */
  private async copyHoldsNothingNew(row: ProjectMove, plan: StoredPlan, sourceId: string, st: StoredPlan["dbs"][string], running: (id: string) => Promise<void>): Promise<boolean> {
    // (MySQL / MariaDB only: see below)
    const post = (st.post ??= {});
    if (post.reversed || !st.targetWritable || !st.targetDbId) return false;
    const save = () => this.savePlan(row, plan);
    const src = await this.prisma.database.findUnique({ where: { id: sourceId }, select: { engine: true } });
    if (!src) return false;
    // PostgreSQL: its comparison does not see large objects, so a match proves nothing about them; its copy goes back under the fence instead
    // (DbMoveService.reverseSync carries everything). MongoDB: the comparison does not cover users and roles. Neither is ever discarded on a match.
    // Redis / KeyDB: left unprovable ON PURPOSE. The fingerprint reads every logical database and the ACL users are compared in both directions (the
    // two calls below), but what it knows of a key's time to live is a SUM per class: the deadlines of the keys that expire later may differ by 3 s PER KEY
    // in total, so a copy that extended ONE key's expiry (EXPIRE / PERSIST are writes too) by up to 3 s times the number of such keys (50 minutes among a
    // thousand) still matches. A match would prove "no key was added, lost or changed" but not "no expiry was changed", and the copy is discarded on it:
    // until a per-key bound exists (redis-rows.real.spec.ts documents the limit), both stay and the owner decides.
    if (src.engine === "POSTGRES" || src.engine === "MONGO" || src.engine === "REDIS" || src.engine === "KEYDB") return false;
    const f = this.otherFence;
    const c = this.otherConsistency;
    if (!f || !c) return false;
    const copyId = st.targetDbId;
    let stopKeeper: (() => void) | undefined;
    try {
      await running(sourceId);
      await running(copyId);
      // the copy's fence is stored before it is raised (like every fence of the move), so a crash in between still knows to lift or drop it
      const prepared = await f.prepare(copyId, st.copyFence);
      if (!prepared) return false;
      st.copyFence = prepared;
      await save();
      st.copyFence = (await f.raise(copyId, prepared)) ?? prepared;
      await save();
      stopKeeper = f.keep(copyId, st.copyFence, save);
      // both directions: the check reads its first side's objects and accounts and looks for them on the second, so only the two together see
      // something that exists on the copy alone (a table, a key, an ACL user)
      const exact = (r: Awaited<ReturnType<typeof c.check>>): boolean => !!r && r.ok && !r.unavailable && r.summary.estimatedObjects === 0;
      const opts = { mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true };
      if (!exact(await c.check(sourceId, copyId, opts)) || !exact(await c.check(copyId, sourceId, opts)) || st.copyFence.broken) return false;
      if (!(await f.verify(copyId, st.copyFence).catch(() => false))) return false; // the fence held through the comparison
      await this.databases.remove(row.actorId, copyId, { keepVolume: false });
    } catch (e) {
      if (e instanceof AgentOfflineException) throw new StepError("agent_offline");
      return false;
    } finally {
      stopKeeper?.();
    }
    post.reversed = true; // nothing to carry back: the copy held only what the source holds
    await save();
    await this.audit.log({ actor: row.actorId, action: "project.move.copy-unchanged", target: sourceId, meta: { moveId: row.id } }).catch(() => undefined);
    return true;
  }

  /**
   * The automatic rollback of a database of another engine than PostgreSQL whose copy may hold writes (see {@link copyHoldsNothingNew}). Carrying it back
   * would need the source's write lock (read-only, an fsync lock, a client pause) lifted for the restore, and nothing proves that no client writes to
   * the source in that moment: the restore would overwrite such a write without a trace. So the source is never overwritten here: both stay as they
   * are and the rollback stops with the reason (the owner decides which copy is kept).
   */
  private async reverseSyncOther(row: ProjectMove, plan: StoredPlan, sourceId: string, st: StoredPlan["dbs"][string]): Promise<void> {
    const post = (st.post ??= {});
    if (post.reversed || !st.targetWritable || !st.targetDbId) return;
    const src = await this.prisma.database.findUnique({ where: { id: sourceId }, select: { engine: true } });
    if (!src || src.engine === "POSTGRES") return; // PostgreSQL: DbMoveService.reverseSync, whose fence stays up through the restore
    plan.failureInfo = {
      app: st.oldName ?? sourceId,
      detail: oneLine(
        "rollback: both databases were kept: the new copy holds data the old database does not (or could not be compared with it), and carrying it back automatically could overwrite writes the old one takes while its lock is lifted for the restore",
      ),
    };
    await this.savePlan(row, plan);
    await this.audit.log({ actor: row.actorId, action: "project.move.reverse-sync-held", target: sourceId, meta: { moveId: row.id } }).catch(() => undefined);
    throw new StepError("rollback_incomplete");
  }

  // ───────────────────────────── the owner's undo of a failed move ─────────────────────────────

  /**
   * Undo a move that ended FAILED after some apps had already moved (the owner asked for it). Order, each step resumable from its stage:
   *  1. every app the move touched is stopped (nothing may write while the data goes back),
   *  2. the links to the database copies come off,
   *  3. each database whose copy an app wrote to is brought back up to date on the source (a backup of the copy restored into the source;
   *     a source that was set aside or stopped early is started and named as before), one whose copy nobody wrote to just comes back,
   *  4. each app that moved goes back with the app move (volumes, domains), one at a time,
   *  5. the apps are linked to the source databases again and started the way they were,
   *  6. the copies are removed (a database that was never deployed is moved back instead).
   * Nothing is removed before everything it could have held has been brought back, and a step that cannot finish fails the undo (the owner
   * can press it again: it continues). Two things are not guaranteed: what an app wrote to a database copy is carried back by the
   * backup/restore pair and, for its extra volumes, by a volume carry with both databases stopped, and an app's own safety copy on the source (kept by its first move) is not consulted.
   */
  private async undoMove(row: ProjectMove, plan: StoredPlan): Promise<void> {
    const actor = row.actorId;
    if (await this.childMoveActive(row, plan, false)) throw new StepError("rollback_incomplete");
    // The undo's own deadline is fixed BEFORE anything is stopped (the forward copy's has long passed: inheriting it would stop the writers
    // and then refuse the first part). Pressing Undo again renews it; the stages already done are kept.
    if (!plan.undoUntil) {
      plan.undoUntil = new Date(Date.now() + this.undoBudgetMs).toISOString();
      await this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
    }
    const undo = (plan.undo ??= { apps: {}, dbs: {} });
    const save = () => this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
    const fail = (e: unknown): never => {
      if (e instanceof StepError) throw e;
      this.log.warn(`project move undo failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      throw new StepError(e instanceof AgentOfflineException || (e instanceof VolumeCarryError && (e.reason === "agent_offline" || e.reason === "apply_busy")) ? "agent_offline" : "rollback_incomplete");
    };
    const copyIds = new Set(Object.values(plan.dbs).map((d) => d.targetDbId).filter((x): x is string => !!x));
    const touched = Object.entries(plan.apps).filter(([, a]) => a.stage !== "pending");
    const undoKeep = new Map<string, () => void>();
    // an app wrote to the copy, or the copy was opened to its clients at all (a client of its published port may have committed): its data goes back
    const wroteToCopy = (sourceId: string): boolean => plan.dbs[sourceId]?.targetWritable === true || touched.some(([, a]) => (a.stage === "relinked" || a.stage === "redeployed") && a.links.some((l) => l.databaseId === sourceId));

    try {
      // 1. + 2. stop the apps and take their links to copies off
      for (const [appId] of touched) {
        this.assertUndoTime(plan);
        const u = (undo.apps[appId] ??= { stage: "pending" });
        if (u.stage === "pending") {
          const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
          if (app?.status === "RUNNING") await this.apps.stop(actor, appId);
          u.stage = "stopped";
          await save();
        }
        if (u.stage === "stopped") {
          const links = await this.prisma.appDatabaseLink.findMany({ where: { appId }, select: { id: true, databaseId: true } });
          for (const l of links) if (copyIds.has(l.databaseId)) await this.links.remove(actor, appId, l.id);
          u.stage = "unlinked";
          await save();
        }
      }

      // 3. the databases: bring the source up to date and name it as before
      for (const [sourceId, st] of Object.entries(plan.dbs)) {
        if (!st.targetDbId || st.configOnly) continue;
        this.assertUndoTime(plan);
        const d = (undo.dbs[sourceId] ??= { stage: "pending" });
        const mustRun = async (id: string): Promise<void> => {
          const cur = await this.prisma.database.findUnique({ where: { id }, select: { status: true } });
          if (cur?.status !== "RUNNING") {
            const v = await this.databases.provision(actor, id);
            if (v.status !== "RUNNING") throw new StepError("rollback_incomplete");
          }
        };
        if (d.stage === "pending") {
          if (wroteToCopy(sourceId)) {
            // the databases of another engine than PostgreSQL are carried back by their own fence, comparison and carried accounts (stage2 other-database move)
            const engine = (await this.prisma.database.findUnique({ where: { id: sourceId }, select: { engine: true } }))?.engine;
            // the restore back is recorded BEFORE it is dispatched, and a replay reuses the backup it already took (the copy has not changed since: nothing writes to it)
            const restoreBack = async (backupId: string): Promise<void> => {
              if (!d.restoreSince) {
                d.restoreSince = new Date().toISOString();
                await save();
              }
              await this.restoreReconciled(row, st.targetDbId!, backupId, sourceId, d.restoreSince, { carry: true, mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true }); // a move's restore either way (see backups.service restoreTo)
            };
            if (this.dbx && !(engine && engine !== "POSTGRES")) {
              // the copy is fenced again (proven live) before it is backed up, so nothing commits to it while its data goes back
              await this.dbx.reverseSync(this.ctxFor(row, sourceId, st), st, async () => void (await save()), mustRun, true, {
                backupId: d.backupId,
                backedUp: async (id) => {
                  d.backupId = id;
                  await save();
                },
                restore: restoreBack,
              });
            } else {
              await mustRun(sourceId);
              await mustRun(st.targetDbId);
              // the same rule in reverse: the COPY is fenced while its data is read, the SOURCE is writable again before it is restored into.
              // The copy stays fenced (and kept) until it is removed, in step 6: a write it takes after the backup would go with it.
              if (this.otherFence) {
                const prepared = await this.otherFence.prepare(st.targetDbId, d.engineFence).catch((e: unknown) => { throw e instanceof FenceError ? new StepError("rollback_incomplete") : e; });
                if (prepared) {
                  d.engineFence = prepared; // stored before the raise (see holdFence)
                  await save();
                  d.engineFence = (await this.otherFence.raise(st.targetDbId, prepared).catch((e: unknown) => { throw e instanceof FenceError ? new StepError("rollback_incomplete") : e; })) ?? prepared;
                  await save();
                  undoKeep.get(sourceId)?.();
                  undoKeep.set(sourceId, this.otherFence.keep(st.targetDbId, d.engineFence, async () => void (await save())));
                }
              }
              if (!d.backupId) {
                const b = await this.backups.backupNow(actor, st.targetDbId);
                if (b.status !== "SUCCESS") throw new StepError("rollback_incomplete");
                d.backupId = b.id;
                await save();
              }
              await this.liftFence(sourceId, st);
              await restoreBack(d.backupId);
              // what the source now holds is compared with the copy it came from BEFORE the copy can go: a restore that lost something stops the undo with the copy intact
              const back = await this.otherConsistency?.check(st.targetDbId, sourceId, { mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true });
              if (back && !back.ok) {
                plan.failureInfo = { app: st.oldName ?? sourceId, detail: oneLine(`undo: ${mismatchDetail(back)}`) };
                await save();
                throw new StepError("rollback_incomplete");
              }
            }
          }
          d.stage = "synced";
          await save();
        }
        if (d.stage === "synced") {
          // The extra volumes an app may have written to on the copy go back too: both sides stopped so the copy of the files is whole.
          // Only when an app wrote to the copy (otherwise the source's own volumes are the newer ones and nothing is overwritten).
          if (wroteToCopy(sourceId)) {
            const vols = await this.extraVolumesOf(sourceId);
            const back = new Set(d.volumesBack ?? []);
            if (vols.some((v) => !back.has(v.name))) {
              for (const id of [sourceId, st.targetDbId]) {
                const cur = await this.prisma.database.findUnique({ where: { id }, select: { status: true } });
                if (id === sourceId) {
                  if (cur?.status === "RUNNING") await this.stopDatabaseVerified(row, id, row.sourceServerId, st.oldName, plan, save);
                  continue;
                }
                // The copy is fenced: it may only be stopped while that fence is proven live (continuity up to the stop), and the confirmed stop is
                // stored. A stopped server holds no fence, so the removal in step 6 and every retry rest on that stored stop, not on a live check.
                const keep = async (why: string): Promise<never> => {
                  plan.failureInfo = { app: st.oldName ?? sourceId, detail: `undo: ${why}, so it was kept (it may hold writes the original lacks)` };
                  await save();
                  throw new StepError("rollback_incomplete");
                };
                const runOf = (c: { id: string; startedAt: string }) => `${c.id}|${c.startedAt}`;
                let finishing = false;
                if (cur?.status === "RUNNING") {
                  delete d.copyStopped; // a copy that runs is no longer a stopped one
                  if (d.engineFence?.on && !(await this.otherFence?.verify(st.targetDbId, d.engineFence).catch(() => false))) await keep("the copy was no longer locked against writes");
                  const inst = await this.containerRun(row.targetServerId, id);
                  if (!inst?.running) await keep("the copy's container could not be identified");
                  d.copyStopIntent = runOf(inst!); // the run whose fence was just proven
                  await save();
                  finishing = true;
                } else if (d.copyStopIntent && !d.copyStopped) {
                  // an interrupted stop is finished only for the very run it was written for; a copy that ran again since is not promoted to a proven stop
                  const inst = await this.containerRun(row.targetServerId, id);
                  if (!inst || inst.running || runOf(inst) !== d.copyStopIntent) await keep("the copy ran again after the undo had decided to stop it");
                  finishing = true;
                } else if (d.copyStopped) {
                  const inst = await this.containerRun(row.targetServerId, id);
                  if (!inst || inst.running || `${runOf(inst)}|${inst.finishedAt}` !== d.copyStopped) await keep("the copy ran again after it had been stopped");
                }
                if (finishing) {
                  await this.stopDatabaseVerified(row, id, row.targetServerId, st.oldName, plan, save);
                  const after = await this.containerRun(row.targetServerId, id);
                  if (!after || after.running || runOf(after) !== d.copyStopIntent) await keep("the stop of the copy could not be tied to the run that was locked");
                  d.copyStopped = `${runOf(after!)}|${after!.finishedAt}`;
                  await save();
                }
              }
              for (const v of vols) {
                if (back.has(v.name)) continue;
                const recordBack = async (): Promise<void> => {
                  back.add(v.name);
                  d.volumesBack = [...back];
                };
                await this.carryVolume(plan, save, { idx: UNDO_VOLUME_IDX_BASE + (d.volumesBack?.length ?? 0), srcServerId: row.targetServerId, dstServerId: row.sourceServerId, srcVolume: dbExtraVolumeName({ id: st.targetDbId }, v.name), dstVolume: dbExtraVolumeName({ id: sourceId }, v.name) }, row.id, recordBack);
                await recordBack();
                await save();
              }
              await mustRun(sourceId);
            }
          }
          if (st.setAside || st.sourceStopped) {
            await mustRun(sourceId);
            if (st.setAside) await this.databases.rename(actor, sourceId, st.oldName);
            st.setAside = false;
            st.sourceStopped = false;
          }
          // the source is given back: fence lifted, backup jobs put back and proven, before the copy goes
          if (this.dbx) await this.dbx.releaseSource(this.ctxFor(row, sourceId, st), st, async () => void (await save()));
          d.stage = "unset";
          await save();
        }
      }

      // 4. + 5. the apps that moved go back, then are linked and started the way they were
      const rows = await this.prisma.application.findMany({ where: { id: { in: touched.map(([id]) => id) } }, select: { id: true, name: true, serverId: true } });
      const where = new Map(rows.map((r) => [r.id, r]));
      for (const [appId, st] of touched) {
        this.assertUndoTime(plan);
        const u = undo.apps[appId];
        const app = where.get(appId);
        if (!app) continue;
        if (u.stage === "unlinked") {
          if (app.serverId === row.targetServerId) {
            // what the way here did not copy is still on the source: the way back never waits for a yes the owner can no longer give (a move made
            // by a release that did not ask has none stored)
            const started = await this.appMoves.start(actor, appId, { targetServerId: row.sourceServerId, acknowledge: { ...plan.acks, externalVolumes: true, hostMounts: true }, repointDns: row.repointDns, archiveRetainDays: row.retainDays, confirmName: app.name }, { parentId: row.id, ...(st.moveId ? { undoOf: st.moveId } : {}) });
            u.moveId = started.moveId;
            u.stage = "moving";
            await save();
          } else {
            u.stage = "moved";
            await save();
          }
        }
        if (u.stage === "moving" && u.moveId) {
          const phase = await this.waitForAppMove(u.moveId, row.id);
          if (phase !== "COMPLETED") throw new StepError("rollback_incomplete");
          u.stage = "moved";
          await save();
        }
        if (u.stage === "moved") {
          const have = new Set((await this.prisma.appDatabaseLink.findMany({ where: { appId }, select: { envVar: true } })).map((l) => l.envVar));
          for (const l of st.links) if (!have.has(l.envVar)) await this.links.create(actor, appId, { databaseId: l.databaseId, envVar: l.envVar, ...(l.dbIndex ? { dbIndex: l.dbIndex } : {}) });
          if (st.links.length === 0 && st.hadDbNetwork) await this.prisma.application.update({ where: { id: appId }, data: { dbNetwork: true } });
          u.stage = "relinked";
          await save();
        }
        if (u.stage === "relinked") {
          const cur = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
          if (st.wasRunning && cur?.status !== "RUNNING") {
            // linked again, so the environment changed: a deploy starts it with the links; an app with none is simply started
            if (st.links.length > 0) await this.apps.deploy(actor, appId, {}, `pmove-undo:${row.id}:${appId}`, { pastGate: true });
            else await this.apps.start(actor, appId);
          }
          u.stage = "done";
          await save();
        }
      }
      for (const appId of plan.frozen) {
        const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
        if (app && app.status !== "RUNNING" && !touched.some(([id]) => id === appId)) await this.apps.start(actor, appId);
      }
      // every writer the move stopped runs again (on the source): the outage ends here
      for (const appId of plan.frozen) {
        const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true, serverId: true } });
        if (app?.status === "RUNNING" && app.serverId === row.sourceServerId) markServed(plan, appId, this.now());
      }
      if (plan.frozen.every((id) => plan.downtime?.apps[id]?.servedAt)) markFreezeEnd(plan, this.now());
      await save();

      // 6. the copies go (or, for a database never deployed, the row goes back)
      // a copy fence that is still valid after a restart of the hub is kept again until the copy is gone
      if (this.otherFence) {
        for (const [sourceId, st] of Object.entries(plan.dbs)) {
          const f1 = undo.dbs[sourceId]?.engineFence;
          if (st.targetDbId && f1?.on && !undoKeep.has(sourceId) && (await this.otherFence.verify(st.targetDbId, f1).catch(() => false))) undoKeep.set(sourceId, this.otherFence.keep(st.targetDbId, f1, async () => void (await save())));
        }
      }
      for (const [sourceId, st] of Object.entries(plan.dbs)) {
        if (!st.targetDbId) continue;
        const d = (undo.dbs[sourceId] ??= { stage: st.configOnly ? "unset" : "pending" });
        if (d.stage === "copy_removed") continue;
        if (st.configOnly) {
          await this.databases.moveToServer(actor, sourceId, row.sourceServerId).catch(() => undefined);
          await this.dbx?.restorePort(sourceId, st).catch(() => undefined);
        } else {
          const exists = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { id: true, status: true } });
          // the copy was read under a fence: if that fence is gone, something may have written to it since, and removing it would lose that write.
          // A copy the undo itself stopped under its proven fence (stored) holds no fence and takes no write: the stored stop stands for the check.
          let stoppedUnderFence = false;
          if (exists && d.copyStopped && exists.status !== "RUNNING") {
            const inst = await this.containerRun(row.targetServerId, st.targetDbId);
            stoppedUnderFence = !!inst && !inst.running && `${inst.id}|${inst.startedAt}|${inst.finishedAt}` === d.copyStopped;
          }
          if (exists && d.engineFence?.on && !stoppedUnderFence && !(await this.otherFence?.verify(st.targetDbId, d.engineFence).catch(() => false))) {
            plan.failureInfo = { app: st.oldName ?? sourceId, detail: "undo: the copy was no longer locked against writes, so it was kept (it may hold writes the original lacks)" };
            await save();
            throw new StepError("rollback_incomplete");
          }
          if (exists) await this.databases.remove(actor, st.targetDbId, { keepVolume: false });
        }
        d.stage = "copy_removed";
        await save();
      }
    } catch (e) {
      fail(e);
    } finally {
      for (const stop of undoKeep.values()) stop();
    }
    await this.audit.log({ actor, action: "project.move.rolled_back", target: row.projectId, meta: { moveId: row.id, byOwner: true } });
  }

  /**
   * Before anything stops: a database's data reaches the target as a backup the target downloads from the backup storage, so the
   * target must reach that storage (outbound HTTPS; nothing is opened on the target). A database without a storage, or a target
   * that cannot reach it, stops the move here with the database and the address named, before any copy is made.
   */
  private async accessCheck(row: ProjectMove): Promise<void> {
    const plan = parsePlan(row.plan);
    const dbItems = parseItems(row.items).filter((i) => i.kind === "database" && !plan.dbs[i.refId]?.configOnly);
    if (dbItems.length === 0) return;
    const dbs = await this.prisma.database.findMany({ where: { id: { in: dbItems.map((i) => i.refId) } }, select: { id: true, name: true, backupDestinationId: true } });
    const stop = async (app: string, detail: string): Promise<never> => {
      plan.failureInfo = { app, detail };
      await this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as never } });
      throw new StepError("access_check_failed");
    };
    const dests = await this.prisma.backupDestination.findMany({
      where: { id: { in: dbs.map((d) => d.backupDestinationId).filter((x): x is string => !!x) } },
      select: { id: true, type: true, s3Endpoint: true },
    });
    const checked = new Map<string, boolean>();
    for (const db of dbs) {
      const dest = dests.find((d) => d.id === db.backupDestinationId);
      if (!dest || dest.type !== "S3" || !dest.s3Endpoint) await stop(db.name, "access: the database has no S3 backup storage, so its data cannot reach another server");
      const url = endpointUrl({ endpoint: dest!.s3Endpoint! } as S3Config);
      if (!checked.has(url)) {
        const r = await this.agentWs
          .sendCommand(row.targetServerId, `code=$(curl -sS -o /dev/null -m 15 -w '%{http_code}' ${shq(url)} 2>/dev/null || true); echo "TUGRA_REACH \${code:-000}"`, "backup", 30_000)
          .catch(() => null);
        const code = r?.output.match(/TUGRA_REACH (\d{3})/)?.[1] ?? "000";
        checked.set(url, code !== "000");
      }
      if (!checked.get(url)) await stop(db.name, `access: the target server cannot reach the backup storage (${new URL(url).host}) over HTTPS; check its outbound firewall`);
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /**
   * The items' visible phase, derived from the stored stages. The counts of a step in flight (`progress`, `bytes`) come only from the plan: an
   * item the plan tracks never keeps them from an older view (one read back after a hub restart would otherwise freeze them on screen).
   */
  refreshItems(items: ProjectMoveItemView[], plan: StoredPlan): ProjectMoveItemView[] {
    const live = (i: ProjectMoveItemView): ProjectMoveItemView => {
      const { progress: _progress, bytes: _bytes, ...rest } = i;
      return rest;
    };
    return items.map((i) => {
      if (i.kind === "database") {
        const st = plan.dbs[i.refId];
        // the real step: the copy is being created, the source is being backed up, the backup is being restored into the copy
        const phase = !st
          ? i.phase
          : st.stage === "pending"
            ? "pending"
            : st.stage === "restored" || st.stage === "source_stopped"
              ? "moved"
              : st.stage === "created"
                ? "creating"
                : st.stage === "provisioned"
                  ? "backing_up"
                  : st.stage === "backed_up"
                    ? "restoring"
                    : "copying";
        // the plan is the only source of what is moving right now: a stored view (read back after a restart) never keeps an old count
        return { ...(st ? live(i) : i), phase, childId: st?.targetDbId ?? i.childId, ...(st?.progress ? { progress: st.progress } : {}), ...(st?.transfer ? { bytes: { stage: st.transfer.stage, done: st.transfer.bytes } } : {}) };
      }
      const st = plan.apps[i.refId];
      const phase = !st ? i.phase : st.stage === "pending" ? "pending" : st.stage === "unlinked" || st.stage === "unlinking" ? "preparing" : st.stage === "redeployed" ? "moved" : "moving";
      return { ...(st ? live(i) : i), phase, childId: st?.moveId ?? i.childId, ...(st?.progress ? { progress: st.progress } : {}) };
    });
  }
}

/** Where the app answers on the target before DNS changes: the generated host from the app move's own plan, when it has one. */
function tempAddressOf(plan: unknown): string | null {
  const d = (plan as { domain?: { to?: unknown } } | null)?.domain?.to;
  return typeof d === "string" && d ? d : null;
}

/** An error's words on one short line (the end, where the reason usually is). */
function it_name(items: ProjectMoveItemView[], appId: string): string {
  return items.find((i) => i.refId === appId)?.name ?? appId;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(-400);
}
