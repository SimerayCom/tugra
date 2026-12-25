import { ConflictException, Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import type { Queue } from "bullmq";
import { QueueHubService } from "../scheduler/queue-hub.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { putOffUntilAgent } from "../scheduler/agent-return";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { reapIfGone } from "../common/orphan-reap";
import { PrismaService } from "../prisma/prisma.service";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { ObjectBackupRunnerService } from "./object-backup-runner.service";

const QUEUE = "object-backups";
const JOB_PREFIX = "objbk:";
/** Tick (shared scheduler queue) that runs the missing-run watchdog. */
const WATCHDOG_TICK = "object-backup-watchdog";
const WATCHDOG_EVERY_MS = 3_600_000; // hourly

type Job = { name: string; data: { policyId?: string } };

/** Mirrors VolumeBackupSchedulerService: one BullMQ repeatable job per enabled policy (cron, UTC), disabled in tests. */
@Injectable()
export class ObjectBackupSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ObjectBackupSchedulerService.name);
  private queue?: Queue;

  constructor(
    private readonly hub: QueueHubService,
    private readonly ticks: TickSchedulerService,
    private readonly prisma: PrismaService,
    private readonly runner: ObjectBackupRunnerService,
    private readonly alerts: BackupAlertsService,
    private readonly agentWs: AgentWsServer,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    this.queue = this.hub.queue(QUEUE);
    this.hub.worker(QUEUE, (job) => this.handleJob(job as Job));
    await this.ticks.register({ name: WATCHDOG_TICK, every: WATCHDOG_EVERY_MS, run: () => this.alerts.checkObjectBackups() });
    await this.enrol();
  }

  /** Boot enrolment: every enabled policy gets its cron job (idempotent: an existing repeatable of the policy is replaced). */
  async enrol(): Promise<void> {
    const policies = await this.prisma.objectBackupPolicy.findMany({ where: { enabled: true }, select: { id: true, cron: true } });
    let ok = 0;
    for (const p of policies) {
      // Own try/catch per policy: a bad stored cron must not crash the hub at boot (BullMQ throws inside queue.add).
      try {
        await this.schedule(p.id, p.cron);
        ok++;
      } catch (e) {
        this.logger.warn(`skipped object backup schedule for policy ${p.id} (bad cron "${p.cron}"): ${e instanceof Error ? e.message : e}`);
      }
    }
    this.logger.log(`scheduled ${ok}/${policies.length} object backup polic(ies)`);
  }

  async handleJob(job: Job): Promise<void> {
    const policyId = job.data.policyId as string;
    // Orphan self-heal: the policy was deleted or disabled -> stop this repeatable instead of failing every tick.
    const policy = await this.prisma.objectBackupPolicy.findUnique({ where: { id: policyId }, select: { enabled: true, serverId: true } });
    if (!(await reapIfGone(policyId, async () => !!policy?.enabled, (i) => this.unschedule(i)))) return;
    if (await putOffUntilAgent(this.queue, this.agentWs, job, policy?.serverId)) return;
    try {
      await this.runner.start(policyId, "schedule", null);
    } catch (e) {
      // A run (or another helper on the server) is still going: this night is skipped, the watchdog covers a long silence.
      if (e instanceof ConflictException) this.logger.warn(`object backup ${policyId} skipped: ${e.message}`);
      else throw e;
    }
  }

  /** (Re)schedule the policy's nightly job on its 5-field cron, in UTC. */
  async schedule(policyId: string, cron: string): Promise<void> {
    if (!this.queue) return;
    await this.unschedule(policyId);
    await this.queue.add(`${JOB_PREFIX}${policyId}`, { policyId }, { repeat: { pattern: cron, tz: "UTC" } });
  }

  async unschedule(policyId: string): Promise<void> {
    if (!this.queue) return;
    const reps = await this.queue.getRepeatableJobs();
    for (const r of reps) if (r.name === `${JOB_PREFIX}${policyId}`) await this.queue.removeRepeatableByKey(r.key);
  }

  /** Make the repeatable match the policy row: a job exists iff the policy is enabled. */
  async sync(p: { id: string; enabled: boolean; cron: string }): Promise<void> {
    if (p.enabled) await this.schedule(p.id, p.cron);
    else await this.unschedule(p.id);
  }
}
