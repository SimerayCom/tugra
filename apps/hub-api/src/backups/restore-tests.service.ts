import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { AuditService } from "../audit/audit.service";
import { loadProjectCtx, loadProjectCtxMany } from "../common/resource-project";
import { canAccessResource, TeamAccessService } from "../common/team-access.service";
import { isStandardDbImage, supportsBackup, type DbEngine } from "../databases/database-script";
import { PrismaService } from "../prisma/prisma.service";
import { BackupAlertsService } from "./backup-alerts.service";
import { BackupSchedulerService } from "./backups.scheduler.service";
import type { TeamRestoreTestsInput } from "./dto";
import { DrillService } from "./drill.service";
import { readSteps } from "./drill-steps";
import { readChecked, restoreRun, skippedRun, type RestoreTestDetail, type RestoreTestRun } from "./restore-test-runs";
import { nextRestoreTest, RESTORE_TEST_SELECT, restoreTestOn, restoreTestSchedule, type RestoreTestRow, type RestoreTestTeam } from "./restore-test-plan";

/** How many past runs a database's page lists. */
const RUNS_SHOWN = 30;

const ModeSchema = z.enum(["default", "on", "off"]);

export const RestoreTestViewSchema = z.object({
  databaseId: z.string(),
  name: z.string(),
  engine: z.string(),
  /** The database's own choice; "default" follows the team. */
  mode: ModeSchema,
  /** Whether scheduled tests run for it right now, all choices taken together. */
  active: z.boolean(),
  /** Its schedule (kept while it is not active), and whose it is. */
  cron: z.string().nullable(),
  intervalHours: z.number().nullable(),
  scheduleFrom: z.enum(["database", "team", "default"]),
  nextRun: z.string().nullable(),
  teamEnabled: z.boolean(),
});
export type RestoreTestView = z.infer<typeof RestoreTestViewSchema>;

export const TeamRestoreTestsViewSchema = z.object({
  teamId: z.string(),
  teamName: z.string(),
  enabled: z.boolean(),
  cron: z.string().nullable(),
  canWrite: z.boolean(),
  /** One notice for a team that existed before restore tests could be on by default; false once anyone answered it. */
  notice: z.boolean(),
  /** The soonest run among its databases (null when none is tested on a schedule). */
  nextRun: z.string().nullable(),
  databases: z.array(RestoreTestViewSchema),
});
export type TeamRestoreTestsView = z.infer<typeof TeamRestoreTestsViewSchema>;

export function restoreTestView(db: RestoreTestRow & { name: string }, team: RestoreTestTeam, now: Date = new Date()): RestoreTestView {
  const active = restoreTestOn(db, team);
  const { schedule, from } = restoreTestSchedule(db, team);
  return {
    databaseId: db.id,
    name: db.name,
    engine: db.engine,
    // a schedule from before the choice existed is the database's own
    mode: db.restoreTestMode === "on" || db.restoreTestMode === "off" ? db.restoreTestMode : db.verifyEnabled ? "on" : "default",
    active,
    cron: "cron" in schedule ? schedule.cron : null,
    intervalHours: "intervalHours" in schedule ? schedule.intervalHours : null,
    scheduleFrom: from,
    nextRun: active ? (nextRestoreTest(schedule, now)?.toISOString() ?? null) : null,
    teamEnabled: team.restoreTestEnabled,
  };
}

/** The team's switch for scheduled restore tests, and what follows from it for each database. */
@Injectable()
export class RestoreTestsService {
  private readonly logger = new Logger(RestoreTestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly scheduler: BackupSchedulerService,
    private readonly alerts: BackupAlertsService,
    private readonly drills: DrillService,
  ) {}

  /** Every team the caller is in, each with the databases they may see. */
  async teams(userId: string): Promise<TeamRestoreTestsView[]> {
    const access = await this.access.accessByTeam(userId);
    const perms = await this.access.permissionsByTeam(userId);
    const ids = [...access.keys()];
    if (!ids.length) return [];
    const [teams, dbs] = await Promise.all([
      this.prisma.team.findMany({ where: { id: { in: ids } }, orderBy: { name: "asc" }, select: { id: true, name: true, restoreTestEnabled: true, restoreTestCron: true, restoreTestNotice: true } }),
      this.prisma.database.findMany({ where: { teamId: { in: ids }, temporary: false }, orderBy: { name: "asc" }, select: { ...RESTORE_TEST_SELECT, name: true, teamId: true, environmentId: true } }),
    ]);
    const ctx = await loadProjectCtxMany(this.prisma, dbs.map((d) => d.environmentId));
    const now = new Date();
    return teams.map((t) => {
      const databases = dbs
        .filter((d) => d.teamId === t.id && supportsBackup(d.engine as DbEngine) && canAccessResource(access.get(t.id), d.id, ctx.get(d.environmentId)?.projectId ?? null))
        .map((d) => restoreTestView(d, t, now));
      const p = perms.get(t.id);
      const canWrite = !!p?.has("backups") && !!p.has("databases");
      return {
        teamId: t.id,
        teamName: t.name,
        enabled: t.restoreTestEnabled,
        cron: t.restoreTestCron,
        canWrite,
        notice: t.restoreTestNotice && canWrite && databases.length > 0,
        nextRun: databases.map((d) => d.nextRun).filter((x): x is string => !!x).sort()[0] ?? null,
        databases,
      };
    });
  }

  async one(userId: string, databaseId: string): Promise<RestoreTestView> {
    const db = await this.requireSeen(userId, databaseId);
    return restoreTestView(db, db.team);
  }

