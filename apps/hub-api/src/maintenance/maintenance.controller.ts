import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { CreateWindowSchema, WindowViewSchema, type CreateWindowInput } from "./dto";
import { MaintenanceService } from "./maintenance.service";

/** Planned maintenance of a team: its alerts wait until it ends. Reads need team membership, changes the `monitors` permission. */
@ApiTags("maintenance")
@ApiSecurity("pat")
@Controller("maintenance-windows")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class MaintenanceController {
  constructor(private readonly maintenance: MaintenanceService) {}

  @Get()
  @ApiZodResponse(WindowViewSchema, { isArray: true })
  list(@CurrentUser() user: AuthUser, @Query("teamId") teamId: string) {
    return this.maintenance.list(user.userId, teamId);
  }

  @Post()
  @ApiZodBody(CreateWindowSchema)
  @ApiZodResponse(WindowViewSchema, { status: 201 })
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(CreateWindowSchema)) body: CreateWindowInput) {
    return this.maintenance.create(user.userId, body);
  }

  /** Cancel it, or end it now. */
  @Delete(":id")
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.maintenance.remove(user.userId, id);
    return { ok: true };
  }
}
