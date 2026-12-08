import { composeContentHash } from "../deploy/compose-effective";
import { inferComposeWeb } from "../deploy/compose-web";
import { rewriteHostPorts, substituteSelfUrls } from "../templates/install-compose";
import { TEMPLATES } from "../templates/catalog";
import { toManifest } from "../templates/template-manifest";
import type { PrismaService } from "../prisma/prisma.service";
import type { TemplateCatalogService } from "../catalog/template-catalog.service";
import { TemplateProvenanceBackfillService } from "./template-provenance-backfill.service";

const domain = "blog-ab12cd.1-2-3-4.sslip.io";

/** The install output for a bundled template, exactly as installTemplate derives it. */
function installed(slug: string) {
  const tpl = TEMPLATES[slug];
  const m = toManifest(tpl);
  const exposures = m.exposure ?? [];
  const { compose, portMappings, mounts } = rewriteHostPorts(m.composeFile, exposures, exposures.map((_, i) => 20001 + i), m.mounts ?? []);
  const web = tpl.web ?? inferComposeWeb(compose);
  return { composeFile: substituteSelfUrls(compose, portMappings, { domain, https: false, serverIp: "1.2.3.4", web }, mounts).compose, portMappings };
}

function build(rows: Record<string, unknown>[]) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    application: { findMany: jest.fn().mockResolvedValue(rows), updateMany },
    server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", publicIp: "1.2.3.4", publicIpv6: null }]) },
  } as unknown as PrismaService;
  const catalog = { get: (slug: string) => TEMPLATES[slug] } as unknown as TemplateCatalogService;
  return { svc: new TemplateProvenanceBackfillService(prisma, catalog), updateMany };
}
const row = (id: string, over: Record<string, unknown>) => ({ id, serverId: "s1", templateSlug: "wordpress", domain, https: false, ...over });

describe("TemplateProvenanceBackfillService: trusts only what the catalog reproduces byte for byte", () => {
  it("records the hash for an exact catalog install and for nothing else", async () => {
    const good = installed("wordpress");
    const edited = good.composeFile + "\n# edited by a user\n";
    const pasted = "services:\n  portainer:\n    image: portainer/portainer-ce:2\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n";
    const { svc, updateMany } = build([
      row("exact", { composeFile: good.composeFile, portMappings: good.portMappings }),
      row("edited", { composeFile: edited, portMappings: good.portMappings }),
      row("override", { composeFile: pasted, portMappings: good.portMappings }), // a tenant file that merely carries a slug
      row("claimed-slug", { templateSlug: "portainer", composeFile: pasted, portMappings: [] }),
      row("unknown-slug", { templateSlug: "no-such-template", composeFile: good.composeFile, portMappings: good.portMappings }),
      row("other-ports", { composeFile: good.composeFile, portMappings: good.portMappings.map((p) => ({ ...p, hostPort: 29999 })) }),
      row("no-ports", { composeFile: good.composeFile, portMappings: null }),
    ]);
    const r = await svc.run();
    expect(r).toEqual({ checked: 7, verified: 1 });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "exact", templateComposeHashes: { isEmpty: true } },
      data: { templateComposeHashes: [composeContentHash(good.composeFile)] },
    });
  });

  it("only ever looks at rows that have no provenance yet", async () => {
    const { svc } = build([]);
    await svc.run();
    // (the findMany filter is part of the contract: COMPOSE + a slug + a stored compose + an EMPTY hash list)
    const prisma = (svc as unknown as { prisma: { application: { findMany: jest.Mock } } }).prisma;
    expect(prisma.application.findMany.mock.calls[0][0].where).toEqual({ source: "COMPOSE", templateSlug: { not: null }, composeFile: { not: null }, templateComposeHashes: { isEmpty: true } });
  });
});
