import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { AppMovesModule } from "../app-moves/app-moves.module";
import { ImageCarryService } from "./image-carry.service";

/** Carry a Tugra-owned local image from one server to another over the app move's part relay. Exported for the project move (and any move that deploys on a new server). */
@Module({
  imports: [AgentGatewayModule, AppMovesModule],
  providers: [ImageCarryService],
  exports: [ImageCarryService],
})
export class ImageCarryModule {}
