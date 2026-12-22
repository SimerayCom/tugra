import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { ApplicationsService } from "./applications.service";

const EVERY_MS = 15 * 60 * 1000;

/** Removes PR previews whose app has a preview lifetime and that had no deploy for that long (ApplicationsService.expirePreviews). */
@Injectable()
export class PreviewExpirySchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PreviewExpirySchedulerService.name);

  constructor(
    private readonly ticks: TickSchedulerService,
    private readonly apps: ApplicationsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return; // the sweep itself is tested on ApplicationsService
    await this.ticks.register({
      name: "preview-expiry",
      every: EVERY_MS,
      run: async () => {
        const removed = await this.apps.expirePreviews();
        if (removed > 0) this.logger.log(`removed ${removed} expired preview(s)`);
      },
    });
  }
}
