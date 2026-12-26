import { Injectable, Logger, OnApplicationBootstrap, Optional } from "@nestjs/common";
import type { Queue } from "bullmq";
import { QueueHubService } from "../scheduler/queue-hub.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { putOffUntilAgent } from "../scheduler/agent-return";
import { reapIfGone } from "../common/orphan-reap";
import { DatabasesService } from "../databases/databases.service";
import { PrismaService } from "../prisma/prisma.service";
import { BackupRunnerService } from "./backup-runner.service";
import { DrillService } from "./drill.service";
import { LeftBackupsService } from "./left-backups.service";
import { BaseBackupRunnerService } from "./base-backup-runner.service";
import { BackupAlertsService } from "./backup-alerts.service";
import { RESTORE_TEST_SELECT, restoreTestOn, restoreTestSchedule, type RestoreTestSchedule } from "./restore-test-plan";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { MAINTENANCE_MAX_WAITS, MAINTENANCE_WAIT_MIN, maintenanceHold, retryDelayMin, retryState, type MaintenanceHold, type RetryState } from "./backup-retry";

const QUEUE = "backups";
/** Scheduled physical base backups get their OWN queue + Worker: a base is a full-cluster copy (up to an hour)
 *  followed by the WAL-aware retention pass, and the shared "backups" Worker runs with concurrency 1 — one base
 *  on it would stall every logical backup, verify drill and the watchdog for every database on the hub. */
const BASE_QUEUE = "base-backups";
/** Scheduled restore tests get their own queue too: one restores a whole database, for hours on a big one, and must not hold the backups back. A few
 *  run at once, never two on one server (DrillService). Older hubs ran them on the "backups" queue; boot moves the schedules over. */
const DRILL_QUEUE = "restore-tests";
const DRILL_CONCURRENCY = 3;
/** A test that comes due while its server is away or at work looks again this often, and is recorded as skipped when the wait is over. The wait ends
 *  before the shortest schedule (VERIFY_MIN_HOURS) comes round again. */
const DRILL_WAIT_MIN = 5;
export const DRILL_WAIT_MAX_MS = 11 * 3_600_000;
/** Tick (shared scheduler queue) that runs the missing-backup watchdog (not a per-database backup). Older hubs ran it as
 *  a repeatable on the "backups" queue; handleJob still answers one that fires late, and boot removes the old key. */
const WATCHDOG_JOB = "watchdog";
const WATCHDOG_TICK = "backup-watchdog";
const WATCHDOG_EVERY_MS = 3_600_000; // hourly

const LEFTOVERS_AFTER_MS = 2 * 60_000;
/** How often a scheduled backup looks whether the one an earlier hub started has ended. */
const EARLIER_WAIT_MS = 5 * 60_000;

type RepeatJob = { name: string; data: { databaseId?: string; attempt?: number; waits?: number; dueAt?: number; after?: string } };

