import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Put, Query, StreamableFile, UseGuards, Res } from "@nestjs/common";
import { iconCacheControl, type HeaderSink } from "../common/icon-cache";
import { Role } from "@prisma/client";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { ApiZodBody } from "../openapi/openapi";
import { Paginated } from "../common/pagination.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { SetColorInput, SetColorSchema } from "../common/hex-color";
import { TeamsService } from "./teams.service";
import {
  ClientRoleInput,
  ClientRoleSchema,
  CreateTeamInput,
  CreateTeamSchema,
  InviteInput,
  InviteSchema,
  RenameTeamInput,
  RenameTeamSchema,
  SetIconInput,
  SetIconSchema,
  SetMemberAccessInput,
  SetMemberAccessSchema,
  SetRoleInput,
  SetRoleSchema,
  TeamRoleInput,
  TeamRoleSchema,
  UpdateTeamRoleInput,
  UpdateTeamRoleSchema,
} from "./dto";

@ApiTags("teams")
@ApiSecurity("pat")
@Controller("teams")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class TeamsController {
  constructor(private readonly teams: TeamsService) {}

  @Get()
  @Paginated()
  list(@CurrentUser() user: AuthUser, @Query("q") q?: string) {
    return this.teams.list(user.userId, q);
  }

  @Post()
  @ApiZodBody(CreateTeamSchema)
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateTeamSchema)) body: CreateTeamInput,
  ) {
    return this.teams.create(user.userId, body.name);
  }

  // Static segments before ":id" so they aren't matched as a team id.
  // Returns the caller's own pending invites INCLUDING their raw tokens — a PAT needs read:secrets.
  @Get("invitations/mine")
  @RequireScopes("read:secrets")
  myInvitations(@CurrentUser() user: AuthUser) {
    return this.teams.myInvitations(user.userId);
  }

  @Post("invitations/:token/accept")
  @HttpCode(200)
  async accept(@CurrentUser() user: AuthUser, @Param("token") token: string) {
    await this.teams.acceptInvitation(user.userId, token);
    return { ok: true };
  }

  @Post("invitations/:token/decline")
  @HttpCode(200)
  async decline(@CurrentUser() user: AuthUser, @Param("token") token: string) {
    await this.teams.declineInvitation(user.userId, token);
    return { ok: true };
  }

  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.teams.get(user.userId, id);
  }

  @Put(":id")
  @HttpCode(200)
  @ApiZodBody(RenameTeamSchema)
  async rename(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RenameTeamSchema)) body: RenameTeamInput,
  ) {
    await this.teams.rename(user.userId, id, body.name);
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
    await this.teams.setColor(user.userId, id, body.color);
    return { ok: true };
  }

  /**
   * The team's custom icon as a raw PNG (any member; 404 when none). Served from our own origin, locked
   * down with a fixed image/png type, nosniff and a strict CSP. Cache-bust with ?v=<iconUpdatedAt>.
   */
  @Get(":id/icon")
  @Header("X-Content-Type-Options", "nosniff")
  @Header("Content-Security-Policy", "default-src 'none'; sandbox")
  async getIcon(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("v") v: string | undefined, @Res({ passthrough: true }) res: HeaderSink): Promise<StreamableFile> {
    const icon = await this.teams.getIcon(user.userId, id);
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
    await this.teams.setIcon(user.userId, id, body.data);
    return { ok: true };
  }

  @Delete(":id/icon")
  @RequireScopes("write") // removing a cosmetic icon is a write op, not a destructive admin one
  @HttpCode(200)
  async deleteIcon(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.teams.deleteIcon(user.userId, id);
    return { ok: true };
  }

  @Delete(":id")
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.teams.remove(user.userId, id);
    return { ok: true };
  }

  @Get(":id/members")
  members(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.teams.members(user.userId, id);
  }

  // Returns the raw invite token (a tugra_inv_ bearer secret) — a PAT needs read:secrets to receive it.
  // Membership change that also returns a raw invite token → admin scope (admin satisfies read:secrets too).
  @Post(":id/members/invite")
  @RequireScopes("admin")
  @ApiZodBody(InviteSchema)
  invite(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(InviteSchema)) body: InviteInput,
  ) {
    return this.teams.invite(user.userId, id, body.email, body.role as Role, body.clientAccess);
  }

  // Lists pending invites INCLUDING their raw tokens — a PAT needs read:secrets to read them.
  @Get(":id/invitations")
  @RequireScopes("read:secrets")
  invitations(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.teams.teamInvitations(user.userId, id);
  }

  @Delete(":id/invitations/:invId")
  @HttpCode(200)
  async revoke(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("invId") invId: string) {
    await this.teams.revokeInvitation(user.userId, id, invId);
    return { ok: true };
  }

  @Put(":id/members/:userId")
  @HttpCode(200)
  @RequireScopes("admin") // changes a member's role/permissions → admin scope, not plain write
  @ApiZodBody(SetRoleSchema)
  async setRole(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("userId") targetUserId: string,
    @Body(new ZodValidationPipe(SetRoleSchema)) body: SetRoleInput,
  ) {
    await this.teams.setRole(user.userId, id, targetUserId, { role: body.role as Role | undefined, teamRoleId: body.teamRoleId });
    return { ok: true };
  }

  // ---- custom roles ----
  @Get(":id/roles")
  listRoles(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.teams.listRoles(user.userId, id);
  }

  @Post(":id/roles")
  @RequireScopes("admin") // defines a permission set → admin scope
  @ApiZodBody(TeamRoleSchema)
  createRole(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(TeamRoleSchema)) body: TeamRoleInput,
  ) {
    return this.teams.createRole(user.userId, id, body);
  }

  // The customer-portal presets ("Client" / "Client (deploy)"), created on first use.
  @Post(":id/roles/client")
  @HttpCode(200)
  @RequireScopes("admin")
  @ApiZodBody(ClientRoleSchema)
  ensureClientRole(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ClientRoleSchema)) body: ClientRoleInput,
  ) {
    return this.teams.ensureClientPreset(user.userId, id, body.access);
  }

  @Put(":id/roles/:roleId")
  @RequireScopes("admin") // changes a permission set → admin scope
  @ApiZodBody(UpdateTeamRoleSchema)
  updateRole(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("roleId") roleId: string,
    @Body(new ZodValidationPipe(UpdateTeamRoleSchema)) body: UpdateTeamRoleInput,
  ) {
    return this.teams.updateRole(user.userId, id, roleId, body);
  }

  @Delete(":id/roles/:roleId")
  @HttpCode(200)
  async deleteRole(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("roleId") roleId: string) {
    await this.teams.deleteRole(user.userId, id, roleId);
    return { ok: true };
  }

  @Patch(":id/members/:userId/access")
  @HttpCode(200)
  @RequireScopes("admin") // changes a member's access grants → admin scope
  @ApiZodBody(SetMemberAccessSchema)
  async setMemberAccess(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("userId") targetUserId: string,
    @Body(new ZodValidationPipe(SetMemberAccessSchema)) body: SetMemberAccessInput,
  ) {
    await this.teams.setMemberAccess(user.userId, id, targetUserId, body);
    return { ok: true };
  }

  @Delete(":id/members/:userId")
  @HttpCode(200)
  async removeMember(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("userId") targetUserId: string,
  ) {
    await this.teams.removeMember(user.userId, id, targetUserId);
    return { ok: true };
  }
}
