import { Module } from "@nestjs/common";
import { MetricsModule } from "../metrics/metrics.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { CryptoModule } from "../crypto/crypto.module";
import { ServersController } from "./servers.controller";
import { ServersService } from "./servers.service";
import { ServerTeamTransferService } from "./server-team-transfer.service";
import { MaintenanceModule } from "../maintenance/maintenance.module";
import { HeldOfflineScheduler } from "./held-offline.scheduler";

@Module({
  imports: [MetricsModule, NotificationsModule, CryptoModule, MaintenanceModule],
  controllers: [ServersController],
  providers: [ServersService, ServerTeamTransferService, HeldOfflineScheduler],
  exports: [ServersService],
})
export class ServersModule {}
