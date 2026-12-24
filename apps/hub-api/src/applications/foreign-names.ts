import { BadRequestException } from "@nestjs/common";
import { loadProjectCtx } from "../common/resource-project";
import { dockerOptionMounts, dockerOptionNetworks } from "../deploy/docker-options-safety";
import { RESERVED_NETWORK_NAMES } from "../deploy/network-names";
import { isReservedName } from "../deploy/reserved-names";
import type { PrismaService } from "../prisma/prisma.service";
import { appNetworkNames, NETWORK_NOT_AVAILABLE } from "./network-grants";

/**
 * Volumes and networks that an app's Docker options may name although they carry no Tugra name, and that Tugra knows to be another project's:
 * a volume kept under its old name (a taken-over stack or container), a network another project was granted (network-grants.ts). Judged when
 * the options are saved, for the names that are new in them: what an app already uses is left alone. A volume nobody in Tugra uses stays a
 * trust decision (docs/security.md).
 */
export const VOLUME_NOT_AVAILABLE = "that volume name is not available for this app on this server";

interface NamedApp {
  serverId: string;
  teamId: string;
  environmentId: string;
  /** The options stored now, whose names are not new. Null for an app that comes to the server (a clone, a move). */
  dockerOptions: string | null;
}

/** The volume names of an adopted stack's registration: every `volumes: [{ name }]` in it. */
function registeredVolumes(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(registeredVolumes);
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => [
    ...(k === "volumes" && Array.isArray(x) ? x.map((m) => (m as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === "string") : []),
    ...registeredVolumes(x),
  ]);
}

function newNames(options: string | null, had: string | null): { volumes: string[]; networks: string[] } {
  const fresh = (names: (raw: string | null) => string[]) => names(options).filter((n) => !isReservedName(n) && !names(had).includes(n));
  const volumes = fresh((raw) => dockerOptionMounts(raw).volumes);
  const networks = fresh(dockerOptionNetworks).filter((n) => !RESERVED_NETWORK_NAMES.has(n)); // `bridge` and `none` are everybody's
  return { volumes, networks };
}

/** Throws for a name that is new in `dockerOptions` and another project's. The instance owner, who may name anything on the server, is not asked. */
export async function assertOwnNames(prisma: PrismaService, userId: string, app: NamedApp, dockerOptions: string | null): Promise<void> {
  const { volumes, networks } = newNames(dockerOptions, app.dockerOptions);
  if (!volumes.length && !networks.length) return;
  if ((await prisma.user.findUnique({ where: { id: userId }, select: { isInstanceOwner: true } }))?.isInstanceOwner) return;
  const taken = await foreignNames(prisma, app, volumes, networks);
  if (taken) throw new BadRequestException(taken === "volume" ? VOLUME_NOT_AVAILABLE : NETWORK_NOT_AVAILABLE);
}

async function foreignNames(prisma: PrismaService, app: Omit<NamedApp, "dockerOptions">, volumes: string[], networks: string[]): Promise<"volume" | "network" | null> {
  const apps = await prisma.application.findMany({
    where: { serverId: app.serverId },
    select: { dockerOptions: true, networks: true, composeNetworks: true, composeKeptVolumes: true, composeAdopt: true, composeAdoptPrev: true, environment: { select: { projectId: true } } },
  });
  const { projectId } = await loadProjectCtx(prisma, app.environmentId);
  // used by another project, and not by this one already (`mine`: names that passed this check, not ones a setting merely asked for)
  type Names = (a: (typeof apps)[number]) => string[];
  const theirs = (namesOf: Names, mineOf: Names = namesOf) => {
    const mine = new Set(apps.filter((a) => a.environment.projectId === projectId).flatMap(mineOf));
    const other = new Set(apps.filter((a) => a.environment.projectId !== projectId).flatMap(namesOf));
    return (n: string) => other.has(n) && !mine.has(n);
  };
  if (volumes.some(theirs((a) => [...dockerOptionMounts(a.dockerOptions).volumes, ...a.composeKeptVolumes, ...registeredVolumes([a.composeAdopt, a.composeAdoptPrev])]))) {
    return "volume";
  }
  if (!networks.length) return null;
  const grants = await prisma.hubNetwork.findMany({ where: { serverId: app.serverId, name: { in: networks } }, select: { teamId: true, projectId: true } });
  const optionNetworks = (a: { dockerOptions: string | null }) => dockerOptionNetworks(a.dockerOptions);
  if (networks.some(theirs((a) => [...appNetworkNames(a), ...optionNetworks(a)], optionNetworks)) || grants.some((g) => g.teamId !== app.teamId || (g.projectId !== null && g.projectId !== projectId))) {
    return "network";
  }
  return null;
}

/** The same question for an app that comes to `target` with the options it has (a move). Read-only. */
export async function namesTakenOn(prisma: PrismaService, target: Omit<NamedApp, "dockerOptions">, dockerOptions: string | null): Promise<boolean> {
  const { volumes, networks } = newNames(dockerOptions, null);
  return (volumes.length > 0 || networks.length > 0) && (await foreignNames(prisma, target, volumes, networks)) !== null;
}
