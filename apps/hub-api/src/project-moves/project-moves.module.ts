import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { AppMovesModule } from "../app-moves/app-moves.module";
import { ApplicationsModule } from "../applications/applications.module";
import { BackupsModule } from "../backups/backups.module";
import { DatabasesModule } from "../databases/databases.module";
import { CryptoModule } from "../crypto/crypto.module";
import { ImageCarryModule } from "../image-carry/image-carry.module";
import { DbMovePreflightService } from "./db-move-preflight";
import { DbMoveService } from "./db-move.service";
import { OtherDbConsistencyService } from "./db-consistency-other";
import { OtherDbCopyService } from "./db-copy-other";
import { OtherDbFenceService } from "./db-fence-other";
import { OtherDbPreflightService } from "./db-move-preflight-other";
import { NotificationsModule } from "../notifications/notifications.module";
import { ProjectMoveRecoveryService } from "./project-move-recovery.service";
import { ProjectMoveRunnerService } from "./project-move-runner.service";
import { ProjectMovesController } from "./project-moves.controller";
import { ProjectMovesService } from "./project-moves.service";
import { ProjectMoveVolumeCarryService } from "./project-move-volume-carry.service";

// PrismaService, TeamAccessService and AuditService come from @Global modules.
@Module({
  imports: [AgentGatewayModule, AppMovesModule, ApplicationsModule, BackupsModule, CryptoModule, DatabasesModule, ImageCarryModule, NotificationsModule],
  controllers: [ProjectMovesController],
  providers: [ProjectMovesService, ProjectMoveRunnerService, ProjectMoveRecoveryService, ProjectMoveVolumeCarryService, DbMoveService, DbMovePreflightService, OtherDbPreflightService, OtherDbConsistencyService, OtherDbCopyService, OtherDbFenceService],
  exports: [ProjectMovesService],
})
export class ProjectMovesModule {}
