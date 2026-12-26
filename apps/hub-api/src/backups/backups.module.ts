import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { CryptoModule } from "../crypto/crypto.module";
import { DatabasesModule } from "../databases/databases.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { BackupsController } from "./backups.controller";
import { FleetBackupsController } from "./fleet-backups.controller";
import { SchedulePreviewController } from "./schedule-preview.controller";
import { BackupsService } from "./backups.service";
import { BackupRunnerService } from "./backup-runner.service";
import { RestoreCommandsService } from "./restore-commands.service";
import { LeftBackupsService } from "./left-backups.service";
import { DrillService } from "./drill.service";
import { BackupHealthController } from "./backup-health.controller";
import { BackupHealthService } from "./backup-health.service";
import { RestoreTestsController } from "./restore-tests.controller";
import { RestoreTestsService } from "./restore-tests.service";
import { BaseBackupRunnerService } from "./base-backup-runner.service";
import { BackupSchedulerService } from "./backups.scheduler.service";
import { BackupAlertsService } from "./backup-alerts.service";
import { WalShipperRunnerService } from "./wal-shipper-runner.service";
import { WalShipperSchedulerService } from "./wal-shipper.scheduler.service";
import { PitrService } from "./pitr.service";
import { PitrRestoreService } from "./pitr-restore.service";
import { PitrClaimsService } from "./pitr-claims.service";

@Module({
  imports: [AgentGatewayModule, CryptoModule, DatabasesModule, NotificationsModule],
  controllers: [BackupsController, FleetBackupsController, SchedulePreviewController, RestoreTestsController, BackupHealthController],
  providers: [
    BackupsService,
    BackupRunnerService,
    RestoreCommandsService,
    LeftBackupsService,
    DrillService,
    RestoreTestsService,
    BackupHealthService,
    BaseBackupRunnerService,
    BackupSchedulerService,
    BackupAlertsService,
    WalShipperRunnerService,
    WalShipperSchedulerService,
    PitrService,
    PitrRestoreService,
    PitrClaimsService,
  ],
  exports: [BackupsService, RestoreCommandsService, BackupHealthService, BackupRunnerService, BaseBackupRunnerService, BackupAlertsService, WalShipperRunnerService, PitrService, PitrRestoreService],
})
export class BackupsModule {}
