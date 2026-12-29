import { queryFlag } from "../common/query-flag";
import { iconCacheControl, type HeaderSink } from "../common/icon-cache";
import { Body, Controller, Delete, Get, Header, NotFoundException, Headers, HttpCode, type MessageEvent, Param, Post, Put, Query, Sse, StreamableFile, UseGuards, UseInterceptors, Res } from "@nestjs/common";
import type { ServerResponse } from "node:http";
import { sendLogDownload } from "../common/log-download";
import { concat, EMPTY, from, map, mergeMap, type Observable } from "rxjs";
import { SkipThrottle } from "@nestjs/throttler";
import { ApiTags, ApiSecurity, ApiHeader, ApiQuery } from "@nestjs/swagger";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { Paginated } from "../common/pagination.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { parseDate, str } from "../audit/audit.controller";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { assertScopes, ScopesGuard } from "../api-tokens/scopes.guard";
import { ProjectTokenAccess } from "../api-tokens/project-token";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { canReadSecrets } from "../api-tokens/scopes";
import { RedactSecretsInterceptor } from "../api-tokens/redact-secrets.interceptor";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { SetTagsSchema, type SetTagsInput } from "../common/tags";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { AnalysisPreviewSchema, AnalyzeDeploymentSchema, type AnalyzeDeploymentInput } from "./deployment-analysis";
import { DeploymentFailureSchema } from "./deployment-failure";
import { ArchivedDeploymentLogSchema, ArchivedDeploymentRowSchema, DeploymentDetailSchema, DeploymentRowSchema, toPublicDeployment } from "./deployment-view";
import { ApplicationsService, AppViewSchema, CloneAppResultSchema, GitSshKeyResultSchema, DomainViewSchema } from "./applications.service";
import { ImageUpdateCheckResultSchema } from "./image-update";
import { ComposePreviewResultSchema } from "../deploy/compose-preview";
import { AppDatabaseLinksService } from "./app-database-links.service";
import { AppSecretRefsService } from "./app-secret-refs.service";
import { DeploymentLogsService } from "./deployment-logs.service";
import { LOG_SOURCES, LogContextSchema, LogSearchSchema } from "./log-search";
import { FaviconService } from "./favicon.service";
import { CreateSecretRefInput, CreateSecretRefSchema, SecretPathFieldsInput, SecretPathFieldsSchema } from "../secret-providers/dto";
import { RequireEdition, RequireEditionGuard } from "../common/edition";
import { ContainerLogStreamGuard } from "./log-stream.guard";
import {
  CreateAppInput,
  CreateAppSchema,
  LinkDatabaseInput,
  LinkDatabaseSchema,
  DeployInput,
  DeploySchema,
  FromTemplateInput,
  FromTemplateSchema,
  PreviewConfigInput,
  PreviewConfigSchema,
  RenameInput,
  RenameSchema,
  SetDescriptionInput,
  SetDescriptionSchema,
  SetIconInput,
  SetIconSchema,
  SetIconKeyInput,
  SetIconKeySchema,
  SetBuildArgsInput,
  SetBuildArgsSchema,
  SetBuildSecretsInput,
  SetBuildSecretsSchema,
  MoveBuildArgsSchema,
  type MoveBuildArgsInput,
  SetComposeFileInput,
  SetComposeFileSchema,
  SetSourceInput,
  SetSourceSchema,
  SetBuildInput,
  SetBuildSchema,
  SetWatchPathsInput,
  SetWatchPathsSchema,
  SetAutoDeployInput,
  SetAutoDeploySchema,
  SetReadOnlyRootfsSchema,
  type SetReadOnlyRootfsInput,
  SetImageUpdateCheckInput,
  SetImageUpdateCheckSchema,
  SetContainerPortInput,
  SetContainerPortSchema,
  SetExtraPortsInput,
  SetExtraPortsSchema,
  SetHostPortBindInput,
  SetHostPortBindSchema,
  SetNetworkAliasesInput,
  SetNetworkAliasesSchema,
  SetNetworksInput,
  SetNetworksSchema,
  SetBasicAuthInput,
  SetBasicAuthSchema,
  SetRedirectsInput,
  SetRedirectsSchema,
  SetRestartPolicyInput,
  SetRestartPolicySchema,
  SetConfigMountContentInput,
  SetConfigMountContentSchema,
  SetDockerOptionsInput,
  SetDockerOptionsSchema,
  SetCustomLabelsInput,
  SetCustomLabelsSchema,
  AppLabelsViewSchema,
  SetDeployHooksInput,
  SetDeployHooksSchema,
  SetContainerCommandInput,
  SetContainerCommandSchema,
  SetCredentialsInput,
  SetCredentialsSchema,
  SetEnvInput,
  SetEnvSchema,
  EnvFlagsResponseSchema,
  SetDomainInput,
  SetDomainSchema,
  SetExtraDomainsInput,
  SetExtraDomainsSchema,
  SetServiceDomainsInput,
  SetServiceDomainsSchema,
  SetComposeNetworksInput,
  SetComposeNetworksSchema,
  AutoSetupDomainSchema,
  AutoSetupDomainInput,
  ExposeInput,
  ExposeSchema,
  SetDomainOptionsInput,
  SetDomainOptionsSchema,
  SetCustomCertInput,
  SetCustomCertSchema,
  CloneAppInput,
  CloneAppSchema,
  SetEnvironmentInput,
  SetEnvironmentSchema,
  SetLimitsInput,
  SetLimitsSchema,
  SetHealthCheckInput,
  SetHealthCheckSchema,
  SetBuildConfigInput,
  SetBuildConfigSchema,
  SetClusterConfigInput,
  SetClusterConfigSchema,
  SetDeploySettingsInput,
  SetDeploySettingsSchema,
  SetPlacementInput,
  SetPlacementSchema,
  SetVolumesInput,
  SetVolumesSchema,
  SetHostMountsInput,
  SetHostMountsSchema,
  AppRuntimeStateSchema,
  AppPendingChangesSchema,
} from "./dto";

@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps")
@UseGuards(ApiAuthGuard, ScopesGuard)
@UseInterceptors(new RedactSecretsInterceptor(["webhookSecret", "inlineDockerfile", "customLabels"]))
export class ApplicationsController {
  constructor(
    private readonly apps: ApplicationsService,
    private readonly dbLinks: AppDatabaseLinksService,
    private readonly secretRefs: AppSecretRefsService,
    private readonly favicons: FaviconService,
    private readonly deploymentLogs: DeploymentLogsService,
  ) {}

