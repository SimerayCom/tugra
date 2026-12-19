import { Controller, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { AdoptConversionService } from "./adopt-conversion.service";

@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps/:id")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class AdoptConversionController {
  constructor(private readonly conversion: AdoptConversionService) {}

  /**
   * What converting a compose project adopted in place into a Tugra compose app would keep, carry or could not: its files resolved on the host
   * (`${VAR}` unresolved, literal values redacted). POST because it runs on the agent and must never be cached; read:secrets because it shows the
   * project's files, like the compose preview. Changes nothing.
   */
  @Post("adopt-conversion-preview")
  @RequireScopes("read:secrets")
  @HttpCode(200)
  preview(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.conversion.preview(user.userId, id);
  }
}
