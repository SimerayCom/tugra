import { ReadCoalescer, ckey } from "../common/read-coalescer";
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  type MessageEvent,
  Param,
  Post,
  Put,
  Query,
  Sse,
  UseGuards,
  Res,
} from "@nestjs/common";
import type { ServerResponse } from "node:http";
import { sendLogDownload } from "../common/log-download";
import { concat, EMPTY, from, map, mergeMap, type Observable } from "rxjs";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { CleanupService } from "./cleanup.service";
import { CleanupPreviewSchema, CleanupStateSchema } from "./cleanup-preview";
import { GpuInventoryService } from "./gpu-inventory.service";
import { GpuReportSchema } from "./gpu-inventory";
import { ServerScanService } from "./server-scan.service";
import { ServerEventSchema, ServerEventsService } from "./server-events.service";
import { z } from "zod";
import { ScanViewSchema } from "./server-scan";
import { PatchService } from "./patch.service";
import { RebootService } from "./reboot.service";
import { SshKexService } from "./ssh-kex.service";
import { CryptoInventoryService } from "./crypto-inventory.service";
import { canReadSecrets } from "../api-tokens/scopes";
import { LogDrainService } from "./log-drain.service";
import { ProxyOpsService } from "./proxy-ops.service";
import { ContainerOpsService } from "./container-ops.service";
import { VolumeOpsService } from "./volume-ops.service";
import { ContainerLogStreamGuard } from "./container-log-stream.guard";
import {
  CleanupConfigInput,
  CleanupConfigSchema,
  CleanupApproveInput,
  CleanupApproveSchema,
  ContainerActionInput,
  ContainerActionSchema,
  CreateLogDrainInput,
  CreateLogDrainSchema,
  PatchApplyInput,
  PatchApplyBodySchema,
  PatchApplySchema,
  PatchWindowSchema,
  type PatchWindowInput,
  RebootPreviewSchema,
  SshKexViewSchema,
  CryptoInventorySchema,
  RebootRequestInput,
  RebootRequestSchema,
  RebootStatusSchema,
  RebootViewSchema,
  ProxyNetworkMigrateInput,
  ProxyNetworkMigrateSchema,
  SetProxyDynamicConfigInput,
  SetProxyDynamicConfigSchema,
  SetTrafficAnalyticsInput,
  SetTrafficAnalyticsSchema,
  TrafficAnalyticsStateSchema,
  UpdateLogDrainInput,
  UpdateLogDrainSchema,
  VolumeListSchema,
  VolumeRemoveInput,
  VolumeRemoveSchema,
  VolumeSizesSchema,
} from "./dto";

