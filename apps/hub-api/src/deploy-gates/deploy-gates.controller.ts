import { Body, Controller, Get, HttpCode, Param, Post, Put, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ApproveSchema, DeployGatesService, DeployGateViewSchema, SetDeployGateSchema, type Seen } from "./deploy-gates.service";
import type { GateSettings } from "./settings";

@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class DeployGatesController {
  constructor(private readonly gates: DeployGatesService) {}

  /** What a deployment of the app has to pass before it starts, and what waits there now. */
  @Get(":id/deploy-gate")
  @ApiZodResponse(DeployGateViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.gates.get(user.userId, id);
  }

  @Put(":id/deploy-gate")
  @HttpCode(200)
  @ApiZodBody(SetDeployGateSchema)
  @ApiZodResponse(DeployGateViewSchema)
  set(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(SetDeployGateSchema)) body: GateSettings) {
    return this.gates.set(user.userId, id, body);
  }

  @Post(":id/deployments/:deploymentId/approve")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(ApproveSchema)
  @ApiZodResponse(DeployGateViewSchema)
  approve(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("deploymentId") deploymentId: string, @Body(new ZodValidationPipe(ApproveSchema)) body: Seen) {
    return this.gates.approve(user.userId, id, deploymentId, body);
  }

  /** Start a waiting or stopped deployment without what the gate asks for. It is recorded. */
  @Post(":id/deployments/:deploymentId/deploy-anyway")
  @RequireScopes("write", "deploy")
  @HttpCode(200)
  @ApiZodResponse(DeployGateViewSchema)
  force(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("deploymentId") deploymentId: string) {
    return this.gates.force(user.userId, id, deploymentId);
  }
}
