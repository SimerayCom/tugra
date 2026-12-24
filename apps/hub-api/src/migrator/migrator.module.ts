import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { ApplicationsModule } from "../applications/applications.module";
import { LogDrainsModule } from "../log-drains/log-drains.module";
import { MigratorController } from "./migrator.controller";
import { MigratorService } from "./migrator.service";
import { AdoptConversionController } from "./adopt-conversion.controller";
import { AdoptConversionService } from "./adopt-conversion.service";

// PrismaService, TeamAccessService and AuditService are provided by @Global modules.
@Module({
  imports: [AgentGatewayModule, ApplicationsModule, LogDrainsModule],
  controllers: [MigratorController, AdoptConversionController],
  providers: [MigratorService, AdoptConversionService],
  exports: [MigratorService], // the importer's local-docker source reuses discover()
})
export class MigratorModule {}
