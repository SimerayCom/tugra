import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { VulnFeedService } from "./feed.service";
import { ImageCheckService } from "./image-check.service";
import { ImageScanController, ImageScanSettingsController } from "./image-scan.controller";
import { ImageScanScheduler } from "./image-scan.scheduler";
import { ImageScanService } from "./image-scan.service";

@Module({
  imports: [AgentGatewayModule],
  controllers: [ImageScanController, ImageScanSettingsController],
  providers: [ImageScanService, ImageCheckService, VulnFeedService, ImageScanScheduler],
  exports: [ImageScanService, ImageCheckService],
})
export class ImageScanModule {}
