import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { TestEngineService } from "./test-engine.service";
import { AgentTestExecutor, TEST_EXECUTOR } from "./test-executor";
import { TestEngineSettingsController, TestProfilesController, TestRunsController, TestWorkersController } from "./test-runs.controller";
import { TestRunsService } from "./test-runs.service";

@Module({
  imports: [AgentGatewayModule],
  controllers: [TestRunsController, TestProfilesController, TestWorkersController, TestEngineSettingsController],
  providers: [TestRunsService, TestEngineService, AgentTestExecutor, { provide: TEST_EXECUTOR, useExisting: AgentTestExecutor }],
  exports: [TestRunsService],
})
export class TestRunsModule {}
