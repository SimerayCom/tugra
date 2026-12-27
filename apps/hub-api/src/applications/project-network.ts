import { loadProjectCtx } from "../common/resource-project";
import { hasNetworkOpt } from "../deploy/deploy-script";
import type { NetworkGrantRef } from "../deploy/network-grant-script";
import { projectNetworkName } from "../deploy/network-names";
import type { PrismaService } from "../prisma/prisma.service";

/** `PROJECT_NETWORKS=on`: off unless the operator turns it on (config/env.ts refuses any other value at boot). */
export function projectNetworksOn(env: Record<string, string | undefined> = process.env): boolean {
  return env.PROJECT_NETWORKS === "on";
}

/**
 * The network the app shares with the other apps of its project on this server, or null (setting off, a preview, or an app this does not
 * cover yet: compose, swarm, a hand-written `--network`). A preview runs a branch nobody has merged: it keeps to its own networks. It is joined NEXT TO the networks the app has always had: nothing is taken away, so no
 * connection that works today ends. The network carries a grant label like a user network, and the deploy checks it the same way.
 *
 * The name holds the project's id and its prefix is reserved, so the row can only be this project's: a project that moved to another team
 * takes it along instead of being refused.
 */
export async function projectNetworkOf(
  prisma: PrismaService,
  app: { serverId: string; teamId: string; environmentId: string | null; source: string; clusterId?: string | null; dockerOptions?: string | null; isPreview?: boolean },
): Promise<{ name: string; grant: NetworkGrantRef } | null> {
  if (!projectNetworksOn() || app.isPreview || app.source === "COMPOSE" || app.clusterId || hasNetworkOpt(app.dockerOptions)) return null;
  const { projectId } = await loadProjectCtx(prisma, app.environmentId);
  if (!projectId) return null;
  const name = projectNetworkName(projectId);
  const row = await prisma.hubNetwork.upsert({
    where: { serverId_name: { serverId: app.serverId, name } },
    create: { serverId: app.serverId, name, teamId: app.teamId, projectId, legacy: false },
    update: { teamId: app.teamId },
  });
  return { name, grant: { id: row.id, legacy: false } };
}