  /** The newest runs of one database's restore tests, the skipped ones among them. */
  async runs(userId: string, databaseId: string): Promise<RestoreTestRun[]> {
    const db = await this.requireSeen(userId, databaseId);
    const [rows, skips] = await Promise.all([
      this.prisma.restore.findMany({ where: { databaseId, kind: "VERIFY" }, orderBy: { createdAt: "desc" }, take: RUNS_SHOWN }),
      this.prisma.restoreSkip.findMany({ where: { databaseId }, orderBy: { createdAt: "desc" }, take: RUNS_SHOWN }),
    ]);
    const live = this.drills.isTesting(db.serverId);
    return [...rows.map((r) => restoreRun(r, live)), ...skips.map(skippedRun)].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, RUNS_SHOWN);
  }

  /** One run in full. Its raw output goes only to someone who may run tests: it may hold rows of the database. */
  async run(userId: string, databaseId: string, runId: string): Promise<RestoreTestDetail> {
    const db = await this.requireSeen(userId, databaseId);
    const perms = await this.access.membershipPermissions(userId, db.teamId);
    const canWrite = !!perms?.has("backups") && !!perms.has("databases");
    const row = await this.prisma.restore.findFirst({ where: { id: runId, databaseId, kind: "VERIFY" } });
    const skip = row ? null : await this.prisma.restoreSkip.findFirst({ where: { id: runId, databaseId } });
    const run = row ? restoreRun(row, this.drills.isTesting(db.serverId)) : skip ? skippedRun(skip) : null;
    if (!run) throw new NotFoundException("restore test not found");
    const server = await this.prisma.server.findUnique({ where: { id: db.serverId }, select: { status: true } });
    const backup = run.backupId ? await this.prisma.backup.findFirst({ where: { id: run.backupId, databaseId } }) : null;
    const destination = backup?.destinationId ? await this.prisma.backupDestination.findUnique({ where: { id: backup.destinationId }, select: { name: true, teamId: true, type: true } }) : null;
    return {
      ...run,
      database: { id: db.id, name: db.name, engine: db.engine },
      serverOnline: server?.status === "ONLINE",
      backup: backup && { id: backup.id, filename: backup.filename, sizeBytes: backup.sizeBytes?.toString() ?? null, createdAt: backup.createdAt.toISOString(), place: !backup.destinationId || destination?.type === "LOCAL" ? "local" : destination ? "remote" : "removed", destination: destination?.teamId === db.teamId ? destination.name : null },
      steps: readSteps(row?.steps),
      checked: readChecked(row?.checkSummary),
      canWrite,
      output: canWrite ? (row?.errorTail ?? null) : null,
    };
  }

  private async requireSeen(userId: string, databaseId: string) {
    const db = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { ...RESTORE_TEST_SELECT, name: true, teamId: true, environmentId: true, serverId: true } });
    if (!db) throw new NotFoundException("database not found");
    await this.access.requireResourceAccess(userId, db.teamId, { resourceId: db.id, resolveProjectId: () => loadProjectCtx(this.prisma, db.environmentId).then((c) => c.projectId) });
    return db;
  }

  /** Turn the team's default on or off, or move its time. The databases that made a choice of their own keep it. */
  async setTeam(userId: string, input: TeamRestoreTestsInput): Promise<TeamRestoreTestsView> {
    await this.requireTeamWrite(userId, input.teamId);
    const dbs = await this.prisma.database.findMany({ where: { teamId: input.teamId, temporary: false }, select: { ...RESTORE_TEST_SELECT, version: true, image: true } });
    if (input.enabled) {
      // the same bar as switching it on for one database: a test starts a copy from the database's own image
      const starts = dbs.filter((d) => restoreTestOn(d, { restoreTestEnabled: true, restoreTestCron: null }) && !restoreTestOn(d, d.team));
      if (starts.some((d) => !isStandardDbImage(d.engine as DbEngine, d.version, d.image))) await this.access.requirePermission(userId, input.teamId, "apps:config");
    }
    await this.prisma.team.update({
      where: { id: input.teamId },
      data: { restoreTestEnabled: input.enabled, restoreTestNotice: false, ...(input.cron !== undefined ? { restoreTestCron: input.cron } : {}) },
    });
    await this.audit.log({ actor: userId, action: "team.restore-tests", target: input.teamId, meta: { enabled: input.enabled } });
    // as for one database: the wait for the next test counts from now, not from a test of long ago
    const plan = (d: (typeof dbs)[number], t: RestoreTestTeam) => (restoreTestOn(d, t) ? JSON.stringify(restoreTestSchedule(d, t).schedule) : null);
    for (const d of dbs) if (plan(d, { restoreTestEnabled: input.enabled, restoreTestCron: input.cron !== undefined ? input.cron : d.team.restoreTestCron }) !== plan(d, d.team)) await this.alerts.onScheduleChanged("verify", d.id);
    // saved for the team already: a schedule the queue refuses now is tried again by the hourly sweep
    if (dbs.length) await this.scheduler.syncRestoreTests(dbs.map((d) => d.id)).catch((e) => this.logger.warn(`the restore test schedules of team ${input.teamId} are not all up to date: ${e instanceof Error ? e.message : e}`));
    return (await this.teams(userId)).find((t) => t.teamId === input.teamId)!;
  }

  /** The notice goes away for the whole team and does not come back. */
  async dismissNotice(userId: string, teamId: string): Promise<void> {
    await this.requireTeamWrite(userId, teamId);
    await this.prisma.team.update({ where: { id: teamId }, data: { restoreTestNotice: false } });
  }

  private async requireTeamWrite(userId: string, teamId: string): Promise<void> {
    await this.access.requirePermission(userId, teamId, "backups");
    await this.access.requirePermission(userId, teamId, "databases");
  }
}
