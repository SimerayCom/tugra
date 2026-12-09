import { BadRequestException } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import { loadProjectCtx } from "../common/resource-project";
import type { NetworkGrantRef } from "../deploy/network-grant-script";

/**
 * NETWORK GRANTS. A user-named Docker network on a server is owned by ONE team (and, when the claiming app sits in a project,
 * by that project): the first app to name it claims it, and from then on only apps of that team (and project) may attach.
 * Apps of another team, or of another project of the same team, are refused with the same answer whether the name is taken or
 * not claimable. The deploy then creates / verifies the Docker network by the grant id label (network-grant-script.ts), so a
 * network that merely carries the same NAME is never joined.
 *
 * This is a hub-side authorization plus a Docker-side identity check. It is not a network sandbox: a granted network is
 * reachable by every container attached to it, and containers of different teams on one Docker host share the kernel.
 */
export const NETWORK_NOT_AVAILABLE = "that network name is not available for this app on this server";

export interface GrantApp {
  id: string;
  serverId: string;
  teamId: string;
  environmentId: string | null;
}

async function projectOf(prisma: PrismaService, app: GrantApp): Promise<string | null> {
  return (await loadProjectCtx(prisma, app.environmentId)).projectId;
}

/**
 * Authorize `app` for each network `name` (claiming the ones nobody owns). Throws one uniform BadRequest when any name belongs
 * to someone else. `legacy` marks a claim made for a name the app was already using before grants existed.
 */
export async function authorizeNetworks(
  prisma: PrismaService,
  app: GrantApp,
  names: string[],
  opts: { userId: string | null; legacy?: boolean } = { userId: null },
): Promise<Record<string, NetworkGrantRef>> {
  const out: Record<string, NetworkGrantRef> = {};
  if (names.length === 0) return out;
  const projectId = await projectOf(prisma, app);
  for (const name of [...new Set(names)]) {
    let grant = await prisma.hubNetwork.findUnique({ where: { serverId_name: { serverId: app.serverId, name } } });
    if (!grant) {
      // Another team's app that already uses the name (it predates grants) keeps it: claim it for the FIRST user, refuse the rest.
      const squatter = await prisma.application.findFirst({
        where: {
          serverId: app.serverId,
          teamId: { not: app.teamId },
          OR: [{ networks: { has: name } }, { composeNetworks: { path: [], array_contains: [{ network: name }] } }],
        },
        select: { id: true },
      });
      if (squatter) throw new BadRequestException(NETWORK_NOT_AVAILABLE);
      try {
        grant = await prisma.hubNetwork.create({ data: { serverId: app.serverId, name, teamId: app.teamId, projectId, legacy: !!opts.legacy, createdBy: opts.userId } });
      } catch {
        grant = await prisma.hubNetwork.findUnique({ where: { serverId_name: { serverId: app.serverId, name } } }); // lost the race
      }
    }
    if (!grant || grant.teamId !== app.teamId || (grant.projectId !== null && grant.projectId !== projectId)) {
      throw new BadRequestException(NETWORK_NOT_AVAILABLE);
    }
    out[name] = { id: grant.id, legacy: grant.legacy };
  }
  return out;
}

/** Network names an app's own settings ask to join (docker-run `networks`, compose `composeNetworks`). */
export function appNetworkNames(app: { networks?: string[] | null; composeNetworks?: unknown }): string[] {
  const compose = Array.isArray(app.composeNetworks) ? (app.composeNetworks as { network?: string }[]).map((r) => r.network).filter((n): n is string => typeof n === "string") : [];
  // the hub's own networks (tugra-net, tugra-apps, tugra-proxy ...) are not grantable names
  return [...new Set([...(app.networks ?? []), ...compose])].filter((n) => !/^tugra[-_]/i.test(n));
}
