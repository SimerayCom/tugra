import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { composeContentHash } from "../deploy/compose-effective";
import { PrismaService } from "../prisma/prisma.service";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { beforeLoopbackPorts, reproduceTemplateCompose } from "../templates/template-provenance";

/**
 * One-off, idempotent: gives template provenance to the rows that predate it - but ONLY the rows whose stored compose is
 * byte-identical to what the current catalog template produces for them (see reproduceTemplateCompose), or produced before its
 * port moved to the loopback address. A row that merely
 * carries a `templateSlug` (the slug is client-settable on create) is not blessed. Rows it cannot verify stay untrusted, and
 * are simply judged by the full tenant policy on their next deploy.
 */
@Injectable()
export class TemplateProvenanceBackfillService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TemplateProvenanceBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: TemplateCatalogService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const r = await this.run();
      if (r.checked > 0) this.logger.log(`template provenance: ${r.verified} of ${r.checked} existing template apps verified against the catalog`);
    } catch (e) {
      this.logger.warn(`template provenance backfill skipped: ${String((e as Error)?.message ?? e)}`);
    }
  }

  async run(): Promise<{ checked: number; verified: number }> {
    const rows = await this.prisma.application.findMany({
      where: { source: "COMPOSE", templateSlug: { not: null }, composeFile: { not: null }, templateComposeHashes: { isEmpty: true } },
      select: { id: true, serverId: true, templateSlug: true, composeFile: true, portMappings: true, domain: true, https: true },
    });
    const servers = new Map(
      (await this.prisma.server.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.serverId))] } }, select: { id: true, publicIp: true, publicIpv6: true } })).map((x) => [x.id, x]),
    );
    let verified = 0;
    for (const row of rows) {
      const tpl = this.catalog.get(row.templateSlug as string);
      if (!tpl || !row.composeFile) continue;
      const facts = {
        portMappings: row.portMappings,
        domain: row.domain,
        https: row.https,
        serverIp: servers.get(row.serverId)?.publicIp ?? servers.get(row.serverId)?.publicIpv6 ?? null,
      };
      if (![tpl, beforeLoopbackPorts(tpl)].some((t) => t && reproduceTemplateCompose(t, facts) === row.composeFile)) continue;
      await this.prisma.application.updateMany({ where: { id: row.id, templateComposeHashes: { isEmpty: true } }, data: { templateComposeHashes: [composeContentHash(row.composeFile)] } });
      verified++;
    }
    return { checked: rows.length, verified };
  }
}
