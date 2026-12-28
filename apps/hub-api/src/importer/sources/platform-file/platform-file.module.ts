import { Module } from "@nestjs/common";
import { ApplicationsModule } from "../../../applications/applications.module";
import { DatabasesModule } from "../../../databases/databases.module";
import { ScheduledTasksModule } from "../../../scheduled-tasks/scheduled-tasks.module";
import { PlatformFileController } from "./platform-file.controller";
import { PlatformFileService } from "./platform-file.service";

@Module({
  imports: [ApplicationsModule, DatabasesModule, ScheduledTasksModule],
  controllers: [PlatformFileController],
  providers: [PlatformFileService],
})
export class PlatformFileModule {}
