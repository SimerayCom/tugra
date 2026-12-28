import { Body, Controller, Header, HttpCode, Post, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { ApiAuthGuard } from "../../api-tokens/api-auth.guard";
import { RequireScopes } from "../../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../../api-tokens/scopes.guard";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { AuthUser } from "../../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../../openapi/openapi";
import { ProjectFileService } from "./apply.service";
import { ProjectFileApplyInputSchema, ProjectFilePlanInputSchema, ProjectFilePlanSchema, ProjectFileResultSchema, type ProjectFileApplyInput, type ProjectFilePlanInput } from "./dto";

/** A project's settings from a file. The body may be larger than elsewhere, see main.ts. */
@ApiTags("projects")
@ApiSecurity("pat")
@Controller("project-file")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ProjectFileController {
  constructor(private readonly files: ProjectFileService) {}

  /**
   * Dry run: what applying the file would create and change, what it cannot change, and what is only in the project. It compares with the
   * settings as they are stored, so whoever asks can test a guess at a secret in them: hence the scope.
   */
  @Post("plan")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @RequireScopes("write", "read:secrets")
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiZodBody(ProjectFilePlanInputSchema)
  @ApiZodResponse(ProjectFilePlanSchema)
  plan(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(ProjectFilePlanInputSchema)) body: ProjectFilePlanInput) {
    return this.files.plan(user.userId, body);
  }

  /** Write what the plan listed. Nothing is deployed. Only what `delete` names is deleted (scope `delete`), and its volumes stay. */
  @Post("apply")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @RequireScopes("write", "deploy", "read:secrets")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiZodBody(ProjectFileApplyInputSchema)
  @ApiZodResponse(ProjectFileResultSchema)
  apply(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(ProjectFileApplyInputSchema)) body: ProjectFileApplyInput) {
    return this.files.apply(user, body);
  }
}
