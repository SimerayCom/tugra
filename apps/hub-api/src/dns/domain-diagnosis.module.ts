import { Module } from "@nestjs/common";
import { AgentGatewayModule } from "../agent-gateway/agent-gateway.module";
import { NetProbe } from "../cutover/net-probe";
import { DnsModule } from "./dns.module";
import { DomainDiagnosisController } from "./domain-diagnosis.controller";
import { DomainDiagnosisService } from "./domain-diagnosis.service";

/** Apart from DnsModule: this one also talks to the servers' agents. */
@Module({ imports: [AgentGatewayModule, DnsModule], controllers: [DomainDiagnosisController], providers: [DomainDiagnosisService, NetProbe] })
export class DomainDiagnosisModule {}
