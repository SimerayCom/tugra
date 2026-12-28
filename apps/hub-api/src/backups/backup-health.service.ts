import { ForbiddenException, HttpException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { loadProjectCtxMany } from "../common/resource-project";
import { canAccessResource, TeamAccessService } from "../common/team-access.service";
import { supportsBackup, type DbEngine } from "../databases/database-script";
import { PrismaService } from "../prisma/prisma.service";
import { backupVolumesOf, composeOptInOf } from "../volume-backups/backup-volumes";
import { dataServerOf } from "../volume-backups/data-server";
import { hasOwnSchedule, policyAlertId } from "../volume-backups/policy";
import { BackupAlertsService, missingWindowMs, type BackupKind } from "./backup-alerts.service";
import { BACKUP_PLACES, backupPlace, HEALTH_PROBLEMS, HEALTH_STATES, HEALTH_UNKNOWNS, judgeHealth, type HealthSchedule, type HealthVerdict } from "./backup-health";
import { BackupsService } from "./backups.service";
import type { BackupFixInput } from "./dto";
import { ALERT_WAITS, type AlertWait } from "./missing-alert";
import { nextRestoreTest, RESTORE_TEST_SELECT, restoreTestOn, restoreTestSchedule } from "./restore-test-plan";
import { RestoreTestResultSchema } from "./restore-test-runs";

const Stored = {
  /** Where the newest good backup is; null without one. */
  place: z.enum(BACKUP_PLACES).nullable(),
  /** The destination's name, when it belongs to the same team. */
  destination: z.string().nullable(),
  encrypted: z.boolean().nullable(),
  lastBackupAt: z.string().nullable(),
  lastBackupBytes: z.string().nullable(),
  nextBackupAt: z.string().nullable(),
  state: z.enum(HEALTH_STATES),
  /** Everything that is wrong, worst first. */
  problems: z.array(z.enum(HEALTH_PROBLEMS)),
  unknown: z.enum(HEALTH_UNKNOWNS).nullable(),
  /** The alert about the overdue backup or restore test has not reached every channel: `no_channel` none takes it, `refused` one could not. */
  alertWait: z.enum(ALERT_WAITS).nullable(),
  canWrite: z.boolean(),
};
export const DatabaseHealthSchema = z.object({
  databaseId: z.string(),
  name: z.string(),
  engine: z.string(),
  teamId: z.string(),
  serverName: z.string().nullable(),
  /** Its server is connected: without it no backup and no restore test can start. */
  serverOnline: z.boolean(),
  stopped: z.boolean(),
  ...Stored,
  /** Whether restore tests run on a schedule for it. */
  testsOn: z.boolean(),
  /** There is a backup a restore test can take; a physical base backup is not one. */
  testable: z.boolean(),
  lastTest: z.object({ id: z.string(), result: RestoreTestResultSchema, at: z.string() }).nullable(),
  /** The test the backups failed, until a later one passes: newer ones that were skipped or cut off do not answer it. */
  failedTest: z.object({ id: z.string(), at: z.string() }).nullable(),
  lastPassedAt: z.string().nullable(),
});
export type DatabaseHealth = z.infer<typeof DatabaseHealthSchema>;
export const VolumeHealthSchema = z.object({ appId: z.string(), appName: z.string(), volume: z.string(), teamId: z.string(), serverName: z.string().nullable(), serverOnline: z.boolean(), ...Stored });
export type VolumeHealth = z.infer<typeof VolumeHealthSchema>;
export const BackupHealthSchema = z.object({ databases: z.array(DatabaseHealthSchema), volumes: z.array(VolumeHealthSchema) });
export type BackupHealth = z.infer<typeof BackupHealthSchema>;

export const BackupFixResultSchema = z.object({
  databaseId: z.string(),
  ok: z.boolean(),
  /** `denied`: not the caller's to change, or not there (the same answer for both). `refused`: `message` says why. */
  error: z.enum(["denied", "refused", "failed"]).nullable(),
  message: z.string().nullable(),
});
export type BackupFixResult = z.infer<typeof BackupFixResultSchema>;

type Run = { createdAt: Date; completedAt: Date | null; status: string; destinationId: string | null; sizeBytes: bigint | null; hostServerId?: string | null };
type Dest = Prisma.BackupDestinationGetPayload<{ select: typeof DEST_SELECT }>;
const DEST_SELECT = { id: true, name: true, teamId: true, type: true, s3Endpoint: true, sftpHost: true, encryptionEnabled: true } as const;
const SERVER_SELECT = { id: true, name: true, hostname: true, publicIp: true, publicIpv6: true, reportedIps: true, status: true } as const;
const RUN_SELECT = { createdAt: true, completedAt: true, status: true, destinationId: true, sizeBytes: true } as const;
const at = (r: Run) => r.completedAt ?? r.createdAt;
const later = (a: Run | undefined, b: Run | undefined) => (a && b ? (at(a) >= at(b) ? a : b) : (a ?? b));

/** Every database and volume the caller may see, with what is wrong with its backups. */
@Injectable()
export class BackupHealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly alerts: BackupAlertsService,
    private readonly backups: BackupsService,
  ) {}

  async health(userId: string, now: Date = new Date()): Promise<BackupHealth> {
    const access = await this.access.accessByTeam(userId);
    const perms = await this.access.permissionsByTeam(userId);
    const teamIds = [...access.keys()];
    if (!teamIds.length) return { databases: [], volumes: [] };
    const [allDbs, allApps] = await Promise.all([
      this.prisma.database.findMany({
        where: { teamId: { in: teamIds }, temporary: false },
        orderBy: { name: "asc" },
        select: { ...RESTORE_TEST_SELECT, name: true, teamId: true, serverId: true, environmentId: true, backupEnabled: true, backupCron: true, backupIntervalHours: true, pitrEnabled: true, baseBackupEnabled: true, baseBackupCron: true, baseBackupIntervalHours: true },
      }),
      this.prisma.application.findMany({
        where: { teamId: { in: teamIds }, isPreview: false },
        orderBy: { name: "asc" },
        select: { id: true, name: true, teamId: true, serverId: true, environmentId: true, status: true, source: true, clusterId: true, constraintServerId: true, volumes: true, composeFile: true, composeAdopt: true, composeDumps: true, volumeBackupEnabled: true, volumeBackupIntervalHours: true, volumeBackupCron: true, volumeBackupPolicies: true },
      }),
    ]);
    const ctx = await loadProjectCtxMany(this.prisma, [...allDbs, ...allApps].map((x) => x.environmentId));
    const seen = (x: { id: string; teamId: string; environmentId: string }) => canAccessResource(access.get(x.teamId), x.id, ctx.get(x.environmentId)?.projectId ?? null);
    const dbs = allDbs.filter(seen);
    // the volumes of a clustered app are on the server it is kept on, which its backups are judged from
    const apps = allApps.filter(seen).map((a) => ({ ...a, homeId: dataServerOf(a) ?? a.serverId }));
    const dbIds = dbs.map((d) => d.id);
    const appIds = apps.map((a) => a.id);

    const [servers, logical, physical, volumeRuns, tests] = await Promise.all([
      this.prisma.server.findMany({ where: { id: { in: [...new Set([...dbs.map((d) => d.serverId), ...apps.map((a) => a.homeId)])] } }, select: SERVER_SELECT }),
      this.runsOf(dbIds, "backup"),
      this.runsOf(dbs.filter((d) => d.pitrEnabled && d.baseBackupEnabled).map((d) => d.id), "baseBackup"),
      this.volumeRunsOf(appIds),
      this.testsOf(dbIds),
    ]);
    const destIds = new Set([...logical.ok.values(), ...physical.ok.values(), ...volumeRuns.ok.values()].map((r) => r.destinationId).filter((x): x is string => !!x));
    const dests = new Map((await this.prisma.backupDestination.findMany({ where: { id: { in: [...destIds] } }, select: DEST_SELECT })).map((d) => [d.id, d]));
    const serverById = new Map(servers.map((s) => [s.id, s]));
    const placeOf = (serverId: string, r: Run, homeId = serverId) => backupPlace(r.destinationId, r.destinationId ? dests.get(r.destinationId) : null, serverById.get(homeId), (r.hostServerId ?? serverId) !== homeId);
    const stored = (x: { serverId: string; teamId: string; homeId?: string }, ok: Run | undefined, schedules: HealthSchedule[], verdict: HealthVerdict, canWrite: boolean, alertWait: AlertWait | null = null) => {
      const dest: Dest | undefined = ok?.destinationId ? dests.get(ok.destinationId) : undefined;
      const next = schedules.map((s) => (s.cron || s.intervalHours ? nextRestoreTest(s.cron ? { cron: s.cron } : { intervalHours: s.intervalHours! }, now) : null)).filter((d): d is Date => !!d);
      return {
        place: ok ? placeOf(x.serverId, ok, x.homeId) : null,
        destination: dest && dest.teamId === x.teamId ? dest.name : null,
        encrypted: ok ? (dest?.encryptionEnabled ?? (ok.destinationId ? null : false)) : null,
        lastBackupAt: ok ? at(ok).toISOString() : null,
        lastBackupBytes: ok?.sizeBytes?.toString() ?? null,
        nextBackupAt: next.length ? new Date(Math.min(...next.map(Number))).toISOString() : null,
        state: verdict.state,
        problems: verdict.problems,
        unknown: verdict.unknown,
        alertWait,
        canWrite,
      };
    };
    const waitOf = async (v: HealthVerdict, ...of: ["overdue" | "test_missing", BackupKind, string][]) => {
      for (const [problem, kind, id] of of) {
        const wait = v.problems.includes(problem) ? await this.alerts.missingAlertWait(kind, id) : null;
        if (wait) return wait;
      }
      return null;
    };
    const none: HealthVerdict = { state: "healthy", problems: [], unknown: null };

    const databases = await Promise.all(
      dbs.map(async (d): Promise<DatabaseHealth> => {
        const schedules: HealthSchedule[] = [];
        if (d.backupEnabled) schedules.push({ cron: d.backupCron, intervalHours: d.backupIntervalHours });
        if (d.pitrEnabled && d.baseBackupEnabled) schedules.push({ cron: d.baseBackupCron, intervalHours: d.baseBackupIntervalHours });
        const ok = later(logical.ok.get(d.id), physical.ok.get(d.id));
        const last = later(logical.last.get(d.id), physical.last.get(d.id));
        const first = [logical.first.get(d.id), physical.first.get(d.id)].filter((x): x is Date => !!x).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
        const test = tests.get(d.id);
        const testsOn = restoreTestOn(d, d.team);
        const verdict = judgeHealth(
          {
            schedules,
            lastOk: ok ? { at: at(ok), place: placeOf(d.serverId, ok) } : null,
            lastRun: last ? { at: at(last), failed: last.status === "FAILED" } : null,
            firstRunAt: first,
            waitingSince: schedules.length && !first ? await this.alerts.watchedSince("database", d.id) : null,
            test: { windowMs: testsOn ? missingWindowMs(restoreTestSchedule(d, d.team).schedule, now) : null, lastPassAt: test?.pass ?? null, lastVerdict: test?.verdict ?? null },
          },
          now,
        );
        const state = !supportsBackup(d.engine as DbEngine) ? "not_supported" : d.status === "NEW" ? "not_started" : null;
        const p = perms.get(d.teamId);
        return {
          databaseId: d.id,
          name: d.name,
          engine: d.engine,
          teamId: d.teamId,
          serverName: serverById.get(d.serverId)?.name ?? null,
          serverOnline: serverById.get(d.serverId)?.status === "ONLINE",
          stopped: d.status === "STOPPED",
          ...stored(d, ok, schedules, state ? none : verdict, !!p?.has("backups") && !!p.has("databases"), state ? null : await waitOf(verdict, ["overdue", "database", d.id], ["test_missing", "verify", d.id])),
          ...(state ? { state } : {}),
          testsOn,
          testable: logical.ok.has(d.id),
          lastTest: test?.last ?? null,
          failedTest: test?.failed ?? null,
          lastPassedAt: test?.pass?.toISOString() ?? null,
        };
      }),
    );

    const volumes: VolumeHealth[] = [];
    for (const a of apps) {
      const base = { appId: a.id, appName: a.name, teamId: a.teamId, serverName: serverById.get(a.homeId)?.name ?? null, serverOnline: serverById.get(a.homeId)?.status === "ONLINE" };
      const canWrite = !!perms.get(a.teamId)?.has("backups");
      let names: string[];
      let covered: Set<string>;
      try {
        // what a backup could cover, and what the owner's choice covers now (a compose app backs up no volume until chosen)
        names = backupVolumesOf(a, { composeOptIn: "all" }).map((v) => v.name);
        covered = new Set(backupVolumesOf(a, { composeOptIn: composeOptInOf(a.volumeBackupPolicies) }).map((v) => v.name));
      } catch {
        volumes.push({ ...base, volume: "", ...stored(a, undefined, [], { state: "unknown", problems: [], unknown: "volumes_unreadable" }, canWrite) });
        continue;
      }
      const policy = new Map(a.volumeBackupPolicies.map((p) => [p.volumeName, p]));
      for (const volume of names) {
        const p = policy.get(volume);
        const own = p?.enabled && hasOwnSchedule(p);
        const s = own ? { cron: p.cron, intervalHours: p.intervalHours } : { cron: a.volumeBackupCron, intervalHours: a.volumeBackupIntervalHours };
        const schedules = a.volumeBackupEnabled && covered.has(volume) && p?.enabled !== false && (s.cron || s.intervalHours) ? [s] : [];
        const key = policyAlertId(a.id, volume);
        const ok = volumeRuns.ok.get(key);
        const last = volumeRuns.last.get(key);
        const first = volumeRuns.first.get(key) ?? null;
        const verdict = judgeHealth(
          {
            schedules,
            lastOk: ok ? { at: at(ok), place: placeOf(a.serverId, ok, a.homeId) } : null,
            lastRun: last ? { at: at(last), failed: last.status === "FAILED" } : null,
            firstRunAt: first,
            waitingSince: schedules.length && !first ? await this.alerts.watchedSince("volume", own ? key : a.id) : null,
            test: null,
          },
          now,
        );
        const state = p?.enabled === false ? "excluded" : a.status === "NEW" ? "not_started" : null;
        volumes.push({ ...base, volume, ...stored(a, ok, schedules, state ? none : verdict, canWrite, state ? null : await waitOf(verdict, ["overdue", "volume", own ? key : a.id])), ...(state ? { state } : {}) });
      }
    }
    return { databases, volumes };
  }

  /** One schedule and/or destination for many databases; each one is judged and answered on its own. What is not given stays as it is. */
  async fix(userId: string, input: BackupFixInput): Promise<BackupFixResult[]> {
    const out: BackupFixResult[] = [];
    for (const databaseId of new Set(input.databaseIds)) {
      try {
        const cur = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { backupEnabled: true, backupCron: true, backupIntervalHours: true } });
        if (!cur) throw new NotFoundException();
        const s = input.schedule ?? { cron: cur.backupCron, intervalHours: cur.backupIntervalHours ?? undefined };
        await this.backups.setSchedule(userId, databaseId, {
          enabled: input.schedule ? true : cur.backupEnabled,
          cron: s.cron ?? null,
          intervalHours: s.intervalHours,
          ...(input.destinationId !== undefined ? { destinationId: input.destinationId } : {}),
        });
        out.push({ databaseId, ok: true, error: null, message: null });
      } catch (e) {
        // a database of another team and one that does not exist answer alike
        if (e instanceof NotFoundException || e instanceof ForbiddenException) out.push({ databaseId, ok: false, error: "denied", message: null });
        else if (e instanceof HttpException && e.getStatus() < 500) out.push({ databaseId, ok: false, error: "refused", message: e.message });
        else out.push({ databaseId, ok: false, error: "failed", message: null });
      }
    }
    return out;
  }

  /** The newest good run, the newest finished run and the first run of each database. */
  private async runsOf(ids: string[], table: "backup" | "baseBackup") {
    const ok = new Map<string, Run>();
    const last = new Map<string, Run>();
    const first = new Map<string, Date>();
    if (!ids.length) return { ok, last, first };
    const m = this.prisma[table] as typeof this.prisma.backup;
    const [byStatus, all] = await Promise.all([
      m.groupBy({ by: ["databaseId", "status"], where: { databaseId: { in: ids }, status: { in: ["SUCCESS", "FAILED"] } }, _max: { createdAt: true } }),
      m.groupBy({ by: ["databaseId"], where: { databaseId: { in: ids } }, _min: { createdAt: true } }),
    ]);
    for (const g of all) if (g._min.createdAt) first.set(g.databaseId, g._min.createdAt);
    const pick = byStatus.filter((g) => g._max.createdAt).map((g) => ({ databaseId: g.databaseId, status: g.status, createdAt: g._max.createdAt! }));
    const rows = pick.length ? await m.findMany({ where: { OR: pick }, select: { ...RUN_SELECT, databaseId: true } }) : [];
    for (const r of rows) {
      if (r.status === "SUCCESS") ok.set(r.databaseId, later(ok.get(r.databaseId), r)!);
      last.set(r.databaseId, later(last.get(r.databaseId), r)!);
    }
    return { ok, last, first };
  }

  /** The same per volume, keyed `appId:volumeName`. */
  private async volumeRunsOf(appIds: string[]) {
    const ok = new Map<string, Run>();
    const last = new Map<string, Run>();
    const first = new Map<string, Date>();
    if (!appIds.length) return { ok, last, first };
    const [byStatus, all] = await Promise.all([
      this.prisma.volumeBackup.groupBy({ by: ["appId", "volumeName", "status"], where: { appId: { in: appIds }, status: { in: ["SUCCESS", "FAILED"] } }, _max: { createdAt: true } }),
      this.prisma.volumeBackup.groupBy({ by: ["appId", "volumeName"], where: { appId: { in: appIds } }, _min: { createdAt: true } }),
    ]);
    for (const g of all) if (g._min.createdAt) first.set(policyAlertId(g.appId, g.volumeName), g._min.createdAt);
    const pick = byStatus.filter((g) => g._max.createdAt).map((g) => ({ appId: g.appId, volumeName: g.volumeName, status: g.status, createdAt: g._max.createdAt! }));
    const rows = pick.length ? await this.prisma.volumeBackup.findMany({ where: { OR: pick }, select: { ...RUN_SELECT, appId: true, volumeName: true, hostServerId: true } }) : [];
    for (const r of rows) {
      const key = policyAlertId(r.appId, r.volumeName);
      if (r.status === "SUCCESS") ok.set(key, later(ok.get(key), r)!);
      last.set(key, later(last.get(key), r)!);
    }
    return { ok, last, first };
  }

  /** Per database: the last passed test, the last verdict on a backup (a test that never came back gives none), and the newest entry of any kind. */
  private async testsOf(ids: string[]) {
    const out = new Map<string, { pass: Date | null; verdict: "passed" | "failed" | null; last: DatabaseHealth["lastTest"]; failed: DatabaseHealth["failedTest"] }>();
    if (!ids.length) return out;
    const where = { databaseId: { in: ids }, kind: "VERIFY" as const };
    const [pass, fail, cut, skips] = await Promise.all([
      this.prisma.restore.groupBy({ by: ["databaseId"], where: { ...where, status: "SUCCESS" }, _max: { createdAt: true } }),
      this.prisma.restore.groupBy({ by: ["databaseId"], where: { ...where, status: "FAILED", exitCode: { not: null } }, _max: { createdAt: true } }),
      this.prisma.restore.groupBy({ by: ["databaseId"], where: { ...where, status: "FAILED", exitCode: null }, _max: { createdAt: true } }),
      this.prisma.restoreSkip.groupBy({ by: ["databaseId"], where: { databaseId: { in: ids } }, _max: { createdAt: true } }),
    ]);
    const of = (g: Array<{ databaseId: string; _max: { createdAt: Date | null } }>) => new Map(g.map((x) => [x.databaseId, x._max.createdAt]));
    const [p, f, c, s] = [of(pass), of(fail), of(cut), of(skips)];
    const newest = ids.map((id) => {
      const all = ([["passed", p.get(id)], ["failed", f.get(id)], ["interrupted", c.get(id)], ["skipped", s.get(id)]] as const).filter((x): x is [(typeof x)[0], Date] => !!x[1]);
      return { id, top: all.sort((a, b) => b[1].getTime() - a[1].getTime())[0] };
    });
    const restores = newest.filter((n) => n.top && n.top[0] !== "skipped").map((n) => ({ databaseId: n.id, createdAt: n.top![1] }));
    const skipped = newest.filter((n) => n.top?.[0] === "skipped").map((n) => ({ databaseId: n.id, createdAt: n.top![1] }));
    const broken = ids.flatMap((id) => {
      const [passAt, failAt] = [p.get(id), f.get(id)];
      return failAt && (!passAt || failAt > passAt) ? [{ databaseId: id, createdAt: failAt }] : [];
    });
    const [rows, skipRows, failRows] = await Promise.all([
      restores.length ? this.prisma.restore.findMany({ where: { kind: "VERIFY", OR: restores }, select: { id: true, databaseId: true } }) : [],
      skipped.length ? this.prisma.restoreSkip.findMany({ where: { OR: skipped }, select: { id: true, databaseId: true } }) : [],
      broken.length ? this.prisma.restore.findMany({ where: { kind: "VERIFY", status: "FAILED", OR: broken }, select: { id: true, databaseId: true, createdAt: true } }) : [],
    ]);
    const idOf = new Map([...rows, ...skipRows].map((r) => [r.databaseId, r.id]));
    const failedOf = new Map(failRows.map((r) => [r.databaseId, { id: r.id, at: r.createdAt.toISOString() }]));
    const brokenIds = new Set(broken.map((b) => b.databaseId));
    for (const { id, top } of newest) {
      const passAt = p.get(id) ?? null;
      out.set(id, {
        pass: passAt,
        verdict: brokenIds.has(id) ? "failed" : passAt ? "passed" : null,
        last: top && idOf.has(id) ? { id: idOf.get(id)!, result: top[0], at: top[1].toISOString() } : null,
        failed: failedOf.get(id) ?? null,
      });
    }
    return out;
  }
}
