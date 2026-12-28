import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { ApplicationsModule } from "../applications/applications.module";
import { CommitStatusModule } from "../git-sources/commit-status/commit-status.module";
import { ImageScanModule } from "../image-scan/image-scan.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { DeployGatesController } from "./deploy-gates.controller";
import { DeployGatesService } from "./deploy-gates.service";
import { ScanGateService } from "./scan/scan-gate.service";

@Module({
  imports: [AgentGatewayModule, ApplicationsModule, CommitStatusModule, ImageScanModule, NotificationsModule],
  controllers: [DeployGatesController],
  providers: [DeployGatesService, ScanGateService],
  exports: [DeployGatesService],
})
export class DeployGatesModule {}
