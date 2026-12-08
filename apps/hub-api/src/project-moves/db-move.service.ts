import { Injectable } from "@nestjs/common";
import type { ProjectMoveConsistencyDb } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { BackupsService } from "../backups/backups.service";
import { PitrService } from "../backups/pitr.service";
import { scrubRunOutput } from "../backups/backup-script";
import { checkClusterConsistency, DbMoveFailure } from "./db-consistency-run";
import { createExtensionsLines, parseSourceExtensions, sourceExtensionLines } from "./pg-extensions-script";
import { watchTransfer } from "./xfer-progress";
import { applyGlobalsLines, parseGlobals, parseRoles, roleListLines } from "./pg-globals-script";
import { consistencyOk, describeConsistency, toConsistency } from "./db-consistency";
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
   * restore knows its total (the stored backup's size); a dump does not, so it never shows a percentage. The progress is cleared when the step
   * ends, however it ends. A look that fails is skipped; progress never decides anything.
   */
  async track<T>(ctx: DbMoveCtx, step: "backup" | "restore", st: StoredDb, save: () => Promise<void>, fn: () => Promise<T>): Promise<T> {
    const total = step === "restore" && st.backupId ? await this.backupBytes(st.backupId) : null;
    const w = watchTransfer(
      { agentWs: this.agentWs },
      {
        serverId: step === "backup" ? ctx.sourceServerId : ctx.targetServerId,
        nsId: ctx.srcId,
        everyMs: this.progressEveryMs,
        onBytes: async (bytes) => {
          st.progress = { step, bytes: total !== null ? Math.min(bytes, total) : bytes, total };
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

  /** The size of a stored backup (what a restore reads), or null when it is not known. */
  private async backupBytes(backupId: string): Promise<number | null> {
    const b = await this.prisma.backup.findUnique({ where: { id: backupId }, select: { sizeBytes: true } }).catch(() => null);
    return b?.sizeBytes != null && Number(b.sizeBytes) > 0 ? Number(b.sizeBytes) : null;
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
   * Before the data is restored: the extensions the source's main database has (pgvector, PostGIS…) must be available in the copy's image
   * and are created in the copy first, so they exist before any data or object that uses them. One that is not available stops the move
   * with its name (everything still on the source). The cluster's other databases get theirs from their own dumps.
   */
  async beforeRestore(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.extensionsReady) return;
    const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
    if (!src || !copy || src.engine !== "POSTGRES") return;
    const srcSpec = this.runner.toSpec(src);
    const copySpec = this.runner.toSpec(copy);
    const read = await this.agentWs.sendCommand(ctx.sourceServerId, sourceExtensionLines(srcSpec).join("\n"), "database", 120_000);
    if (read.exitCode !== 0) throw new DbMoveFailure("db_extension_failed", "the extensions of the database could not be read");
    const wanted = parseSourceExtensions(read.output).byDb[srcSpec.credentials.database] ?? [];
    if (wanted.length > 0) {
      const r = await this.agentWs.sendCommand(ctx.targetServerId, createExtensionsLines(copySpec, wanted).join("\n"), "database", 300_000);
      if (r.exitCode !== 0) {
        const name = /TUGRA_EXT_(?:MISSING|FAILED) (\S+)/.exec(r.output)?.[1];
        const detail = name
          ? r.exitCode === 6
            ? `the extension ${name} is not available in the new database's image`
            : `the extension ${name} could not be created on the new database`
          : `the extensions could not be created on the new database: ${scrubRunOutput(r.output, [copySpec.credentials.password]).replace(/\s+/g, " ").trim().slice(-200)}`;
        throw new DbMoveFailure("db_extension_failed", detail);
      }
    }
    post.extensionsReady = true;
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
      post.roles = await this.carryRoles(ctx, st);
      post.rolesDone = true;
    }
    if (!post.consistency) post.consistency = await this.compare(ctx);
    post.verifyDone = true;
  }

  /**
   * After the data is verified (and any extra volumes are carried): point-in-time recovery is switched on again for the copy. Mutates `st`;
   * the caller saves the plan.
   */
  async afterRestore(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.restoreStepsDone) return;
    const pitr = await enablePitrOnCopy(this.pitrDeps(), ctx);
    if (pitr) post.pitr = pitr;
    post.restoreStepsDone = true;
  }

  /**
   * The cluster's roles (the backup stores them beside the main object) are applied to the copy, then both clusters' role lists are compared.
   * Never fails the move: the data is there, and the report says what is missing. Nothing to say (no role besides the login) is undefined.
   */
  private async carryRoles(ctx: DbMoveCtx, st: StoredDb): Promise<NonNullable<StoredDb["post"]>["roles"]> {
    try {
      const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
      if (!src || !copy || src.engine !== "POSTGRES") return undefined;
      const srcSpec = this.runner.toSpec(src);
      const copySpec = this.runner.toSpec(copy);
      const login = srcSpec.credentials.username;
      const listed = await this.agentWs.sendCommand(ctx.sourceServerId, roleListLines(srcSpec).join("\n"), "database", 120_000);
      const extra = listed.exitCode === 0 ? parseRoles(listed.output).filter((r) => r !== login) : [];
      if (extra.length === 0) return undefined;
      const backup = st.backupId ? await this.prisma.backup.findUnique({ where: { id: st.backupId }, select: { filename: true, destinationId: true, databaseId: true } }) : null;
      let errors = 0;
      if (backup) {
        const dest = await this.runner.destinationSpecById(backup.destinationId);
        const r = await this.agentWs.sendCommand(ctx.targetServerId, applyGlobalsLines(copySpec, backup.databaseId, backup.filename, dest).join("\n"), "backup", 600_000);
        const g = r.exitCode === 0 ? parseGlobals(r.output) : null;
        errors = g && g !== "none" ? g.errors : g === "none" ? 0 : 1;
      }
      const there = await this.agentWs.sendCommand(ctx.targetServerId, roleListLines(copySpec).join("\n"), "database", 120_000);
      const have = new Set(there.exitCode === 0 ? parseRoles(there.output) : []);
      const missing = extra.filter((r) => !have.has(r)).slice(0, 20);
      return { state: missing.length === 0 && errors === 0 ? "applied" : "partial", missing, errors };
    } catch {
      return { state: "partial", missing: [], errors: 1 };
    }
  }

  /** Source and copy read and compared; a mismatch is a failure carrying the comparison. Other engines have nothing to compare here. */
  private async compare(ctx: DbMoveCtx): Promise<ProjectMoveConsistencyDb[] | undefined> {
    const [src, copy] = await Promise.all([this.prisma.database.findUnique({ where: { id: ctx.srcId } }), this.prisma.database.findUnique({ where: { id: ctx.copyId } })]);
    if (!src || !copy || src.engine !== "POSTGRES") return undefined;
    const dbs = await checkClusterConsistency(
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
