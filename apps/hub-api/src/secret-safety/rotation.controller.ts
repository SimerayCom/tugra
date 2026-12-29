import { BadRequestException, Controller, Get, Query, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodResponse } from "../openapi/openapi";
import { RotationListSchema, RotationService } from "./rotation.service";

@ApiTags("shared-variables")
@ApiSecurity("pat")
@Controller("variable-rotation")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class RotationController {
  constructor(private readonly rotation: RotationService) {}

  /** The variables of a team with the age of each value and when it was last read. No values, but names enough to need read:secrets. */
  @Get()
  @RequireScopes("read:secrets")
  @ApiZodResponse(RotationListSchema)
  list(@CurrentUser() user: AuthUser, @Query("teamId") teamId?: string) {
    if (!teamId) throw new BadRequestException("teamId is required");
    return this.rotation.list(user.userId, teamId);
  }
}
