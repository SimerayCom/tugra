import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { ServerStatus } from "@prisma/client";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ServersService } from "../servers/servers.service";
import { MetricsService } from "../metrics/metrics.service";
import { ContainerMetricsService } from "../metrics/container-metrics.service";
import { ReadCoalescer, setKey, ckey } from "../common/read-coalescer";
import { CleanupService } from "./cleanup.service";
import { PatchService } from "./patch.service";
import { FleetJobsService } from "./fleet-jobs.service";
import { FleetRunsService } from "./fleet-runs.service";
import { CleanupConfigBulkInput, CleanupConfigBulkSchema, CleanupStartInput, CleanupStartSchema, FleetLatestRowSchema, FleetTrendRowSchema, FleetHottestContainerSchema, FleetPatchInput, FleetPatchSchema, FleetPatchApplyInput, FleetPatchApplySchema, FleetPatchWindowInput, FleetPatchWindowSchema } from "./dto";

/** Fleet-wide bulk operations (cross-team, role-gated per server). */
@ApiTags("servers")
@ApiSecurity("pat")
@Controller("fleet")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class FleetController {
  constructor(
    private readonly cleanup: CleanupService,
    private readonly patch: PatchService,
    private readonly servers: ServersService,
    private readonly metrics: MetricsService,
    private readonly containerMetrics: ContainerMetricsService,
    private readonly coalescer: ReadCoalescer,
    private readonly jobs: FleetJobsService,
    private readonly runs: FleetRunsService,
  ) {}

  /** The caller's permitted server set for this filter, shared for ~1.5 s between concurrent pollers of the same user. */
  private visibleServers(user: AuthUser, filter: { teamId?: string; status?: ServerStatus; q?: string }) {
    return this.coalescer.run(ckey("fleet", "servers", user.userId, filter.teamId ?? "", filter.status ?? "", filter.q ?? ""), () => this.servers.listForUser(user.userId, filter));
  }

  // Fleet overview: the newest metrics sample for every server the caller can see, in ONE call
  // (DISTINCT ON over [serverId, ts]) — the live-table source. listForUser scopes the id set to the
  // caller's teams, so a bulk metrics read can never leak another team's servers. Read-level (no scope).
  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get("metrics/latest")
  @ApiZodResponse(FleetLatestRowSchema, { isArray: true })
  async latestMetrics(
    @CurrentUser() user: AuthUser,
    @Query("teamId") teamId?: string,
    @Query("status") status?: ServerStatus,
    @Query("q") q?: string,
  ) {
    const ids = (await this.visibleServers(user, { teamId, status, q })).map((s) => s.id);
    // Keyed by the permitted id SET (not the user): two members with the same visible servers share the result, a
    // different set can never be served another team's rows.
    return this.coalescer.run(ckey("fleet", "latest", setKey(ids)), () => this.metrics.latestForServers(ids));
  }

  // Sparkline source: the last `minutes` (clamped 5-120, default 30) of per-minute CPU/mem % for every
  // visible server in ONE aggregate query. Same team scoping as metrics/latest (listForUser).
  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get("metrics/trend")
  @ApiZodResponse(FleetTrendRowSchema, { isArray: true })
  async trendMetrics(
    @CurrentUser() user: AuthUser,
    @Query("minutes") minutes?: string,
    @Query("teamId") teamId?: string,
    @Query("status") status?: ServerStatus,
    @Query("q") q?: string,
  ) {
    const ids = (await this.visibleServers(user, { teamId, status, q })).map((s) => s.id);
    const mins = minutes ? Number(minutes) : undefined;
    return this.coalescer.run(ckey("fleet", "trend", mins ?? "", setKey(ids)), () => this.metrics.trendForServers(ids, mins));
  }

  // Hottest containers across the fleet: the top `limit` (clamped 1-50, default 10) live containers by CPU
  // over every server the caller can see. Same team scoping as metrics/latest (listForUser) — the service
  // only ever queries that id set, so another team's containers can never appear. A member who reaches only some
  // projects gets the containers of those, ranked among themselves. Read-level (no scope).
  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get("containers/hottest")
  @ApiZodResponse(FleetHottestContainerSchema, { isArray: true })
  async hottestContainers(
    @CurrentUser() user: AuthUser,
    @Query("limit") limit?: string,
    @Query("teamId") teamId?: string,
    @Query("status") status?: ServerStatus,
    @Query("q") q?: string,
  ) {
    const servers = await this.visibleServers(user, { teamId, status, q });
    const lim = limit ? Number(limit) : undefined;
    const only = await this.servers.containerLimit(user.userId, servers);
    // The key also says what the caller is limited to: two of them share an answer only when they may see the same containers.
    const reach = only ? `${setKey([...only.servers])}/${setKey([...only.resources])}` : "";
    return this.coalescer.run(ckey("fleet", "hottest", lim ?? "", setKey(servers.flatMap((s) => [s.id, s.name])), reach), () =>
      this.containerMetrics.hottest(servers.map((s) => ({ id: s.id, name: s.name })), lim, only),
    );
  }

  @Post("cleanup-config")
  @HttpCode(200)
  @ApiZodBody(CleanupConfigBulkSchema)
  bulkCleanupConfig(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CleanupConfigBulkSchema)) body: CleanupConfigBulkInput,
  ) {
    return this.cleanup.setConfigBulk(user.userId, body.serverIds, body);
  }

  // Check OS package updates across many servers at once (each role-gated; non-writable skipped).
  @Post("updates/check")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(FleetPatchSchema)
  bulkCheckUpdates(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(FleetPatchSchema)) body: FleetPatchInput,
  ) {
    return this.patch.checkUpdatesBulk(user.userId, body.serverIds);
  }

  // The same check as a background job: answers at once with the job id; follow it with GET /fleet/jobs/:id (no proxy timeout).
  @Post("updates/check/start")
  @RequireScopes("deploy")
  @HttpCode(202)
  @ApiZodBody(FleetPatchSchema)
  startCheckUpdates(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(FleetPatchSchema)) body: FleetPatchInput,
  ) {
    return this.patch.startCheckJob(user.userId, body.serverIds);
  }

  // Apply OS package updates across many servers at once (scope "except-engine" keeps Docker running). Reboots are never automatic.
  @Post("updates/apply")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(FleetPatchApplySchema)
  bulkUpgradeAll(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(FleetPatchApplySchema)) body: FleetPatchApplyInput,
  ) {
    return this.patch.upgradeAllBulk(user.userId, body.serverIds, body.scope);
  }

  // The same apply as a background job (see updates/check/start).
  @Post("updates/apply/start")
  @RequireScopes("deploy")
  @HttpCode(202)
  @ApiZodBody(FleetPatchApplySchema)
  startUpgradeAll(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(FleetPatchApplySchema)) body: FleetPatchApplyInput,
  ) {
    return this.patch.startApplyJob(user.userId, body.serverIds, body.scope);
  }

  // The nightly update window of many servers at once: the same hour, in each server's own time zone (each role-gated; protected servers are left out).
  @Post("updates/window")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(FleetPatchWindowSchema)
  bulkPatchWindow(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(FleetPatchWindowSchema)) body: FleetPatchWindowInput,
  ) {
    return this.patch.setWindowBulk(user.userId, body.serverIds, body);
  }

  // Scan many servers as a background job; each report is stored as a single scan stores it. Non-writable servers are skipped.
  @Post("scan/start")
  @RequireScopes("deploy")
  @HttpCode(202)
  @ApiZodBody(FleetPatchSchema)
  startScan(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(FleetPatchSchema)) body: FleetPatchInput,
  ) {
    return this.runs.startScan(user.userId, body.serverIds);
  }

  // "Clean now" of one server (or the approval of its waiting preview) as a background job with docker's output as it comes.
  @Post("cleanup/start")
  @RequireScopes("deploy")
  @HttpCode(202)
  @ApiZodBody(CleanupStartSchema)
  startCleanup(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CleanupStartSchema)) body: CleanupStartInput,
  ) {
    return this.runs.startCleanup(user.userId, body.serverId, body.preparedAt);
  }

  // The caller's own fleet jobs of the last week (summaries only), so a run can be found again after its window was closed.
  @Get("jobs")
  listJobs(@CurrentUser() user: AuthUser) {
    return this.jobs.list(user.userId);
  }

  // A fleet job's live state: one line per server (pending / running / done / failed / halted) and its result. Only its starter sees it, while
  // they may still operate its servers.
  @Get("jobs/:id")
  getJob(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.runs.getJob(user.userId, id);
  }

  // Stop a running job: servers that have not started are left out, the ones at work finish. Asking twice is fine. Answers the job.
  @Post("jobs/:id/stop")
  @RequireScopes("deploy")
  @HttpCode(200)
  stopJob(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.runs.stopJob(user.userId, id);
  }
}
