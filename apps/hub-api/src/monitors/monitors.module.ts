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

@Module({
  imports: [NotificationsModule, CryptoModule, StatusPageModule],
  controllers: [MonitorsController, JobPingController],
  providers: [
    MonitorsService,
    MonitorRunnerService,
    MonitorSchedulerService,
    JobPingService,
    // String-token alias so ServersService can resolve this lazily via ModuleRef (no static module edge).
    { provide: MONITORS_SERVICE, useExisting: MonitorsService },
  ],
  exports: [MonitorsService, MONITORS_SERVICE],
})
export class MonitorsModule {}
