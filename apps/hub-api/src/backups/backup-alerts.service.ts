import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Injectable, Logger } from "@nestjs/common";
import { RestoreKind } from "@prisma/client";
import { parseExpression } from "cron-parser";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { NotificationsService } from "../notifications/notifications.service";
import { isSettled, missingTargets, parseMissingAlert, type AlertWait, type MissingAlert } from "./missing-alert";
import { RESTORE_TEST_SELECT, restoreTestOn, restoreTestSchedule } from "./restore-test-plan";
import { hasOwnSchedule, isCarvedOut, policyAlertId } from "../volume-backups/policy";
import { backupVolumesOf, composeOptInOf } from "../volume-backups/backup-volumes";

/** Which backup family an alert is about. Database backups, app-volume backups, the restore-verify drill and
 *  the physical base backup all share one state machine (the Redis keys namespace on the kind, so one kind's
 *  failure/throttle state can never collide with another's). */
export type BackupKind = "database" | "volume" | "verify" | "basebackup" | "walship" | "object";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Failure state/throttle TTL: long enough to span any realistic failing streak (refreshed on every alert). */
const FAIL_TTL_SEC = 30 * 86_400;
/** `backup_missing` is re-armed after this long even without a recovery (a monthly reminder, not a spam loop). */
const MISSING_TTL_SEC = 30 * 86_400;
/** Who works on one missing alert, for the short time of handing it over; a hub that stopped there gives it up by itself. */
const LEASE_SEC = 120;
/** How long a success waits for an alert that is being handed over at that moment. */
const LEASE_WAIT_MS = 10_000;
/** A schedule is "missing" when no SUCCESS backup exists within WINDOW_FACTOR × its interval. */
export const MISSING_WINDOW_FACTOR = 2;
/** Floor so a 1-hour schedule isn't flagged by a single slow run. */
const MIN_WINDOW_MS = 2 * HOUR_MS;
/** How many upcoming cron fires to sample when estimating a cron schedule's longest gap. */
const CRON_SAMPLES = 12;

const failKey = (kind: BackupKind, id: string) => `backupalert:fail:${kind}:${id}`;
const missingKey = (kind: BackupKind, id: string) => `backupalert:missing:${kind}:${id}`;
const missingLease = (kind: BackupKind, id: string) => `backupalert:missing-lease:${kind}:${id}`;
const watchKey = (kind: BackupKind, id: string) => `backupalert:watch:${kind}:${id}`;

/**
 * Longest expected gap between two runs of a cron expression, in ms (sampled over the next CRON_SAMPLES
 * fires so "weekdays only" yields the 3-day weekend gap, not 1 day). null for an unparsable expression.
 */
export function cronMaxGapMs(cron: string, from: Date = new Date()): number | null {
  try {
    const it = parseExpression(cron, { currentDate: from });
    let prev = from.getTime();
    let max = 0;
    for (let i = 0; i < CRON_SAMPLES; i++) {
      const next = it.next().toDate().getTime();
      max = Math.max(max, next - prev);
      prev = next;
    }
    return max > 0 ? max : null;
  } catch {
    return null;
  }
}

/** The watchdog window for a schedule: 2× its (max) interval, never below MIN_WINDOW_MS. */
export function missingWindowMs(opts: { intervalHours?: number | null; cron?: string | null }, now: Date = new Date()): number | null {
  let interval: number | null = null;
  if (opts.cron) interval = cronMaxGapMs(opts.cron, now);
  if (interval == null && opts.intervalHours && opts.intervalHours > 0) interval = opts.intervalHours * HOUR_MS;
  if (interval == null) return null;
  return Math.max(interval * MISSING_WINDOW_FACTOR, MIN_WINDOW_MS);
}

/**
 * Backup alert state machine shared by database and volume backups. Three jobs:
 *
 *  1. FAILURE THROTTLE — {@link shouldNotifyFailure}: notify on the FIRST failure, then at most once per
 *     24h while it keeps failing (the last-alert time is the state), never on every scheduled run.
 *  2. RECOVERY — {@link recover}: the first SUCCESS after a notified failure and/or a `backup_missing`
 *     alert clears the state and fires ONE `backup_recovered`.
 *  3. MISSING-BACKUP WATCHDOG — {@link checkDatabases}/{@link checkApps}: for every resource with backups
 *     ENABLED and no SUCCESS inside its window, fire `backup_missing` ONCE (state-deduped, re-armed only by
 *     a success), catching a schedule that silently stopped producing runs at all. Once = once per channel
 *     that took it: with no channel, or one that refused it, it stays owed ({@link tellMissing}).
 *
 * State lives in Redis (like the notification dedupe). Failure paths are FAIL-OPEN (a Redis hiccup sends the
 * alert rather than dropping it); the watchdog is FAIL-CLOSED (a hiccup skips this tick — it re-checks next
 * hour — rather than risking an alert on every tick).
 */