/** Mirrors MonitorSchedulerService: BullMQ repeatable jobs, disabled in tests. */
@Injectable()
export class BackupSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BackupSchedulerService.name);
  private queue?: Queue;
  private baseQueue?: Queue;
  private drillQueue?: Queue;

  constructor(
    private readonly hub: QueueHubService,
    private readonly ticks: TickSchedulerService,
    private readonly prisma: PrismaService,
    private readonly runner: BackupRunnerService,
    private readonly alerts: BackupAlertsService,
    private readonly baseRunner: BaseBackupRunnerService,
    private readonly agentWs: AgentWsServer,
    private readonly drills: DrillService,
    private readonly databases: DatabasesService,
    @Optional() private readonly left?: LeftBackupsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // The scheduler/worker are disabled in tests; backups are driven directly
    // via POST /databases/:id/backups there.
    if (process.env.NODE_ENV === "test") return;

    this.queue = this.hub.queue(QUEUE);
    this.hub.worker(QUEUE, (job) => this.handleJob(job as RepeatJob));
    this.baseQueue = this.hub.queue(BASE_QUEUE);
    this.hub.worker(BASE_QUEUE, (job) => this.handleBaseJob(job as RepeatJob));
    this.drillQueue = this.hub.queue(DRILL_QUEUE);
    this.hub.worker(DRILL_QUEUE, (job) => this.handleDrillJob(job as RepeatJob), { concurrency: DRILL_CONCURRENCY });

    // Missing-backup watchdog: a schedule that silently stops producing runs fires nothing by itself, so
    // check periodically that every backup-enabled database has a recent SUCCESS. Idempotent re-register.
    await this.ticks.register({ name: WATCHDOG_TICK, every: WATCHDOG_EVERY_MS, run: () => this.runWatchdog() });

    const dbs = await this.prisma.database.findMany({
      where: { backupEnabled: true, OR: [{ backupIntervalHours: { not: null } }, { backupCron: { not: null } }] },
    });
    let ok = 0;
    // A cron expression wins over the plain interval when both are set.
    for (const d of dbs) {
      // A bad stored cron must not crash the hub at boot (BullMQ throws inside queue.add; this loop is
      // unguarded in onApplicationBootstrap). Skip the offending database and keep scheduling the rest.
      try {
        if (d.backupCron) await this.scheduleCron(d.id, d.backupCron);
        else await this.schedule(d.id, (d.backupIntervalHours ?? 24) * 3600);
        ok++;
      } catch (e) {
        this.logger.warn(`skipped backup schedule for database ${d.id} (bad cron "${d.backupCron}"): ${e instanceof Error ? e.message : e}`);
      }
    }
    this.logger.log(`scheduled ${ok}/${dbs.length} database backup(s)`);

    await this.drills.closeInterrupted().catch((e) => this.logger.warn(`could not close the restore tests that were cut off: ${e instanceof Error ? e.message : e}`));
    // its temporary database may still run; agents are not connected yet at this point, and the hourly look alone could leave it there for an hour
    setTimeout(() => void this.reapThrowaways(), LEFTOVERS_AFTER_MS).unref();
    // an older hub kept the restore tests on the backups queue: they would run twice, and there they hold the backups back
    await this.dropRepeatables(this.queue, (name) => name.startsWith("verify:")).catch((e) => this.logger.warn(`could not clear the old restore test schedules: ${e instanceof Error ? e.message : e}`));
    await this.syncRestoreTests().catch((e) => this.logger.warn(`could not bring the restore test schedules up to date: ${e instanceof Error ? e.message : e}`));

    await this.enrolBaseSchedules();
  }

  private async reapThrowaways(): Promise<void> {
    await this.databases.reapThrowaways().catch((e) => this.logger.warn(`could not remove leftover test databases: ${e instanceof Error ? e.message : e}`));
  }

  async runWatchdog(): Promise<void> {
    // a database made since the last look follows its team without anyone setting it up
    await this.syncRestoreTests().catch((e) => this.logger.warn(`could not bring the restore test schedules up to date: ${e instanceof Error ? e.message : e}`));
    await this.reapThrowaways();
    await this.alerts.checkDatabases();
    await this.alerts.checkVerifyLiveness();
  }

  /** The shared-queue dispatcher: watchdog, logical backups (the fall-through). */
  async handleJob(job: RepeatJob): Promise<void> {
    if (job.name === WATCHDOG_JOB) {
      await this.runWatchdog();
      return;
    }
    const databaseId = job.data.databaseId as string;
    const stillExists = () => this.prisma.database.findUnique({ where: { id: databaseId }, select: { id: true } }).then(Boolean);
    // Named families MUST come before the backup fall-through, or their ticks would run a logical backup.
    if (job.name.startsWith("verify:")) {
      // one an older hub had already queued here: it belongs to the restore test queue, never to a logical backup
      await this.drillQueue?.add(job.name, { databaseId }, { jobId: `${job.name.replace(/:/g, "-")}-moved`, removeOnComplete: true, removeOnFail: true });
      return;
    }
    if (job.name.startsWith("base:")) {
      // Defensive: base ticks live on their own queue; one that lands here (an older hub's repeatable) is moved,
      // never run as a logical backup.
      await this.unschedule(databaseId);
      return;
    }
    if (!(await reapIfGone(databaseId, stillExists, (i) => this.unschedule(i)))) return;
    const st = retryState(job.data);
    const name = `backup:${databaseId}`;
    // a later try of a schedule that was switched off in the meantime does not run
    if ((st.attempt > 0 || st.waits > 0 || job.data.after) && !(await this.prisma.database.findUnique({ where: { id: databaseId }, select: { backupEnabled: true } }))?.backupEnabled) return;
    if (await this.waitForEarlier(name, databaseId, st, job.data.after)) return;
    if (await this.waitForMaintenance(this.queue, name, databaseId, st, job.data.after)) return;
    const retryInMin = retryDelayMin(st.attempt);
    const row = await this.runner.runBackup(databaseId, "scheduler", { retryInMin, retried: st.attempt });
    // the connection was lost and the dump may go on: this job's place in its chain waits for the outcome
    if (row?.status === "RUNNING") return this.lookAgain(name, databaseId, st, row.id);
    if (row?.status === "FAILED" && retryInMin != null) await this.later(this.queue, name, databaseId, { attempt: st.attempt + 1, waits: 0 }, retryInMin);
  }

  /** The restore test queue's dispatcher. */
  async handleDrillJob(job: RepeatJob): Promise<void> {
    if (!job.name.startsWith("verify:")) return;
    const databaseId = job.data.databaseId as string;
    // Orphan self-heal: the database was deleted → stop this repeatable instead of failing every tick.
    const db = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { serverId: true } });
    if (!(await reapIfGone(databaseId, async () => !!db, (i) => this.unscheduleVerify(i)))) return;
    if (await putOffUntilAgent(this.drillQueue, this.agentWs, job, db?.serverId)) return;
    const dueAt = typeof job.data.dueAt === "number" ? job.data.dueAt : Date.now();
    const lastTry = !this.drillQueue || Date.now() - dueAt >= DRILL_WAIT_MAX_MS;
    if ((await this.drills.verifyScheduled(databaseId, lastTry)) !== "wait" || !this.drillQueue) return;
    // one waiting look per database: a second trigger in the same step finds this one already queued
    const at = (Math.floor(Date.now() / (DRILL_WAIT_MIN * 60_000)) + 1) * DRILL_WAIT_MIN * 60_000;
    await this.drillQueue.add(job.name, { databaseId, dueAt }, { delay: at - Date.now(), jobId: `${job.name.replace(/:/g, "-")}-wait-${at / 60_000}`, removeOnComplete: true, removeOnFail: true });
  }

  private async dropRepeatables(queue: Queue | undefined, match: (name: string) => boolean): Promise<void> {
    if (!queue) return;
    for (const r of await queue.getRepeatableJobs()) if (match(r.name)) await queue.removeRepeatableByKey(r.key);
  }

  /** The base-queue dispatcher: scheduled physical base backups only. */
  async handleBaseJob(job: RepeatJob): Promise<void> {
    if (!job.name.startsWith("base:")) return;
    const databaseId = job.data.databaseId as string;
    const stillExists = () => this.prisma.database.findUnique({ where: { id: databaseId }, select: { id: true } }).then(Boolean);
    if (!(await reapIfGone(databaseId, stillExists, (i) => this.unscheduleBase(i)))) return;
    const st = retryState(job.data);
    const name = `base:${databaseId}`;
    if (await this.waitForMaintenance(this.baseQueue, name, databaseId, st)) return;
    const retryInMin = retryDelayMin(st.attempt);
    const row = await this.baseRunner.runBaseBackupScheduled(databaseId, { retryInMin, retried: st.attempt });
    if (row?.status === "FAILED" && retryInMin != null) await this.later(this.baseQueue, name, databaseId, { attempt: st.attempt + 1, waits: 0 }, retryInMin);
  }

  /**
   * A dump goes on without the hub or the connection that started it, and a second one of the same database would run beside it. The job looks again
   * later (`after` is the row it waits for; it is in the queue, so a restarted hub goes on with it). When that backup succeeded nothing is left to do.
   * When it failed it is tried again like any failed run, once: not when a scheduled backup was made since. True: do not run now.
   */
  private async waitForEarlier(name: string, databaseId: string, st: RetryState, after: string | undefined): Promise<boolean> {
    if (!this.queue || !this.left) return false;
    const id = await this.left.stillOut(databaseId);
    if (id) {
      await this.lookAgain(name, databaseId, st, id);
      return true;
    }
    if (!after) return false;
    const earlier = await this.prisma.backup.findUnique({ where: { id: after }, select: { status: true, createdAt: true } });
    if (earlier?.status === "SUCCESS") return true;
    if (earlier?.status !== "FAILED") return false; // its row is gone, or its server is away or refuses: the usual rules decide
    const retryInMin = retryDelayMin(st.attempt);
    const since = await this.prisma.backup.findFirst({ where: { databaseId, createdBy: "scheduler", createdAt: { gt: earlier.createdAt } }, select: { id: true } });
    if (!since && retryInMin != null) await this.later(this.queue, name, databaseId, { attempt: st.attempt + 1, waits: 0 }, retryInMin);
    return true;
  }

  /** One waiting look per database: a second trigger in the same step finds this one already queued. */
  private async lookAgain(name: string, databaseId: string, st: RetryState, after: string): Promise<void> {
    const step = Math.floor(Date.now() / EARLIER_WAIT_MS) + 1;
    await this.queue?.add(name, { databaseId, ...st, after }, { delay: step * EARLIER_WAIT_MS - Date.now(), jobId: `${name.replace(/:/g, "-")}-after-${step}`, removeOnComplete: true, removeOnFail: true });
  }

  /** Why this database's server should not take a backup right now (see backup-retry.ts), or null. */
  async holdFor(databaseId: string): Promise<MaintenanceHold | null> {
    const db = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { serverId: true } });
    if (!db?.serverId) return null;
    const [active, last] = await Promise.all([
      this.prisma.serverReboot.findFirst({ where: { serverId: db.serverId, state: { notIn: ["DONE", "SCHEDULED"] } }, select: { id: true } }),
      this.prisma.serverReboot.findFirst({ where: { serverId: db.serverId, agentBackAt: { not: null } }, orderBy: { agentBackAt: "desc" }, select: { agentBackAt: true } }),
    ]);
    return maintenanceHold({ online: this.agentWs.isOnline(db.serverId), rebootActive: !!active, lastAgentBackAt: last?.agentBackAt ?? null });
  }

  /** A scheduled run that comes due during maintenance waits and looks again (never recorded as failed); true when it was put off. */
  private async waitForMaintenance(queue: Queue | undefined, name: string, databaseId: string, st: RetryState, after?: string): Promise<boolean> {
    if (!queue || st.waits >= MAINTENANCE_MAX_WAITS) return false; // out of waits: run, and fail loudly if it must
    const hold = await this.holdFor(databaseId).catch(() => null);
    if (!hold) return false;
    this.logger.log(`${name} waits ${MAINTENANCE_WAIT_MIN} min for maintenance to end (${hold})`);
    await this.later(queue, name, databaseId, { attempt: st.attempt, waits: st.waits + 1 }, MAINTENANCE_WAIT_MIN, after);
    return true;
  }

  /** One delayed try of `name`. The id is unique per step, so a doubled trigger never queues the same step twice. */
  private async later(queue: Queue | undefined, name: string, databaseId: string, st: RetryState, minutes: number, after?: string): Promise<void> {
    if (!queue) return;
    await queue
      .add(name, { databaseId, ...st, ...(after ? { after } : {}) }, { delay: minutes * 60_000, jobId: `${name.replace(/:/g, "-")}-a${st.attempt}-w${st.waits}`, removeOnComplete: true, removeOnFail: true })
      .catch((e) => this.logger.warn(`could not queue a later try of ${name}: ${e instanceof Error ? e.message : e}`));
  }

  /** Boot enrolment of the scheduled physical base backups (PITR anchors), per-db try/catch like the others. */
  async enrolBaseSchedules(): Promise<{ ok: number; total: number }> {
    const baseDbs = await this.prisma.database.findMany({
      where: { baseBackupEnabled: true, pitrEnabled: true, pitrEnabledAt: { not: null }, OR: [{ baseBackupIntervalHours: { not: null } }, { baseBackupCron: { not: null } }] },
    });
    let bok = 0;
    for (const d of baseDbs) {
      try {
        if (d.baseBackupCron) await this.scheduleBaseCron(d.id, d.baseBackupCron);
        else await this.scheduleBase(d.id, (d.baseBackupIntervalHours ?? 24) * 3600);
        bok++;
      } catch (e) {
        this.logger.warn(`skipped base backup schedule for database ${d.id} (bad cron "${d.baseBackupCron}"): ${e instanceof Error ? e.message : e}`);
      }
    }
    this.logger.log(`scheduled ${bok}/${baseDbs.length} database base backup(s)`);
    return { ok: bok, total: baseDbs.length };
  }

  async schedule(databaseId: string, intervalSec: number): Promise<void> {
    if (!this.queue) return;
    await this.unschedule(databaseId);
    await this.queue.add(
      `backup:${databaseId}`,
      { databaseId },
      { repeat: { every: intervalSec * 1000 } },
    );
  }

  /** Schedule a backup on a cron pattern (e.g. "0 3 * * *" — 03:00 daily) instead of a fixed interval. */
  async scheduleCron(databaseId: string, cron: string): Promise<void> {
    if (!this.queue) return;
    await this.unschedule(databaseId);
    await this.queue.add(`backup:${databaseId}`, { databaseId }, { repeat: { pattern: cron } });
  }

  async unschedule(databaseId: string): Promise<void> {
    if (!this.queue) return;
    const reps = await this.queue.getRepeatableJobs();
    for (const r of reps) {
      if (r.name === `backup:${databaseId}`) {
        await this.queue.removeRepeatableByKey(r.key);
      }
    }
  }

  // ── restore tests: a SECOND repeatable family, keyed `verify:<id>`, on its OWN queue (see DRILL_QUEUE). ──

  /**
   * Make the queue hold exactly the restore tests that should run: of every database, or of the ones given. What is right already is left alone, so
   * this can run any time: at boot, after a change of settings, and every hour for databases made in between. One bad row never stops the others.
   */
  syncRestoreTests(only?: string[]): Promise<{ armed: number; removed: number }> {
    // one at a time: two that overlap would each act on what the other is changing
    const turn = this.syncing.then(() => this.syncRestoreTestsNow(only));
    this.syncing = turn.catch(() => undefined);
    return turn;
  }
  private syncing: Promise<unknown> = Promise.resolve();

  private async syncRestoreTestsNow(only?: string[]): Promise<{ armed: number; removed: number }> {
    if (!this.drillQueue) return { armed: 0, removed: 0 };
    const rows = await this.prisma.database.findMany({ where: only ? { id: { in: only } } : {}, select: RESTORE_TEST_SELECT });
    const want = new Map<string, RestoreTestSchedule>();
    for (const d of rows) if (restoreTestOn(d, d.team)) want.set(`verify:${d.id}`, restoreTestSchedule(d, d.team).schedule);
    const mine = only && new Set(only.map((id) => `verify:${id}`));
    const held = new Set<string>();
    let removed = 0;
    for (const r of await this.drillQueue.getRepeatableJobs()) {
      if (!r.name.startsWith("verify:") || (mine && !mine.has(r.name))) continue;
      const w = want.get(r.name);
      const right = w && !held.has(r.name) && ("cron" in w ? r.pattern === w.cron : Number(r.every) === w.intervalHours * 3_600_000);
      if (right) held.add(r.name);
      else {
        await this.drillQueue.removeRepeatableByKey(r.key);
        removed++;
      }
    }
    let armed = 0;
    let failed: unknown;
    for (const [name, w] of want) {
      if (held.has(name)) continue;
      try {
        await this.drillQueue.add(name, { databaseId: name.slice("verify:".length) }, { repeat: "cron" in w ? { pattern: w.cron } : { every: w.intervalHours * 3_600_000 } });
        armed++;
      } catch (e) {
        failed ??= e; // one schedule the queue refuses does not keep the others from being added
        this.logger.warn(`skipped the restore test schedule ${name} (${JSON.stringify(w)}): ${e instanceof Error ? e.message : e}`);
      }
    }
    if (armed || removed) this.logger.log(`restore tests: ${want.size} scheduled, ${armed} added, ${removed} removed`);
    if (only && failed) throw failed; // the person who saved this schedule is told
    return { armed, removed };
  }

  async unscheduleVerify(databaseId: string): Promise<void> {
    await this.dropRepeatables(this.drillQueue, (name) => name === `verify:${databaseId}`);
  }

  // ── scheduled physical base backups: a THIRD repeatable family, keyed `base:<id>`, on its OWN queue (see
  //    BASE_QUEUE). Mirrors the verify family's schedule/scheduleCron/unschedule exactly. ──

  async scheduleBase(databaseId: string, intervalSec: number): Promise<void> {
    if (!this.baseQueue) return;
    await this.unscheduleBase(databaseId);
    await this.baseQueue.add(`base:${databaseId}`, { databaseId }, { repeat: { every: intervalSec * 1000 } });
  }

  async scheduleBaseCron(databaseId: string, cron: string): Promise<void> {
    if (!this.baseQueue) return;
    await this.unscheduleBase(databaseId);
    await this.baseQueue.add(`base:${databaseId}`, { databaseId }, { repeat: { pattern: cron } });
  }

  async unscheduleBase(databaseId: string): Promise<void> {
    if (!this.baseQueue) return;
    const reps = await this.baseQueue.getRepeatableJobs();
    for (const r of reps) {
      if (r.name === `base:${databaseId}`) {
        await this.baseQueue.removeRepeatableByKey(r.key);
      }
    }
  }

  /**
   * The repeatable jobs one database has in the queue RIGHT NOW for one family (what actually fires, not what its row says), or null when the
   * queues are off (tests). A project move reads it to prove that a schedule it wrote on a row is also armed.
   */
  async repeatables(databaseId: string, family: "backup" | "verify" | "base"): Promise<Array<{ pattern: string | null; every: number | null }> | null> {
    const q = family === "base" ? this.baseQueue : family === "verify" ? this.drillQueue : this.queue;
    if (!q) return null;
    const reps = await q.getRepeatableJobs();
    return reps.filter((r) => r.name === `${family}:${databaseId}`).map((r) => ({ pattern: r.pattern ?? null, every: r.every ? Number(r.every) : null }));
  }
}
