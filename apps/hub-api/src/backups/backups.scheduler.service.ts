import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import type { Queue } from "bullmq";
import { QueueHubService } from "../scheduler/queue-hub.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { putOffUntilAgent } from "../scheduler/agent-return";
import { reapIfGone } from "../common/orphan-reap";
import { PrismaService } from "../prisma/prisma.service";
import { BackupRunnerService } from "./backup-runner.service";
import { BaseBackupRunnerService } from "./base-backup-runner.service";
import { BackupAlertsService } from "./backup-alerts.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { MAINTENANCE_MAX_WAITS, MAINTENANCE_WAIT_MIN, maintenanceHold, retryDelayMin, retryState, type MaintenanceHold, type RetryState } from "./backup-retry";

const QUEUE = "backups";
/** Scheduled physical base backups get their OWN queue + Worker: a base is a full-cluster copy (up to an hour)
 *  followed by the WAL-aware retention pass, and the shared "backups" Worker runs with concurrency 1 — one base
 *  on it would stall every logical backup, verify drill and the watchdog for every database on the hub. */
const BASE_QUEUE = "base-backups";
/** Tick (shared scheduler queue) that runs the missing-backup watchdog (not a per-database backup). Older hubs ran it as
 *  a repeatable on the "backups" queue; handleJob still answers one that fires late, and boot removes the old key. */
const WATCHDOG_JOB = "watchdog";
const WATCHDOG_TICK = "backup-watchdog";
const WATCHDOG_EVERY_MS = 3_600_000; // hourly

type RepeatJob = { name: string; data: { databaseId?: string; attempt?: number; waits?: number } };

