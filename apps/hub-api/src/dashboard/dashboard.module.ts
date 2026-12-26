import { Module } from "@nestjs/common";
import { ApplicationsModule } from "../applications/applications.module";
import { BackupsModule } from "../backups/backups.module";
import { CatalogModule } from "../catalog/catalog.module";
import { CryptoModule } from "../crypto/crypto.module";
import { HubHealthModule } from "../hub-health/hub-health.module";
import { MetricsModule } from "../metrics/metrics.module";
import { MonitorsModule } from "../monitors/monitors.module";
import { ServersModule } from "../servers/servers.module";
import { UpdateModule } from "../update/update.module";
import { AttentionService } from "./attention.service";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";

// PrismaService and TeamAccessService come from @Global modules.
@Module({
  imports: [ApplicationsModule, BackupsModule, CatalogModule, CryptoModule, HubHealthModule, MetricsModule, MonitorsModule, ServersModule, UpdateModule],
  controllers: [DashboardController],
  providers: [DashboardService, AttentionService],
})
export class DashboardModule {}