@ApiTags("servers")
@ApiSecurity("pat")
@Controller("servers/:id")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ServerOpsController {
  constructor(
    private readonly cleanup: CleanupService,
    private readonly gpus: GpuInventoryService,
    private readonly patch: PatchService,
    private readonly reboot: RebootService,
    private readonly logDrains: LogDrainService,
    private readonly proxy: ProxyOpsService,
    private readonly containerOps: ContainerOpsService,
    private readonly volumeOps: VolumeOpsService,
    private readonly scans: ServerScanService,
    private readonly coalescer: ReadCoalescer,
    private readonly serverEvents: ServerEventsService,
    private readonly sshKex: SshKexService,
    private readonly cryptoInventory: CryptoInventoryService,
  ) {}

  /**
   * Live logs of ANY container on this host (from the Containers tab). Writer-only; logs may contain
   * secrets. The guard authorizes BEFORE @Sse commits a 200 stream, and the container is validated
   * against the host's live inventory so only a container actually on this server can be targeted.
   */
  @Sse("containers/logs/stream")
  @RequireScopes("read:secrets")
  @UseGuards(ContainerLogStreamGuard)
  async containerLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("container") container: string,
    @Query("tail") tail?: string,
    @Query("follow") follow?: string,
    @Query("since") since?: string,
    @Query("search") search?: string,
  ): Promise<Observable<MessageEvent>> {
    const stream = await this.containerOps.streamLogs(user.userId, id, container, {
      tail: tail ? Number(tail) : undefined,
      follow: follow !== "0",
      since,
      search,
    });
    return stream.pipe(map((event) => ({ data: JSON.stringify(event) }) as MessageEvent));
  }

  /** Host-wide container list INCLUDING stopped ones (so the tab can offer Start). Writer-level service-side. */
  @Header("Cache-Control", "private, no-cache") // revalidated every poll via the ETag (304 when unchanged); never shared
  @Get("containers/all")
  listContainers(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.coalescer.run(ckey("ops", "containers", user.userId, id), () => this.containerOps.list(user.userId, id));
  }

  /** Lifecycle action on a container (start / restart / stop / remove). Writer-only; strong guards service-side. */
  @Post("containers/action")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(ContainerActionSchema)
  async containerAction(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ContainerActionSchema)) body: ContainerActionInput,
  ) {
    await this.containerOps.action(user.userId, id, body.container, body.action, body.confirmName);
    return { ok: true };
  }

  /** The Docker volumes of the server and what uses each one. Writer-level service-side. */
  @Get("volumes")
  @ApiZodResponse(VolumeListSchema)
  listVolumes(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.volumeOps.list(user.userId, id);
  }

  /** How many bytes each volume holds. Docker measures them for this call, which takes long on a server with a lot of data. */
  @Get("volumes/sizes")
  @ApiZodResponse(VolumeSizesSchema)
  volumeSizes(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.coalescer.run(ckey("ops", "volume-sizes", user.userId, id), () => this.volumeOps.sizes(user.userId, id));
  }

  /** Remove one volume that nothing uses, with its data. Team owner or admin; `confirmName` repeats the name. */
  @Post("volumes/remove")
  @RequireScopes("admin")
  @HttpCode(200)
  @ApiZodBody(VolumeRemoveSchema)
  async removeVolume(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(VolumeRemoveSchema)) body: VolumeRemoveInput) {
    await this.volumeOps.remove(user.userId, id, body.volume, body.confirmName);
    return { ok: true };
  }

  /** The whole log of one host container as a file (writer-only), streamed; `.log`, or `.log.gz` when it is long. */
  @Get("containers/logs/download")
  @RequireScopes("read:secrets")
  async downloadContainerLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Res() res: ServerResponse,
    @Query("container") container: string,
    @Query("since") since?: string,
  ): Promise<void> {
    const { stream, name } = await this.containerOps.downloadLogs(user.userId, id, container, { since });
    sendLogDownload(res, stream, name);
  }

  @Get("proxy")
  proxyStatus(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.proxy.status(user.userId, id);
  }

  @Post("proxy/start")
  @RequireScopes("deploy")
  @HttpCode(200)
  proxyStart(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.proxy.start(user.userId, id);
  }

  @Post("proxy/stop")
  @RequireScopes("deploy")
  @HttpCode(200)
  proxyStop(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.proxy.stop(user.userId, id);
  }

  @Post("proxy/restart")
  @RequireScopes("deploy")
  @HttpCode(200)
  proxyRestart(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.proxy.restart(user.userId, id);
  }

  /** Planned maintenance: move the server's proxy network onto the fixed subnet (proxy-network.ts). Never run by a deploy. */
  @Post("proxy/network/migrate")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(ProxyNetworkMigrateSchema)
  proxyNetworkMigrate(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ProxyNetworkMigrateSchema)) body: ProxyNetworkMigrateInput,
  ) {
    return this.proxy.migrateNetwork(user.userId, id, body.confirm);
  }

  @Get("proxy/logs")
  proxyLogs(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("tail") tail?: string,
  ) {
    return this.proxy.logs(user.userId, id, tail ? Number(tail) : undefined);
  }

  // Operator-authored Traefik dynamic-config files (Coolify "Proxy > Dynamic Configurations" parity).
  @Get("proxy/dynamic")
  proxyDynamicList(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.proxy.listDynamicConfigs(user.userId, id);
  }

  @Put("proxy/dynamic/:name")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(SetProxyDynamicConfigSchema)
  async proxyDynamicPut(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("name") name: string,
    @Body(new ZodValidationPipe(SetProxyDynamicConfigSchema)) body: SetProxyDynamicConfigInput,
  ) {
    await this.proxy.putDynamicConfig(user.userId, id, name, body.content);
    return { ok: true };
  }

  @Delete("proxy/dynamic/:name")
  @RequireScopes("deploy")
  @HttpCode(200)
  async proxyDynamicDelete(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("name") name: string) {
    await this.proxy.deleteDynamicConfig(user.userId, id, name);
    return { ok: true };
  }

  // Per-server Traffic Analytics (proxy access log) toggle — servers:manage like the other server settings;
  // re-applies the proxy so it takes effect now (see ProxyOpsService.setTrafficAnalytics).
  @Put("traffic-analytics")
  @HttpCode(200)
  @ApiZodBody(SetTrafficAnalyticsSchema)
  @ApiZodResponse(TrafficAnalyticsStateSchema)
  setTrafficAnalytics(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetTrafficAnalyticsSchema)) body: SetTrafficAnalyticsInput,
  ) {
    return this.proxy.setTrafficAnalytics(user.userId, id, body.enabled);
  }

  @Get("log-drains")
  @RequireScopes("read:secrets")
  listLogDrains(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.logDrains.list(user.userId, id);
  }

  // App-scoped drains shipping logs off this server (summary only: no endpoint/options/containers/token).
  @Get("log-drains/apps")
  @RequireScopes("read:secrets")
  listAppLogDrains(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.logDrains.listApps(user.userId, id);
  }

  @Post("log-drains")
  @ApiZodBody(CreateLogDrainSchema)
  createLogDrain(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CreateLogDrainSchema)) body: CreateLogDrainInput,
  ) {
    return this.logDrains.create(user.userId, id, body, canReadSecrets(user.scopes));
  }

  @Put("log-drains/:drainId")
  @HttpCode(200)
  @ApiZodBody(UpdateLogDrainSchema)
  updateLogDrain(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("drainId") drainId: string,
    @Body(new ZodValidationPipe(UpdateLogDrainSchema)) body: UpdateLogDrainInput,
  ) {
    return this.logDrains.update(user.userId, drainId, body, id, canReadSecrets(user.scopes));
  }

  @Delete("log-drains/:drainId")
  @HttpCode(200)
  async deleteLogDrain(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("drainId") drainId: string) {
    await this.logDrains.remove(user.userId, drainId, id);
    return { ok: true };
  }

  // deploy-tier: the check now runs a PRIVILEGED host `apt-get update` (host-exec), so it must not be
  // reachable by a read-only PAT — it is a host mutation surface, not a plain read.
  @Get("updates")
  @RequireScopes("deploy")
  checkUpdates(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.patch.checkUpdates(user.userId, id);
  }

  /** The nightly update window (opt-in): pending updates installed at the hour, apps kept running; a reboot only with its own opt-in. */
  @Put("updates/window")
  @RequireScopes("deploy")
  @ApiZodBody(PatchWindowSchema)
  async setPatchWindow(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(PatchWindowSchema)) body: PatchWindowInput) {
    await this.patch.setWindow(user.userId, id, body);
    return { ok: true as const };
  }

  @Post("updates/apply")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(PatchApplySchema, { required: false })
  upgradeAll(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    // The body is optional (older callers send none): scope defaults to "all".
    @Body(new ZodValidationPipe(PatchApplyBodySchema)) body: PatchApplyInput,
  ) {
    return this.patch.upgradeAll(user.userId, id, body.scope, body.rebootAfter);
  }

  @Post("updates/apply/:pkg")
  @RequireScopes("deploy")
  @HttpCode(200)
  upgradeOne(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("pkg") pkg: string) {
    return this.patch.upgradeOne(user.userId, id, pkg);
  }

  /** Install one phased (gradually rolled out) apt package right now. */
  @Post("updates/apply/:pkg/phased")
  @RequireScopes("deploy")
  @HttpCode(200)
  upgradePhased(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("pkg") pkg: string) {
    return this.patch.upgradePhased(user.userId, id, pkg);
  }

  /** Live patch-log stream (SSE). Completes when no patch run is active. */
  @Sse("updates/stream")
  streamLogs(@CurrentUser() user: AuthUser, @Param("id") id: string): Observable<MessageEvent> {
    return from(this.patch.streamLogs(user.userId, id)).pipe(
      mergeMap((sub) => (sub ? concat(from(sub.replay), sub.live) : EMPTY)),
      map((event) => ({ data: JSON.stringify(event) }) as MessageEvent),
    );
  }

  // ── Post-quantum SSH only: read what would change, start a trial that the server undoes by itself, keep it, undo it. Same gate as patching.
  // deploy-tier: reading starts a privileged helper on the host, so a read-only PAT must not reach it.
  @Get("ssh-kex")
  @RequireScopes("deploy")
  @ApiZodResponse(SshKexViewSchema)
  sshKexRead(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.sshKex.read(user.userId, id);
  }

  @Post("ssh-kex/trial")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(SshKexViewSchema)
  sshKexTrial(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.sshKex.trial(user.userId, id);
  }

  @Post("ssh-kex/keep")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(SshKexViewSchema)
  sshKexKeep(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.sshKex.keep(user.userId, id);
  }

  @Post("ssh-kex/undo")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(SshKexViewSchema)
  sshKexUndo(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.sshKex.undo(user.userId, id);
  }

  // Which algorithms the server relies on, and whether they are post-quantum. Looks only. deploy-tier like the read above: it starts a
  // privileged helper on the host.
  @Get("crypto-inventory")
  @RequireScopes("deploy")
  @ApiZodResponse(CryptoInventorySchema)
  cryptoInventoryRead(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.cryptoInventory.read(user.userId, id);
  }

  // ── Reboot server. Needs the server's name typed as confirmation (also to let the nightly window do it). Same gate as patching: team
  // permission servers:ops, `deploy` PAT scope for the mutating calls. DELETE cancels a SCHEDULED reboot only.
  @Get("reboot")
  @ApiZodResponse(RebootStatusSchema)
  rebootStatus(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.reboot.status(user.userId, id);
  }

  /** What a reboot would take down (counts), for the confirmation dialog. */
  @Get("reboot/preview")
  @ApiZodResponse(RebootPreviewSchema)
  rebootPreview(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.reboot.preview(user.userId, id);
  }

  @Post("reboot")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(RebootRequestSchema)
  @ApiZodResponse(RebootViewSchema)
  requestReboot(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RebootRequestSchema)) body: RebootRequestInput,
  ) {
    return this.reboot.request(user.userId, id, body);
  }

  @Delete("reboot")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(RebootViewSchema)
  cancelReboot(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.reboot.cancel(user.userId, id);
  }

  @Post("cleanup")
  @RequireScopes("deploy")
  @HttpCode(200)
  cleanupNow(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.cleanup.cleanupNow(user.userId, id);
  }

  // "Ask first" mode and the preview that waits for approval; any team member, like disk-usage.
  @Get("cleanup/state")
  @ApiZodResponse(CleanupStateSchema)
  cleanupState(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.cleanup.state(user.userId, id);
  }

  // What "Clean now" would remove; runs read-only commands on the server.
  @Post("cleanup/preview")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(CleanupPreviewSchema)
  cleanupPreview(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.cleanup.preview(user.userId, id);
  }

  @Post("cleanup/approve")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodBody(CleanupApproveSchema)
  cleanupApprove(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(CleanupApproveSchema)) body: CleanupApproveInput) {
    return this.cleanup.approve(user.userId, id, body.preparedAt);
  }

  @Post("cleanup/dismiss")
  @RequireScopes("deploy")
  @HttpCode(200)
  async cleanupDismiss(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.cleanup.dismiss(user.userId, id);
    return { ok: true };
  }

  // Read-only disk-usage breakdown (docker system df); any team member, no special scope — like proxy status.
  @Get("disk-usage")
  diskUsage(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.cleanup.diskUsage(user.userId, id);
  }

  /** Recent disk and memory events, newest first: deploys that ran out of either on this server, and its cleanups. */
  @Get("events")
  @ApiZodResponse(z.array(ServerEventSchema))
  events(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.serverEvents.list(user.userId, id);
  }

  // Persisted GPU detection snapshot (membership only, no agent traffic) — like disk-usage. NULL inventory = unknown.
  @Get("gpus")
  @ApiZodResponse(GpuReportSchema)
  getGpus(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.gpus.getReport(user.userId, id);
  }

  // Re-run the GPU probe on the host (writers; starts a short-lived unprivileged helper container).
  @Post("gpus/refresh")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(GpuReportSchema)
  refreshGpus(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.gpus.refresh(user.userId, id);
  }

  // Stored "What runs on this server" report (membership only, no agent traffic). `report: null` = never scanned.
  @Get("scan")
  @ApiZodResponse(ScanViewSchema)
  getScan(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.scans.getView(user.userId, id);
  }

  // Run the read-only scan now (writers; starts a short-lived read-only helper container, changes nothing on the host).
  @Post("scan")
  @RequireScopes("deploy")
  @HttpCode(200)
  @ApiZodResponse(ScanViewSchema)
  runScan(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.scans.run(user.userId, id);
  }

  @Put("cleanup-config")
  @HttpCode(200)
  @ApiZodBody(CleanupConfigSchema)
  async setConfig(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CleanupConfigSchema)) body: CleanupConfigInput,
  ) {
    await this.cleanup.setConfig(user.userId, id, body);
    return { ok: true };
  }
}