@Injectable()
export class BackupAlertsService {
  private readonly logger = new Logger(BackupAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
  ) {}

  /** True when `backup_failed` should be sent now: first failure, or ≥24h since the last alert. Records the alert. */
  async shouldNotifyFailure(kind: BackupKind, id: string, now: number = Date.now()): Promise<boolean> {
    const key = failKey(kind, id);
    try {
      const v = await this.redis.get(key);
      const last = v ? Number(v) : NaN;
      if (Number.isFinite(last) && now - last < DAY_MS) return false;
      await this.redis.set(key, String(now), FAIL_TTL_SEC);
      return true;
    } catch {
      return true; // fail-open: never drop a failure alert because Redis hiccuped
    }
  }

  /**
   * A run succeeded. If this resource was in a notified-failed and/or missing state, clear it and fire one
   * `backup_recovered` (ctx = the caller's resource ctx + `reason`). A healthy run (no prior state) is silent.
   */
  async recover(kind: BackupKind, id: string, teamId: string, ctx: Record<string, unknown>): Promise<boolean> {
    let failed = false;
    let missing: "all" | string[] = [];
    try {
      failed = (await this.redis.get(failKey(kind, id))) != null;
      if ((await this.redis.get(missingKey(kind, id))) != null) missing = await this.takeMissing(kind, id);
      if (failed) await this.redis.del(failKey(kind, id));
    } catch {
      return false; // can't read state → stay silent (a missed recovery beats a false one)
    }
    // The verify drill has its own recovery event; database + volume share backup_recovered.
    const event = kind === "verify" ? "verify_recovered" : "backup_recovered";
    const said = { ...ctx, kind, reason: missing.length ? "missing" : "failed" };
    if (failed || missing === "all") {
      await this.notifications.fireForEvent(teamId, event, said).catch(() => undefined);
      return true;
    }
    if (!missing.length) return false; // healthy, or nobody was told that it was missing
    await this.notifications.fireForEventFailed(teamId, event, said, { only: missing }).catch(() => undefined);
    return true;
  }

