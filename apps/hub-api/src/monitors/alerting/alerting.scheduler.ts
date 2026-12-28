import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { TickSchedulerService } from "../../scheduler/tick-scheduler.service";
import { isJobPing } from "../job-ping";
import { MonitorRunnerService } from "../runner.service";
import { AlertingService } from "./alerting.service";

const EVERY_MS = 30_000;
const AT_ONCE = 5;
const BATCH = 200;

/** The clock behind alerting: monitors whose alert waited for the end of maintenance are checked again, and outages nobody took go further. */
@Injectable()
export class AlertingSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AlertingSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ticks: TickSchedulerService,
    private readonly alerting: AlertingService,
    private readonly runner: MonitorRunnerService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return; // specs call tick() themselves
    await this.ticks.register({ name: "monitor-alerting", every: EVERY_MS, run: () => this.tick() }).catch((e) => this.logger.warn(`alerting clock not started: ${e instanceof Error ? e.message : e}`));
  }

  async tick(now = new Date()): Promise<void> {
    await this.afterMaintenance(now).catch((e) => this.logger.warn(`held alerts not looked at: ${e instanceof Error ? e.message : e}`));
    await this.alerting.escalate(now);
  }

  /** A fresh check decides what is sent: what recovered in the meantime is not reported as down. A monitor with a long interval does not wait for it.
   *  One that is between two states is left to its own interval: its retries are not to be used up faster. */
  async afterMaintenance(now = new Date()): Promise<number> {
    const held = await this.prisma.monitor.findMany({ where: { enabled: true, status: { not: "PENDING" }, recoverCount: 0, alertPending: { path: ["held"], equals: true } }, orderBy: { id: "asc" }, take: 2000 });
    const mine = held.filter((m) => !isJobPing(m)); // a job monitor is looked at every few seconds as it is
    const quiet = await this.alerting.silences(mine, now);
    const due = mine.filter((m) => !quiet.has(m.id)).slice(0, BATCH);
    for (let i = 0; i < due.length; i += AT_ONCE) {
      await Promise.all(due.slice(i, i + AT_ONCE).map((m) => this.runner.runCheck(m.id).catch((e) => this.logger.warn(`monitor ${m.id} not checked after its maintenance: ${e instanceof Error ? e.message : e}`))));
    }
    return due.length;
  }
}
