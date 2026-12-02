import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { AppMovesModule } from "../app-moves/app-moves.module";

/** Carry a Tugra-owned local image from one server to another over the app move's part relay. Exported for the project move (and any move that deploys on a new server). */
// The service itself lives in AppMovesModule (an app move carries the image it built on the source to a small target); this module re-exports it.
@Module({
  imports: [AgentGatewayModule, AppMovesModule],
  exports: [AppMovesModule],
})
export class ImageCarryModule {}