/** Mirrors MonitorSchedulerService: BullMQ repeatable jobs, disabled in tests. */
@Injectable()
export class BackupSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BackupSchedulerService.name);
  private queue?: Queue;
  private baseQueue?: Queue;

  constructor(
    private readonly hub: QueueHubService,
    private readonly ticks: TickSchedulerService,
    private readonly prisma: PrismaService,
    private readonly runner: BackupRunnerService,
    private readonly alerts: BackupAlertsService,
    private readonly baseRunner: BaseBackupRunnerService,
    private readonly agentWs: AgentWsServer,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // The scheduler/worker are disabled in tests; backups are driven directly
    // via POST /databases/:id/backups there.
    if (process.env.NODE_ENV === "test") return;

    this.queue = this.hub.queue(QUEUE);
    this.hub.worker(QUEUE, (job) => this.handleJob(job as RepeatJob));
    this.baseQueue = this.hub.queue(BASE_QUEUE);
    this.hub.worker(BASE_QUEUE, (job) => this.handleBaseJob(job as RepeatJob));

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

    // Enroll the verify schedules the same way (own per-db try/catch so a stale bad verifyCron can't crash boot).
    const verifyDbs = await this.prisma.database.findMany({
      where: { verifyEnabled: true, OR: [{ verifyIntervalHours: { not: null } }, { verifyCron: { not: null } }] },
    });
    let vok = 0;
    for (const d of verifyDbs) {
      try {
        if (d.verifyCron) await this.scheduleVerifyCron(d.id, d.verifyCron);
        else await this.scheduleVerify(d.id, (d.verifyIntervalHours ?? 24) * 3600);
        vok++;
      } catch (e) {
        this.logger.warn(`skipped verify schedule for database ${d.id} (bad cron "${d.verifyCron}"): ${e instanceof Error ? e.message : e}`);
      }
    }
    this.logger.log(`scheduled ${vok}/${verifyDbs.length} database verify drill(s)`);

    await this.enrolBaseSchedules();
  }

  async runWatchdog(): Promise<void> {
    await this.alerts.checkDatabases();
    await this.alerts.checkVerifyLiveness();
  }

  /** The shared-queue dispatcher: watchdog, verify drills, logical backups (the fall-through). */
  async handleJob(job: RepeatJob): Promise<void> {
    if (job.name === WATCHDOG_JOB) {
      await this.runWatchdog();
      return;
    }
    const databaseId = job.data.databaseId as string;
    const stillExists = () => this.prisma.database.findUnique({ where: { id: databaseId }, select: { id: true } }).then(Boolean);
    // Named families MUST come before the backup fall-through, or their ticks would run a logical backup.
    if (job.name.startsWith("verify:")) {
      // Orphan self-heal: the database was deleted → stop this repeatable instead of failing every tick.
      const db = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { serverId: true } });
      if (!(await reapIfGone(databaseId, async () => !!db, (i) => this.unscheduleVerify(i)))) return;
      if (await putOffUntilAgent(this.queue, this.agentWs, job, db?.serverId)) return;
      await this.runner.verifyScheduled(databaseId);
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
    if ((st.attempt > 0 || st.waits > 0) && !(await this.prisma.database.findUnique({ where: { id: databaseId }, select: { backupEnabled: true } }))?.backupEnabled) return;
    if (await this.waitForMaintenance(this.queue, name, databaseId, st)) return;
    const retryInMin = retryDelayMin(st.attempt);
    const row = await this.runner.runBackup(databaseId, "scheduler", { retryInMin, retried: st.attempt });
    if (row?.status === "FAILED" && retryInMin != null) await this.later(this.queue, name, databaseId, { attempt: st.attempt + 1, waits: 0 }, retryInMin);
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
  private async waitForMaintenance(queue: Queue | undefined, name: string, databaseId: string, st: RetryState): Promise<boolean> {
    if (!queue || st.waits >= MAINTENANCE_MAX_WAITS) return false; // out of waits: run, and fail loudly if it must
    const hold = await this.holdFor(databaseId).catch(() => null);
    if (!hold) return false;
    this.logger.log(`${name} waits ${MAINTENANCE_WAIT_MIN} min for maintenance to end (${hold})`);
    await this.later(queue, name, databaseId, { attempt: st.attempt, waits: st.waits + 1 }, MAINTENANCE_WAIT_MIN);
    return true;
  }

  /** One delayed try of `name`. The id is unique per step, so a doubled trigger never queues the same step twice. */
  private async later(queue: Queue | undefined, name: string, databaseId: string, st: RetryState, minutes: number): Promise<void> {
    if (!queue) return;
    await queue
      .add(name, { databaseId, ...st }, { delay: minutes * 60_000, jobId: `${name.replace(/:/g, "-")}-a${st.attempt}-w${st.waits}`, removeOnComplete: true, removeOnFail: true })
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

  // ── restore-verify drill: a SECOND repeatable family, keyed `verify:<id>` so it never collides with
  //    `backup:<id>` or the watchdog. Mirrors schedule/scheduleCron/unschedule exactly. ──

  async scheduleVerify(databaseId: string, intervalSec: number): Promise<void> {
    if (!this.queue) return;
    await this.unscheduleVerify(databaseId);
    await this.queue.add(`verify:${databaseId}`, { databaseId }, { repeat: { every: intervalSec * 1000 } });
  }

  /** Schedule the verify drill on a cron pattern (e.g. "0 4 * * 0" — 04:00 every Sunday). */
  async scheduleVerifyCron(databaseId: string, cron: string): Promise<void> {
    if (!this.queue) return;
    await this.unscheduleVerify(databaseId);
    await this.queue.add(`verify:${databaseId}`, { databaseId }, { repeat: { pattern: cron } });
  }

  async unscheduleVerify(databaseId: string): Promise<void> {
    if (!this.queue) return;
    const reps = await this.queue.getRepeatableJobs();
    for (const r of reps) {
      if (r.name === `verify:${databaseId}`) {
        await this.queue.removeRepeatableByKey(r.key);
      }
    }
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
    const q = family === "base" ? this.baseQueue : this.queue;
    if (!q) return null;
    const reps = await q.getRepeatableJobs();
    return reps.filter((r) => r.name === `${family}:${databaseId}`).map((r) => ({ pattern: r.pattern ?? null, every: r.every ? Number(r.every) : null }));
  }
}
