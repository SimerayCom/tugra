import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { StatusPageModule } from "../status-page/status-page.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { MonitorsController } from "./monitors.controller";
import { MonitorsService } from "./monitors.service";
import { MONITORS_SERVICE } from "./monitors.tokens";
import { MonitorRunnerService } from "./runner.service";
import { JobPingController } from "./job-ping.controller";
import { JobPingService } from "./job-ping.service";
import { MonitorSchedulerService } from "./scheduler.service";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { MonitorPointsService } from "./points/points.service";
import { MaintenanceModule } from "../maintenance/maintenance.module";
import { AlertingService } from "./alerting/alerting.service";
import { AlertingSchedulerService } from "./alerting/alerting.scheduler";

@Module({
  imports: [AgentGatewayModule, NotificationsModule, CryptoModule, StatusPageModule, MaintenanceModule],
  controllers: [MonitorsController, JobPingController],
  providers: [
    MonitorsService,
    MonitorRunnerService,
    MonitorSchedulerService,
    JobPingService,
    AlertingService,
    AlertingSchedulerService,
    MonitorPointsService,
    // String-token alias so ServersService can resolve this lazily via ModuleRef (no static module edge).
    { provide: MONITORS_SERVICE, useExisting: MonitorsService },
  ],
  exports: [MonitorsService, MONITORS_SERVICE],
})
export class MonitorsModule {}
