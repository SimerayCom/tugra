import { Injectable } from "@nestjs/common";
import type { ProjectMoveConsistencyDb } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { BackupsService } from "../backups/backups.service";
import { PitrService } from "../backups/pitr.service";
import { DatabasesService } from "../databases/databases.service";
import { scrubRunOutput } from "../backups/backup-script";
import { checkClusterConsistency, DbMoveFailure, readClusterExtensions } from "./db-consistency-run";
import { createExtensionsLines, wantedExtensions } from "./pg-extensions-script";
import { mainObjectSizeLines, parseMainSize, watchTransfer } from "./xfer-progress";
import { applyGlobalsLines, compareRoleFacts, parseGlobals, parseRoleFacts, parseRoles, roleFactsLines, roleListLines } from "./pg-globals-script";
import { consistencyOk, describeConsistency, toConsistency } from "./db-consistency";
import { fenceHolds, fenceHoldsLines, fenceLines, fenceReason, isFenced, isUnfenced, unfenceLines } from "./pg-fence-script";
import { handOverJobs, restoreSourceJobs, snapshotOf, type JobsDeps, type JobRow } from "./db-move-jobs";
import { anchorPitrOnCopy, enablePitrOnCopy, type PitrCtx, type PitrDeps } from "./db-pitr-reenable";
import type { StoredDb } from "./project-move-state";

/** Who and what one database copy is (ids only). */
export interface DbMoveCtx extends PitrCtx {
  /** The database's name, for a failure's words. */
  name: string;
  sourceServerId: string;
}

/**
 * What a Postgres database copy gets beyond its data (project move): its point-in-time recovery is switched on again, its base backup
 * schedule carried over. Each step records itself on the stored database state, so a restarted hub resumes instead of repeating. The runner
 * calls {@link afterRestore} once the data is restored and {@link afterApps} once the apps are on the target.
 */
