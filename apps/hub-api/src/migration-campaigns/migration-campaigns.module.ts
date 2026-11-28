import { Module } from "@nestjs/common";
import { CoolifyInPlaceModule } from "../coolify-inplace/coolify-inplace.module";
import { ImporterModule } from "../importer/importer.module";
import { MigrationRunsModule } from "../migration-runs/migration-runs.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { CampaignAdvancerService } from "./campaign-advancer.service";
import { CampaignFactsService } from "./campaign-facts.service";
import { PlanIconService } from "./plan-icons.service";
import { MigrationCampaignsController } from "./migration-campaigns.controller";
import { MigrationCampaignsService } from "./migration-campaigns.service";

// PrismaService, TeamAccessService and AuditService come from @Global modules.
@Module({
  imports: [ImporterModule, MigrationRunsModule, CoolifyInPlaceModule, NotificationsModule],
  controllers: [MigrationCampaignsController],
  providers: [CampaignFactsService, MigrationCampaignsService, CampaignAdvancerService, PlanIconService],
  exports: [MigrationCampaignsService],
})
export class MigrationCampaignsModule {}
