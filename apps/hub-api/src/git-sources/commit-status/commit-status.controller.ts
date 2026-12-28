import { Body, Controller, Get, HttpCode, Param, Put, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../../api-tokens/api-auth.guard";
import { ScopesGuard } from "../../api-tokens/scopes.guard";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { AuthUser } from "../../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../../openapi/openapi";
import { CommitStatusService, GitReportViewSchema, SetGitReportSchema, type SetGitReportInput } from "./commit-status.service";

@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class CommitStatusController {
  constructor(private readonly reports: CommitStatusService) {}

  /** Whether deployments of this app are shown on their commits and pull requests, and why the last report did not arrive. */
  @Get(":id/git-report")
  @ApiZodResponse(GitReportViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.reports.get(user.userId, id);
  }

  @Put(":id/git-report")
  @HttpCode(200)
  @ApiZodBody(SetGitReportSchema)
  @ApiZodResponse(GitReportViewSchema)
  set(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(SetGitReportSchema)) body: SetGitReportInput) {
    return this.reports.set(user.userId, id, body);
  }
}
