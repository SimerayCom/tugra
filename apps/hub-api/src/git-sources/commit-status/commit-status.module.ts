import { Module } from "@nestjs/common";
import { CryptoModule } from "../../crypto/crypto.module";
import { GitSourcesModule } from "../git-sources.module";
import { CommitStatusController } from "./commit-status.controller";
import { CommitStatusService } from "./commit-status.service";
import { RepoApiService } from "./repo-api.service";

@Module({
  imports: [CryptoModule, GitSourcesModule],
  controllers: [CommitStatusController],
  providers: [CommitStatusService, RepoApiService],
  exports: [RepoApiService, CommitStatusService],
})
export class CommitStatusModule {}
