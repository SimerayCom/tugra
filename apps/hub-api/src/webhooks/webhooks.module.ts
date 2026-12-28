import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { ApplicationsModule } from "../applications/applications.module";
import { GitSourcesModule } from "../git-sources/git-sources.module";
import { DeployChecksController } from "./deploy-checks.controller";
import { DeployChecksService } from "./deploy-checks.service";
import { WebhooksController } from "./webhooks.controller";
import { WebhooksService } from "./webhooks.service";

@Module({
  imports: [CryptoModule, ApplicationsModule, GitSourcesModule],
  controllers: [WebhooksController, DeployChecksController],
  providers: [WebhooksService, DeployChecksService],
  exports: [DeployChecksService],
})
export class WebhooksModule {}
