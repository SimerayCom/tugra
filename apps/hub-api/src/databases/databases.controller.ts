import { queryFlag } from "../common/query-flag";
import { iconCacheControl, type HeaderSink } from "../common/icon-cache";
import { Body, Controller, Delete, Get, Header, HttpCode, type MessageEvent, Param, Post, Put, Query, Sse, StreamableFile, UseGuards, UseInterceptors, Res } from "@nestjs/common";
import type { ServerResponse } from "node:http";
import { sendLogDownload } from "../common/log-download";
import { Observable } from "rxjs";
import { map } from "rxjs/operators";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { Paginated } from "../common/pagination.decorator";
import { SetTagsSchema, type SetTagsInput } from "../common/tags";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { parseDate, str } from "../audit/audit.controller";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { ProjectTokenAccess } from "../api-tokens/project-token";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { RedactSecretsInterceptor } from "../api-tokens/redact-secrets.interceptor";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { DatabasesService, DatabaseViewSchema, CloneDatabaseResponseSchema } from "./databases.service";
import { DatabaseLogStreamGuard } from "./log-stream.guard";
import { assertEdition } from "../common/edition";
import {
  CloneDatabaseInput,
  CloneDatabaseSchema,
  ResetDatabaseInput,
  ResetDatabaseSchema,
  CreateDatabaseInput,
  CreateDatabaseSchema,
  SetDatabaseEnvInput,
  SetDatabaseEnvSchema,
  SetDatabaseConfigFileInput,
  SetDatabaseConfigFileSchema,
  DatabaseConfigFileSchema,
  SetDatabaseConfigFileResultSchema,
  SetDatabaseVolumesInput,
  SetDatabaseVolumesSchema,
  RenameInput,
  RenameSchema,
  SetIconInput,
  SetIconSchema,
  SetIconKeyInput,
  SetIconKeySchema,
  SetDatabaseLimitsInput,
  SetDatabaseLimitsSchema,
  SetDatabasePortInput,
  SetDatabasePortSchema,
  SetEnvironmentInput,
  SetEnvironmentSchema,
  MoveDatabaseServerInput,
  MoveDatabaseServerSchema,
} from "./dto";

@ApiTags("databases")
@ApiSecurity("pat")
@Controller("databases")
@UseGuards(ApiAuthGuard, ScopesGuard)
@UseInterceptors(new RedactSecretsInterceptor(["password", "connectionUri", "publicUri", "username", "internalHost"], { kind: "database.credentials", field: "password" }))
export class DatabasesController {
  constructor(private readonly databases: DatabasesService) {}

  @Get()
  @ProjectTokenAccess({ view: "database" })
  @ApiZodResponse(DatabaseViewSchema, { isArray: true })
  @Paginated()
  list(@CurrentUser() user: AuthUser, @Query("q") q?: string) {
    return this.databases.list(user.userId, q);
  }

