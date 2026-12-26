import { randomBytes } from "node:crypto";
import { Injectable, Logger, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { JobPing, Monitor } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import type { JobOutput } from "./job-ping-body";
import { JOB_FAILED, JOB_MISSED, deadline, expectedAfterPing, hashToken, keptOutput, mayHaveBeenMissed, nextExpected } from "./job-ping";
import { MonitorRunnerService } from "./runner.service";

const TICK_MS = 15_000;
/** Longer than this without a look means the hub was not listening either (stopped, stalled, or without its database). */
const GAP_MS = 4 * TICK_MS;
/** Two pings that say the same within this time are one (a retried request). */
const REPEAT_MS = 2_000;

type Job = JobPing & { monitor: Monitor };

/**
 * Monitors that wait for a ping: takes the pings, and looks every few seconds for one that did not come in time. State, history and alerts
 * are the runner's; this only decides what happened and when the next ping is due.
 */
@Injectable()
export class JobPingService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(JobPingService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;
  /** False until this process has looked once: whatever came before was another process, or none. */
  private watching = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: MonitorRunnerService,
    private readonly crypto: CryptoService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // specs call tick() themselves
    this.timer = setInterval(() => void this.tick().catch((e) => this.logger.warn(`job pings not checked: ${e instanceof Error ? e.message : e}`)), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** A new token with the two forms it is stored in. */
  mint(): { token: string; tokenHash: string; tokenEnc: string } {
    const token = randomBytes(32).toString("base64url");
    return { token, tokenHash: hashToken(token), tokenEnc: this.crypto.encrypt(token) };
  }

  /** A ping from the job: it ran, or (`failed`) it says itself that it failed. */
  async ping(token: string, failed: boolean, output: JobOutput | null, ms: number, now = new Date()): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new NotFoundException("unknown ping address");
    const tokenHash = hashToken(token);
    // A look that finds the job late and a ping can meet; the loser reads the row again.
    for (let attempt = 0; attempt < 5; attempt++) {
      const job = await this.prisma.jobPing.findUnique({ where: { tokenHash }, include: { monitor: true } });
      if (!job) throw new NotFoundException("unknown ping address");
      if (!job.monitor.enabled) return; // paused: the job is told nothing is wrong, and nothing is recorded
      if (job.lastPingAt && job.lastFailed === failed && Math.abs(now.getTime() - job.lastPingAt.getTime()) < REPEAT_MS) return;
      const done = await this.runner
        .recordJob(
          job.monitor,
          { up: !failed, ms, msg: keptOutput(output, [token]), cause: failed ? JOB_FAILED : null },
          async (tx) =>
            (
              await tx.jobPing.updateMany({
                where: { id: job.id, tokenHash, lastPingAt: job.lastPingAt, nextExpectedAt: job.nextExpectedAt },
                data: { lastPingAt: now, lastFailed: failed, nextExpectedAt: expectedAfterPing(job, now) },
              })
            ).count === 1,
          this.context(job, failed ? JOB_FAILED : null, now),
        )
        .catch((e) => {
          this.watching = false; // a ping was lost here: the next look must not hold its absence against the job
          throw e;
        });
      if (done) return;
    }
    throw new Error(`ping for monitor not recorded: its state kept changing`);
  }

  /** Looks at every job once: what is overdue goes down, what may have pinged a hub that was not listening gets a new window. */
  async tick(now = new Date()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const jobs = await this.prisma.jobPing.findMany({ where: { monitor: { enabled: true } }, include: { monitor: true } });
      const first = !this.watching;
      for (const job of jobs) {
        try {
          await this.look(job, now, first);
        } catch (e) {
          this.logger.warn(`job monitor ${job.monitorId} not checked: ${e instanceof Error ? e.message : e}`);
        }
      }
      if (jobs.length) await this.prisma.jobPing.updateMany({ where: { id: { in: jobs.map((j) => j.id) }, watchedAt: { lt: now } }, data: { watchedAt: now } });
      this.watching = true;
    } catch (e) {
      this.watching = false;
      throw e;
    } finally {
      this.busy = false;
    }
  }

  private async look(job: Job, now: Date, first: boolean): Promise<void> {
    const due = job.nextExpectedAt;
    if (due) {
      const long = now.getTime() - job.watchedAt.getTime() > GAP_MS;
      const seen = { id: job.id, tokenHash: job.tokenHash, nextExpectedAt: due, lastPingAt: job.lastPingAt };
      if ((long || first) && mayHaveBeenMissed(job, due, job.watchedAt, now, long ? undefined : { lastPingAt: job.lastPingAt })) {
        await this.prisma.jobPing.updateMany({ where: seen, data: { nextExpectedAt: nextExpected(job, now) } });
        return;
      }
      if (now > deadline(job, due)) {
        await this.runner.recordJob(
          job.monitor,
          { up: false, ms: 0, msg: null, cause: JOB_MISSED },
          async (tx) => (await tx.jobPing.updateMany({ where: seen, data: { nextExpectedAt: nextExpected(job, now), lastFailed: false } })).count === 1,
          this.context(job, JOB_MISSED, job.lastPingAt),
        );
        return;
      }
    }
    await this.runner.retryAlerts(job.monitor, this.context(job, job.monitor.status === "DOWN" ? (job.lastFailed ? JOB_FAILED : JOB_MISSED) : null, job.lastPingAt));
  }

  /** What an alert says about the job. Its output stays in the panel: a chat channel is no place for a log. */
  private context(job: Job, cause: string | null, lastPingAt: Date | null): Record<string, unknown> {
    const m = job.monitor;
    return { monitorId: m.id, monitorName: m.name, target: "", monitorType: "HEARTBEAT", teamId: m.teamId, cause: cause ?? undefined, lastPingAt: lastPingAt?.toISOString() };
  }
}
