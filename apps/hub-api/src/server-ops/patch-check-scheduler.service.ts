import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { PatchService } from "./patch.service";

const TICK_MS = 30 * 60_000;

/** Every half hour: the daily OS update check of the servers whose last check is stale (read-only; see PatchService.checkStale), then the
 *  owners' nightly update windows that are due (see PatchService.applyWindows). Off in tests. */
@Injectable()
export class PatchCheckSchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PatchCheckSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(private readonly patches: PatchService) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async tick(): Promise<void> {
    if (this.busy) return; // a slow agent must not stack passes
    this.busy = true;
    try {
      await this.patches.checkStale();
      await this.patches.applyWindows();
    } catch (e) {
      this.logger.warn(`scheduled update check pass failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.busy = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
