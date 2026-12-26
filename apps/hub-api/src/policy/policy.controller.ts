import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiCookieAuth, ApiTags } from "@nestjs/swagger";
import { ApiZodBody } from "../openapi/openapi";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { InstanceOwnerGuard } from "../instance/instance-owner.guard";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { TeamAccessService } from "../common/team-access.service";
import { PrismaService } from "../prisma/prisma.service";
import { loadProjectCtx } from "../common/resource-project";
import { GrantPolicyExceptionSchema, type GrantPolicyExceptionInput } from "./dto";
import { PolicyExceptionsService } from "./policy-exceptions.service";
import { NetworkReachService } from "./network-reach.service";
import { PolicyImpactService } from "./policy-impact.service";

/**
 * INSTANCE-OWNER-ONLY, session-based (never a personal-access token): the read-only impact analysis of the compose / tenant
 * isolation policy against every existing app, and the time-boxed exceptions an admin may record for an app that predates it.
 */
@ApiTags("admin")
@ApiCookieAuth("session")
@Controller("admin/policy")
@UseGuards(JwtAuthGuard, InstanceOwnerGuard)
export class PolicyAdminController {
  constructor(
    private readonly impact: PolicyImpactService,
    private readonly exceptions: PolicyExceptionsService,
    private readonly reach: NetworkReachService,
  ) {}

  /** Evaluate every existing app against the policy: compliant / needs change / critical. Reads rows only; writes nothing. */
  @Get("impact")
  analyze(@Query("appId") appId?: string) {
    return this.impact.analyze(appId ? { appId } : {});
  }

  /** The apps of one server that share a Docker network with other projects, and the ones among those their settings point at. Reads rows only. */
  @Get("network-reach")
  networkReach(@Query("serverId") serverId: string) {
    return this.reach.analyze(serverId);
  }

  @Get("exceptions")
  listExceptions() {
    return this.exceptions.list();
  }

  @Post("exceptions")
  @HttpCode(201)
  @ApiZodBody(GrantPolicyExceptionSchema)
  grant(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(GrantPolicyExceptionSchema)) body: GrantPolicyExceptionInput) {
    return this.exceptions.grant(user.userId, body);
  }

  @Delete("exceptions/:id")
  @HttpCode(200)
  async revoke(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.exceptions.revoke(user.userId, id);
    return { ok: true };
  }
}

/** The preflight a member of the app's team can read: which rules would block its next deploy, and how to fix each. */
@ApiTags("applications")
@ApiCookieAuth("session")
@Controller("apps")
@UseGuards(JwtAuthGuard)
export class AppPolicyController {
  constructor(
    private readonly impact: PolicyImpactService,
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
  ) {}

  @Get(":id/policy")
  async preflight(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    const app = await this.prisma.application.findUnique({ where: { id } });
    // one uniform answer for "no such app" and "not yours": nothing about other teams' apps is revealed
    if (!app || !(await this.access.teamRole(user.userId, app.teamId))) throw new NotFoundException("application not found");
    await this.access.requireResourceAccess(user.userId, app.teamId, {
      resourceId: app.id,
      resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId),
    });
    return this.impact.evaluateApp(app);
  }
}
