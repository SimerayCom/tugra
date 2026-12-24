import { Body, Controller, Get, HttpCode, Param, Put, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { DeployChecksService, DeployChecksViewSchema } from "./deploy-checks.service";

export const SetDeployChecksSchema = z.object({ enabled: z.boolean() });
type SetDeployChecksInput = z.infer<typeof SetDeployChecksSchema>;

@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class DeployChecksController {
  constructor(private readonly checks: DeployChecksService) {}

  /** Whether a push waits for its GitHub checks, and the push that is held now. */
  @Get(":id/deploy-checks")
  @ApiZodResponse(DeployChecksViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.checks.get(user.userId, id);
  }

  @Put(":id/deploy-checks")
  @HttpCode(200)
  @ApiZodBody(SetDeployChecksSchema)
  @ApiZodResponse(DeployChecksViewSchema)
  set(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(SetDeployChecksSchema)) body: SetDeployChecksInput) {
    return this.checks.set(user.userId, id, body.enabled);
  }
}