  /** A deployment row as an action answers it: without read:secrets its log and commit subject are masked, like the deployment list. */
  private actionRow(user: AuthUser, id: string, row: Parameters<typeof toPublicDeployment>[0]) {
    const shown = toPublicDeployment(row);
    return canReadSecrets(user.scopes) ? shown : this.deploymentLogs.actionRow(id, shown);
  }

  @Get()
  @ProjectTokenAccess({ view: "application" })
  @ApiZodResponse(AppViewSchema, { isArray: true })
  @Paginated()
  list(@CurrentUser() user: AuthUser, @Query("q") q?: string) {
    return this.apps.list(user.userId, q);
  }

  // NOTE: must precede `@Get(":id")` so "templates" isn't matched as an app id.
  @Get("templates")
  listTemplates() {
    return this.apps.listTemplates();
  }

  // Install-form manifest for one template (typed fields + exposure; secret values / raw compose never
  // leak — pass ?serverId= to get the compose when you can write to that server's team). Also precedes
  // `@Get(":id")` (its first segment is the literal "templates").
  @Get("templates/:slug")
  templateManifest(
    @CurrentUser() user: AuthUser,
    @Param("slug") slug: string,
    @Query("serverId") serverId?: string,
  ) {
    return this.apps.getTemplateManifest(user.userId, slug, serverId);
  }

  // Likewise precedes `@Get(":id")` — central domain + live SSL overview.
  @Get("domains")
  @ApiZodResponse(DomainViewSchema, { isArray: true })
  @Paginated()
  listDomains(@CurrentUser() user: AuthUser, @Query("q") q?: string) {
    return this.apps.listDomains(user.userId, q);
  }

  @Post("templates/:slug")
  @HttpCode(201)
  @ApiZodBody(FromTemplateSchema)
  @ApiZodResponse(AppViewSchema, { status: 201 })
  fromTemplate(
    @CurrentUser() user: AuthUser,
    @Param("slug") slug: string,
    @Body(new ZodValidationPipe(FromTemplateSchema)) body: FromTemplateInput,
  ) {
    if (body.deploy) assertScopes(user.scopes, ["write", "deploy"]); // creating is `write`; starting it is `deploy`, as on every other route
    return this.apps.createFromTemplate(user.userId, slug, body);
  }

