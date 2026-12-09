import { endpointUrl, shq, type S3Config } from "../backups/destination";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { Prisma, type ProjectMove } from "@prisma/client";
import type { ProjectMoveFailureCode, ProjectMoveItemView } from "@tugra/shared";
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
import { OtherDbConsistencyService, mismatchDetail } from "./db-consistency-other";
import { OtherDbCopyService } from "./db-copy-other";
import { FenceError, OtherDbFenceService, type FenceState } from "./db-fence-other";
import { XFER_POLL_MS, transferFailure, transferFailureText, watchTransferBytes } from "./db-transfer-progress";
import { isTerminalPhase } from "./project-move-plan";
import { buildReport, reportOk, type ReportApp, type ReportDb } from "./project-move-report";
import { parseItems, parsePlan, type StoredPlan } from "./project-move-state";
import { ProjectMoveVolumeCarryService, VolumeCarryError } from "./project-move-volume-carry.service";
import { dbExtraVolumeName } from "../databases/database-script";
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

  private sleep(ms: number): Promise<void> {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  /** Drive the move to the end (or until another process owns it). Safe to call again after a restart. */
  async run(id: string): Promise<void> {
    if (!(await this.claim(id))) return;
    for (let guard = 0; guard < 24; guard++) {
      const row = await this.load(id);
      if (!row || isTerminalPhase(row.phase)) return;
      await this.prisma.projectMove.update({ where: { id }, data: { heartbeatAt: new Date() } });
      try {
        await this.step(row);
      } catch (e) {
        await this.onError(row, e);
      }
    }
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
        return;
      }
      case "ROLLING_BACK": {
        await this.rollback(row);
        // an undo the owner asked for says so (the code that failed the move is replaced: it was not what ended it)
        return this.phase(row.id, "ROLLED_BACK", { finishedAt: new Date(), ownerId: null, ...(parsePlan(row.plan).ownerRollback ? { failureReason: "rolled_back_by_owner" } : {}) });
      }
      default:
        return;
    }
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
    const carryImages = async (refs: string[]): Promise<void> => {
      for (const ref of refs) {
        if (await cancelled()) throw new StepError("cancelled");
        try {
          await this.images.ensureOnTarget({
            moveId: row.id,
            idx: imageIdx(imgSeq++),
            srcServerId: row.sourceServerId,
            dstServerId: row.targetServerId,
            ref,
            onProgress: () => void this.prisma.projectMove.update({ where: { id: row.id }, data: { heartbeatAt: new Date() } }).catch(() => undefined),
          });
        } catch (e) {
          if (!(e instanceof ImageCarryError)) throw e;
          this.log.warn(`project move image carry failed (${e.reason})`);
          await this.audit.log({ actor: "system", action: "project.move.image-carry-failed", target: row.id, meta: { reason: e.reason, image: ref, detail: e.message } }).catch(() => undefined);
          throw new StepError(e.reason === "agent_offline" ? "agent_offline" : "image_carry_failed");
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
          try {
            await this.appMoveRunner.stagePrebuild(it.refId, row.sourceServerId, row.targetServerId, row.id, PREBUILD_IMAGE_IDX + n++);
          } catch (e) {
            if (!(e instanceof MoveAbort)) throw this.wrap(e, "prebuild_failed");
            plan.prebuildFailure = { app: it.name, detail: (e.detail ?? e.reason).replace(/\s+/g, " ").trim().slice(-400) };
            await save();
            await this.audit.log({ actor: "system", action: "project.move.prebuild-failed", target: row.id, meta: { app: it.name, reason: e.reason, detail: plan.prebuildFailure.detail } }).catch(() => undefined);
            throw new StepError(e.reason === "agent_offline" ? "agent_offline" : "prebuild_failed");
          }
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
            await carryImages(localImageRefsIn(cur.image));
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

    // 2. Freeze the writers: the running apps that use a database being copied stop, so the copy is the whole truth.
    const copying = new Set(Object.entries(plan.dbs).filter(([, d]) => !d.configOnly).map(([id]) => id));
    if (copying.size) {
      const used = await this.prisma.appDatabaseLink.findMany({ where: { appId: { in: appItems.map((a) => a.refId) }, databaseId: { in: [...copying] } }, select: { appId: true } });
      for (const appId of new Set(used.map((u) => u.appId))) {
        if (plan.frozen.includes(appId)) continue;
        const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
        if (app?.status !== "RUNNING") continue;
        await this.apps.stop(row.actorId, appId);
        plan.frozen.push(appId);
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
        const b = await track(it, st, "backup", () => this.backups.backupNow(row.actorId, it.refId)).catch(async (e: unknown) => {
          plan.failureInfo = { app: it.name, detail: "backup: the backup could not run" }; // an exception's own words may carry a secret: never stored
          await save();
          throw this.wrap(e, "db_backup_failed");
        }).finally(() => {
          stop();
          delete st.transfer;
        });
        if (b.status !== "SUCCESS") {
          const errorTail = (b as { errorTail?: string | null }).errorTail;
          const tf = transferFailure(errorTail);
          plan.failureInfo = { app: it.name, detail: tf ? `backup: ${transferFailureText(tf)}` : oneLine(`backup: ${errorTail ?? b.status}`), ...(tf ? { reason: tf } : {}) };
          await save();
          throw new StepError("db_backup_failed");
        }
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
        const stopRestore = watchTransferBytes(this.agentWs, row.targetServerId, it.refId, async (bytes) => {
          st.transfer = { stage: "restore", bytes };
          await save();
        }, this.xferPollMs);
        await track(it, st, "restore", () => this.backups.restoreTo(row.actorId, it.refId, st.backupId!, st.targetDbId!, { carry: true, mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true })).finally(() => {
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
        if (!st.sourceStopped) {
          st.sourceStopped = true; // recorded before the stop: a restart in between still knows to start it again on rollback
          await save();
          keepers.get(it.refId)?.(); // the keeper first: a stopped server is no renewal's business
          keepers.delete(it.refId);
          await this.databases.stop(row.actorId, it.refId);
          delete st.engineFence; // a stopped server holds no fence, and nothing can write to it
        }
        const copy = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { status: true } });
        if (copy?.status === "RUNNING") await this.databases.stop(row.actorId, st.targetDbId);
        for (const v of vols) {
          const idx = volIdx++;
          if (done.has(v.name)) continue;
          if (await cancelled()) throw new StepError("cancelled");
          await this.carry.carry({ moveId: row.id, idx, srcServerId: row.sourceServerId, dstServerId: row.targetServerId, srcVolume: dbExtraVolumeName({ id: it.refId }, v.name), dstVolume: dbExtraVolumeName({ id: st.targetDbId }, v.name) });
          done.add(v.name);
          st.volumesDone = [...done];
          await save();
        }
        const view = await this.databases.provision(row.actorId, st.targetDbId);
        if (view.status !== "RUNNING") throw new StepError("db_copy_failed");
      } catch (e) {
        if (e instanceof StepError) throw e;
        if (e instanceof VolumeCarryError) throw e.reason === "agent_offline" ? new StepError("agent_offline") : new StepError("db_volume_failed");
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
        const links = await this.prisma.appDatabaseLink.findMany({ where: { appId: it.refId }, select: { id: true, envVar: true, databaseId: true } });
        // Record everything rollback needs BEFORE the first link is touched, in its own stage: a failure or a restart half-way through the
        // removals still leaves a stored list to put back (rollback restores any app past "pending").
        st.links = links.map((l) => ({ envVar: l.envVar, databaseId: l.databaseId }));
        st.hadDbNetwork = app.dbNetwork;
        st.wasRunning = app.status === "RUNNING" || plan.frozen.includes(it.refId);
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
        await carryImages(localImageRefsIn(appRow?.image, appRow?.composeFile));
        const name = appRow?.name ?? it.name;
        const started = await this.appMoves
          .start(row.actorId, it.refId, { targetServerId: row.targetServerId, acknowledge: { ...plan.acks, ...(st.hadDbNetwork ? { dbNetworkCarried: true } : {}) } as typeof plan.acks, repointDns: row.repointDns, archiveRetainDays: row.retainDays, confirmName: name })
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
        st.stage = "moved";
        await save();
      }
      if (st.stage === "moved") {
        for (const l of st.links) {
          const copy = plan.dbs[l.databaseId]?.targetDbId;
          if (!copy) continue;
          await this.links.create(row.actorId, it.refId, { databaseId: copy, envVar: l.envVar }).catch((e: unknown) => {
            throw this.wrap(e, "app_move_failed");
          });
        }
        st.stage = "relinked";
        await save();
      }
      if (st.stage === "relinked") {
        // A frozen app (it was running, we stopped it) or one whose environment just gained its links is recreated, so it starts with them.
        if (st.wasRunning && st.links.length) {
          await this.apps.deploy(row.actorId, it.refId, {}, `pmove:${row.id}:${it.refId}`).catch((e: unknown) => {
            throw this.wrap(e, "app_move_failed");
          });
        }
        st.stage = "redeployed";
        await save();
      }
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
      await this.databases.stop(row.actorId, it.refId);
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
      if (src.verifyCron || src.verifyIntervalHours) {
        await this.backups.setVerifySchedule(row.actorId, copyId, { enabled: true, ...(src.verifyCron ? { cron: src.verifyCron } : { intervalHours: src.verifyIntervalHours! }) });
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
      select: { id: true, name: true, serverId: true, status: true, domain: true, extraDomains: true, domains: { select: { hostname: true } } },
    });
    const apps: ReportApp[] = appRows.map((a) => ({
      id: a.id,
      name: a.name,
      serverId: a.serverId,
      status: a.status,
      wasRunning: plan.apps[a.id]?.wasRunning ?? false,
      hostnames: [a.domain, ...a.extraDomains, ...a.domains.map((d) => d.hostname)].filter((h): h is string => !!h),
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
    const report = buildReport({ targetServerId: row.targetServerId, targetIp: plan.targetIp, apps, dbs, repointDns: row.repointDns, retainDays: row.retainDays, warnings: plan.warnings });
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
      await this.phase(row.id, "FAILED", { failureReason: "rollback_incomplete", finishedAt: new Date(), ownerId: null });
      await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code: "rollback_incomplete" } });
      return;
    }
    // A child app move that is still running (a timeout, a failed poll) may yet land its app on the target: never remove the database copies
    // under it. Ask it to cancel, and end FAILED with the copies kept; the owner decides once it is over.
    if (await this.childMoveActive(fresh, plan, true)) {
      await this.phase(row.id, "FAILED", { failureReason: code, finishedAt: new Date(), ownerId: null });
      await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code, childActive: true } });
      return;
    }
    if (await this.sourceAuthoritative(fresh, plan)) {
      await this.phase(row.id, "ROLLING_BACK", { failureReason: code });
      await this.audit.log({ actor: row.actorId, action: "project.move.rollback", target: row.projectId, meta: { moveId: row.id, code } });
      return;
    }
    // An app has moved: nothing is undone on its own.
    await this.phase(row.id, "FAILED", { failureReason: code === "unexpected" ? "partial_move" : code, finishedAt: new Date(), ownerId: null });
    await this.audit.log({ actor: row.actorId, action: "project.move.fail", target: row.projectId, meta: { moveId: row.id, code } });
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
        await this.links.create(row.actorId, appId, { databaseId: l.databaseId, envVar: l.envVar });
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
          // the copy was opened to its clients: its data goes back first (the copy is fenced again, the source still is)
          await this.dbx.reverseSync(ctx, st, save, runIt);
          // the source is given back: the fence is lifted (proven by a live connection) and its backup jobs are put back as they were
          await this.dbx.releaseSource(ctx, st, save);
        }
      }
    }
    for (const appId of plan.frozen) {
      const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
      if (app && app.status !== "RUNNING") await this.apps.start(row.actorId, appId);
    }
    for (const [, st] of Object.entries(plan.dbs)) {
      if (!st.targetDbId || st.configOnly) continue;
      // The copy is ours (we created it) and everything it held is back on the source: remove it.
      const exists = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { id: true } });
      if (exists) await this.databases.remove(row.actorId, st.targetDbId, { keepVolume: false });
    }
    await this.audit.log({ actor: row.actorId, action: "project.move.rolled_back", target: row.projectId, meta: { moveId: row.id } });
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
    const undo = (plan.undo ??= { apps: {}, dbs: {} });
    const save = () => this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
    const fail = (e: unknown): never => {
      if (e instanceof StepError) throw e;
      this.log.warn(`project move undo failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      throw new StepError(e instanceof AgentOfflineException || (e instanceof VolumeCarryError && e.reason === "agent_offline") ? "agent_offline" : "rollback_incomplete");
    };
    const copyIds = new Set(Object.values(plan.dbs).map((d) => d.targetDbId).filter((x): x is string => !!x));
    const touched = Object.entries(plan.apps).filter(([, a]) => a.stage !== "pending");
    const undoKeep = new Map<string, () => void>();
    // an app wrote to the copy, or the copy was opened to its clients at all (a client of its published port may have committed): its data goes back
    const wroteToCopy = (sourceId: string): boolean => plan.dbs[sourceId]?.targetWritable === true || touched.some(([, a]) => (a.stage === "relinked" || a.stage === "redeployed") && a.links.some((l) => l.databaseId === sourceId));

    try {
      // 1. + 2. stop the apps and take their links to copies off
      for (const [appId] of touched) {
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
            if (this.dbx && !(engine && engine !== "POSTGRES")) {
              // the copy is fenced again (proven live) before it is backed up, so nothing commits to it while its data goes back
              await this.dbx.reverseSync(this.ctxFor(row, sourceId, st), st, async () => void (await save()), mustRun, true);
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
              const b = await this.backups.backupNow(actor, st.targetDbId);
              if (b.status !== "SUCCESS") throw new StepError("rollback_incomplete");
              d.backupId = b.id;
              await save();
              await this.liftFence(sourceId, st);
              await this.backups.restoreTo(actor, st.targetDbId, b.id, sourceId, { carry: true, mapOrphanDefiners: plan.acks.mysqlOrphanDefiners === true }); // a move's restore either way (see backups.service restoreTo)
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
                if (cur?.status === "RUNNING") await this.databases.stop(actor, id);
              }
              for (const v of vols) {
                if (back.has(v.name)) continue;
                await this.carry.carry({ moveId: row.id, idx: UNDO_VOLUME_IDX_BASE + (d.volumesBack?.length ?? 0), srcServerId: row.targetServerId, dstServerId: row.sourceServerId, srcVolume: dbExtraVolumeName({ id: st.targetDbId }, v.name), dstVolume: dbExtraVolumeName({ id: sourceId }, v.name) });
                back.add(v.name);
                d.volumesBack = [...back];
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
        const u = undo.apps[appId];
        const app = where.get(appId);
        if (!app) continue;
        if (u.stage === "unlinked") {
          if (app.serverId === row.targetServerId) {
            const started = await this.appMoves.start(actor, appId, { targetServerId: row.sourceServerId, acknowledge: plan.acks, repointDns: row.repointDns, archiveRetainDays: row.retainDays, confirmName: app.name });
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
          for (const l of st.links) if (!have.has(l.envVar)) await this.links.create(actor, appId, { databaseId: l.databaseId, envVar: l.envVar });
          if (st.links.length === 0 && st.hadDbNetwork) await this.prisma.application.update({ where: { id: appId }, data: { dbNetwork: true } });
          u.stage = "relinked";
          await save();
        }
        if (u.stage === "relinked") {
          const cur = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true } });
          if (st.wasRunning && cur?.status !== "RUNNING") {
            // linked again, so the environment changed: a deploy starts it with the links; an app with none is simply started
            if (st.links.length > 0) await this.apps.deploy(actor, appId, {}, `pmove-undo:${row.id}:${appId}`);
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
          const exists = await this.prisma.database.findUnique({ where: { id: st.targetDbId }, select: { id: true } });
          // the copy was read under a fence: if that fence is gone, something may have written to it since, and removing it would lose that write
          if (exists && d.engineFence?.on && !(await this.otherFence?.verify(st.targetDbId, d.engineFence).catch(() => false))) {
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

  /** The items' visible phase, derived from the stored stages. */
  refreshItems(items: ProjectMoveItemView[], plan: StoredPlan): ProjectMoveItemView[] {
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
        return { ...i, phase, childId: st?.targetDbId ?? i.childId, ...(st?.progress ? { progress: st.progress } : {}), ...(st?.transfer ? { bytes: { stage: st.transfer.stage, done: st.transfer.bytes } } : {}) };
      }
      const st = plan.apps[i.refId];
      const phase = !st ? i.phase : st.stage === "pending" ? "pending" : st.stage === "unlinked" || st.stage === "unlinking" ? "preparing" : st.stage === "redeployed" ? "moved" : "moving";
      return { ...i, phase, childId: st?.moveId ?? i.childId };
    });
  }
}

/** Where the app answers on the target before DNS changes: the generated host from the app move's own plan, when it has one. */
function tempAddressOf(plan: unknown): string | null {
  const d = (plan as { domain?: { to?: unknown } } | null)?.domain?.to;
  return typeof d === "string" && d ? d : null;
}

/** An error's words on one short line (the end, where the reason usually is). */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(-400);
}
