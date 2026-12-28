import { Body, Controller, HttpCode, Post, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { ApiAuthGuard } from "../../../api-tokens/api-auth.guard";
import { RequireScopes } from "../../../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../../../api-tokens/scopes.guard";
import { CurrentUser } from "../../../auth/decorators/current-user.decorator";
import { AuthUser } from "../../../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../../../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../../../openapi/openapi";
import {
  PlatformFileApplySchema,
  PlatformFilePreviewSchema,
  PlatformFilePreviewViewSchema,
  PlatformFileResultSchema,
  type PlatformFileApplyInput,
  type PlatformFilePreviewInput,
} from "./dto";
import { PlatformFileService } from "./platform-file.service";

/** Import from the project file of another platform. The body may be larger than elsewhere, see main.ts. */
@ApiTags("import")
@ApiSecurity("pat")
@Controller("import/platform-file")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class PlatformFileController {
  constructor(private readonly files: PlatformFileService) {}

  /** Dry run: which apps and databases the file describes, which variables have no value, and what is not carried over. */
  @Post("preview")
  @HttpCode(200)
  @RequireScopes("write")
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiZodBody(PlatformFilePreviewSchema)
  @ApiZodResponse(PlatformFilePreviewViewSchema)
  preview(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(PlatformFilePreviewSchema)) body: PlatformFilePreviewInput) {
    return this.files.preview(user.userId, body);
  }

  /** Create the chosen apps and databases. Nothing is deployed. */
  @Post("apply")
  @HttpCode(200)
  @RequireScopes("write")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiZodBody(PlatformFileApplySchema)
  @ApiZodResponse(PlatformFileResultSchema)
  apply(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(PlatformFileApplySchema)) body: PlatformFileApplyInput) {
    return this.files.apply(user.userId, body);
  }
}
