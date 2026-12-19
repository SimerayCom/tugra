import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ServerScanService } from "./server-scan.service";

const TICK_MS = 15 * 60_000;

/** Every quarter hour: refresh the stored scans older than SCAN_REFRESH_HOURS (a few servers per pass; see refreshStale). Off in tests. */
@Injectable()
export class ServerScanSchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ServerScanSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(private readonly scans: ServerScanService) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async tick(): Promise<void> {
    if (this.busy) return; // a slow agent must not stack passes
    this.busy = true;
    try {
      await this.scans.refreshStale();
    } catch (e) {
      this.logger.warn(`scan refresh pass failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.busy = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
