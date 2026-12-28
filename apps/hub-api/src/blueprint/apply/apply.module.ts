import { Module } from "@nestjs/common";
import { ApplicationsModule } from "../../applications/applications.module";
import { BackupsModule } from "../../backups/backups.module";
import { CryptoModule } from "../../crypto/crypto.module";
import { DatabasesModule } from "../../databases/databases.module";
import { DeployGatesModule } from "../../deploy-gates/deploy-gates.module";
import { CommitStatusModule } from "../../git-sources/commit-status/commit-status.module";
import { ProjectsModule } from "../../projects/projects.module";
import { ScheduledTasksModule } from "../../scheduled-tasks/scheduled-tasks.module";
import { VolumeBackupsModule } from "../../volume-backups/volume-backups.module";
import { WebhooksModule } from "../../webhooks/webhooks.module";
import { BlueprintExportModule } from "../export/export.module";
import { ProjectFileController } from "./apply.controller";
import { ProjectFileService } from "./apply.service";

@Module({
  imports: [ApplicationsModule, BackupsModule, BlueprintExportModule, CommitStatusModule, CryptoModule, DatabasesModule, DeployGatesModule, ProjectsModule, ScheduledTasksModule, VolumeBackupsModule, WebhooksModule],
  controllers: [ProjectFileController],
  providers: [ProjectFileService],
})
export class BlueprintApplyModule {}
