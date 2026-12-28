import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { ServersService } from "./servers.service";

/** Servers that went offline during planned maintenance: told once it is over, when they still are. */
@Injectable()
export class HeldOfflineScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(HeldOfflineScheduler.name);

  constructor(
    private readonly ticks: TickSchedulerService,
    private readonly servers: ServersService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return; // specs call releaseHeldOffline() themselves
    await this.ticks.register({ name: "server-held-offline", every: 30_000, run: () => this.servers.releaseHeldOffline() }).catch((e) => this.logger.warn(`held offline alerts are not looked at: ${e instanceof Error ? e.message : e}`));
  }
}
