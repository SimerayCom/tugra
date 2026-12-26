import { queryFlag } from "../common/query-flag";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Sse,
  UseGuards,
  type MessageEvent,
} from "@nestjs/common";
import { BUILD_SLOTS_MAX } from "../applications/build-slots";
import { BUILD_FLOOR_MIB, BUILD_LIMIT_MAX_MIB } from "../deploy/build-cap";
import { z } from "zod";
import { filter, from, interval, map, merge, mergeMap, takeUntil, type Observable } from "rxjs";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { publicUrlFrom, type ReqLike } from "../common/hub-url";
import { ServerStatus } from "@prisma/client";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { Paginated } from "../common/pagination.decorator";
import { SetTagsSchema, type SetTagsInput } from "../common/tags";
import { isValidIana } from "../common/timezone";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { parseDate, str } from "../audit/audit.controller";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { MetricsService } from "../metrics/metrics.service";
import { MetricsLiveService } from "../metrics/metrics-live.service";
import { ContainerMetricsService, withinLimit } from "../metrics/container-metrics.service";
import { ReadCoalescer, ckey } from "../common/read-coalescer";
import { ServersService, ServerViewSchema } from "./servers.service";
import { ServerTeamTransferService } from "./server-team-transfer.service";
import {
  CreateServerInput,
  CreateServerSchema,
  CreateServersBulkInput,
  CreateServersBulkSchema,
  BulkCapabilitiesInput,
  BulkCapabilitiesSchema,
  NetworkSettingsInput,
  NetworkSettingsSchema,
  SetCapabilitiesInput,
  SetCapabilitiesSchema,
  TransferServerInput,
  TransferServerSchema,
  TransferServersBulkInput,
  TransferServersBulkSchema,
} from "./dto/servers.schemas";

// trim() first so a whitespace-only name fails min(1) instead of persisting a blank name.
const RenameServerSchema = z.object({ name: z.string().trim().min(1).max(100) });

// Operator metadata: a free-text note + an IANA timezone (validated at runtime). null clears either.
const SetServerDetailsSchema = z
  .object({
    description: z.string().trim().max(1000).nullable().optional(),
    timezone: z.string().trim().max(64).nullable().optional().refine((tz) => tz == null || isValidIana(tz), "invalid IANA timezone"),
  })
  .refine((d) => d.description !== undefined || d.timezone !== undefined, { message: "provide description and/or timezone" });

/** The upper limit of image builds this server runs at once (1..8), or null for automatic (by free memory and each build's measured need). */
const SetBuildLimitsSchema = z
  .object({
    maxConcurrentBuilds: z.number().int().min(1).max(BUILD_SLOTS_MAX).nullable().optional(),
    /** MiB for all builds together; null = automatic. */
    buildMemoryLimitMb: z.number().int().min(BUILD_FLOOR_MIB).max(BUILD_LIMIT_MAX_MIB).nullable().optional(),
  })
  .refine((b) => b.maxConcurrentBuilds !== undefined || b.buildMemoryLimitMb !== undefined, { message: "nothing to change" });
const SetProtectionSchema = z.object({ bulkProtected: z.boolean() });