  @Post()
  @ApiZodBody(CreateAppSchema)
  @ApiZodResponse(AppViewSchema, { status: 201 })
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateAppSchema)) body: CreateAppInput,
  ) {
    if (body.deploy) assertScopes(user.scopes, ["write", "deploy"]);
    return this.apps.create(user.userId, body);
  }

  @Get(":id")
  @ProjectTokenAccess({ view: "application" })
  @ApiZodResponse(AppViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.get(user.userId, id);
  }

  @Get(":id/deployments")
  @ProjectTokenAccess({ logs: true, view: "deployment" })
  @RequireScopes("read:logs") // build/deploy logs: raw with read:secrets, secrets masked with read:logs alone
  @ApiZodResponse(DeploymentRowSchema, { isArray: true })
  @ApiQuery({ name: "slim", required: false, schema: { type: "string", enum: ["0", "1", "true", "false"] }, description: "1/true omits each row's logs (the panel's list view)." })
  deployments(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("slim") slim?: string) {
    // ?slim=1 omits each row's `logs` (the panel's list view; the detail endpoint serves one row's full log).
    const opts = { slim: queryFlag(slim) || queryFlag(slim) };
    return canReadSecrets(user.scopes) ? this.apps.deployments(user.userId, id, opts) : this.deploymentLogs.deployments(user.userId, id, opts);
  }

  // The source platform's deployment history a move kept (no log text in the list: readable with the plain read scope).
  @Get(":id/archived-deployments")
  @RequireScopes("read")
  @ApiZodResponse(ArchivedDeploymentRowSchema, { isArray: true })
  archivedDeployments(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.archivedDeployments(user.userId, id);
  }

  @Get(":id/archived-deployments/:depId/log")
  @RequireScopes("read:logs") // a kept build log: raw with read:secrets, masked with read:logs alone, like Tugra's own
  @ApiZodResponse(ArchivedDeploymentLogSchema)
  archivedDeploymentLog(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("depId") depId: string) {
    return canReadSecrets(user.scopes) ? this.apps.archivedDeploymentLog(user.userId, id, depId) : this.deploymentLogs.archivedDeploymentLog(user.userId, id, depId);
  }

  /** Why a failed deployment failed, in the terms the panel shows: a cause, the lines that say so, what serves now. */
  @Get(":id/deployments/:depId/failure")
  @RequireScopes("read:logs") // the quoted lines are always masked, so read:secrets changes nothing here
  @ApiZodResponse(DeploymentFailureSchema)
  deploymentFailure(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("depId") depId: string) {
    return this.deploymentLogs.failure(user.userId, id, depId);
  }

  /** What an AI analysis of this deployment would send, and to whom. Nothing is sent or stored; `analyze` asks for the digest of this answer. */
  @Get(":id/deployments/:depId/analysis-preview")
  @Header("Cache-Control", "no-store")
  @RequireScopes("read:logs") // the text is always masked, so read:secrets changes nothing here
  @ApiZodResponse(AnalysisPreviewSchema)
  analysisPreview(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("depId") depId: string) {
    return this.deploymentLogs.analysisPreview(user.userId, id, depId);
  }

  @Post(":id/deployments/:depId/analyze")
  @HttpCode(200)
  @ApiZodBody(AnalyzeDeploymentSchema, { required: false })
  @RequireScopes("write", "read:secrets") // the log is masked before it is sent, but the summary can still name what a mask does not know
  analyzeDeployment(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("depId") depId: string,
    @Body(new ZodValidationPipe(AnalyzeDeploymentSchema.optional())) dto?: AnalyzeDeploymentInput,
  ) {
    return this.deploymentLogs.analyze(user.userId, id, depId, dto?.digest);
  }

  @Get(":id/containers")
  listContainers(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.listContainers(user.userId, id);
  }

  @Get(":id/pending-changes")
  @ApiZodResponse(AppPendingChangesSchema)
  pendingChanges(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    // read-level: only a state is returned, never a value or a field name
    return this.apps.pendingChanges(user.userId, id);
  }

  @Get(":id/runtime-state")
  @ApiZodResponse(AppRuntimeStateSchema)
  runtimeState(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    // Read-level (any team member). The raw pre-crash log tail is gated inside the service to callers who
    // may read secrets AND hold apps:config; everyone else gets logTail:null + logRedacted:true.
    return this.apps.runtimeState(user.userId, id, canReadSecrets(user.scopes));
  }

  @Get(":id/cluster-status")
  clusterStatus(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.clusterStatus(user.userId, id);
  }

  @Get(":id/logs")
  @ProjectTokenAccess({ logs: true })
  @RequireScopes("read:logs") // container logs: raw with read:secrets, the app's secret values masked with read:logs alone
  appLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("tail") tail?: string,
  ) {
    return this.apps.appLogs(user.userId, id, tail ? Number(tail) : undefined, { mask: !canReadSecrets(user.scopes) });
  }

  /**
   * The app's logs across deploys and restarts (what its containers wrote is kept 7 days on its server): a time window, a literal text, the
   * newest N lines, each under the deployment it belongs to. `source`: `run` (default), `build` or `run,build`. `mask=1` hides secret values
   * from a caller who may read them. With hidden values a search for a text may leave out older lines of a very busy log.
   */
  @Get(":id/logs/history")
  @ProjectTokenAccess({ logs: true })
  @RequireScopes("read:logs") // stored logs: raw with read:secrets, the app's secret values masked with read:logs alone
  @ApiZodResponse(LogSearchSchema)
  @ApiQuery({ name: "since", required: false })
  @ApiQuery({ name: "until", required: false })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "limit", required: false })
  @ApiQuery({ name: "source", required: false })
  @ApiQuery({ name: "deployment", required: false })
  @ApiQuery({ name: "container", required: false })
  @ApiQuery({ name: "mask", required: false })
  appLogHistory(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("since") since?: string,
    @Query("until") until?: string,
    @Query("q") q?: string,
    @Query("limit") limit?: string,
    @Query("source") source?: string,
    @Query("deployment") deployment?: string,
    @Query("container") container?: string,
    @Query("mask") mask?: string,
  ) {
    const asked = (source ?? "").split(",");
    const sources = LOG_SOURCES.filter((s) => asked.includes(s));
    return this.deploymentLogs.search(
      user.userId,
      id,
      { since, until, q, limit: limit ? Number(limit) : undefined, sources: sources.length ? sources : ["run"], deployment: deployment || undefined, container: container || undefined },
      { mask: queryFlag(mask) || !canReadSecrets(user.scopes) },
    );
  }

  /** The lines around one a log search found: `at` (its time, and `container` when the search had one), or `deployment` and `line` for a build line. */
  @Get(":id/logs/history/context")
  @RequireScopes("read:logs") // the same lines and the same masking as the search
  @ApiZodResponse(LogContextSchema)
  @ApiQuery({ name: "at", required: false })
  @ApiQuery({ name: "container", required: false })
  @ApiQuery({ name: "deployment", required: false })
  @ApiQuery({ name: "line", required: false })
  @ApiQuery({ name: "mask", required: false })
  appLogContext(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("at") at?: string,
    @Query("container") container?: string,
    @Query("deployment") deployment?: string,
    @Query("line") line?: string,
    @Query("mask") mask?: string,
  ) {
    return this.deploymentLogs.context(
      user.userId,
      id,
      { at: at || undefined, container: container || undefined, deployment: deployment || undefined, line: line && /^\d{1,7}$/.test(line) ? Number(line) : undefined },
      { mask: queryFlag(mask) || !canReadSecrets(user.scopes) },
    );
  }

  /** List files in one of the app's declared volumes (read-only metadata). */
  @Get(":id/files")
  @RequireScopes("read:secrets") // file listings may expose sensitive application data
  listFiles(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("volume") volume: string,
    @Query("path") path?: string,
  ) {
    return this.apps.listFiles(user.userId, id, volume, path ?? "");
  }

  /** Per-container metrics history for the app's Metrics tab (read-level). */
  @Get(":id/metrics/containers")
  containerMetrics(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("range") range?: string,
  ) {
    return this.apps.containerMetrics(user.userId, id, range);
  }

  /** Live build-log stream (SSE). Completes when no deploy is active. */
  @Sse(":id/deployments/stream")
  @RequireScopes("read:secrets") // live build logs may contain secrets
  streamLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
  ): Observable<MessageEvent> {
    return from(this.apps.streamLogs(user.userId, id)).pipe(
      mergeMap((sub) => (sub ? concat(from(sub.replay), sub.live) : EMPTY)),
      map((event) => ({ data: JSON.stringify(event) }) as MessageEvent),
    );
  }

  /** One deployment with its full log, diff and derived facts (detail page). Declared AFTER the SSE route
   *  above on purpose: an earlier `:depId` would capture "stream" and silently break live logs. */
  @Get(":id/deployments/:depId")
  @ProjectTokenAccess({ logs: true, view: "deployment" })
  @RequireScopes("read:logs") // the full build/deploy log: raw with read:secrets, secrets masked with read:logs alone
  @ApiZodResponse(DeploymentDetailSchema)
  deploymentDetail(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("depId") depId: string) {
    return canReadSecrets(user.scopes) ? this.apps.deploymentDetail(user.userId, id, depId) : this.deploymentLogs.deploymentDetail(user.userId, id, depId);
  }

  /**
   * Live container-log follow (SSE). Writer-only; `container` picks a compose service. The handler
   * is async and AWAITS the authz/resolution so a rejection surfaces as a real HTTP status (403/400/
   * 503) — NestJS only starts the SSE stream after the handler promise resolves.
   */
  @Sse(":id/logs/stream")
  @RequireScopes("read:secrets") // live container logs may contain secrets
  @UseGuards(ContainerLogStreamGuard) // authorize BEFORE @Sse commits a 200 stream (real 403/503)
  async streamContainerLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("container") container?: string,
    @Query("tail") tail?: string,
    @Query("follow") follow?: string,
    @Query("since") since?: string,
    @Query("search") search?: string,
  ): Promise<Observable<MessageEvent>> {
    const stream = await this.apps.streamContainerLogs(user.userId, id, {
      container,
      tail: tail ? Number(tail) : undefined,
      follow: follow !== "0",
      since,
      search,
    });
    return stream.pipe(map((event) => ({ data: JSON.stringify(event) }) as MessageEvent));
  }

  /** The whole container log as a file (writer-only), streamed as it arrives; `.log`, or `.log.gz` when it is long. `since` as the live view ("deploy" included). */
  @Get(":id/logs/download")
  @RequireScopes("read:secrets") // exported logs may contain secrets
  async downloadLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Res() res: ServerResponse,
    @Query("container") container?: string,
    @Query("since") since?: string,
  ): Promise<void> {
    const { stream, name } = await this.apps.downloadLogs(user.userId, id, { container, since });
    sendLogDownload(res, stream, name);
  }

  @Post(":id/deploy")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(DeploySchema)
  // Optional: a client MAY send Idempotency-Key for durable at-most-once enqueue; absent => today's behavior.
  // (@Headers("name") alone would be documented as required: true, which is wrong — this overrides it.)
  @ApiHeader({ name: "idempotency-key", required: false, description: "Durable at-most-once deploy enqueue key." })
  deploy(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(DeploySchema)) body: DeployInput,
    // Read the client Idempotency-Key straight from the request header (Node lowercases header names, so this is
    // the same name IdempotencyInterceptor reads). Independent of the interceptor: the interceptor is the fast
    // in-flight HTTP replay; this header also feeds the DURABLE (appId, idempotencyKey) enqueue backstop in the
    // service, which survives a Redis flush / hub crash. A blank/absent header → null key → today's behavior.
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.apps.deploy(user.userId, id, body, idempotencyKey).then((d) => this.actionRow(user, id, d));
  }

  // Cancel a deploy: a QUEUED one (CAS) or a RUNNING one (kills its build on the agent → CANCELLED). A swarm
  // rollout, or a RUNNING row with no in-flight command (e.g. orphaned by a hub restart), still 409s.
  @Post(":id/deployments/:depId/cancel")
  @RequireScopes("deploy")
  @HttpCode(200)
  cancelDeployment(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("depId") depId: string) {
    return this.apps.cancelDeployment(user.userId, id, depId).then((d) => this.actionRow(user, id, d));
  }

  @Get(":id/env")
  @RequireScopes("read:secrets")
  getEnv(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.readEnv(user.userId, id);
  }

  @Put(":id/env")
  @HttpCode(200)
  @ApiZodBody(SetEnvSchema)
  async setEnv(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetEnvSchema)) body: SetEnvInput,
  ) {
    await this.apps.writeEnv(user.userId, id, { env: body.env, writeOnly: body.writeOnly, remove: body.remove }, body.flags);
    return { ok: true };
  }

  @Get(":id/env-flags")
  @RequireScopes("read:secrets")
  @ApiZodResponse(EnvFlagsResponseSchema)
  getEnvFlags(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.getEnvFlags(user.userId, id);
  }

  @Get(":id/build-args")
  @RequireScopes("read:secrets")
  getBuildArgs(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.getBuildArgs(user.userId, id);
  }

  @Get(":id/build-secrets")
  @RequireScopes("read:secrets")
  getBuildSecrets(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.getBuildSecrets(user.userId, id);
  }

  // Database links: attach a managed DB so its connection URI is auto-injected into the app's env at
  // deploy. The list carries NO secrets (never the URI/host/password), so it needs no read:secrets scope.
  @Get(":id/database-links")
  listDatabaseLinks(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.dbLinks.list(user.userId, id);
  }

  @Post(":id/database-links")
  @HttpCode(201)
  @ApiZodBody(LinkDatabaseSchema)
  linkDatabase(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(LinkDatabaseSchema)) body: LinkDatabaseInput,
  ) {
    return this.dbLinks.create(user.userId, id, body);
  }

  @Delete(":id/database-links/:linkId")
  @HttpCode(200)
  async unlinkDatabase(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("linkId") linkId: string) {
    await this.dbLinks.remove(user.userId, id, linkId);
    return { ok: true };
  }

  // Secret refs: bind an external secret store value (Vault, Infisical) so it is fetched at deploy and injected
  // into the app's env. The list carries NO secret values (only the env var + locator), so no read:secrets
  // scope. BINDING a secret is Pro-gated (open-core governance); list + unbind stay open so a downgraded
  // instance can still see and remove bindings, and the deploy-time resolver keeps working.
  @Get(":id/secret-refs")
  listSecretRefs(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.secretRefs.list(user.userId, id);
  }

  @Post(":id/secret-refs")
  @HttpCode(201)
  @RequireEdition("pro")
  @UseGuards(RequireEditionGuard)
  @ApiZodBody(CreateSecretRefSchema)
  bindSecret(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CreateSecretRefSchema)) body: CreateSecretRefInput,
  ) {
    return this.secretRefs.create(user.userId, id, body);
  }

  // Field names of a secret, for a whole-path binding. Never a value. Gated like binding one.
  @Post(":id/secret-refs/fields")
  @HttpCode(200)
  @RequireEdition("pro")
  @UseGuards(RequireEditionGuard)
  @ApiZodBody(SecretPathFieldsSchema)
  secretPathFields(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SecretPathFieldsSchema)) body: SecretPathFieldsInput,
  ) {
    return this.secretRefs.fields(user.userId, id, body);
  }

  @Delete(":id/secret-refs/:refId")
  @HttpCode(200)
  async unbindSecret(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("refId") refId: string) {
    await this.secretRefs.remove(user.userId, id, refId);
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
    await this.apps.rename(user.userId, id, body.name);
    return { ok: true };
  }

  @Put(":id/description")
  @HttpCode(200)
  @ApiZodBody(SetDescriptionSchema)
  async setDescription(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDescriptionSchema)) body: SetDescriptionInput,
  ) {
    await this.apps.setDescription(user.userId, id, body.description);
    return { ok: true };
  }

  /**
   * The app's custom icon as a raw PNG for an <img> tag (read-level; 404 when none). Served from our own
   * origin, so it is locked down: a fixed image/png type, nosniff (no content-sniffing into HTML/script),
   * and a restrictive CSP as defense-in-depth. The client appends ?v=<iconUpdatedAt> to cache-bust it.
   */
  @Get(":id/icon")
  @Header("X-Content-Type-Options", "nosniff")
  @Header("Content-Security-Policy", "default-src 'none'; sandbox")
  async getIcon(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("v") v: string | undefined, @Res({ passthrough: true }) res: HeaderSink): Promise<StreamableFile> {
    const icon = await this.apps.getIcon(user.userId, id);
    // a URL with the icon's current version may be kept for a year (a new icon has a new URL); any other, a minute
    res.setHeader("Cache-Control", iconCacheControl(v, icon.version));
    return new StreamableFile(icon.data, { type: icon.mime });
  }

  /**
   * The favicon of the app's own domain, fetched and cached by the hub (the browser never contacts the site).
   * 404 when the app has no domain or its site has no usable icon; the client then falls back to another icon.
   */
  @Get(":id/favicon")
  @SkipThrottle() // one <img> per app on a list; a miss is not browser-cached, so the global limit would starve real API calls
  @Header("X-Content-Type-Options", "nosniff")
  @Header("Content-Security-Policy", "default-src 'none'; sandbox")
  @Header("Cache-Control", "private, max-age=86400")
  async getFavicon(@CurrentUser() user: AuthUser, @Param("id") id: string): Promise<StreamableFile> {
    const target = await this.apps.faviconTarget(user.userId, id);
    const icon = await this.favicons.get(target);
    if (!icon) throw new NotFoundException("no favicon");
    return new StreamableFile(icon.data, { type: icon.mime });
  }

  @Put(":id/icon-key")
  @HttpCode(200)
  @ApiZodBody(SetIconKeySchema)
  async setIconKey(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetIconKeySchema)) body: SetIconKeyInput,
  ) {
    await this.apps.setIconKey(user.userId, id, body.iconKey);
    return { ok: true };
  }

  @Put(":id/icon")
  @HttpCode(200)
  @ApiZodBody(SetIconSchema)
  async setIcon(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetIconSchema)) body: SetIconInput,
  ) {
    await this.apps.setIcon(user.userId, id, body.data);
    return { ok: true };
  }

  @Delete(":id/icon")
  @RequireScopes("write") // removing a cosmetic icon is a write op, not a destructive admin one (the DELETE default)
  @HttpCode(200)
  async deleteIcon(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.apps.deleteIcon(user.userId, id);
    return { ok: true };
  }

  @Put(":id/docker-options")
  @RequireScopes("deploy") // runs on the host at the next deploy: the same tier as running a deploy (or a scheduled task)
  @HttpCode(200)
  @ApiZodBody(SetDockerOptionsSchema)
  async setDockerOptions(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDockerOptionsSchema)) body: SetDockerOptionsInput,
  ) {
    await this.apps.setDockerOptions(user.userId, id, body.dockerOptions);
    return { ok: true };
  }

  // Per-app custom container labels. `{labels:{}}` is "Reset to defaults". Same guards as docker-options.
  @Put(":id/custom-labels")
  @HttpCode(200)
  @ApiZodBody(SetCustomLabelsSchema)
  async setCustomLabels(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetCustomLabelsSchema)) body: SetCustomLabelsInput,
  ) {
    await this.apps.setCustomLabels(user.userId, id, body);
    return { ok: true };
  }

  // Read-only view of every label Tugra applies + the custom ones (+ the reserved prefixes/limits for the editor).
  @Get(":id/labels")
  @RequireScopes("read:secrets") // custom label values can be tokens; the interceptor only nulls top-level fields
  @ApiZodResponse(AppLabelsViewSchema)
  getLabels(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.getAppLabels(user.userId, id);
  }

  @Put(":id/deploy-hooks")
  @RequireScopes("deploy") // runs on the host at the next deploy: the same tier as running a deploy (or a scheduled task)
  @HttpCode(200)
  @ApiZodBody(SetDeployHooksSchema)
  async setDeployHooks(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDeployHooksSchema)) body: SetDeployHooksInput,
  ) {
    await this.apps.setDeployHooks(user.userId, id, body.preDeployCommand, body.postDeployCommand, body.composeHookService);
    return { ok: true };
  }

  @Put(":id/container-command")
  @RequireScopes("deploy") // runs on the host at the next deploy: the same tier as running a deploy (or a scheduled task)
  @HttpCode(200)
  @ApiZodBody(SetContainerCommandSchema)
  async setContainerCommand(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetContainerCommandSchema)) body: SetContainerCommandInput,
  ) {
    await this.apps.setContainerCommand(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/compose-file")
  @RequireScopes("deploy") // runs on the host at the next deploy: the same tier as running a deploy (or a scheduled task)
  @HttpCode(200)
  @ApiZodBody(SetComposeFileSchema)
  async setComposeFile(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetComposeFileSchema)) body: SetComposeFileInput,
  ) {
    await this.apps.setComposeFile(user.userId, id, body.composeFile);
    return { ok: true };
  }

  @Put(":id/source")
  @RequireScopes("deploy") // runs on the host at the next deploy: the same tier as running a deploy (or a scheduled task)
  @HttpCode(200)
  @ApiZodBody(SetSourceSchema)
  setSource(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetSourceSchema)) body: SetSourceInput,
  ) {
    return this.apps.setSource(user.userId, id, body);
  }

  @Put(":id/build")
  @HttpCode(200)
  @ApiZodBody(SetBuildSchema)
  async setBuild(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetBuildSchema)) body: SetBuildInput,
  ) {
    await this.apps.setBuild(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/watch-paths")
  @HttpCode(200)
  @ApiZodBody(SetWatchPathsSchema)
  async setWatchPaths(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetWatchPathsSchema)) body: SetWatchPathsInput,
  ) {
    await this.apps.setWatchPaths(user.userId, id, body.watchPaths);
    return { ok: true };
  }

  @Put(":id/read-only-rootfs")
  @HttpCode(200)
  @RequireScopes("deploy") // changes how the container runs at the next deploy
  @ApiZodBody(SetReadOnlyRootfsSchema)
  async setReadOnlyRootfs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetReadOnlyRootfsSchema)) body: SetReadOnlyRootfsInput,
  ) {
    await this.apps.setReadOnlyRootfs(user.userId, id, body.enabled, body.writablePaths);
    return { ok: true };
  }

  @Put(":id/proxy-cidr-env")
  @HttpCode(200)
  @RequireScopes("deploy") // changes the container's environment at the next deploy
  @ApiZodBody(SetAutoDeploySchema)
  async setProxyCidrEnv(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetAutoDeploySchema)) body: SetAutoDeployInput,
  ) {
    await this.apps.setProxyCidrEnv(user.userId, id, body.enabled);
    return { ok: true };
  }

  @Put(":id/skip-unchanged-push")
  @HttpCode(200)
  @ApiZodBody(SetAutoDeploySchema)
  async setSkipUnchangedPush(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetAutoDeploySchema)) body: SetAutoDeployInput,
  ) {
    await this.apps.setSkipUnchangedPush(user.userId, id, body.enabled);
    return { ok: true };
  }

  @Put(":id/auto-deploy")
  @HttpCode(200)
  @ApiZodBody(SetAutoDeploySchema)
  async setAutoDeploy(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetAutoDeploySchema)) body: SetAutoDeployInput,
  ) {
    await this.apps.setAutoDeploy(user.userId, id, body.enabled);
    return { ok: true };
  }

  @Put(":id/image-update-check")
  @HttpCode(200)
  @ApiZodBody(SetImageUpdateCheckSchema)
  async setImageUpdateCheck(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetImageUpdateCheckSchema)) body: SetImageUpdateCheckInput,
  ) {
    await this.apps.setImageUpdateCheck(user.userId, id, body.enabled);
    return { ok: true };
  }

  /** Check now: probe the upstream registry from the app's own server (apps:deploy, 30 s throttle). */
  @Post(":id/image-update-check")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(ImageUpdateCheckResultSchema)
  checkImageUpdate(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.checkImageUpdate(user.userId, id);
  }

  /** Resolved compose preview: `docker compose config --no-interpolate` run by the app's agent, redacted on the hub.
   *  POST because it executes on the agent, must never be cached, and a git preview costs a clone. read:secrets
   *  because it exposes repository content. No body. */
  @Post(":id/compose-preview")
  @RequireScopes("read:secrets")
  @HttpCode(200)
  @ApiZodResponse(ComposePreviewResultSchema)
  previewCompose(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.previewCompose(user.userId, id);
  }

  @Put(":id/extra-ports")
  @HttpCode(200)
  @ApiZodBody(SetExtraPortsSchema)
  async setExtraPorts(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetExtraPortsSchema)) body: SetExtraPortsInput,
  ) {
    await this.apps.setExtraPorts(user.userId, id, body.ports);
    return { ok: true };
  }

  @Put(":id/host-port")
  @HttpCode(200)
  @ApiZodBody(SetHostPortBindSchema)
  async setHostPortBind(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetHostPortBindSchema)) body: SetHostPortBindInput,
  ) {
    await this.apps.setHostPortBind(user.userId, id, body.bind);
    return { ok: true };
  }

  @Put(":id/network-aliases")
  @HttpCode(200)
  @ApiZodBody(SetNetworkAliasesSchema)
  async setNetworkAliases(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetNetworkAliasesSchema)) body: SetNetworkAliasesInput,
  ) {
    await this.apps.setNetworkAliases(user.userId, id, body.aliases);
    return { ok: true };
  }

  @Put(":id/networks")
  @HttpCode(200)
  @ApiZodBody(SetNetworksSchema)
  async setNetworks(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetNetworksSchema)) body: SetNetworksInput,
  ) {
    await this.apps.setNetworks(user.userId, id, { networks: body.networks, containerAlias: body.containerAlias });
    return { ok: true };
  }

  @Put(":id/container-port")
  @HttpCode(200)
  @ApiZodBody(SetContainerPortSchema)
  async setContainerPort(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetContainerPortSchema)) body: SetContainerPortInput,
  ) {
    await this.apps.setContainerPort(user.userId, id, body.containerPort);
    return { ok: true };
  }

  @Get(":id/config-mounts")
  @RequireScopes("read:secrets") // mount content may contain literal secrets the user typed
  getConfigMounts(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.listConfigMounts(user.userId, id);
  }

  @Put(":id/config-mounts")
  @HttpCode(200)
  @ApiZodBody(SetConfigMountContentSchema)
  async setConfigMount(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetConfigMountContentSchema)) body: SetConfigMountContentInput,
  ) {
    await this.apps.setConfigMountContent(user.userId, id, body.target, body.content);
    return { ok: true };
  }

  @Put(":id/build-args")
  @HttpCode(200)
  @ApiZodBody(SetBuildArgsSchema)
  async setBuildArgs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetBuildArgsSchema)) body: SetBuildArgsInput,
  ) {
    await this.apps.setBuildArgs(user.userId, id, body.buildArgs);
    return { ok: true };
  }

  /** Move build arguments into build secrets (their values leave the image history). Dockerfile builds only; applies on the next deploy. */
  @Post(":id/build-args/move-to-secrets")
  @HttpCode(200)
  @ApiZodBody(MoveBuildArgsSchema)
  moveBuildArgsToSecrets(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(MoveBuildArgsSchema)) body: MoveBuildArgsInput,
  ) {
    return this.apps.moveBuildArgsToSecrets(user.userId, id, body.keys);
  }

  // Build-time SECRETS: BuildKit `--secret` mounts for Dockerfile builds (never in layers / history / pushed image).
  @Put(":id/build-secrets")
  @HttpCode(200)
  @ApiZodBody(SetBuildSecretsSchema)
  async setBuildSecrets(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetBuildSecretsSchema)) body: SetBuildSecretsInput,
  ) {
    await this.apps.setBuildSecrets(user.userId, id, body.buildSecrets);
    return { ok: true };
  }

  @Put(":id/limits")
  @HttpCode(200)
  @ApiZodBody(SetLimitsSchema)
  async setLimits(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetLimitsSchema)) body: SetLimitsInput,
  ) {
    await this.apps.setLimits(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/health-check")
  @HttpCode(200)
  @ApiZodBody(SetHealthCheckSchema)
  async setHealthCheck(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetHealthCheckSchema)) body: SetHealthCheckInput,
  ) {
    await this.apps.setHealthCheck(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/build-config")
  @HttpCode(200)
  @ApiZodBody(SetBuildConfigSchema)
  async setBuildConfig(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetBuildConfigSchema)) body: SetBuildConfigInput,
  ) {
    await this.apps.setBuildConfig(user.userId, id, body);
    return { ok: true };
  }

  // deploy tier: leaving a cluster takes the app's service down.
  @Put(":id/cluster-config")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(SetClusterConfigSchema)
  async setClusterConfig(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetClusterConfigSchema)) body: SetClusterConfigInput,
  ) {
    await this.apps.setClusterConfig(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/deploy-settings")
  @HttpCode(200)
  @ApiZodBody(SetDeploySettingsSchema)
  async setDeploySettings(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDeploySettingsSchema)) body: SetDeploySettingsInput,
  ) {
    await this.apps.setDeploySettings(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/volumes")
  @HttpCode(200)
  @ApiZodBody(SetVolumesSchema)
  async setVolumes(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetVolumesSchema)) body: SetVolumesInput,
  ) {
    await this.apps.setVolumes(user.userId, id, body.volumes, { acknowledgeDataLeftBehind: body.acknowledgeDataLeftBehind });
    return { ok: true };
  }

  @Put(":id/host-mounts")
  @RequireScopes("deploy") // runs on the host at the next deploy: the same tier as running a deploy (or a scheduled task)
  @HttpCode(200)
  @ApiZodBody(SetHostMountsSchema)
  async setHostMounts(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetHostMountsSchema)) body: SetHostMountsInput,
  ) {
    await this.apps.setHostMounts(user.userId, id, body.hostMounts);
    return { ok: true };
  }

  @Put(":id/placement")
  @HttpCode(200)
  @ApiZodBody(SetPlacementSchema)
  async setPlacement(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetPlacementSchema)) body: SetPlacementInput,
  ) {
    await this.apps.setPlacement(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/credentials")
  @HttpCode(200)
  @ApiZodBody(SetCredentialsSchema)
  async setCredentials(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetCredentialsSchema)) body: SetCredentialsInput,
  ) {
    await this.apps.setCredentials(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/environment")
  @HttpCode(200)
  @ApiZodBody(SetEnvironmentSchema)
  async setEnvironment(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetEnvironmentSchema)) body: SetEnvironmentInput,
  ) {
    await this.apps.setEnvironment(user.userId, id, body.environmentId);
    return { ok: true };
  }

  @Put(":id/domain")
  @HttpCode(200)
  @ApiZodBody(SetDomainSchema)
  async setDomain(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDomainSchema)) body: SetDomainInput,
  ) {
    await this.apps.setDomain(user.userId, id, body.domain);
    return { ok: true };
  }

  // Replace the app's additional alias hostnames (served alongside the primary domain). Classic/compose only.
  @Put(":id/extra-domains")
  @HttpCode(200)
  @ApiZodBody(SetExtraDomainsSchema)
  async setExtraDomains(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetExtraDomainsSchema)) body: SetExtraDomainsInput,
  ) {
    await this.apps.setExtraDomains(user.userId, id, body.domains);
    return { ok: true };
  }

  // Per-service domains for a COMPOSE app (service → hostname + port). Applied on the next deploy.
  @Get(":id/service-domains")
  listServiceDomains(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.listServiceDomains(user.userId, id);
  }

  @Put(":id/service-domains")
  @HttpCode(200)
  @ApiZodBody(SetServiceDomainsSchema)
  async setServiceDomains(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetServiceDomainsSchema)) body: SetServiceDomainsInput,
  ) {
    await this.apps.setServiceDomains(user.userId, id, body.domains);
    return { ok: true };
  }

  // Hub-owned extra network attachments of a COMPOSE app's services (private reachability). Applied on the next deploy.
  @Get(":id/compose-networks")
  listComposeNetworks(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.listComposeNetworks(user.userId, id);
  }

  @Put(":id/compose-networks")
  @HttpCode(200)
  @ApiZodBody(SetComposeNetworksSchema)
  async setComposeNetworks(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetComposeNetworksSchema)) body: SetComposeNetworksInput,
  ) {
    await this.apps.setComposeNetworks(user.userId, id, body.networks);
    return { ok: true };
  }

  // One-click Cloudflare DNS auto-setup for a custom domain: create the apex A (+AAAA) + www CNAME records and
  // wire the app's domain/HTTPS. `dryRun` returns the plan only. deploy scope (it both mutates DNS and the app).
  @Post(":id/domain/auto-setup")
  @HttpCode(200)
  @RequireScopes("deploy")
  @ApiZodBody(AutoSetupDomainSchema)
  autoSetupDomain(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(AutoSetupDomainSchema)) body: AutoSetupDomainInput,
  ) {
    return this.apps.autoSetupDomain(user.userId, id, body);
  }

  // The copy-paste DNS records an operator should create by hand (manual fallback when not using Cloudflare).
  // Read-only + advisory (apps:config in the service): no provider call, just the app's target IP(s) + the host.
  @Get(":id/domain/manual-records")
  manualDomainRecords(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("domain") domain: string,
    @Query("includeWww") includeWww?: string,
  ) {
    return this.apps.manualDomainRecords(user.userId, id, { domain, includeWww: includeWww !== "false" });
  }

  // Re-check an auto-setup domain resolves to the app (real public-DNS lookup) + refresh its stored status.
  @Post(":id/domain/verify")
  @HttpCode(200)
  @RequireScopes("read")
  verifyDomain(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("hostname") hostname?: string) {
    return this.apps.verifyDomain(user.userId, id, hostname || undefined);
  }

  // Tear down the Cloudflare records Tugra created for this app's domain(s). Destructive → deploy scope.
  @Delete(":id/domain/dns")
  @HttpCode(200)
  @RequireScopes("deploy")
  cleanupDomainDns(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("hostname") hostname?: string) {
    return this.apps.cleanupDomainDns(user.userId, id, hostname || undefined);
  }

  // This app's audit history (every actor; apps:config gates it). Optional ?action=&from=&to=&cursor=.
  @Get(":id/audit")
  listAudit(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("cursor") cursor?: string,
    @Query("action") action?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.apps.listAudit(user.userId, id, { cursor: str(cursor), action: str(action), from: parseDate(from), to: parseDate(to) });
  }

  @Put(":id/domain-options")
  @HttpCode(200)
  @ApiZodBody(SetDomainOptionsSchema)
  async setDomainOptions(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetDomainOptionsSchema)) body: SetDomainOptionsInput,
  ) {
    await this.apps.setDomainOptions(user.userId, id, body);
    return { ok: true };
  }

  @Put(":id/basic-auth")
  @HttpCode(200)
  @ApiZodBody(SetBasicAuthSchema)
  async setBasicAuth(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetBasicAuthSchema)) body: SetBasicAuthInput,
  ) {
    await this.apps.setBasicAuth(user.userId, id, body.users);
    return { ok: true };
  }

  // Replace the app's custom redirect rules (one Traefik redirectregex middleware each). Replace-set; an
  // empty list clears them. Writer-only (requireWrite in the service). Applied on the next deploy.
  @Put(":id/redirects")
  @HttpCode(200)
  @ApiZodBody(SetRedirectsSchema)
  async setRedirects(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetRedirectsSchema)) body: SetRedirectsInput,
  ) {
    await this.apps.setRedirects(user.userId, id, body.redirects);
    return { ok: true };
  }

  // Set the Docker restart policy for the app container (null clears to the unless-stopped default). Writer-
  // only (requireWrite in the service); refused on compose/cluster/preview apps. Applied on the next deploy.
  @Put(":id/restart-policy")
  @HttpCode(200)
  @ApiZodBody(SetRestartPolicySchema)
  async setRestartPolicy(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetRestartPolicySchema)) body: SetRestartPolicyInput,
  ) {
    await this.apps.setRestartPolicy(user.userId, id, body.restartPolicy, body.maxRetries);
    return { ok: true };
  }

  // Upload an operator-supplied custom TLS cert (certType "custom"). Validated + key-matched server-side;
  // applied on the next deploy. Writer-only (requireWrite in the service).
  @Put(":id/cert")
  @HttpCode(200)
  @ApiZodBody(SetCustomCertSchema)
  setCustomCert(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetCustomCertSchema)) body: SetCustomCertInput,
  ) {
    return this.apps.setCustomCert(user.userId, id, body.cert, body.key);
  }

  @Delete(":id/cert")
  @HttpCode(200)
  async clearCustomCert(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.apps.clearCustomCert(user.userId, id);
    return { ok: true };
  }

  // Generate / rotate an SSH deploy key for an ssh:// / git@ repo. Returns only the public key + fingerprint.
  @Post(":id/git-ssh-key")
  @HttpCode(201)
  @RequireScopes("write")
  @ApiZodResponse(GitSshKeyResultSchema, { status: 201 })
  generateGitSshKey(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.generateGitSshKey(user.userId, id);
  }

  @Delete(":id/git-ssh-key")
  @HttpCode(200)
  async removeGitSshKey(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.apps.removeGitSshKey(user.userId, id);
    return { ok: true };
  }

  // Clone an app into a new one (same environment; domain/cert/webhook/host-ports reset). Optional target
  // server (same team) clones to another server and resets the cluster/placement topology. Writer-only.
  @Post(":id/clone")
  @HttpCode(201)
  @RequireScopes("write")
  @ApiZodBody(CloneAppSchema)
  @ApiZodResponse(CloneAppResultSchema, { status: 201 })
  clone(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CloneAppSchema)) body: CloneAppInput,
  ) {
    return this.apps.clone(user.userId, id, body);
  }

  @Put(":id/expose")
  @HttpCode(200)
  @ApiZodBody(ExposeSchema)
  @ApiZodResponse(AppViewSchema)
  expose(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ExposeSchema)) body: ExposeInput,
  ) {
    return this.apps.expose(user.userId, id, body);
  }

  @Put(":id/tags")
  @HttpCode(200)
  @ApiZodBody(SetTagsSchema)
  async setTags(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetTagsSchema)) body: SetTagsInput,
  ) {
    await this.apps.setTags(user.userId, id, body.tags);
    return { ok: true };
  }

  @Get(":id/previews")
  @ApiZodResponse(AppViewSchema, { isArray: true })
  listPreviews(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.listPreviews(user.userId, id);
  }

  @Put(":id/preview-config")
  @HttpCode(200)
  @ApiZodBody(PreviewConfigSchema)
  async setPreviewEnabled(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PreviewConfigSchema)) body: PreviewConfigInput,
  ) {
    await this.apps.setPreviewEnabled(user.userId, id, body.enabled, body.excludeEnvKeys, body.limit, { ttlHours: body.ttlHours, labels: body.labels });
    return { ok: true };
  }

  @Delete(":id/previews/:previewId")
  @HttpCode(200)
  async deletePreview(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("previewId") previewId: string,
  ) {
    await this.apps.deletePreview(user.userId, id, previewId);
    return { ok: true };
  }

  @Post(":id/webhook/regenerate")
  @HttpCode(200)
  @ApiZodResponse(AppViewSchema)
  regenerateWebhook(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.apps.regenerateWebhook(user.userId, id);
  }

  @Post(":id/rollback/:deploymentId")
  @RequireScopes("deploy")
  @HttpCode(200)
  rollback(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("deploymentId") deploymentId: string,
  ) {
    return this.apps.rollback(user.userId, id, deploymentId).then((d) => this.actionRow(user, id, d));
  }

  @Post(":id/stop")
  @RequireScopes("deploy")
  @HttpCode(200)
  async stop(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.apps.stop(user.userId, id);
    return { ok: true };
  }

  @Post(":id/start")
  @RequireScopes("deploy")
  @HttpCode(200)
  async start(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.apps.start(user.userId, id);
    return { ok: true };
  }

  @Post(":id/restart")
  @RequireScopes("deploy")
  @HttpCode(200)
  async restart(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.apps.restart(user.userId, id);
    return { ok: true };
  }

  @Delete(":id")
  @HttpCode(200)
  @RequireScopes("delete") // a resource delete a delete-scoped token may do (admin still passes); other deletes need admin
  @ApiQuery({ name: "keepVolumes", required: false, type: String, description: "1 = keep the app's named volumes on the host" })
  @ApiQuery({ name: "removeImages", required: false, type: String, description: "1 = also remove the app's locally stored image tags" })
  @ApiQuery({ name: "pruneNetworks", required: false, type: String, description: "1 = also remove its Tugra-created custom networks when no other app on the server uses them (classic apps)" })
  @ApiQuery({ name: "pruneBuildCache", required: false, type: String, description: "1 = also prune dangling Docker build cache on the host that builds it (host-wide, built apps)" })
  async remove(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("keepVolumes") keepVolumes?: string,
    @Query("removeImages") removeImages?: string,
    @Query("pruneNetworks") pruneNetworks?: string,
    @Query("pruneBuildCache") pruneBuildCache?: string,
  ) {
    await this.apps.remove(user.userId, id, {
      keepVolumes: queryFlag(keepVolumes),
      removeImages: queryFlag(removeImages),
      pruneNetworks: queryFlag(pruneNetworks),
      pruneBuildCache: queryFlag(pruneBuildCache),
    });
    return { ok: true };
  }
}
