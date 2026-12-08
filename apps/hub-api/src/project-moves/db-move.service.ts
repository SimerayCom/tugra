import { Injectable } from "@nestjs/common";
import type { ProjectMoveConsistencyDb } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { BackupsService } from "../backups/backups.service";
import { PitrService } from "../backups/pitr.service";
import { scrubRunOutput } from "../backups/backup-script";
import { checkClusterConsistency, DbMoveFailure, readClusterExtensions } from "./db-consistency-run";
import { createExtensionsLines, wantedExtensions } from "./pg-extensions-script";
import { mainObjectSizeLines, parseMainSize, watchTransfer } from "./xfer-progress";
import { applyGlobalsLines, parseGlobals, parseRoles, roleListLines } from "./pg-globals-script";
import { consistencyOk, describeConsistency, toConsistency } from "./db-consistency";
import { fenceLines, isFenced, isUnfenced, unfenceLines } from "./pg-fence-script";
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
    if (r.exitCode !== 0 || !ok(r.output)) throw new DbMoveFailure("db_fence_failed", `${what}: ${scrubRunOutput(r.output, [password]).replace(/\s+/g, " ").trim().slice(-200) || `exit ${r.exitCode}`}`);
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
   * Right after the data is restored, while the source still runs and no app is connected: the cluster's roles are applied to the copy, then
   * the copy is compared with its source (every database of the cluster: schema and rows). A difference throws {@link DbMoveFailure}, which
   * stops the move while everything is still on the source. Mutates `st`; the caller saves the plan.
   */
  async verifyRestore(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.verifyDone) return;
    if (!post.rolesDone) {
      post.roles = await this.verifyRoles(ctx, st);
      post.rolesDone = true;
    }
    if (!post.consistency) post.consistency = await this.compare(ctx);
    post.verifyDone = true;
  }

  /**
   * After the data is verified (and any extra volumes are carried): point-in-time recovery is switched on again for the copy. Mutates `st`;
   * the caller saves the plan.
   */
  async afterRestore(ctx: DbMoveCtx, st: StoredDb, save: () => Promise<void>): Promise<void> {
    const post = (st.post ??= {});
    if (post.restoreStepsDone) return;
    // verified (a mismatch never gets here): the copy opens to its clients; the source stays fenced
    await this.unfenceTarget(ctx, st, save);
    const pitr = await enablePitrOnCopy(this.pitrDeps(), ctx);
    if (pitr) post.pitr = pitr;
    post.restoreStepsDone = true;
  }

  /**
   * BEFORE the data is restored: the cluster's roles and their memberships (the backup stores them beside the main object) are applied to
   * the copy, so database objects that name a role (a policy `TO app_reader`, a grant, a default privilege) restore. The replay session
   * writes nothing to the server log (see pg-globals-script.ts). Never fails the move by itself: what did not arrive is reported after the
   * restore, and a restore that needs a missing role fails loudly. A cluster with no role besides the login has nothing to carry.
   */
  private async applyRoles(ctx: DbMoveCtx, st: StoredDb): Promise<{ extra: string[]; errors: number } | undefined> {
    try {
      const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
      if (!src || !copy || src.engine !== "POSTGRES") return undefined;
      const srcSpec = this.runner.toSpec(src);
      const copySpec = this.runner.toSpec(copy);
      const login = srcSpec.credentials.username;
      const listed = await this.agentWs.sendCommand(ctx.sourceServerId, roleListLines(srcSpec).join("\n"), "database", 120_000);
      const names = listed.exitCode === 0 ? parseRoles(listed.output) : null;
      if (names === null) return { extra: [], errors: 1 }; // the role list could not be read completely: said, not assumed empty
      const extra = names.filter((r) => r !== login);
      if (extra.length === 0) return undefined;
      const backup = st.backupId ? await this.prisma.backup.findUnique({ where: { id: st.backupId }, select: { filename: true, destinationId: true, databaseId: true } }) : null;
      let errors = 0;
      if (backup) {
        const dest = await this.runner.destinationSpecById(backup.destinationId);
        const r = await this.agentWs.sendCommand(ctx.targetServerId, applyGlobalsLines(copySpec, backup.databaseId, backup.filename, dest).join("\n"), "backup", 600_000);
        const g = r.exitCode === 0 ? parseGlobals(r.output) : null;
        errors = g && g !== "none" ? g.errors : g === "none" ? 0 : 1;
      }
      return { extra, errors };
    } catch {
      return { extra: [], errors: 1 };
    }
  }

  /** AFTER the restore: both clusters' role lists are compared, and what is missing is named. */
  private async verifyRoles(ctx: DbMoveCtx, st: StoredDb): Promise<NonNullable<StoredDb["post"]>["roles"]> {
    const applied = st.post?.rolesApplied;
    if (!applied) return undefined;
    try {
      const copy = await this.prisma.database.findUnique({ where: { id: ctx.copyId } });
      if (!copy) return { state: "partial", missing: [], errors: applied.errors + 1 };
      const there = await this.agentWs.sendCommand(ctx.targetServerId, roleListLines(this.runner.toSpec(copy)).join("\n"), "database", 120_000);
      const names = there.exitCode === 0 ? parseRoles(there.output) : null;
      if (names === null) return { state: "partial", missing: [], errors: applied.errors + 1 };
      const have = new Set(names);
      const missing = applied.extra.filter((r) => !have.has(r)).slice(0, 20);
      return { state: missing.length === 0 && applied.errors === 0 ? "applied" : "partial", missing, errors: applied.errors };
    } catch {
      return { state: "partial", missing: [], errors: applied.errors + 1 };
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
