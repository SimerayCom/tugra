import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { StatusPageController } from "./status-page.controller";
import { StatusPagesController } from "./status-pages.controller";
import { PublicStatusController } from "./public-status.controller";
import { StatusPageService } from "./status-page.service";
import { StatusSubscribersService } from "./status-subscribers.service";

@Module({
  imports: [CryptoModule],
  controllers: [StatusPageController, StatusPagesController, PublicStatusController],
  providers: [StatusPageService, StatusSubscribersService],
  exports: [StatusSubscribersService],
})
export class StatusPageModule {}
