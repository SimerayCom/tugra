import { Module } from "@nestjs/common";
import { ApplicationsModule } from "../applications/applications.module";
import { CommitStatusModule } from "../git-sources/commit-status/commit-status.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { DeployGatesController } from "./deploy-gates.controller";
import { DeployGatesService } from "./deploy-gates.service";

@Module({
  imports: [ApplicationsModule, CommitStatusModule, NotificationsModule],
  controllers: [DeployGatesController],
  providers: [DeployGatesService],
  exports: [DeployGatesService],
})
export class DeployGatesModule {}
