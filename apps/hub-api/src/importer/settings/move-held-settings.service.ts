import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { ScheduledTasksService } from "../../scheduled-tasks/scheduled-tasks.service";
import { BackupsService } from "../../backups/backups.service";

/** What a release or a re-hold changed. */
export interface HeldSettingsReport {
  tasks: number;
  backups: number;
  failed: number;
}

/**
 * The settings a move carried switched off (scheduled tasks, database backup schedules) because the source still ran the same job.
 * `release` switches them on once Tugra is authoritative (the run's point of no return); `rehold` switches them off again when the machine
 * is given back. Both go through the product's own services as the run's actor (their permission checks and audit rows apply), act only on
 * what the row says the source had on, and are idempotent: a repeat changes nothing.
 */
@Injectable()
export class MoveHeldSettingsService {
  private readonly logger = new Logger(MoveHeldSettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: ScheduledTasksService,
    private readonly backups: BackupsService,
  ) {}

  async release(userId: string, opId: string): Promise<HeldSettingsReport> {
    const rows = await this.prisma.migrationHeldSetting.findMany({ where: { opId, releasedAt: null }, orderBy: { createdAt: "asc" } });
    const out: HeldSettingsReport = { tasks: 0, backups: 0, failed: 0 };
    for (const r of rows) {
      try {
        if (r.enabled) await this.switch(userId, r.kind, r.targetId, true);
        await this.prisma.migrationHeldSetting.update({ where: { id: r.id }, data: { releasedAt: new Date() } });
        if (r.enabled) out[r.kind === "task" ? "tasks" : "backups"]++;
      } catch (e) {
        out.failed++;
        this.logger.warn(`held ${r.kind} ${r.targetId} could not be switched on: ${e instanceof Error ? e.name : "error"}`);
      }
    }
    return out;
  }

  async rehold(userId: string, opId: string): Promise<HeldSettingsReport> {
    const rows = await this.prisma.migrationHeldSetting.findMany({ where: { opId, releasedAt: { not: null } } });
    const out: HeldSettingsReport = { tasks: 0, backups: 0, failed: 0 };
    for (const r of rows) {
      try {
        if (r.enabled) await this.switch(userId, r.kind, r.targetId, false);
        await this.prisma.migrationHeldSetting.update({ where: { id: r.id }, data: { releasedAt: null } });
        if (r.enabled) out[r.kind === "task" ? "tasks" : "backups"]++;
      } catch (e) {
        out.failed++;
        this.logger.warn(`released ${r.kind} ${r.targetId} could not be switched off: ${e instanceof Error ? e.name : "error"}`);
      }
    }
    return out;
  }

  /** How many tasks and backup schedules the op holds (released or not): what the move carried. */
  async counts(opId: string): Promise<{ tasks: number; backups: number }> {
    const rows = await this.prisma.migrationHeldSetting.groupBy({ by: ["kind"], where: { opId }, _count: { _all: true } });
    const n = (k: string): number => rows.find((r) => r.kind === k)?._count._all ?? 0;
    return { tasks: n("task"), backups: n("backup") };
  }

  private async switch(userId: string, kind: string, targetId: string, on: boolean): Promise<void> {
    if (kind === "task") {
      const t = await this.prisma.scheduledTask.findUnique({ where: { id: targetId }, select: { appId: true, enabled: true } });
      if (!t || t.enabled === on) return; // gone, or the owner already set it: never fought over
      await this.tasks.update(userId, t.appId, targetId, { enabled: on });
      return;
    }
    const d = await this.prisma.database.findUnique({ where: { id: targetId }, select: { backupEnabled: true, backupCron: true } });
    if (!d || d.backupEnabled === on || !d.backupCron) return;
    // only the switch: the schedule, retention and destination the carry wrote stay as they are
    await this.backups.setSchedule(userId, targetId, { enabled: on });
  }
}