@ApiTags("servers")
@ApiSecurity("pat")
@Controller("servers")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ServersController {
  constructor(
    private readonly servers: ServersService,
    private readonly teamTransfer: ServerTeamTransferService,
    private readonly metrics: MetricsService,
    private readonly metricsLive: MetricsLiveService,
    private readonly containerMetrics: ContainerMetricsService,
    private readonly coalescer: ReadCoalescer,
  ) {}

  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get()
  @ApiZodResponse(ServerViewSchema, { isArray: true })
  @Paginated()
  list(
    @CurrentUser() user: AuthUser,
    @Query("teamId") teamId?: string,
    @Query("status") status?: ServerStatus,
    @Query("q") q?: string,
  ) {
    // Shared ~1.5 s between concurrent pollers; keyed by the USER (the visible set differs per caller).
    return this.coalescer.run(ckey("servers", "list", user.userId, teamId ?? "", status ?? "", q ?? ""), () => this.servers.listForUser(user.userId, { teamId, status, q }));
  }

  @Get(":id")
  @ApiZodResponse(ServerViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.servers.getForUser(user.userId, id);
  }

  // This server's audit history (every actor; team membership gates it). Optional ?action=&from=&to=&cursor=.
  @Get(":id/audit")
  listAudit(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("cursor") cursor?: string,
    @Query("action") action?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.servers.listAudit(user.userId, id, { cursor: str(cursor), action: str(action), from: parseDate(from), to: parseDate(to) });
  }

  @Get(":id/metrics")
  async getMetrics(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("limit") limit?: string,
    @Query("range") range?: string,
  ) {
    await this.servers.getForUser(user.userId, id); // authz: membership check
    // range → history (raw ≤24h / rollup 7d, LTTB); no range → live last-N (SSE-backed tab).
    return range ? this.metrics.history(id, range) : this.metrics.recent(id, limit ? Number(limit) : 60);
  }

  /** Live inventory of every container on this host (Tugra + others) with its latest stats; a member who reaches only some projects gets the
   *  containers of those. One they may not see answers like a name nothing ever ran under. */
  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get(":id/metrics/containers")
  async serverContainers(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("name") name?: string, @Query("range") range?: string) {
    const server = await this.servers.getForUser(user.userId, id); // authz: membership check (read-level), never cached
    const only = await this.servers.containerLimit(user.userId, [server]);
    // `name`: one container's history over `range` (what an outside dashboard charts); a docker name, nothing else is read
    if (name !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) throw new BadRequestException("name must be a container name");
      // By the name alone: one an app brought itself may have been another project's before (the app's own page reads those with their dates).
      if (!withinLimit(only, id, name)) return { containers: [] };
      return this.containerMetrics.forApp(id, name, range);
    }
    // The answer is shared by everyone who may open the server, so the limit is applied to it here and never inside.
    const all = await this.coalescer.run(ckey("servers", "ctr", id), () => this.containerMetrics.forServer(id));
    return only ? { ...all, containers: all.containers.filter((c) => withinLimit(only, id, c.name, c.resourceId)) } : all;
  }

  /**
   * Live metrics stream (SSE). Pushes each sample the agent publishes instead of
   * polling; a periodic ping keeps the connection warm behind idle proxies. The
   * client still seeds history from GET :id/metrics and heals via a slow refetch.
   */
  @Sse(":id/metrics/stream")
  streamMetrics(@CurrentUser() user: AuthUser, @Param("id") id: string): Observable<MessageEvent> {
    return from(this.servers.getForUser(user.userId, id)).pipe(
      mergeMap(() =>
        merge(
          this.metricsLive
            .subscribe(id)
            .pipe(map((sample) => ({ data: JSON.stringify(sample) }) as MessageEvent)),
          interval(25_000).pipe(map(() => ({ data: JSON.stringify({ type: "ping" }) }) as MessageEvent)),
        ).pipe(
          // A team move ends every open stream at once; clients reconnect and are re-authorized against the new team.
          takeUntil(this.servers.teamChanged$().pipe(filter((moved) => moved === id))),
        ),
      ),
    );
  }

  @Post()
  @RequireScopes("write", "read:secrets") // the answer carries the enroll token
  @ApiZodBody(CreateServerSchema)
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateServerSchema)) body: CreateServerInput,
    @Req() req: ReqLike,
  ) {
    return this.servers.createServer(user.userId, body.name, body.teamId, publicUrlFrom(req));
  }

  // Fleet onboarding fan-out: add many servers to a team at once, each with its own install command.
  @Post("bulk")
  @RequireScopes("write", "read:secrets") // the answer carries the enroll token
  @ApiZodBody(CreateServersBulkSchema)
  createBulk(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateServersBulkSchema)) body: CreateServersBulkInput,
    @Req() req: ReqLike,
  ) {
    return this.servers.createServersBulk(user.userId, body.names, body.teamId, publicUrlFrom(req));
  }

  // Move many servers to one team (per-server results). Declared before the ":id" routes so "bulk" is never read as an id.
  @Post("bulk/team")
  @HttpCode(200)
  @ApiZodBody(TransferServersBulkSchema)
  transferBulk(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(TransferServersBulkSchema)) body: TransferServersBulkInput,
  ) {
    return this.teamTransfer.transferBulk(user.userId, body.serverIds, body.teamId);
  }

  // The teams this server may move to (those where the caller has servers:manage; every team for the instance owner).
  @Get(":id/team-targets")
  teamTargets(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.teamTransfer.listTargets(user.userId, id);
  }

  // Dry run of a team move: what blocks it, which links it would drop. Read-only despite the POST.
  @Post(":id/team/preview")
  @RequireScopes("read")
  @HttpCode(200)
  @ApiZodBody(TransferServerSchema)
  previewTeamMove(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(TransferServerSchema)) body: TransferServerInput,
  ) {
    return this.teamTransfer.preview(user.userId, id, body.teamId);
  }

  @Put(":id/team")
  @HttpCode(200)
  @ApiZodBody(TransferServerSchema)
  async changeTeam(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(TransferServerSchema)) body: TransferServerInput,
  ) {
    return { ok: true, ...(await this.teamTransfer.transfer(user.userId, id, body.teamId)) };
  }

  // The install command embeds the server enroll token — a bearer credential that lets its holder
  // enroll as this server (takeover). Reading it is a secret read; regenerating it also mutates.
  @Get(":id/install")
  @RequireScopes("read:secrets")
  getInstall(@CurrentUser() user: AuthUser, @Param("id") id: string, @Req() req: ReqLike) {
    return this.servers.getInstall(user.userId, id, publicUrlFrom(req));
  }

  @Post(":id/reissue")
  @RequireScopes("write", "read:secrets")
  @HttpCode(200)
  reissue(@CurrentUser() user: AuthUser, @Param("id") id: string, @Req() req: ReqLike) {
    return this.servers.reissueEnroll(user.userId, id, publicUrlFrom(req));
  }

  @Put(":id/tags")
  @HttpCode(200)
  @ApiZodBody(SetTagsSchema)
  async setTags(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetTagsSchema)) body: SetTagsInput,
  ) {
    await this.servers.setTags(user.userId, id, body.tags);
    return { ok: true };
  }

  @Put(":id/name")
  @HttpCode(200)
  @ApiZodBody(RenameServerSchema)
  async rename(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RenameServerSchema)) body: z.infer<typeof RenameServerSchema>,
  ) {
    await this.servers.rename(user.userId, id, body.name);
    return { ok: true };
  }

  @Put(":id/details")
  @HttpCode(200)
  @ApiZodBody(SetServerDetailsSchema)
  async setDetails(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetServerDetailsSchema)) body: z.infer<typeof SetServerDetailsSchema>,
  ) {
    await this.servers.setServerDetails(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/builds")
  @HttpCode(200)
  @ApiZodBody(SetBuildLimitsSchema)
  async setBuildSlots(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetBuildLimitsSchema)) body: z.infer<typeof SetBuildLimitsSchema>,
  ) {
    await this.servers.setBuildLimits(user.userId, id, body);
    return { ok: true };
  }

  /** Protect the server from fleet-wide operations (bulk commands, fleet OS updates, automatic cleanup, agent rollouts), or lift it. */
  @Put(":id/protection")
  @HttpCode(200)
  @ApiZodBody(SetProtectionSchema)
  async setProtection(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetProtectionSchema)) body: z.infer<typeof SetProtectionSchema>,
  ) {
    await this.servers.setBulkProtected(user.userId, id, body.bulkProtected);
    return { ok: true };
  }

  @Put(":id/network")
  @HttpCode(200)
  @ApiZodBody(NetworkSettingsSchema)
  async setNetwork(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(NetworkSettingsSchema)) body: NetworkSettingsInput,
  ) {
    await this.servers.setNetwork(user.userId, id, body);
    return { ok: true };
  }

  /** Grant/revoke opt-in capabilities (terminal, files, files_write, swarm) on many servers. Each server is checked
   *  against the caller's `servers:manage` on its own team and audited separately; results are per server. */
  @Post("capabilities/bulk")
  @HttpCode(200)
  @ApiZodBody(BulkCapabilitiesSchema)
  async setCapabilitiesBulk(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(BulkCapabilitiesSchema)) body: BulkCapabilitiesInput,
  ) {
    return { results: await this.servers.setCapabilitiesBulk(user.userId, body) };
  }

  @Put(":id/capabilities")
  @HttpCode(200)
  @ApiZodBody(SetCapabilitiesSchema)
  async setCapabilities(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetCapabilitiesSchema)) body: SetCapabilitiesInput,
  ) {
    await this.servers.setCapabilities(user.userId, id, body.capabilities);
    return { ok: true };
  }

  @Delete(":id")
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("destroyVm") destroyVm?: string, @Query("gone") gone?: string) {
    const left = await this.servers.deleteForUser(user.userId, id, { destroyVm: queryFlag(destroyVm), gone: queryFlag(gone) });
    return { ok: true, ...left };
  }
}
