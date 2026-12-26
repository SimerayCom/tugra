import { Injectable, NotFoundException } from "@nestjs/common";
import { projectNetworksOn } from "../applications/project-network";
import { CryptoService } from "../crypto/crypto.service";
import { DB_NET } from "../databases/database-script";
import { PrismaService } from "../prisma/prisma.service";
import { loadVariableLayers } from "../shared-variables/variable-layers";
import { appNetworks, reachableOthers, usesOf, type ReachNode, type ReachUse } from "./network-reach";

export interface NetworkReachApp {
  appId: string;
  name: string;
  teamId: string;
  projectId: string;
  networks: string[];
  /** How many apps and databases of other projects share a network with it. */
  others: { apps: number; databases: number };
  /** The ones its settings point at. */
  uses: ReachUse[];
  notes: string[];
}

export interface NetworkReachReport {
  generatedAt: string;
  serverId: string;
  /** Whether apps join a network of their project at their next deploy (`PROJECT_NETWORKS`). */
  projectNetworks: boolean;
  summary: { apps: number; reachOthers: number; useOthers: number; swarmSkipped: number };
  apps: NetworkReachApp[];
}

const composeAliases = (v: unknown): string[] =>
  Array.isArray(v) ? v.flatMap((r) => (r as { aliases?: unknown } | null)?.aliases ?? []).filter((a): a is string => typeof a === "string") : [];
const namesOf = (a: { composeNetworks: unknown; networkAliases: string[]; containerAlias: string | null }): string[] => [...a.networkAliases, ...(a.containerAlias ? [a.containerAlias] : []), ...composeAliases(a.composeNetworks)];

/**
 * READ-ONLY: which apps of a server share a Docker network with apps and databases of other projects, and which of those their settings
 * point at. It is the list to go through before projects are separated by network. It reads rows, writes nothing and contacts no agent, so
 * it knows what Tugra set up, not what somebody attached by hand on the server or an address the code of an app builds itself.
 */
@Injectable()
export class NetworkReachService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {}

  async analyze(serverId: string): Promise<NetworkReachReport> {
    const server = serverId ? await this.prisma.server.findUnique({ where: { id: serverId }, select: { id: true } }) : null;
    if (!server) throw new NotFoundException("server not found");
    const [rows, databases, swarmSkipped] = await Promise.all([
      this.prisma.application.findMany({
        where: { serverId, clusterId: null },
        orderBy: { id: "asc" },
        select: {
          id: true, name: true, teamId: true, environmentId: true, source: true, domain: true, dbNetwork: true, dockerOptions: true,
          networks: true, networkAliases: true, containerAlias: true, composeNetworks: true, composeFile: true, composeAdopt: true, gitUrl: true, composePath: true,
          envEnc: true, isPreview: true, parentAppId: true,
          environment: { select: { projectId: true } },
          serviceDomains: { select: { id: true }, take: 1 },
          databaseLinks: { select: { databaseId: true } },
        },
      }),
      this.prisma.database.findMany({
        where: { serverId },
        select: { id: true, name: true, teamId: true, networkAliases: true, environment: { select: { projectId: true } } },
      }),
      this.prisma.application.count({ where: { serverId, clusterId: { not: null } } }),
    ]);
    const nodes: ReachNode[] = [
      ...rows.map((a): ReachNode => ({
        kind: "app", id: a.id, name: a.name, teamId: a.teamId, projectId: a.environment.projectId,
        networks: appNetworks(a, a.serviceDomains.length > 0), names: namesOf(a),
      })),
      ...databases.map((d): ReachNode => ({
        kind: "database", id: d.id, name: d.name, teamId: d.teamId, projectId: d.environment.projectId, networks: [DB_NET], names: d.networkAliases,
      })),
    ];
    const byId = new Map(nodes.filter((n) => n.kind === "app").map((n) => [n.id, n]));

    const apps: NetworkReachApp[] = [];
    for (const row of rows) {
      const self = byId.get(row.id)!;
      const others = reachableOthers(self, nodes);
      const notes: string[] = [];
      const { env, unread } = others.length ? await this.env(row) : { env: {}, unread: false };
      if (unread) notes.push("some of its variables could not be read, so a connection may be missing here");
      if (row.composeAdopt || (row.source === "COMPOSE" && row.gitUrl && row.composePath)) notes.push("its compose file is not stored in the hub, so a connection written there is missing here");
      if (self.networks.includes("host")) notes.push("it runs on the server's own network (--network host)");
      apps.push({
        appId: row.id,
        name: row.name,
        teamId: row.teamId,
        projectId: self.projectId,
        networks: self.networks,
        others: { apps: others.filter((o) => o.kind === "app").length, databases: others.filter((o) => o.kind === "database").length },
        uses: usesOf(others, { env, compose: row.source === "COMPOSE" ? row.composeFile : null, links: row.databaseLinks.map((l) => l.databaseId) }),
        notes,
      });
    }
    return {
      generatedAt: new Date().toISOString(),
      serverId,
      projectNetworks: projectNetworksOn(),
      summary: {
        apps: apps.length,
        reachOthers: apps.filter((a) => a.others.apps + a.others.databases > 0).length,
        useOthers: apps.filter((a) => a.uses.length > 0).length,
        swarmSkipped,
      },
      apps,
    };
  }

  /** What the app's container gets: its own variables over the ones it inherits. A value that cannot be read is left out and said. */
  private async env(app: { teamId: string; environmentId: string; isPreview: boolean; parentAppId: string | null; envEnc: string | null }): Promise<{ env: Record<string, string>; unread: boolean }> {
    const env: Record<string, string> = {};
    let unread = false;
    const layers = await loadVariableLayers(this.prisma, app);
    for (const v of [...layers.team, ...layers.project, ...layers.environment]) {
      try {
        env[v.key] = this.crypto.decrypt(v.valueEnc);
      } catch {
        delete env[v.key];
        unread = true;
      }
    }
    try {
      for (const [k, v] of Object.entries(app.envEnc ? (JSON.parse(this.crypto.decrypt(app.envEnc)) as Record<string, unknown>) : {})) env[k] = String(v ?? "");
    } catch {
      unread = true;
    }
    return { env, unread };
  }
}
