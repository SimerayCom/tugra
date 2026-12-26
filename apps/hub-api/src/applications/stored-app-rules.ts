import { BadRequestException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { assertSafeCustomLabels } from "../deploy/custom-labels";
import { tokenizeDockerOptions } from "../deploy/deploy-script";
import { hostBindsOf, nestedHostBind } from "../deploy/host-bind-guard";
import { asksFixedAddress } from "../deploy/proxy-network";

/** What a deploy refuses in an app's STORED settings, before it touches anything. The update preflight asks the same functions. */

/**
 * A domained classic app runs on the proxy network first (`--network tugra-proxy`); a fixed address asked for in its docker options would be
 * taken there, where the proxy has a fixed address too (proxy-network.ts). Refused, so no tenant can sit on the proxy's address while it
 * restarts. An app without a domain is not on the proxy network and keeps the option (its own --network decides). Swarm services ignore it.
 */
export function assertNoProxyNetworkAddress(app: { domain: string | null; clusterId: string | null; source: string }, dockerOptions: string | null | undefined): void {
  if (!app.domain || app.clusterId || app.source === "COMPOSE" || !dockerOptions?.trim()) return;
  const flag = asksFixedAddress(tokenizeDockerOptions(dockerOptions));
  if (flag) throw new BadRequestException(`dockerOptions contains a disallowed flag: ${flag} on a routed app (its first network is the proxy network, where addresses are Tugra's to give)`);
}

/**
 * No host folder of this app may sit inside a folder that it or another app of the same server can write, or the other way round: the
 * container that can write the outer one could swap the inner one for a link, and the next restart would follow it anywhere. Judged on the
 * SETTINGS of every app, so two deploys at the same time cannot both miss it; the server checks what really runs (host-bind-guard.ts).
 */
export async function assertHostFoldersApart(prisma: Pick<PrismaService, "application">, app: Application): Promise<void> {
  if (app.allowPrivilegedDockerOptions || app.clusterId) return; // a swarm service binds no host folder
  let own: ReturnType<typeof hostBindsOf>;
  try {
    own = hostBindsOf(app);
  } catch (e) {
    throw new BadRequestException((e as Error).message);
  }
  if (own.length === 0) return;
  const rows = await prisma.application.findMany({
    where: { serverId: app.serverId, clusterId: null, id: { not: app.id }, source: { not: "COMPOSE" } },
    select: { source: true, hostMounts: true, dockerOptions: true },
  });
  const others = rows.flatMap((r) => {
    try {
      return hostBindsOf(r);
    } catch {
      return []; // a path that is refused anyway: that app cannot be deployed with it, and what it runs now is read on the server
    }
  });
  const hit = nestedHostBind(own, others);
  if (!hit) return;
  const mine = hit.ownIs === "inner" ? hit.inner : hit.outer;
  throw new BadRequestException(
    `the host folder ${mine} sits inside, or around, another folder that is bound on this server, and the outer one can be written: bind the same outer folder in both places, or make the outer one read-only`,
  );
}

/** Fail-closed re-validation of the STORED custom labels at deploy/rollback time (a hand-edited row with a
 *  reserved key, or one that now collides with a raw `--label` in dockerOptions, must not reach a script).
 *  dockerOptions are not applied on swarm, so the collision check is skipped for cluster apps. */
export function assertStoredCustomLabels(app: Application): void {
  if (app.source === "COMPOSE" || app.customLabels == null) return;
  assertSafeCustomLabels(app.customLabels, { dockerOptions: app.clusterId ? null : app.dockerOptions });
}
