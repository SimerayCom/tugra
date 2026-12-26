import { Body, Controller, Get, Header, HttpCode, Post, Query, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { DashboardService } from "./dashboard.service";
import { AttentionService } from "./attention.service";
import { AttentionSchema, AttentionSnoozeSchema, DashboardInsightsSchema, type AttentionSnoozeInput } from "./dto";

/** Read-only digests for the Command Center cards. Read-level (no extra scope): the service itself limits every
 *  query to the caller's teams and, for project-restricted members, to the apps/databases they were granted. */
@ApiTags("dashboard")
@ApiSecurity("pat")
@Controller("dashboard")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly needsAttention: AttentionService,
  ) {}

  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get("insights")
  @ApiZodResponse(DashboardInsightsSchema)
  insights(@CurrentUser() user: AuthUser, @Query("teamId") teamId?: string) {
    return this.dashboard.insights(user.userId, typeof teamId === "string" && teamId ? teamId : undefined);
  }

  /** Everything that needs a look, worst first. What only the hub's owner sees is left out for an API token. */
  @Header("Cache-Control", "private, no-cache")
  @Get("attention")
  @ApiZodResponse(AttentionSchema)
  attention(@CurrentUser() user: AuthUser, @Query("teamId") teamId?: string) {
    return this.needsAttention.list(user.userId, { teamId: typeof teamId === "string" && teamId ? teamId : undefined, session: !user.tokenId && user.scopes.includes("*") });
  }

  /** Puts lines off for the caller alone. */
  @Post("attention/snooze")
  @HttpCode(200)
  @ApiZodBody(AttentionSnoozeSchema)
  async snooze(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(AttentionSnoozeSchema)) body: AttentionSnoozeInput) {
    await this.needsAttention.snooze(user.userId, body);
    return { ok: true };
  }
}
