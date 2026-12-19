import { Body, Controller, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody } from "../openapi/openapi";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { AdoptConversionService } from "./adopt-conversion.service";

/** The app's name, typed: the conversion and its undo stop the containers and start them again. */
export const AdoptConvertSchema = z.object({ confirmName: z.string().min(1).max(200) }).strict();
type AdoptConvertInput = z.infer<typeof AdoptConvertSchema>;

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

  /**
   * Convert the adopted project into a compose app Tugra holds (its values carried into the app's environment, its volumes kept by name):
   * the old project stops and the app's normal deploy starts it under Tugra. Off unless ADOPT_CONVERT_ENABLED (404). deploy scope: it deploys.
   */
  @Post("adopt-conversion")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(AdoptConvertSchema)
  convert(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(AdoptConvertSchema)) body: AdoptConvertInput) {
    return this.conversion.convert(user.userId, id, body.confirmName);
  }

  /** Undo a conversion: Tugra's copy stops and the project starts again from its own files on the same volumes. */
  @Post("adopt-conversion/undo")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(AdoptConvertSchema)
  async undo(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(AdoptConvertSchema)) body: AdoptConvertInput) {
    await this.conversion.undo(user.userId, id, body.confirmName);
    return { ok: true as const };
  }
}
