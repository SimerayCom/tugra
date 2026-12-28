import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody } from "../openapi/openapi";
import { CreateMaintenanceInput, CreateMaintenanceSchema, UpdateStatusPageInput, UpdateStatusPageSchema } from "./dto";
import { StatusPageService } from "./status-page.service";

/** The status pages of a team, one per audience. Reads need team membership; every change needs the `monitors` permission. */
@ApiTags("status-page")
@ApiSecurity("pat")
@Controller("teams/:teamId/status-pages")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class StatusPagesController {
  constructor(private readonly pages: StatusPageService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string) {
    return this.pages.list(user.userId, teamId);
  }

  @Post()
  @ApiZodBody(UpdateStatusPageSchema)
  create(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string, @Body(new ZodValidationPipe(UpdateStatusPageSchema)) body: UpdateStatusPageInput) {
    return this.pages.create(user.userId, teamId, body);
  }

  @Get(":pageId")
  get(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string, @Param("pageId") pageId: string) {
    return this.pages.get(user.userId, teamId, pageId);
  }

  @Put(":pageId")
  @ApiZodBody(UpdateStatusPageSchema)
  update(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string, @Param("pageId") pageId: string, @Body(new ZodValidationPipe(UpdateStatusPageSchema)) body: UpdateStatusPageInput) {
    return this.pages.update(user.userId, teamId, body, pageId);
  }

  @Delete(":pageId")
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string, @Param("pageId") pageId: string) {
    await this.pages.remove(user.userId, teamId, pageId);
    return { ok: true };
  }

  @Post(":pageId/maintenance")
  @HttpCode(200)
  @ApiZodBody(CreateMaintenanceSchema)
  addMaintenance(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string, @Param("pageId") pageId: string, @Body(new ZodValidationPipe(CreateMaintenanceSchema)) body: CreateMaintenanceInput) {
    return this.pages.addMaintenance(user.userId, teamId, body, pageId);
  }

  @Delete(":pageId/maintenance/:id")
  @HttpCode(200)
  removeMaintenance(@CurrentUser() user: AuthUser, @Param("teamId") teamId: string, @Param("pageId") pageId: string, @Param("id") id: string) {
    return this.pages.removeMaintenance(user.userId, teamId, id, pageId);
  }
}