  /** Watchdog for database backups. Returns how many `backup_missing` alerts were fired. */
  async checkDatabases(now: Date = new Date()): Promise<number> {
    const dbs = await this.prisma.database.findMany({
      where: { backupEnabled: true, OR: [{ backupIntervalHours: { not: null } }, { backupCron: { not: null } }] },
      select: { id: true, name: true, teamId: true, engine: true, version: true, backupIntervalHours: true, backupCron: true },
    });
    let fired = 0;
    for (const d of dbs) {
      const window = missingWindowMs({ intervalHours: d.backupIntervalHours, cron: d.backupCron }, now);
      if (window == null) continue;
      const look = async (): Promise<Overdue | null> => {
        const lastOk = await this.prisma.backup.findFirst({
          where: { databaseId: d.id, status: "SUCCESS" },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true, completedAt: true },
        });
        const first = lastOk
          ? null
          : await this.prisma.backup.findFirst({ where: { databaseId: d.id }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
        return overdue(await this.referenceTime("database", d.id, lastOk, first, now), window, now, lastOk);
      };
      const due = await look();
      if (!due) continue;
      const told = await this.tellMissing("database", d.id, d.teamId, "backup_missing", {
        kind: "database",
        dbId: d.id,
        dbName: d.name,
        engine: d.engine,
        version: d.version,
        lastSuccessAt: due.lastAt,
        windowHours: String(Math.round(window / HOUR_MS)),
      }, look);
      if (told) fired++;
    }
    if (fired) this.logger.warn(`backup watchdog: ${fired} database(s) with no recent successful backup`);
    return fired;
  }

  /**
   * Watchdog for app volume backups. One alert per app for the volumes on the app-wide job, plus one alert per
   * volume that has its OWN schedule (a per-volume policy), keyed on the composite id `appId:volumeName`.
   * Volumes carved out of the app job (disabled, or on their own schedule) are excluded from the app-level
   * check. Returns the fired count.
   */
  async checkApps(now: Date = new Date()): Promise<number> {
    const apps = await this.prisma.application.findMany({
      where: { volumeBackupEnabled: true, OR: [{ volumeBackupIntervalHours: { not: null } }, { volumeBackupCron: { not: null } }] },
      select: { id: true, name: true, teamId: true, source: true, volumes: true, composeFile: true, composeAdopt: true, composeDumps: true, volumeBackupIntervalHours: true, volumeBackupCron: true },
    });
    let fired = 0;
    for (const a of apps) {
      const policies = await this.prisma.volumeBackupPolicy.findMany({ where: { appId: a.id } });
      // What the backups cover, as the backup run sees it: a plain app's declared volumes; a compose app's volumes the owner opted in
      // and its database dumps. An app with none has nothing to back up, so a missing backup is not an anomaly.
      const declared = backupVolumesOf(a, { composeOptIn: composeOptInOf(policies) }).map((v) => v.name);
      if (declared.length === 0) continue;
      const carved = new Set(policies.filter(isCarvedOut).map((p) => p.volumeName));
      const appVols = declared.filter((n) => !carved.has(n));
      if (appVols.length > 0) {
        const window = missingWindowMs({ intervalHours: a.volumeBackupIntervalHours, cron: a.volumeBackupCron }, now);
        const scope = carved.size > 0 ? { volumeName: { in: appVols } } : {};
        if (window != null && (await this.checkVolumeScope(a, a.id, scope, window, now, ""))) fired++;
      }
      for (const p of policies) {
        if (!p.enabled || !hasOwnSchedule(p) || !declared.includes(p.volumeName)) continue;
        const window = missingWindowMs({ intervalHours: p.intervalHours, cron: p.cron }, now);
        if (window != null && (await this.checkVolumeScope(a, policyAlertId(a.id, p.volumeName), { volumeName: p.volumeName }, window, now, p.volumeName))) fired++;
      }
    }
    if (fired) this.logger.warn(`backup watchdog: ${fired} app volume schedule(s) with no recent successful volume backup`);
    return fired;
  }

  /** One volume-backup missing check (app-wide scope or one policy volume); true when an alert fired. */
  private async checkVolumeScope(
    a: { id: string; name: string; teamId: string },
    alertId: string,
    scope: { volumeName?: string | { in: string[] } },
    window: number,
    now: Date,
    volumeName: string,
  ): Promise<boolean> {
    const look = async (): Promise<Overdue | null> => {
      const lastOk = await this.prisma.volumeBackup.findFirst({
        where: { appId: a.id, ...scope, status: "SUCCESS" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, completedAt: true },
      });
      const first = lastOk
        ? null
        : await this.prisma.volumeBackup.findFirst({ where: { appId: a.id, ...scope }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
      return overdue(await this.referenceTime("volume", alertId, lastOk, first, now), window, now, lastOk);
    };
    const due = await look();
    if (!due) return false;
    return this.tellMissing("volume", alertId, a.teamId, "backup_missing", {
      kind: "volume",
      appId: a.id,
      appName: a.name,
      ...(volumeName ? { volumeName } : {}),
      lastSuccessAt: due.lastAt,
      windowHours: String(Math.round(window / HOUR_MS)),
    }, look);
  }

  /**
   * Watchdog for object-storage backups: every enabled policy whose last SUCCESS BACKUP run is older than its window (2x the longest
   * gap of its cron) fires `backup_missing` ONCE (re-armed by a success), catching a schedule that silently stopped. Returns the
   * fired count.
   */
  async checkObjectBackups(now: Date = new Date()): Promise<number> {
    const policies = await this.prisma.objectBackupPolicy.findMany({ where: { enabled: true }, select: { id: true, name: true, teamId: true, cron: true } });
    let fired = 0;
    for (const p of policies) {
      const window = missingWindowMs({ cron: p.cron }, now);
      if (window == null) continue;
      const look = async (): Promise<Overdue | null> => {
        const run = await this.prisma.objectBackupRun.findFirst({
          where: { policyId: p.id, kind: "BACKUP", status: "SUCCESS" },
          orderBy: { startedAt: "desc" },
          select: { startedAt: true, finishedAt: true },
        });
        const first = run ? null : await this.prisma.objectBackupRun.findFirst({ where: { policyId: p.id, kind: "BACKUP" }, orderBy: { startedAt: "asc" }, select: { startedAt: true } });
        const lastOk = run ? { createdAt: run.startedAt, completedAt: run.finishedAt } : null;
        return overdue(await this.referenceTime("object", p.id, lastOk, first ? { createdAt: first.startedAt } : null, now), window, now, lastOk);
      };
      const due = await look();
      if (!due) continue;
      const told = await this.tellMissing("object", p.id, p.teamId, "backup_missing", {
        kind: "object",
        dbName: `Object storage: ${p.name}`,
        engine: "Object storage",
        version: "",
        lastSuccessAt: due.lastAt,
        windowHours: String(Math.round(window / HOUR_MS)),
      }, look);
      if (told) fired++;
    }
    if (fired) this.logger.warn(`backup watchdog: ${fired} object backup polic(ies) with no recent successful run`);
    return fired;
  }

  /**
   * Watchdog for the scheduled restore-verify drill: for every verify-enabled database whose last VERIFY
   * attempt (any status) is older than its window, fire `verify_missing` ONCE — catching a drill that silently
   * stopped running. Deliberately anchored on the latest ATTEMPT, not the last SUCCESS: a drill that RAN and
   * found the backup bad already fired backup_restore_failed, so anchoring on success would double-alert.
   * Returns how many alerts were fired.
   */
  async checkVerifyLiveness(now: Date = new Date()): Promise<number> {
    const dbs = await this.prisma.database.findMany({
      where: { OR: [{ verifyEnabled: true }, { restoreTestMode: "on" }, { restoreTestMode: null, team: { restoreTestEnabled: true } }] },
      select: { ...RESTORE_TEST_SELECT, name: true, teamId: true, version: true, lastVerifiedAt: true },
    });
    let fired = 0;
    for (const d of dbs) {
      if (!restoreTestOn(d, d.team)) continue;
      const window = missingWindowMs(restoreTestSchedule(d, d.team).schedule, now);
      if (window == null) continue;
      const look = async (): Promise<Overdue | null> => {
        const lastAttempt = await this.prisma.restore.findFirst({
          where: { databaseId: d.id, kind: RestoreKind.VERIFY },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true, completedAt: true },
        });
        // Never tested, but it came due and was skipped (no room, server away): waiting is counted from the first skip. Neither: there was no
        // backup to test yet, and that is not an overdue test.
        const firstSkip = lastAttempt ? null : await this.prisma.restoreSkip.findFirst({ where: { databaseId: d.id }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
        // referenceTime: latest attempt → its time; none ever → first-seen watch marker (skip the first tick so
        // enabling verify on an old db does not alert instantly).
        const ref = await this.referenceTime("verify", d.id, lastAttempt, firstSkip, now);
        return lastAttempt || firstSkip ? overdue(ref, window, now, lastAttempt) : null;
      };
      if (!(await look())) continue;
      const told = await this.tellMissing("verify", d.id, d.teamId, "verify_missing", {
        kind: "verify",
        dbId: d.id,
        dbName: d.name,
        engine: d.engine,
        version: d.version,
        lastVerifiedAt: d.lastVerifiedAt ? d.lastVerifiedAt.toISOString() : "",
        windowHours: String(Math.round(window / HOUR_MS)),
      }, look);
      if (told) fired++;
    }
    if (fired) this.logger.warn(`verify watchdog: ${fired} database(s) with no recent restore-verify drill`);
    return fired;
  }

  /**
   * The moment the window is measured from: the latest SUCCESS; else the oldest run of any status (a schedule
   * that only ever failed has been "without a good backup" since its first attempt); else — nothing has ever
   * run — the first time the watchdog SAW this resource (so enabling backups on an old resource does not alert
   * instantly). null = just stamped the first-seen marker (or Redis unavailable) → skip this tick.
   */
  private async referenceTime(
    kind: BackupKind,
    id: string,
    lastOk: { createdAt: Date; completedAt: Date | null } | null,
    firstRow: { createdAt: Date } | null,
    now: Date,
  ): Promise<Date | null> {
    let ref: Date | null = null;
    if (lastOk) ref = lastOk.completedAt ?? lastOk.createdAt;
    else if (firstRow) ref = firstRow.createdAt;
    try {
      const v = await this.redis.get(watchKey(kind, id));
      const watchFrom = v ? Number(v) : NaN;
      if (Number.isFinite(watchFrom)) {
        // The window never starts before the last (re)enable / schedule change ({@link onScheduleChanged}),
        // so re-enabling after a long pause (or shortening the interval) does not fire a stale backup_missing.
        if (ref == null || watchFrom > ref.getTime()) ref = new Date(watchFrom);
      } else if (ref == null) {
        // Nothing has ever run and no marker yet → stamp now and skip this tick (don't alert instantly).
        await this.redis.set(watchKey(kind, id), String(now.getTime()));
      }
    } catch {
      if (ref == null) return null; // fail-closed only when we have no other reference
    }
    return ref;
  }

  /** Re-arm when a backup schedule is created/enabled/changed: stamp the watch window from NOW and clear any
   *  stale failed/missing state, so a re-enable or interval change never fires a stale backup_missing and never
   *  leaves an un-cleared alert owed. Best-effort (a Redis error just leaves the prior state). */
  async onScheduleChanged(kind: BackupKind, id: string, now: Date = new Date()): Promise<void> {
    try {
      await this.redis.set(watchKey(kind, id), String(now.getTime()));
      await this.redis.del(failKey(kind, id), missingKey(kind, id));
    } catch {
      /* best-effort */
    }
  }

  /** Since when the watchdog has been waiting for this resource; null when it has not looked yet or cannot tell. */
  async watchedSince(kind: BackupKind, id: string): Promise<Date | null> {
    const v = Number(await this.redis.get(watchKey(kind, id)).catch(() => null));
    return Number.isFinite(v) && v > 0 ? new Date(v) : null;
  }

  /** Why the alert about this missing backup (or restore test) has not reached every channel yet; null when nothing waits, or it cannot be told. */
  async missingAlertWait(kind: BackupKind, id: string): Promise<AlertWait | null> {
    const a = parseMissingAlert(await this.redis.get(missingKey(kind, id)).catch(() => null));
    return a && a !== "all" ? (a.wait ?? null) : null;
  }

  /**
   * Hand the alert to the channels that take it and do not have it yet, and keep which ones took it. True when at least one did now.
   * One worker at a time (the lease). `stillMissing` is asked after it is written down that the alert goes out: a backup that succeeded
   * before that stops it here, and one that succeeds later finds the record and tells the same channels ({@link recover}).
   */
  private async tellMissing(kind: BackupKind, id: string, teamId: string, event: string, ctx: Record<string, unknown>, stillMissing: () => Promise<unknown>): Promise<boolean> {
    const key = missingKey(kind, id);
    const token = randomUUID();
    if (!(await this.redis.acquireLease(missingLease(kind, id), token, LEASE_SEC).catch(() => false))) return false;
    try {
      const raw = await this.redis.get(key);
      const before = parseMissingAlert(raw);
      if (before === "all" || (before && isSettled(before))) return false;
      const to = missingTargets(before, await this.notifications.subscribed(teamId, event, ctx));
      const sent = before?.sent ?? [];
      const going: MissingAlert = to.length ? { sent, owed: to, trying: true } : { sent, owed: [], ...(sent.length ? {} : { wait: "no_channel" as const }) };
      const kept = JSON.stringify(going);
      if (!(await this.redis.compareAndSet(key, raw, kept, MISSING_TTL_SEC))) return false; // the schedule was changed meanwhile
      if (!(await stillMissing())) {
        if (raw === null) await this.redis.compareAndDelete(key, kept);
        else await this.redis.compareAndSet(key, kept, raw, MISSING_TTL_SEC);
        return false;
      }
      if (!to.length) return false;
      const refused = await this.notifications.fireForEventFailed(teamId, event, ctx, { only: to }).catch(() => to);
      const took = to.filter((c) => !refused.includes(c));
      const after: MissingAlert = { sent: [...sent, ...took], owed: refused, ...(refused.length ? { wait: "refused" as const } : {}) };
      await this.redis.compareAndSet(key, kept, JSON.stringify(after), MISSING_TTL_SEC);
      return took.length > 0;
    } catch {
      return false; // fail-closed: the next look tries again
    } finally {
      await this.redis.releaseLease(missingLease(kind, id), token).catch(() => undefined);
    }
  }

  /** End the missing state: which channels have the alert. Waits for one that is being handed over; when that takes too long the next success ends it. */
  private async takeMissing(kind: BackupKind, id: string): Promise<"all" | string[]> {
    const token = randomUUID();
    const until = Date.now() + LEASE_WAIT_MS;
    while (!(await this.redis.acquireLease(missingLease(kind, id), token, LEASE_SEC))) {
      if (Date.now() >= until) return [];
      await sleep(100);
    }
    try {
      const a = parseMissingAlert(await this.redis.get(missingKey(kind, id)));
      if (!a) return [];
      await this.redis.del(missingKey(kind, id));
      return a === "all" ? a : a.trying ? [...a.sent, ...a.owed] : a.sent;
    } finally {
      await this.redis.releaseLease(missingLease(kind, id), token).catch(() => undefined);
    }
  }
}

type Overdue = { lastAt: string };
function overdue(ref: Date | null, window: number, now: Date, last: { createdAt: Date; completedAt: Date | null } | null): Overdue | null {
  if (ref == null || now.getTime() - ref.getTime() <= window) return null;
  return { lastAt: last ? (last.completedAt ?? last.createdAt).toISOString() : "" };
}
