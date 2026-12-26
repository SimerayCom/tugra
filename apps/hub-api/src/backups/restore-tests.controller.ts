import { Body, Controller, Get, HttpCode, Param, Post, Put, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { TeamRestoreTestsInput, TeamRestoreTestsSchema } from "./dto";
import { RestoreTestDetailSchema, RestoreTestRunSchema } from "./restore-test-runs";
import { RestoreTestsService, RestoreTestViewSchema, TeamRestoreTestsViewSchema } from "./restore-tests.service";

const NoticeSchema = z.object({ teamId: z.string().min(1).max(64) });

@ApiTags("backups")
@ApiSecurity("pat")
@Controller()
@UseGuards(ApiAuthGuard, ScopesGuard)
export class RestoreTestsController {
  constructor(private readonly tests: RestoreTestsService) {}

  @Get("backup-health/restore-tests")
  @ApiZodResponse(TeamRestoreTestsViewSchema, { isArray: true })
  teams(@CurrentUser() user: AuthUser) {
    return this.tests.teams(user.userId);
  }

  @Put("backup-health/restore-tests")
  @HttpCode(200)
  @ApiZodBody(TeamRestoreTestsSchema)
  @ApiZodResponse(TeamRestoreTestsViewSchema)
  setTeam(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(TeamRestoreTestsSchema)) body: TeamRestoreTestsInput) {
    return this.tests.setTeam(user.userId, body);
  }

  @Post("backup-health/restore-tests/dismiss-notice")
  @HttpCode(200)
  @ApiZodBody(NoticeSchema)
  async dismiss(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(NoticeSchema)) body: z.infer<typeof NoticeSchema>) {
    await this.tests.dismissNotice(user.userId, body.teamId);
    return { ok: true };
  }

  @Get("databases/:id/restore-test")
  @ApiZodResponse(RestoreTestViewSchema)
  one(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.tests.one(user.userId, id);
  }

  @Get("databases/:id/restore-tests")
  @ApiZodResponse(RestoreTestRunSchema, { isArray: true })
  runs(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.tests.runs(user.userId, id);
  }

  @Get("databases/:id/restore-tests/:runId")
  @ApiZodResponse(RestoreTestDetailSchema)
  run(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("runId") runId: string) {
    return this.tests.run(user.userId, id, runId);
  }
}
