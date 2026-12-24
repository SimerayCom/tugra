import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ImageScanService } from "./image-scan.service";

const TICK_MS = 15 * 60_000;

/** Every quarter hour one pass (nothing happens while the owner's switch is off). Off in tests. */
@Injectable()
export class ImageScanScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;

  constructor(private readonly scans: ImageScanService) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.scans.runPass(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
