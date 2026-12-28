import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { CryptoModule } from "../crypto/crypto.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { BackupsModule } from "../backups/backups.module";
import { VolumeBackupsController } from "./volume-backups.controller";
import { VolumeBackupsService } from "./volume-backups.service";
import { VolumeBackupRunnerService } from "./volume-backup-runner.service";
import { VolumeBackupSchedulerService } from "./volume-backups.scheduler.service";
import { VolumeAppRestartService } from "./volume-app-restart.service";

@Module({
  imports: [AgentGatewayModule, CryptoModule, NotificationsModule, BackupsModule],
  controllers: [VolumeBackupsController],
  providers: [VolumeBackupsService, VolumeBackupRunnerService, VolumeBackupSchedulerService, VolumeAppRestartService],
  exports: [VolumeBackupsService],
})
export class VolumeBackupsModule {}
