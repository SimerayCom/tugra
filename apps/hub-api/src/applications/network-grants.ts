import { isReservedName } from "../deploy/reserved-names";
import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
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

/** Where the claims are written: the client itself, or the transaction a caller opened to write its own settings in the same step. */
export type GrantDb = PrismaService | Prisma.TransactionClient;

/**
 * Authorize `app` for each network `name` (claiming the ones nobody owns). Throws one uniform BadRequest when any name belongs
 * to someone else. `legacy` marks a claim made for a name the app was already using before grants existed.
 *
 * ALL OR NOTHING: the names are claimed in ONE transaction, so a request that is refused on its last name leaves none of the earlier
 * (free) names claimed - an unused claim would keep every other team away from a name nobody uses. A caller that also writes the
 * app's settings opens its own transaction and calls {@link authorizeNetworksIn}, so the claims and the settings commit together.
 */
export async function authorizeNetworks(
  prisma: PrismaService,
  app: GrantApp,
  names: string[],
  opts: { userId: string | null; legacy?: boolean } = { userId: null },
): Promise<Record<string, NetworkGrantRef>> {
  if (names.length === 0) return {};
  return prisma.$transaction((tx) => authorizeNetworksIn(tx, app, names, opts));
}

/** The claims themselves, inside the caller's transaction (it opens none). */
export async function authorizeNetworksIn(
  db: GrantDb,
  app: GrantApp,
  names: string[],
  opts: { userId: string | null; legacy?: boolean } = { userId: null },
): Promise<Record<string, NetworkGrantRef>> {
  const out: Record<string, NetworkGrantRef> = {};
  if (names.length === 0) return out;
  const client = db as PrismaService;
  const projectId = await projectOf(client, app);
  // sorted: two requests that claim the same free names always take the unique-index locks in the same order, so they wait instead of deadlocking
  for (const name of [...new Set(names)].sort()) {
    let grant = await client.hubNetwork.findUnique({ where: { serverId_name: { serverId: app.serverId, name } } });
    if (!grant) {
      // Another team's app that already uses the name (it predates grants) keeps it: claim it for the FIRST user, refuse the rest.
      const squatter = await client.application.findFirst({
        where: {
          serverId: app.serverId,
          teamId: { not: app.teamId },
          OR: [{ networks: { has: name } }, { composeNetworks: { path: [], array_contains: [{ network: name }] } }],
        },
        select: { id: true },
      });
      if (squatter) throw new BadRequestException(NETWORK_NOT_AVAILABLE);
      // INSERT .. ON CONFLICT DO NOTHING, then read the winner: a lost race must not abort the transaction (a failed INSERT would).
      await client.hubNetwork.createMany({ data: [{ serverId: app.serverId, name, teamId: app.teamId, projectId, legacy: !!opts.legacy, createdBy: opts.userId }], skipDuplicates: true });
      grant = await client.hubNetwork.findUnique({ where: { serverId_name: { serverId: app.serverId, name } } });
    }
    // A name another PROJECT of the same team also uses is nobody's: not claimable first, and not kept through a LEGACY grant an earlier deploy
    // claimed before this check existed (an empty pre-grant network would otherwise stay with whichever project deployed first). A grant made
    // since grants exist is not affected: its network carries its own label.
    if (!grant || grant.legacy) {
      const sameTeam = await client.application.findMany({
        where: {
          serverId: app.serverId,
          teamId: app.teamId,
          id: { not: app.id },
          OR: [{ networks: { has: name } }, { composeNetworks: { path: [], array_contains: [{ network: name }] } }],
        },
        select: { environmentId: true },
      });
      for (const o of sameTeam) {
        if ((await loadProjectCtx(client, o.environmentId)).projectId !== projectId) throw new BadRequestException(NETWORK_NOT_AVAILABLE);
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
  return [...new Set([...(app.networks ?? []), ...compose])].filter((n) => !isReservedName(n));
}
