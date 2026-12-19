import { CLOUDFLARE_ALLOWLIST_ENTRY, CLOUDFLARE_RANGES_TAG, hasCloudflareLock } from "@tugra/shared";
import { originLockAppFile, originLockFiles, type OriginLockFiles } from "../deploy/origin-lock-labels";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * The Cloudflare lock ("Only through Cloudflare") admits a request only when the hop that connects to the server's proxy is a
 * Cloudflare edge address. Anything that changes who that hop is (the swarm routing mesh, a front proxy on the box, Coolify's proxy
 * holding the ports during a takeover) turns a locked app into one that answers every visitor 403. The lock is refused when it is
 * turned on in such a topology (applications.service assertCanLockToCloudflare); these are the refusals for the other direction: an
 * operation that would put an already locked app into such a topology is refused with the app named, so the operator removes the lock
 * first, on purpose. Never a silent 403.
 */

export const CLOUDFLARE_LOCK_CLUSTER_REFUSAL =
  "this app is locked to Cloudflare (Only through Cloudflare); the swarm routing mesh hides the address a request comes from, so on a cluster it would answer every visitor 403. Remove the lock first";

/** The Prisma `where` that finds the apps of a server whose stored allowlist holds the Cloudflare entry. */
export function lockedAppsWhere(serverId: string): { serverId: string; ipAllowlist: { has: string } } {
  return { serverId, ipAllowlist: { has: CLOUDFLARE_ALLOWLIST_ENTRY } };
}

/** At most this many app names are listed in a refusal; the rest is counted. */
const NAMED = 5;

/** "a, b and 3 more" for a refusal message. */
export function namedApps(names: readonly string[]): string {
  const shown = names.slice(0, NAMED).join(", ");
  return names.length > NAMED ? `${shown} and ${names.length - NAMED} more` : shown;
}

/** Refusal for a proxy bind change away from "public" while apps on the server are locked to Cloudflare. */
export function proxyBindLockRefusal(names: readonly string[]): string {
  return `apps on this server are locked to Cloudflare (${namedApps(names)}); once the proxy no longer takes the public ports itself every request reaches it from another proxy and they would answer every visitor 403. Remove their lock first`;
}

/** Refusal for moving a locked app to a server whose proxy does not take the public ports itself. */
export const CLOUDFLARE_LOCK_MOVE_REFUSAL =
  "The app is locked to Cloudflare, and the target server's proxy does not take the public ports 80 and 443 itself: every request would reach it from another proxy and be refused. Remove the lock first, or pick a server whose proxy is public.";

/** The ranges tag a deploy of `app` with `spec` renders its lock with: the vendored tag when the spec is locked (classic or compose), else null. */
export function originLockTagOf(app: { clusterId: string | null }, spec: { ipAllowlist?: readonly string[] | null }): string | null {
  return !app.clusterId && hasCloudflareLock(spec.ipAllowlist) ? CLOUDFLARE_RANGES_TAG : null;
}

/** After a deploy or rollback went live: the app's record of what its serving lock admits. Nothing to write when it is unchanged. */
export function originLockRecordAfter(app: { clusterId: string | null; originLockRanges?: string | null }, spec: { ipAllowlist?: readonly string[] | null }): { originLockRanges?: string | null } {
  const next = originLockTagOf(app, spec);
  return next === (app.originLockRanges ?? null) ? {} : { originLockRanges: next };
}

/**
 * The app's serving container does not admit what its settings and this release ask for: the lock is on, and the container was rendered
 * without it or with other Cloudflare ranges. Shown in the panel (never a silent 403) until a deploy applies it.
 */
export function originLockOutdated(app: { clusterId: string | null; ipAllowlist?: readonly string[] | null; originLockRanges?: string | null; servingDeploymentId?: string | null }): boolean {
  return !app.clusterId && !!app.servingDeploymentId && hasCloudflareLock(app.ipAllowlist) && app.originLockRanges !== CLOUDFLARE_RANGES_TAG;
}

/**
 * The Cloudflare lock's files for one server (origin-lock-labels.ts): the shared file, the per-app files of its locked single-server apps
 * that also admit operator addresses, and the per-app file names that are kept whatever the settings say: those of such apps on other
 * servers, and those of every app with a deploy queued or running (it may start a container rendered with the settings from before a change,
 * which the server cannot see yet). A file a container on the server still names is kept by the script itself (originLockWriteSteps).
 */
export async function originLockFilesFor(prisma: Pick<PrismaService, "application">, serverId: string): Promise<OriginLockFiles> {
  const deploying = await prisma.application.findMany({
    where: { clusterId: null, deployments: { some: { status: { in: ["QUEUED", "RUNNING"] } } } },
    select: { id: true },
  });
  const locked = await prisma.application.findMany({
    where: { clusterId: null, ipAllowlist: { has: CLOUDFLARE_ALLOWLIST_ENTRY } },
    select: { id: true, serverId: true, ipAllowlist: true, cloudflareAop: true, cloudflareAopCa: true },
  });
  return {
    ...originLockFiles(locked.filter((a) => a.serverId === serverId)),
    keep: [...new Set([...originLockFiles(locked).apps.map((f) => f.name), ...deploying.map((a) => originLockAppFile(a.id))])],
  };
}

/**
 * Once a server's origin-lock files hold the current ranges, every locked app there whose labels already name them (it was deployed with
 * the lock: a recorded tag) admits the current ranges: the `where` of the apps whose record says otherwise. An app deployed without the
 * lock (no tag) still needs a deploy and stays outdated.
 */
export function originLockStaleWhere(serverId?: string) {
  return {
    ...(serverId ? { serverId } : {}),
    clusterId: null,
    ipAllowlist: { has: CLOUDFLARE_ALLOWLIST_ENTRY },
    AND: [{ originLockRanges: { not: null } }, { originLockRanges: { not: CLOUDFLARE_RANGES_TAG } }],
  };
}
