import { Controller, Get, Header, Param, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../../api-tokens/api-auth.guard";
import { ScopesGuard } from "../../api-tokens/scopes.guard";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { AuthUser } from "../../auth/strategies/jwt.strategy";
import { ApiZodResponse } from "../../openapi/openapi";
import { ProjectExportSchema, ProjectExportService } from "./export.service";

@ApiTags("projects")
@ApiSecurity("pat")
@Controller("projects")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ProjectExportController {
  constructor(private readonly exports: ProjectExportService) {}

  /** The settings of the project as one YAML file. Values of variables and other secrets are not in it. */
  @Get(":id/export")
  @Header("Cache-Control", "no-store")
  @ApiZodResponse(ProjectExportSchema)
  export(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.exports.export(user.userId, id);
  }
}
