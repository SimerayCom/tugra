import { Injectable } from "@nestjs/common";
import type { ProjectMoveConsistencyDb } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { BackupsService } from "../backups/backups.service";
import { PitrService } from "../backups/pitr.service";
import { checkClusterConsistency, DbMoveFailure } from "./db-consistency-run";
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
   * Right after the data is restored, before any app is connected. Mutates `st`; the caller saves the plan. A Postgres copy is first compared
   * with its source (every database of the cluster: schema and rows); a difference throws {@link DbMoveFailure}, which stops the move while
   * everything is still on the source.
   */
  async afterRestore(ctx: DbMoveCtx, st: StoredDb): Promise<void> {
    const post = (st.post ??= {});
    if (post.restoreStepsDone) return;
    if (!post.consistency) post.consistency = await this.compare(ctx);
    const pitr = await enablePitrOnCopy(this.pitrDeps(), ctx);
    if (pitr) post.pitr = pitr;
    post.restoreStepsDone = true;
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
