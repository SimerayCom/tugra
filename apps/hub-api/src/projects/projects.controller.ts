import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Put, Query, StreamableFile, UseGuards, Res } from "@nestjs/common";
import { iconCacheControl, type HeaderSink } from "../common/icon-cache";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { Paginated } from "../common/pagination.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { ProjectTokenAccess } from "../api-tokens/project-token";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { SetColorInput, SetColorSchema } from "../common/hex-color";
import {
  ProjectsService,
  ProjectViewSchema,
  CloneEnvironmentResultSchema,
  EmptyDefaultProjectSchema,
  RemoveEmptyDefaultsResultSchema,
} from "./projects.service";
import {
  CloneEnvironmentInput,
  CloneEnvironmentSchema,
  CreateEnvironmentInput,
  CreateEnvironmentSchema,
  CreateProjectInput,
  CreateProjectSchema,
  MoveProjectInput,
  MoveProjectSchema,
  RemoveEmptyDefaultsInput,
  RemoveEmptyDefaultsSchema,
  RenameInput,
  RenameSchema,
  SetIconInput,
  SetIconSchema,
} from "./dto";

@ApiTags("projects")
@ApiSecurity("pat")
@Controller("projects")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  @ProjectTokenAccess({ view: "project" })
  @ApiZodResponse(ProjectViewSchema, { isArray: true })
  @Paginated()
  list(@CurrentUser() user: AuthUser, @Query("q") q?: string) {
    return this.projects.list(user.userId, q);
  }

  @Post()
  @ApiZodBody(CreateProjectSchema)
  @ApiZodResponse(ProjectViewSchema, { status: 201 })
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateProjectSchema)) body: CreateProjectInput,
  ) {
    return this.projects.create(user.userId, body.teamId, body.name);
  }

  // The one-time cleanup suggestion: empty, never-customised "Default" projects in teams the caller owns.
  // Static segments stay above ":id" so they are not matched as a project id.
  @Get("empty-defaults")
  @ApiZodResponse(EmptyDefaultProjectSchema, { isArray: true })
  listEmptyDefaults(@CurrentUser() user: AuthUser) {
    return this.projects.listEmptyDefaults(user.userId);
  }

  @Post("empty-defaults/remove")
  @HttpCode(200)
  @RequireScopes("admin") // deleting projects is destructive, like DELETE /projects/:id
  @ApiZodBody(RemoveEmptyDefaultsSchema)
  @ApiZodResponse(RemoveEmptyDefaultsResultSchema)
  removeEmptyDefaults(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(RemoveEmptyDefaultsSchema)) body: RemoveEmptyDefaultsInput,
  ) {
    return this.projects.removeEmptyDefaults(user.userId, body.ids);
  }

  @Put("environments/:envId")
  @HttpCode(200)
  @ApiZodBody(RenameSchema)
  async renameEnvironment(
    @CurrentUser() user: AuthUser,
    @Param("envId") envId: string,
    @Body(new ZodValidationPipe(RenameSchema)) body: RenameInput,
  ) {
    await this.projects.renameEnvironment(user.userId, envId, body.name);
    return { ok: true };
  }

  @Delete("environments/:envId")
  @HttpCode(200)
  async removeEnvironment(@CurrentUser() user: AuthUser, @Param("envId") envId: string) {
    await this.projects.removeEnvironment(user.userId, envId);
    return { ok: true };
  }

  @Get(":id")
  @ProjectTokenAccess({ view: "project" })
  @ApiZodResponse(ProjectViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.projects.get(user.userId, id);
  }

  @Put(":id")
  @ApiZodBody(RenameSchema)
  @ApiZodResponse(ProjectViewSchema)
  rename(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RenameSchema)) body: RenameInput,
  ) {
    return this.projects.rename(user.userId, id, body.name);
  }

  // Move an empty project to another team the caller manages (409 while it still has apps or databases).
  @Put(":id/team")
  @ApiZodBody(MoveProjectSchema)
  @ApiZodResponse(ProjectViewSchema)
  moveToTeam(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(MoveProjectSchema)) body: MoveProjectInput,
  ) {
    return this.projects.moveToTeam(user.userId, id, body.teamId);
  }

  @Delete(":id")
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.projects.remove(user.userId, id);
    return { ok: true };
  }

  @Put(":id/color")
  @HttpCode(200)
  @ApiZodBody(SetColorSchema)
  async setColor(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetColorSchema)) body: SetColorInput,
  ) {
    await this.projects.setColor(user.userId, id, body.color);
    return { ok: true };
  }

  /**
   * The project's custom icon as a raw PNG (read-level; 404 when none). Served from our own origin, so it is
   * locked down: a fixed image/png type, nosniff, and a restrictive CSP. The client appends
   * ?v=<iconUpdatedAt> to cache-bust it.
   */
  @Get(":id/icon")
  @Header("X-Content-Type-Options", "nosniff")
  @Header("Content-Security-Policy", "default-src 'none'; sandbox")
  async getIcon(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("v") v: string | undefined, @Res({ passthrough: true }) res: HeaderSink): Promise<StreamableFile> {
    const icon = await this.projects.getIcon(user.userId, id);
    // a URL with the icon's current version may be kept for a year (a new icon has a new URL); any other, a minute
    res.setHeader("Cache-Control", iconCacheControl(v, icon.version));
    return new StreamableFile(icon.data, { type: icon.mime });
  }

  @Put(":id/icon")
  @HttpCode(200)
  @ApiZodBody(SetIconSchema)
  async setIcon(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetIconSchema)) body: SetIconInput,
  ) {
    await this.projects.setIcon(user.userId, id, body.data);
    return { ok: true };
  }

  @Delete(":id/icon")
  @RequireScopes("write") // removing a cosmetic icon is a write op, not a destructive admin one
  @HttpCode(200)
  async deleteIcon(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.projects.deleteIcon(user.userId, id);
    return { ok: true };
  }

  @Post(":id/environments")
  @ApiZodBody(CreateEnvironmentSchema)
  @ApiZodResponse(ProjectViewSchema, { status: 201 })
  addEnvironment(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CreateEnvironmentSchema)) body: CreateEnvironmentInput,
  ) {
    return this.projects.addEnvironment(user.userId, id, body.name);
  }

  // Clone an environment with every app + database into a new environment in the same project. Config only
  // (never data); best-effort per resource, returning the counts cloned and the names that failed.
  @Post("environments/:envId/clone")
  @HttpCode(201)
  @RequireScopes("write")
  @ApiZodBody(CloneEnvironmentSchema)
  @ApiZodResponse(CloneEnvironmentResultSchema, { status: 201 })
  cloneEnvironment(
    @CurrentUser() user: AuthUser,
    @Param("envId") envId: string,
    @Body(new ZodValidationPipe(CloneEnvironmentSchema)) body: CloneEnvironmentInput,
  ) {
    return this.projects.cloneEnvironment(user.userId, envId, body);
  }
}
