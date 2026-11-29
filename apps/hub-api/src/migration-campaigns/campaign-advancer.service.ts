import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import type { CampaignRunPlan, CampaignStartRefusalView, CampaignView } from "@tugra/shared";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { MIGRATION_RUNS_FACADE, type MigrationRunsFacade, type RunActor } from "../migration-runs/core/run-contract";
import { decideAdvance, type AdvanceDecision, type AdvanceRun } from "./campaign-advance";
import { MigrationCampaignsService } from "./migration-campaigns.service";
import { refusalCode, refusalOf } from "./campaign-refusal";

const TICK_MS = 15_000;
const BOOT_DELAY_MS = 7_000;

/**
 * "Start all" for a campaign (Coolify hub takeover): the owner presses one button, the hub starts each queued run in wave order and goes
 * on by itself when the earlier waves reached a safe point (see `campaign-advance.ts`), so the owner does not come back to start every server.
 * Nothing here weakens a gate: every start goes through the same run facade (same checks), and the owner's VERIFY approval and the
 * swap itself stay where they were. Closing the page changes nothing: this runs on the hub every 15 s, and again after a restart.
 * Only the creator of the campaign can hand it over (runs belong to their creator), and only while they are still an OWNER of its team.
 */
@Injectable()
export class CampaignAdvancerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CampaignAdvancerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private boot?: ReturnType<typeof setTimeout>;
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly campaigns: MigrationCampaignsService,
    @Inject(MIGRATION_RUNS_FACADE) private readonly runs: MigrationRunsFacade,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.boot = setTimeout(() => void this.tick().catch(() => undefined), BOOT_DELAY_MS);
    this.boot.unref?.();
    this.timer = setInterval(() => void this.tick().catch(() => undefined), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.boot) clearTimeout(this.boot);
  }

  /** Hand the campaign to the hub: it starts the first wave now and each next one when the earlier ones are safe. Owner (and creator) only. */
  async start(actor: RunActor, id: string): Promise<CampaignView> {
    const row = await this.owned(actor, id);
    if (row.status === "cancelled") throw new ConflictException("campaign-cancelled");
    await this.prisma.migrationCampaign.update({ where: { id }, data: { driving: true } });
    await this.audit.log({ actor: actor.userId, action: "migration.campaign.start", target: id, meta: { teamId: row.teamId, label: row.label } });
    await this.advance(id).catch((e: unknown) => this.logger.warn(`campaign ${id}: ${e instanceof Error ? e.message : String(e)}`));
    return this.campaigns.get(actor.userId, id);
  }

  /** Stop starting new servers. A run already started keeps going on its own: this only holds back the ones still queued. */
  async pause(actor: RunActor, id: string): Promise<CampaignView> {
    const row = await this.owned(actor, id);
    await this.prisma.migrationCampaign.update({ where: { id }, data: { driving: false } });
    await this.audit.log({ actor: actor.userId, action: "migration.campaign.pause", target: id, meta: { teamId: row.teamId, label: row.label } });
    return this.campaigns.get(actor.userId, id);
  }

  /** One pass over every campaign that was handed to the hub. Returns the run ids it started (for tests). */
  async tick(): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    try {
      const rows = await this.prisma.migrationCampaign.findMany({ where: { driving: true, NOT: { status: "cancelled" } }, select: { id: true } });
      const started: string[] = [];
      for (const r of rows) started.push(...(await this.advance(r.id).then((d) => d.started).catch((e: unknown) => (this.logger.warn(`campaign ${r.id}: ${e instanceof Error ? e.message : String(e)}`), []))));
      return started;
    } finally {
      this.busy = false;
    }
  }

  /** One campaign: start what the plan allows now. A campaign that finished, was cancelled, or whose creator lost the team is let go. */
  async advance(id: string): Promise<{ started: string[]; decision: AdvanceDecision | null }> {
    const row = await this.prisma.migrationCampaign.findUnique({ where: { id } });
    if (!row || !row.driving) return { started: [], decision: null };
    if (row.status === "cancelled") return { started: [], decision: null };
    const role = await this.access.teamRole(row.actorId, row.teamId);
    if (role !== Role.OWNER) {
      await this.prisma.migrationCampaign.update({ where: { id }, data: { driving: false } });
      return { started: [], decision: null };
    }
    const plan = Array.isArray(row.plan) ? (row.plan as unknown as CampaignRunPlan[]) : [];
    const rows = await this.prisma.migrationRun.findMany({
      where: { teamId: row.teamId, campaign: row.label },
      select: { id: true, status: true, targetServerId: true, inPlace: true, dryRun: true, createdAt: true, steps: { select: { key: true, status: true, approval: true } } },
      orderBy: { createdAt: "asc" },
    });
    const runs: AdvanceRun[] = rows.map((r) => ({ ...r, steps: r.steps.map((st) => ({ key: st.key, status: st.status, approved: st.approval != null })) }));
    const decision = decideAdvance(plan, runs);
    if (decision.finished) {
      await this.prisma.migrationCampaign.update({ where: { id }, data: { driving: false } });
      return { started: [], decision };
    }
    await this.tellHold(row, decision);
    const actor: RunActor = { userId: row.actorId, scopes: ["*"], channel: "session" };
    const started: string[] = [];
    for (const runId of decision.start) {
      try {
        await this.runs.start(actor, runId, {});
        started.push(runId);
      } catch (e) {
        // somebody else started it (the owner's own click) or it cannot start now: the refusal is kept on the campaign, so its page says why
        // and offers the one thing to press, and the owner is told once; the next pass tries again
        await this.noteRefusal(row, runId, e);
        break;
      }
    }
    if (started.length > 0) {
      if (row.startRefusal) await this.prisma.migrationCampaign.update({ where: { id }, data: { startRefusal: Prisma.DbNull } });
      await this.audit.log({ actor: row.actorId, action: "migration.campaign.advance", target: id, meta: { teamId: row.teamId, started: started.length } });
    }
    return { started, decision };
  }

  /** Keep the refusal on the campaign (the code only, never a message that could carry a value) and tell the owner on the first one in a row. */
  private async noteRefusal(row: { id: string; teamId: string; label: string; startRefusal: Prisma.JsonValue | null }, runId: string, e: unknown): Promise<void> {
    const code = refusalCode(e);
    this.logger.warn(`campaign ${row.id}: run ${runId} did not start: ${code}`);
    const prev = refusalOf(row.startRefusal);
    const attempts = prev && prev.runId === runId && prev.code === code ? prev.attempts + 1 : 1;
    const startRefusal: CampaignStartRefusalView = { runId, code, at: new Date().toISOString(), attempts };
    await this.prisma.migrationCampaign.update({ where: { id: row.id }, data: { startRefusal: startRefusal as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
    if (attempts === 1) {
      await this.audit.log({ actor: "system", action: "migration.campaign.start-refused", target: row.id, meta: { teamId: row.teamId, runId, code } });
      await this.notify(row, "start-refused", runId);
    }
  }

  /** A hold the owner was not told about yet is sent once (a failed, paused or given-back server, a check to look at). */
  private async tellHold(row: { id: string; teamId: string; label: string; heldNotice: string | null }, decision: AdvanceDecision): Promise<void> {
    const hold = decision.hold && decision.hold.code !== "runs-pending" ? decision.hold : null;
    const mark = hold ? `${hold.code}:${hold.runId ?? ""}` : null;
    if (mark === row.heldNotice) return;
    await this.prisma.migrationCampaign.update({ where: { id: row.id }, data: { heldNotice: mark } }).catch(() => undefined);
    // a failed run is already told by the run itself; the campaign says the rest
    if (hold && hold.code !== "run-failed") await this.notify(row, hold.code, hold.runId);
  }

  private async notify(row: { teamId: string; label: string }, hold: string, runId: string | null): Promise<void> {
    if (!this.notifications) return;
    const run = runId ? await this.prisma.migrationRun.findUnique({ where: { id: runId }, select: { targetServerId: true } }).catch(() => null) : null;
    const server = run ? await this.prisma.server.findUnique({ where: { id: run.targetServerId }, select: { name: true } }).catch(() => null) : null;
    await this.notifications.fireForEvent(row.teamId, "migration_campaign_held", { campaign: row.label, hold, server: server?.name ?? "", ...(runId ? { runId } : {}) }).catch(() => undefined);
  }

  private async owned(actor: RunActor, id: string) {
    const row = await this.prisma.migrationCampaign.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("campaign-not-found");
    const role = await this.access.teamRole(actor.userId, row.teamId);
    if (!role) throw new NotFoundException("campaign-not-found");
    if (role !== Role.OWNER) throw new ForbiddenException("insufficient role for this team");
    // the runs belong to the person who made them: only that person can start them, so only that person can hand them over
    if (row.actorId !== actor.userId) throw new ForbiddenException("campaign-creator-only");
    return row;
  }
}