  @Post()
  @ApiZodBody(CreateDatabaseSchema)
  @ApiZodResponse(DatabaseViewSchema, { status: 201 })
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateDatabaseSchema)) body: CreateDatabaseInput,
  ) {
    if (body.passwordFrom) assertEdition("pro"); // using a secret store is Pro, as for an app's binding
    return this.databases.create(user.userId, body);
  }

  @Get(":id")
  @ProjectTokenAccess({ view: "database" })
  @ApiZodResponse(DatabaseViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.databases.get(user.userId, id);
  }

  // This database's audit history (every actor; membership + per-resource access gate it). ?action=&from=&to=&cursor=.
  @Get(":id/audit")
  listAudit(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("cursor") cursor?: string,
    @Query("action") action?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.databases.listAudit(user.userId, id, { cursor: str(cursor), action: str(action), from: parseDate(from), to: parseDate(to) });
  }

  @Post(":id/provision")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(DatabaseViewSchema)
  provision(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.databases.provision(user.userId, id);
  }

  @Post(":id/stop")
  @RequireScopes("deploy")
  @HttpCode(200)
  async stop(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.databases.stop(user.userId, id);
    return { ok: true };
  }

  /**
   * Live database-log follow (SSE). Writer-only; logs may contain credentials. The guard authorizes
   * BEFORE @Sse commits a 200 stream so a rejection surfaces as a real HTTP status (403/503).
   */
  @Sse(":id/logs/stream")
  @RequireScopes("read:secrets") // live database logs may contain secrets
  @UseGuards(DatabaseLogStreamGuard)
  async streamLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("tail") tail?: string,
    @Query("follow") follow?: string,
    @Query("since") since?: string,
    @Query("search") search?: string,
  ): Promise<Observable<MessageEvent>> {
    const stream = await this.databases.streamLogs(user.userId, id, {
      tail: tail ? Number(tail) : undefined,
      follow: follow !== "0",
      since,
      search,
    });
    return stream.pipe(map((event) => ({ data: JSON.stringify(event) }) as MessageEvent));
  }

  /** The whole database container log as a file (writer-only), streamed; `.log`, or `.log.gz` when it is long. */
  @Get(":id/logs/download")
  @RequireScopes("read:secrets") // exported logs may contain secrets
  async downloadLogs(@CurrentUser() user: AuthUser, @Param("id") id: string, @Res() res: ServerResponse, @Query("since") since?: string): Promise<void> {
    const { stream, name } = await this.databases.downloadLogs(user.userId, id, { since });
    sendLogDownload(res, stream, name);
  }

  /** Per-container metrics history for the database's Metrics tab (read-level). */
  @Get(":id/metrics/containers")
  containerMetrics(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("range") range?: string,
  ) {
    return this.databases.containerMetrics(user.userId, id, range);
  }

  @Put(":id/environment")
  @HttpCode(200)
  @ApiZodBody(SetEnvironmentSchema)
  async setEnvironment(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetEnvironmentSchema)) body: SetEnvironmentInput,
  ) {
    await this.databases.setEnvironment(user.userId, id, body.environmentId);
    return { ok: true };
  }

  // Move the database to another server in the same team. Safe only before first deploy (NEW) — the service
  // refuses a provisioned database (its data can't cross servers; back up + restore to a new DB instead).
  @Put(":id/server")
  @HttpCode(200)
  @ApiZodBody(MoveDatabaseServerSchema)
  async moveToServer(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(MoveDatabaseServerSchema)) body: MoveDatabaseServerInput,
  ) {
    await this.databases.moveToServer(user.userId, id, body.serverId);
    return { ok: true };
  }

  @Put(":id/tags")
  @HttpCode(200)
  @ApiZodBody(SetTagsSchema)
  async setTags(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetTagsSchema)) body: SetTagsInput,
  ) {
    await this.databases.setTags(user.userId, id, body.tags);
    return { ok: true };
  }

  @Put(":id/limits")
  @HttpCode(200)
  @ApiZodBody(SetDatabaseLimitsSchema)
  async setLimits(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDatabaseLimitsSchema)) body: SetDatabaseLimitsInput,
  ) {
    await this.databases.setLimits(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/name")
  @HttpCode(200)
  @ApiZodBody(RenameSchema)
  async rename(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RenameSchema)) body: RenameInput,
  ) {
    await this.databases.rename(user.userId, id, body.name);
    return { ok: true };
  }

  // A database's user-set container env vars. Sensitive (values may be secrets): the service is writer-only
  // and the GET needs the read:secrets scope, exactly like the app env endpoints.
  @Get(":id/env")
  @RequireScopes("read:secrets")
  getEnv(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.databases.getEnv(user.userId, id);
  }

  @Put(":id/env")
  @HttpCode(200)
  @ApiZodBody(SetDatabaseEnvSchema)
  async setEnv(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDatabaseEnvSchema)) body: SetDatabaseEnvInput,
  ) {
    await this.databases.setEnv(user.userId, id, body.env);
    return { ok: true };
  }

  // The custom engine config file. The text can hold secrets (a `requirepass`, TLS key paths), so the GET needs read:secrets like
  // the env endpoints; both are writer-gated ("databases" permission) in the service. Applying it is a (re)provision.
  @Get(":id/config-file")
  @RequireScopes("read:secrets")
  @ApiZodResponse(DatabaseConfigFileSchema)
  getConfigFile(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.databases.getConfigFile(user.userId, id);
  }

  @Put(":id/config-file")
  @HttpCode(200)
  @ApiZodBody(SetDatabaseConfigFileSchema)
  @ApiZodResponse(SetDatabaseConfigFileResultSchema)
  setConfigFile(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDatabaseConfigFileSchema)) body: SetDatabaseConfigFileInput,
  ) {
    return this.databases.setConfigFile(user.userId, id, body.content);
  }

  // Extra persistent volumes for this database (names + absolute container paths). Writer-gated; not secret,
  // so they ride on the read-level database view rather than a dedicated secret-scoped GET.
  @Put(":id/volumes")
  @HttpCode(200)
  @ApiZodBody(SetDatabaseVolumesSchema)
  async setVolumes(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDatabaseVolumesSchema)) body: SetDatabaseVolumesInput,
  ) {
    await this.databases.setVolumes(user.userId, id, body.volumes);
    return { ok: true };
  }

  @Post(":id/reset")
  @RequireScopes("delete") // drops the data, as a delete does
  @HttpCode(200)
  @ApiZodBody(ResetDatabaseSchema)
  @ApiZodResponse(DatabaseViewSchema)
  reset(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(ResetDatabaseSchema)) body: ResetDatabaseInput) {
    return this.databases.reset(user.userId, id, body.confirm);
  }

  @Post(":id/clone")
  @ApiZodBody(CloneDatabaseSchema)
  @ApiZodResponse(CloneDatabaseResponseSchema, { status: 201 })
  async clone(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CloneDatabaseSchema)) body: CloneDatabaseInput,
  ) {
    return this.databases.clone(user.userId, id, body);
  }

  @Put(":id/port")
  @HttpCode(200)
  @ApiZodBody(SetDatabasePortSchema)
  async setPort(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDatabasePortSchema)) body: SetDatabasePortInput,
  ) {
    await this.databases.setPort(user.userId, id, body.hostPort);
    return { ok: true };
  }

  @Delete(":id")
  @RequireScopes("delete") // a resource delete a delete-scoped token may do (admin still passes); other deletes need admin
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("keepVolume") keepVolume?: string) {
    await this.databases.remove(user.userId, id, { keepVolume: queryFlag(keepVolume) });
    return { ok: true };
  }

  /**
   * The database's custom icon as a raw PNG (read-level; 404 when none). Served from our own origin, locked
   * down with a fixed image/png type, nosniff and a strict CSP. Cache-bust with ?v=<iconUpdatedAt>.
   */
  @Get(":id/icon")
  @Header("X-Content-Type-Options", "nosniff")
  @Header("Content-Security-Policy", "default-src 'none'; sandbox")
  async getIcon(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("v") v: string | undefined, @Res({ passthrough: true }) res: HeaderSink): Promise<StreamableFile> {
    const icon = await this.databases.getIcon(user.userId, id);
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
    await this.databases.setIcon(user.userId, id, body.data);
    return { ok: true };
  }

  @Put(":id/icon-key")
  @HttpCode(200)
  @ApiZodBody(SetIconKeySchema)
  async setIconKey(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetIconKeySchema)) body: SetIconKeyInput,
  ) {
    await this.databases.setIconKey(user.userId, id, body.iconKey);
    return { ok: true };
  }

  @Delete(":id/icon")
  @RequireScopes("write") // removing a cosmetic icon is a write op, not a destructive admin one
  @HttpCode(200)
  async deleteIcon(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.databases.deleteIcon(user.userId, id);
    return { ok: true };
  }
}
