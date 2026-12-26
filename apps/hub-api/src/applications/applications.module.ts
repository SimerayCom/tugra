import { Module, type OnModuleInit } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { DeployLogHub } from "../agent-gateway/deploy-log.hub";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { MetricsModule } from "../metrics/metrics.module";
import { CryptoModule } from "../crypto/crypto.module";
import { MonitorsModule } from "../monitors/monitors.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { GitSourcesModule } from "../git-sources/git-sources.module";
import { TeamDefaultsModule } from "../teams/team-defaults.module";
import { CatalogModule } from "../catalog/catalog.module";
import { ClustersModule } from "../clusters/clusters.module";
import { LogDrainsModule } from "../log-drains/log-drains.module";
import { DnsModule } from "../dns/dns.module";
import { DatabasesModule } from "../databases/databases.module";
import { SecretProvidersModule } from "../secret-providers/secret-providers.module";
import { ApplicationsController } from "./applications.controller";
import { ApplicationsService } from "./applications.service";
import { AppDatabaseLinksService } from "./app-database-links.service";
import { AppSecretRefsService } from "./app-secret-refs.service";
import { FaviconService } from "./favicon.service";
import { DeploymentLogsService } from "./deployment-logs.service";
import { DeploymentReconcileService } from "./deployment-reconcile.service";
import { DeployLeaseService } from "./deploy-lease.service";
import { DeployRecoveryService } from "./deploy-recovery.service";
import { DeployQueueSweepSchedulerService } from "./deploy-queue-sweep.scheduler.service";
import { PreviewExpirySchedulerService } from "./preview-expiry.scheduler.service";
import { ImageUpdateService } from "./image-update.service";
import { ImageUpdateSchedulerService } from "./image-update.scheduler.service";
import { ProxyService } from "./proxy.service";
import { PanelTlsService } from "./panel-tls.service";
import { PanelTlsController } from "./panel-tls.controller";
import { PanelDomainService } from "./panel-domain.service";
import { PanelDomainController } from "./panel-domain.controller";
import { AppPrivilegedController } from "./app-privileged.controller";
import { AiService } from "./ai.service";
import { PortAllocatorService } from "./port-allocator.service";
import { ContainerLogStreamGuard } from "./log-stream.guard";
import { AgentEndpointsService } from "./agent-endpoints.service";
import { TemplateProvenanceBackfillService } from "./template-provenance-backfill.service";
import { OriginLockRefreshService } from "./origin-lock-refresh.service";
import { AGENT_ENDPOINTS_SERVICE, APPLICATIONS_SERVICE, PROXY_SERVICE } from "./applications.tokens";

@Module({
  imports: [AgentGatewayModule, MetricsModule, CryptoModule, MonitorsModule, NotificationsModule, GitSourcesModule, TeamDefaultsModule, CatalogModule, ClustersModule, DnsModule, DatabasesModule, SecretProvidersModule, LogDrainsModule],
  controllers: [ApplicationsController, PanelTlsController, PanelDomainController, AppPrivilegedController],
  providers: [
    ApplicationsService,
    AppDatabaseLinksService,
    AppSecretRefsService,
    FaviconService,
    DeploymentLogsService,
    DeploymentReconcileService,
    DeployLeaseService,
    DeployRecoveryService,
    DeployQueueSweepSchedulerService,
    PreviewExpirySchedulerService,
    ImageUpdateService,
    ImageUpdateSchedulerService,
    ProxyService,
    PanelTlsService,
    PanelDomainService,
    AgentEndpointsService,
    TemplateProvenanceBackfillService,
    OriginLockRefreshService,
    AiService,
    PortAllocatorService,
    ContainerLogStreamGuard,
    // String-token alias so ServersService can resolve this lazily via ModuleRef
    // without a static module import (which would form a dependency cycle).
    { provide: APPLICATIONS_SERVICE, useExisting: ApplicationsService },
    { provide: PROXY_SERVICE, useExisting: ProxyService },
    { provide: AGENT_ENDPOINTS_SERVICE, useExisting: AgentEndpointsService },
  ],
  exports: [ApplicationsService, ProxyService, AgentEndpointsService, AGENT_ENDPOINTS_SERVICE, AppDatabaseLinksService, AppSecretRefsService, DeploymentLogsService, APPLICATIONS_SERVICE, PortAllocatorService, DeployLeaseService],
})
export class ApplicationsModule implements OnModuleInit {
  constructor(
    private readonly agentWs: AgentWsServer,
    private readonly apps: ApplicationsService,
    private readonly recovery: DeployRecoveryService,
    private readonly deployLogs: DeployLogHub,
  ) {}

  onModuleInit(): void {
    // Whenever a server's agent (re)connects: adopt its interrupted RUNNING deploys (the RISKY half of surviving a
    // hub restart — settled from the agent's command journal, never re-run) AND re-drive its QUEUED deploys (the
    // SAFE half: never-started rows run as normal deploys). Both are strictly gated on the agent being online, which
    // holds by construction since the hook fires after the socket is registered. They run INDEPENDENTLY: an
    // adoption may wait minutes for a live result and must not hold other apps' queues hostage; a still-RUNNING
    // recoverable row is never mistaken for a free slot because drain/claimNext skip an app with a RUNNING row
    // (one RUNNING per app, partial unique index). Mirrors ServerOpsModule's log-drain on-online piggyback.
    // A deploy whose image build is over frees its host's build slot at once (not only when the whole deploy ends).
    this.deployLogs.onBuildDone((appId) => void this.apps.onBuildFinished(appId).catch(() => undefined));
    this.deployLogs.onUsedImage((appId, used) => void this.apps.onUsedImage(appId, used));
    this.agentWs.setDeployReDriveProvider((serverId) => {
      void this.recovery.adoptForServer(serverId).catch(() => undefined);
      void this.apps.redriveQueuedForServer(serverId).catch(() => undefined);
      void this.apps.redriveQueuedClusteredForServer(serverId).catch(() => undefined);
    });
  }
}