@Injectable()
export class DbMoveService {
  /** The comparison of the two clusters (replaceable: the runner's specs answer it without a database). */
  checkConsistency: typeof checkClusterConsistency = checkClusterConsistency;
  /** How often a running dump or restore is looked at (tests shorten it). */
  progressEveryMs = 10_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly pitr: PitrService,
    private readonly backups: BackupsService,
    private readonly runner: BackupRunnerService,
    private readonly databases: DatabasesService,
  ) {}

  private pitrDeps(): PitrDeps {
    return {
      prisma: this.prisma as unknown as PitrDeps["prisma"],
      agentWs: this.agentWs,
      pitr: this.pitr,
      backups: this.backups,
      audit: this.audit,
      secrets: async (id) => {
        const row = await this.prisma.database.findUnique({ where: { id } });
        return row ? [this.runner.toSpec(row).credentials.password] : [];
      },
    };
  }

  /**
   * Run a dump (on the source) or a restore (on the target) and, while it runs, report how many bytes have moved: the transfer's own byte
   * counter is read by a second short command every few seconds and written to the stored plan (`save`), so the move's page shows it. A
   * restore knows its total (the size of the backup's main object, the one its counter meters: see mainObjectBytes); a dump does not, so it never shows a percentage. The progress is cleared when the step
   * ends, however it ends. A look that fails is skipped; progress never decides anything.
   */
  async track<T>(ctx: DbMoveCtx, step: "backup" | "restore", st: StoredDb, save: () => Promise<void>, fn: () => Promise<T>): Promise<T> {
    const total = step === "restore" && st.backupId ? await this.mainObjectBytes(ctx, st.backupId) : null;
    const w = watchTransfer(
      { agentWs: this.agentWs },
      {
        serverId: step === "backup" ? ctx.sourceServerId : ctx.targetServerId,
        nsId: ctx.srcId,
        everyMs: this.progressEveryMs,
        onBytes: async (bytes) => {
          st.progress = { step, bytes: total !== null ? Math.min(bytes, total) : bytes, total, ...(step === "restore" ? { scope: "main_database" as const } : {}) };
          await save().catch(() => undefined);
        },
      },
    );
    try {
      return await fn();
    } finally {
      await w.stop();
      delete st.progress;
    }
  }

  /**
   * The size of the backup's MAIN object, which is what the restore's byte counter meters (the cluster's other databases are restored
   * without it), or null when it is not known. The restore progress is labelled with that scope.
   */
  private async mainObjectBytes(ctx: DbMoveCtx, backupId: string): Promise<number | null> {
    try {
      const b = await this.prisma.backup.findUnique({ where: { id: backupId }, select: { filename: true, destinationId: true, databaseId: true } });
      if (!b) return null;
      const dest = await this.runner.destinationSpecById(b.destinationId);
      const r = await this.agentWs.sendCommand(ctx.targetServerId, mainObjectSizeLines(dest, b.databaseId, b.filename).join("\n"), "backup", 60_000);
      return r.exitCode === 0 ? parseMainSize(r.output) : null;
    } catch {
      return null;
    }
  }

  // ───────────────────────────── the write fence ─────────────────────────────

  /** One fence script on one server; the outcome is proven by the script's own last line, never by silence. */
  private async runFence(serverId: string, lines: string[], ok: (out: string) => boolean, what: string, password: string): Promise<void> {
    const r = await this.agentWs.sendCommand(serverId, lines.join("\n"), "database", 300_000);
    if (r.exitCode !== 0 || !ok(r.output)) {
      // the script's own markers say why in fixed words; anything else is its scrubbed tail
      const why = fenceReason(r.output) ?? (scrubRunOutput(r.output, [password]).replace(/\s+/g, " ").trim().slice(-200) || `exit ${r.exitCode}`);
      throw new DbMoveFailure("db_fence_failed", `${what}: ${scrubRunOutput(why, [password])}`);
    }
  }

  /**
   * Does the fence of one side still hold RIGHT NOW? A live connection is refused, nothing writes on its own and no foreign session sits on
   * the unix socket. Asked again right before the copy is opened to clients and before the cutover: a fence raised once proves nothing
   * about the minutes after it. Nothing is asked of a side that was never fenced (another engine).
   */
  async holdsFence(side: "source" | "target", ctx: DbMoveCtx, st: StoredDb, opts: { running?: boolean } = {}): Promise<void> {
    if (st.fence?.[side] !== "on") return;
    // a source stopped for its extra volumes runs nothing: no session, no writer, and nothing to ask (a rollback starts it again and lifts the fence);
    // once a rollback started it again (`running`) the fence it carries in its data directory is asked like any other
    if (side === "source" && st.sourceStopped && !opts.running) return;
    const row = await this.prisma.database.findUnique({ where: { id: side === "source" ? ctx.srcId : ctx.copyId } });
    if (!row || row.engine !== "POSTGRES") return;
    const spec = this.runner.toSpec(row);
    await this.runFence(side === "source" ? ctx.sourceServerId : ctx.targetServerId, fenceHoldsLines(spec), fenceHolds, `the ${side} database's fence no longer holds`, spec.credentials.password);
  }

  private async setFence(side: "source" | "target", ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>, on: boolean): Promise<void> {
    const id = side === "source" ? ctx.srcId : ctx.copyId;
    const serverId = side === "source" ? ctx.sourceServerId : ctx.targetServerId;
    const now = st.fence?.[side];
    if (on ? now === "on" : now === undefined || now === "off") return;
    const row = await this.prisma.database.findUnique({ where: { id } });
    if (!row) throw new DbMoveFailure("db_fence_failed", `the ${side} database is gone`);
    // the fence is a Postgres mechanism (pg_hba.conf); the other engines have their own comparison and no fence yet
    if (row.engine !== "POSTGRES") return;
    const spec = this.runner.toSpec(row);
    // recorded BEFORE the script runs: a crash in between still tells the rollbacks to lift it
    st.fence = { ...st.fence, [side]: "pending" };
    await save();
    await this.runFence(serverId, on ? fenceLines(spec) : unfenceLines(spec), on ? isFenced : isUnfenced, on ? `the ${side} database could not be fenced` : `the ${side} database could not be unfenced`, spec.credentials.password);
    st.fence = { ...st.fence, [side]: on ? "on" : "off" };
    await save();
    await this.audit.log({ actor: ctx.actor, action: on ? "project.move.fence" : "project.move.unfence", target: id, meta: { moveId: ctx.moveId, side } }).catch(() => undefined);
  }

  /**
   * Fence the SOURCE before its final dump: every network client is refused and every session of one is ended, so nothing commits between
   * the dump, the comparison and the cutover, whoever holds a connection string. It stays fenced through cutover. Also keeps the source's
   * jobs as they are before anything touches them (see {@link releaseSource}).
   */
  async fenceSource(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    if (!st.jobs) {
      const row = await this.prisma.database.findUnique({ where: { id: ctx.srcId } });
      if (row) {
        st.jobs = snapshotOf(row as unknown as JobRow);
        await save();
      }
    }
    await this.setFence("source", ctx, st, save, true);
  }

  /** Fence the COPY from the moment it runs: its published port stays closed to clients until the data on it is verified. */
  fenceTarget(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    return this.setFence("target", ctx, st, save, true);
  }

  /** The copy is verified: open it to its clients. */
  unfenceTarget(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    return this.setFence("target", ctx, st, save, false);
  }

  private jobsDeps(): JobsDeps {
    return { prisma: this.prisma as unknown as JobsDeps["prisma"], backups: this.backups as unknown as JobsDeps["backups"] };
  }

  /**
   * A rollback gives the source back: the fence is lifted (the database must be running) and its jobs are put back as they were, then
   * proven by reading the row. Throws when something could not be put back, so a rollback never ends "done" with the source fenced or
   * without its backups. Idempotent.
   */
  async releaseSource(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    if (st.post?.sourceReleased) return;
    if (st.fence?.source !== undefined && st.fence.source !== "off") await this.setFence("source", ctx, st, save, false);
    if (st.jobs) {
      try {
        await restoreSourceJobs(this.jobsDeps(), ctx.actor, ctx.srcId, st.jobs);
      } catch (e) {
        throw new DbMoveFailure("rollback_incomplete", e instanceof Error ? e.message : "the source's jobs could not be restored");
      }
    }
    (st.post ??= {}).sourceReleased = true;
    await save();
  }

  /** At the handover: the copy takes the source's jobs and, once they are read back from the copy, the source's go off. */
  async handOverJobs(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    const post = (st.post ??= {});
    if (post.jobsHandOver || !st.jobs) return;
    const r = await handOverJobs(this.jobsDeps(), ctx.actor, ctx.srcId, ctx.copyId, st.jobs);
    post.jobsHandOver = { moved: r.moved, reasons: r.reasons };
    await save();
    await this.audit.log({ actor: ctx.actor, action: "project.move.jobs", target: ctx.copyId, meta: { moveId: ctx.moveId, moved: r.moved, reasons: r.reasons } }).catch(() => undefined);
  }

  /**
   * The copy's published host port, as the owner settled it in the preview (the source's, another, or none). The copy's row starts without
   * one (a database moved to another server loses its port), so the settled value is written here, before the copy is started.
   */
  async applyPort(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    if (st.hostPort === undefined) return;
    await this.prisma.database.update({ where: { id: ctx.copyId }, data: { hostPort: st.hostPort } });
  }

  /** An undo of a never-deployed database moves its row back, which clears the published port again: the source's own comes back. */
  async restorePort(databaseId: string, st: StoredDb): Promise<void> {
    if (st.hostPortSrc === undefined) return;
    await this.prisma.database.update({ where: { id: databaseId }, data: { hostPort: st.hostPortSrc } });
  }

  /**
   * Before the data is restored, on the empty copy: (1) every extension of the whole source cluster must be available at exactly the version
   * the source has installed (a restore creates extensions at the image's default version, so any other would change them: see
   * pg-extensions-script.ts) and the main database gets its own, in their schemas; (2) the cluster's roles and memberships are applied, so
   * database objects that name a role restore. Either failing stops the move with its name, everything still on the source.
   */
  async beforeRestore(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.extensionsReady && post.rolesAppliedDone) return;
    const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
    if (!src || !copy) throw new DbMoveFailure("db_extension_failed", "a database row disappeared while the move ran");
    if (src.engine !== "POSTGRES") return;
    const srcSpec = this.runner.toSpec(src);
    const copySpec = this.runner.toSpec(copy);
    if (!post.extensionsReady) {
      let byDb: Awaited<ReturnType<typeof readClusterExtensions>>;
      try {
        byDb = await readClusterExtensions({ agentWs: this.agentWs }, { serverId: ctx.sourceServerId, spec: srcSpec });
      } catch (e) {
        throw new DbMoveFailure("db_extension_failed", e instanceof DbMoveFailure ? e.detail : "the extensions of the database could not be read");
      }
      const all = wantedExtensions(byDb);
      const main = (byDb.get(srcSpec.credentials.database) ?? []).filter((e) => e.name !== "plpgsql");
      if (all.length > 0) {
        const r = await this.agentWs.sendCommand(ctx.targetServerId, createExtensionsLines(copySpec, all, main).join("\n"), "database", 300_000);
        if (r.exitCode !== 0) {
          const name = /TUGRA_EXT_(?:MISSING|VERSION|FAILED) (\S+)/.exec(r.output)?.[1];
          const detail = name
            ? r.exitCode === 6
              ? `the extension ${name} is not available in the new database's image`
              : r.exitCode === 9
                ? `the new database's image would install the extension ${name} at another version than the one installed (a restore creates the image's default version); update it on the old database or use the same image`
                : `the extension ${name} could not be created on the new database`
            : `the extensions could not be created on the new database: ${scrubRunOutput(r.output, [copySpec.credentials.password]).replace(/\s+/g, " ").trim().slice(-200)}`;
          throw new DbMoveFailure("db_extension_failed", detail);
        }
      }
      post.extensionsReady = true;
    }
    // the roles come before any database object: a policy or grant that names a role needs it to exist
    if (!post.rolesAppliedDone) {
      post.rolesApplied = await this.applyRoles(ctx, st);
      post.rolesAppliedDone = true;
    }
  }

  /**
   * Right after the data is restored, while the source still runs and no app is connected: the cluster's roles on the copy are checked
   * against the source's (names, attributes, memberships, password verifier, per-role settings), then the copy is compared with its source
   * (every database of the cluster: schema and rows). A difference throws {@link DbMoveFailure}, which stops the move while everything is
   * still on the source: an application login that lacks what it had would only fail after the cutover. Mutates `st`; the caller saves the plan.
   */
  async verifyRestore(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.verifyDone) return;
    if (!post.rolesDone) {
      const r = await this.verifyRoles(ctx, st);
      post.roles = r?.result;
      if (r && r.result.state !== "applied") throw new DbMoveFailure("db_consistency_failed", r.words);
      post.rolesDone = true;
    }
    if (!post.consistency) post.consistency = await this.compare(ctx);
    post.verifyDone = true;
  }

  /**
   * After the data is verified (and any extra volumes are carried): the copy is opened to its clients and point-in-time recovery is switched
   * on again for it. Mutates `st`; the caller saves the plan. The order matters:
   *  1. the source's fence is proven to hold RIGHT NOW (a live refused connection, no writer of its own): whatever happened between the dump
   *     and this point is not assumed;
   *  2. the copy is recorded as writable BEFORE anything opens it (a crash from here on still tells both rollbacks that it may hold data
   *     the source does not);
   *  3. its published port is written and the container recreated with it, while the fence (in the data directory) still refuses everybody;
   *  4. the fence is lifted, with the access proven again.
   */
  async afterRestore(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    const post = (st.post ??= {});
    if (post.restoreStepsDone) return;
    await this.holdsFence("source", ctx, st);
    if (!st.targetWritable) {
      st.targetWritable = true;
      await save();
    }
    await this.publishPort(ctx, st, save);
    await this.unfenceTarget(ctx, st, save);
    const pitr = await enablePitrOnCopy(this.pitrDeps(), ctx);
    if (pitr) post.pitr = pitr;
    post.restoreStepsDone = true;
  }

  /**
   * The copy's published host port is written only now (it ran without one until its data was verified, so no client reached the published
   * port before the fence existed) and the container is recreated with it. The data directory carries the fence through the recreation.
   */
  private async publishPort(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    const post = (st.post ??= {});
    if (post.portPublished || typeof st.hostPort !== "number") return;
    await this.applyPort(ctx, st);
    const v = await this.databases.provision(ctx.actor, ctx.copyId);
    if (v.status !== "RUNNING") throw new DbMoveFailure("db_copy_failed", "the new database did not come back up with its published port");
    post.portPublished = true;
    await save();
  }

  /**
   * A rollback is about to discard the copy. When the copy was opened to its clients it may hold commits the source does not, so its data
   * first goes back: the copy is fenced again (proven live), backed up, and the backup restored over the source, which is still fenced.
   * Only then may the source be given back and the copy removed. Idempotent (a retry after a failure goes on, a finished sync is not
   * repeated). `running` makes a database run (the rollbacks own the containers). `force`: sync even when no stored state says the copy was
   * opened (an app was linked to it).
   */
  async reverseSync(
    ctx: DbMoveCtx,
    st: StoredDb,
    save: () => Promise<void>,
    running: (id: string) => Promise<void>,
    force = false,
    /** The owner's undo records what it has done: a backup that already exists is reused (the copy is fenced, nothing writes to it), and the restore is the caller's own (recorded, reconciled). */
    hooks: { backupId?: string; backedUp?: (backupId: string) => Promise<void>; restore?: (backupId: string) => Promise<void> } = {},
  ): Promise<boolean> {
    const post = (st.post ??= {});
    if (post.reversed || !(st.targetWritable || force)) return false;
    let restoreWith: { run: (backupId: string) => Promise<void>; backupId: string } | undefined;
    try {
      await running(ctx.srcId);
      await running(ctx.copyId);
      // An automatic rollback carries the copy back over the source only while the copy is PROVABLY the newer side: the source's fence has held
      // since its data was read (a stopped source keeps it in its data directory) and holds right now, so no commit of its own can be overwritten.
      // Without that proof both stay as they are and the rollback stops (the owner decides).
      if (!force) await this.sourceStillFenced(ctx, st);
      await this.setFence("target", ctx, st, save, true);
      // a fence recorded as on (a replay) is proven again: the copy must take no write after its backup
      await this.holdsFence("target", ctx, st);
      let backupId = hooks.backupId;
      if (!backupId) {
        const b = await this.backups.backupNow(ctx.actor, ctx.copyId);
        if (b.status !== "SUCCESS") throw new DbMoveFailure("rollback_incomplete", "the copy's data could not be backed up to be carried back to the source");
        backupId = b.id;
        await hooks.backedUp?.(backupId);
      }
      // and the source's fence is proven once more right before its data is replaced (the backup took its time)
      if (!force) await this.sourceStillFenced(ctx, st);
      if (!hooks.restore) await this.backups.restoreTo(ctx.actor, ctx.copyId, backupId, ctx.srcId);
      else restoreWith = { run: hooks.restore, backupId };
    } catch (e) {
      if (e instanceof DbMoveFailure) throw new DbMoveFailure("rollback_incomplete", e.detail);
      throw new DbMoveFailure("rollback_incomplete", "the copy's data could not be carried back to the source");
    }
    // the caller's own restore keeps its own failures (a deadline, an agent that dropped): the undo reads them as they are
    if (restoreWith) await restoreWith.run(restoreWith.backupId);
    // what the source holds now must BE the fenced copy before the copy may go: a restore loads only what the backup holds, so a database or a
    // table the copy no longer has (dropped while it was open) would survive on the source and the rollback would report success without it
    await this.verifyBack(ctx);
    post.reversed = true;
    await save();
    await this.audit.log({ actor: ctx.actor, action: "project.move.reverse-sync", target: ctx.srcId, meta: { moveId: ctx.moveId } }).catch(() => undefined);
    return true;
  }

  /**
   * An automatic rollback's question before it discards an opened copy: does the copy hold anything the source does not? The copy is fenced (proven
   * live), then both are compared in both directions (every database, schema and rows, nothing sampled). The same: nothing to carry back, recorded
   * as done; the copy stays fenced until it is removed. Throws or returns false otherwise (the caller carries it back under the fence).
   */
  async copyMatchesSource(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>, running: (id: string) => Promise<void>): Promise<boolean> {
    const post = (st.post ??= {});
    if (post.reversed) return true;
    await running(ctx.srcId);
    await running(ctx.copyId);
    await this.setFence("target", ctx, st, save, true);
    await this.holdsFence("target", ctx, st);
    const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
    if (!src || !copy || src.engine !== "POSTGRES") return false;
    const srcSide = { serverId: ctx.sourceServerId, spec: this.runner.toSpec(src) };
    const copySide = { serverId: ctx.targetServerId, spec: this.runner.toSpec(copy) };
    const same = consistencyOk(await this.checkConsistency({ agentWs: this.agentWs }, copySide, srcSide)) && consistencyOk(await this.checkConsistency({ agentWs: this.agentWs }, srcSide, copySide));
    if (!same) return false;
    post.reversed = true;
    await save();
    await this.audit.log({ actor: ctx.actor, action: "project.move.copy-unchanged", target: ctx.srcId, meta: { moveId: ctx.moveId } }).catch(() => undefined);
    return true;
  }

  /** The source's fence (PostgreSQL) was raised before its data was read and still holds; anything else is no proof that the copy is the newer side. */
  private async sourceStillFenced(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const row = await this.prisma.database.findUnique({ where: { id: ctx.srcId }, select: { engine: true } });
    if (row?.engine !== "POSTGRES") return; // the other engines are proven by the runner, with their own fence (see ProjectMoveRunnerService)
    const unproven = "both databases were kept: the old database was not provably locked against writes since its data was copied, so the new copy cannot be carried back over it";
    if (st.fence?.source !== "on") throw new DbMoveFailure("rollback_incomplete", unproven);
    try {
      await this.holdsFence("source", ctx, st, { running: true });
    } catch {
      throw new DbMoveFailure("rollback_incomplete", unproven);
    }
  }

  /**
   * After a reverse restore (PostgreSQL): the source and the fenced copy are compared in BOTH directions (every database of each cluster, its schema
   * and rows), so a database or table on only one side is named. A difference, or a comparison that cannot run, keeps both and stops.
   */
  private async verifyBack(ctx: DbMoveCtx): Promise<void> {
    const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
    if (!src || !copy) throw new DbMoveFailure("rollback_incomplete", "a database row disappeared while its data was carried back, so both were kept");
    if (src.engine !== "POSTGRES") return;
    const srcSide = { serverId: ctx.sourceServerId, spec: this.runner.toSpec(src) };
    const copySide = { serverId: ctx.targetServerId, spec: this.runner.toSpec(copy) };
    let fromCopy: ProjectMoveConsistencyDb[];
    let fromSource: ProjectMoveConsistencyDb[];
    try {
      fromCopy = await this.checkConsistency({ agentWs: this.agentWs }, copySide, srcSide);
      fromSource = await this.checkConsistency({ agentWs: this.agentWs }, srcSide, copySide);
    } catch {
      throw new DbMoveFailure("rollback_incomplete", "the old database could not be compared with the copy its data came back from, so both were kept");
    }
    const ok = consistencyOk(fromCopy) && consistencyOk(fromSource);
    await this.audit.log({ actor: ctx.actor, action: "project.move.reverse-check", target: ctx.srcId, meta: { moveId: ctx.moveId, ok } }).catch(() => undefined);
    if (!ok) {
      const words = [consistencyOk(fromCopy) ? "" : describeConsistency(fromCopy), consistencyOk(fromSource) ? "" : describeConsistency(fromSource)].filter(Boolean).join("; ");
      throw new DbMoveFailure("rollback_incomplete", `both databases were kept: after the data came back the old database does not match the copy (${words})`);
    }
  }

  /**
   * BEFORE the data is restored: the cluster's roles and their memberships (the backup stores them beside the main object) are applied to
   * the copy, so database objects that name a role (a policy `TO app_reader`, a grant, a default privilege) restore. The replay session
   * writes nothing to the server log (see pg-globals-script.ts). Never fails the move by itself: what did not arrive is reported after the
   * restore, and a restore that needs a missing role fails loudly. A cluster with no role besides the login has nothing to carry.
   */
  private async applyRoles(ctx: DbMoveCtx, st: StoredDb): Promise<{ extra: string[]; errors: number; replayed: boolean } | undefined> {
    try {
      const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
      if (!src || !copy || src.engine !== "POSTGRES") return undefined;
      const srcSpec = this.runner.toSpec(src);
      const copySpec = this.runner.toSpec(copy);
      const login = srcSpec.credentials.username;
      const listed = await this.agentWs.sendCommand(ctx.sourceServerId, roleListLines(srcSpec).join("\n"), "database", 120_000);
      const names = listed.exitCode === 0 ? parseRoles(listed.output) : null;
      if (names === null) return { extra: [], errors: 1, replayed: false }; // the role list could not be read completely: said, not assumed empty
      const extra = names.filter((r) => r !== login);
      if (extra.length === 0) return undefined;
      const backup = st.backupId ? await this.prisma.backup.findUnique({ where: { id: st.backupId }, select: { filename: true, destinationId: true, databaseId: true } }) : null;
      let errors = 0;
      let replayed = false;
      if (backup) {
        const dest = await this.runner.destinationSpecById(backup.destinationId);
        const r = await this.agentWs.sendCommand(ctx.targetServerId, applyGlobalsLines(copySpec, backup.databaseId, backup.filename, dest).join("\n"), "backup", 600_000);
        const g = r.exitCode === 0 ? parseGlobals(r.output) : null;
        // a backup that holds no globals (an older one) did not carry the roles: that is NOT a replay without errors
        replayed = g !== null && g !== "none";
        errors = g && g !== "none" ? g.errors : g === "none" ? 0 : 1;
      }
      return { extra, errors, replayed };
    } catch {
      return { extra: [], errors: 1, replayed: false };
    }
  }

  /**
   * AFTER the restore: every role that had to be carried is compared with its source (see roleFactsLines). The roles carry the application's
   * permissions, so the move stops when one is missing, differs or was never replayed: `result` is what the report shows, `words` why the move
   * stopped. Nothing to carry (no role besides the login) is not a role step at all.
   */
  private async verifyRoles(ctx: DbMoveCtx, st: StoredDb): Promise<{ result: NonNullable<NonNullable<StoredDb["post"]>["roles"]>; words: string } | undefined> {
    const applied = st.post?.rolesApplied;
    if (!applied) return undefined;
    const partial = (missing: string[], errors: number, words: string) => ({ result: { state: "partial" as const, missing, errors }, words });
    try {
      const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
      if (!src || !copy) return partial([], applied.errors + 1, "the roles could not be compared: a database row disappeared while the move ran");
      if (applied.extra.length === 0) return partial([], applied.errors, "the roles of the cluster could not be read, so they cannot be shown to have arrived");
      if (!applied.replayed) return partial([], applied.errors, "the roles of the cluster did not arrive: the backup holds no copy of them, or replaying it failed");
      const [a, b] = await Promise.all([
        this.agentWs.sendCommand(ctx.sourceServerId, roleFactsLines(this.runner.toSpec(src)).join("\n"), "database", 120_000),
        this.agentWs.sendCommand(ctx.targetServerId, roleFactsLines(this.runner.toSpec(copy)).join("\n"), "database", 120_000),
      ]);
      const sf = a.exitCode === 0 ? parseRoleFacts(a.output) : null;
      const cf = b.exitCode === 0 ? parseRoleFacts(b.output) : null;
      if (!sf || !cf) return partial([], applied.errors + 1, "the roles of the two clusters could not be read completely, so they cannot be compared");
      const d = compareRoleFacts(applied.extra, sf, cf);
      const one = (v: string) => v.replace(/\s+/g, " ").slice(0, 60);
      const parts: string[] = [];
      if (d.missing.length > 0) parts.push(`not on the new database: ${d.missing.slice(0, 10).map(one).join(", ")}`);
      if (d.differs.length > 0) parts.push(`different from the old database (${d.differs.slice(0, 10).map((x) => `${one(x.role)}: ${x.what.join("/")}`).join("; ")})`);
      if (parts.length === 0) return { result: { state: "applied", missing: [], errors: applied.errors }, words: "" };
      return partial([...d.missing, ...d.differs.map((x) => x.role)].slice(0, 20), applied.errors, `roles ${parts.join("; ")}`);
    } catch {
      return partial([], applied.errors + 1, "the roles of the two clusters could not be compared");
    }
  }

  /** Source and copy read and compared; a mismatch is a failure carrying the comparison. Other engines have nothing to compare here. */
  private async compare(ctx: DbMoveCtx): Promise<ProjectMoveConsistencyDb[] | undefined> {
    const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
    // a row that vanished while the move ran is not "nothing to compare": the data can no longer be shown to match
    if (!src || !copy) throw new DbMoveFailure("db_consistency_failed", "a database row disappeared while the move ran, so the copy cannot be compared with its source");
    if (src.engine !== "POSTGRES") return undefined;
    const dbs = await this.checkConsistency(
      { agentWs: this.agentWs },
      { serverId: ctx.sourceServerId, spec: this.runner.toSpec(src) },
      { serverId: ctx.targetServerId, spec: this.runner.toSpec(copy) },
    );
    await this.audit.log({ actor: ctx.actor, action: "project.move.consistency", target: ctx.copyId, meta: { moveId: ctx.moveId, ok: consistencyOk(dbs), databases: dbs.length } }).catch(() => undefined);
    if (!consistencyOk(dbs)) throw new DbMoveFailure("db_consistency_failed", describeConsistency(dbs), toConsistency(ctx.srcId, ctx.name, dbs));
    return dbs;
  }

  /** After the apps are on the target (no app waits for a base backup). Mutates `st`; the caller saves the plan. */
  async afterApps(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.appsStepsDone) return;
    if (post.pitr) post.pitr = await anchorPitrOnCopy(this.pitrDeps(), ctx, post.pitr);
    post.appsStepsDone = true;
  }
}
