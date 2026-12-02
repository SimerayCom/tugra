import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { CryptoModule } from "../crypto/crypto.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { BackupsModule } from "../backups/backups.module";
import { ObjectBackupsController } from "./object-backups.controller";
import { ObjectBackupsService } from "./object-backups.service";
import { ObjectBackupRunnerService } from "./object-backup-runner.service";
import { ObjectBackupSchedulerService } from "./object-backups.scheduler.service";

/**
 * Permanent, nightly, incremental, client-side encrypted backup of an app-backed MinIO into a separate bucket on an S3 backup
 * destination. A leaf module: it talks to the source agent through the gateway (capability `backup`), reuses the backup alert state
 * machine and the destination key, and keeps its own tables.
 */
@Module({
  imports: [AgentGatewayModule, CryptoModule, NotificationsModule, BackupsModule],
  controllers: [ObjectBackupsController],
  providers: [ObjectBackupsService, ObjectBackupRunnerService, ObjectBackupSchedulerService],
  exports: [ObjectBackupsService],
})
export class ObjectBackupsModule {}
