import { ServerOpsModule } from "../server-ops/server-ops.module";
import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { CryptoModule } from "../crypto/crypto.module";
import { DnsLookupService } from "../dns/dns-lookup.service";
import { NetProbe } from "../cutover/net-probe";
import { ServersModule } from "../servers/servers.module";
import { CoolifyCleanupController } from "./coolify-cleanup.controller";
import { CoolifyCleanupService } from "./coolify-cleanup.service";
import { CoolifyRetireController } from "./coolify-retire.controller";
import { CoolifyRetireService } from "./coolify-retire.service";

// PrismaService, TeamAccessService and AuditService come from @Global modules.
@Module({
  imports: [AgentGatewayModule, CryptoModule, ServersModule, ServerOpsModule],
  controllers: [CoolifyCleanupController, CoolifyRetireController],
  providers: [CoolifyCleanupService, CoolifyRetireService, DnsLookupService, NetProbe],
  exports: [CoolifyCleanupService, CoolifyRetireService],
})
export class CoolifyCleanupModule {}
