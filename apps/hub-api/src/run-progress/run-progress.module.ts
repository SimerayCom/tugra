import { Global, Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { RunProgressController } from "./run-progress.controller";
import { RunProgressInterceptor } from "./run-progress.interceptor";
import { RunProgressService } from "./run-progress.service";

@Global()
@Module({
  controllers: [RunProgressController],
  providers: [RunProgressService, { provide: APP_INTERCEPTOR, useClass: RunProgressInterceptor }],
  exports: [RunProgressService],
})
export class RunProgressModule {}
