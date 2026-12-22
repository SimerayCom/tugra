import { z } from "zod";
import { hasCloudflareLock } from "@tugra/shared";
import { originPullOf, originPullTag, type ConfigSnapshot } from "../deploy/config-snapshot";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * What the panel has to say about an app's Authenticated Origin Pulls (the proxy asks for Cloudflare's client certificate):
 * - `pending`: the running container was deployed with another certificate setting than the saved one (turned on, turned off, or another own
 *   certificate). Until a deploy, a certificate that was turned on is not asked for, and one that was turned off is still required.
 * - `sharedHost`: apps on the same server that answer on one of this app's HTTPS hosts (split by path) with another certificate setting.
 *   A TLS handshake knows the host only, so Traefik takes ONE set of TLS options per host, and when its routers disagree it uses the default
 *   options for all of them: the certificate is then asked for by nobody. Apps the reader may open are named, any other is only counted.
 */
export const OriginPullStateSchema = z.object({
  pending: z.boolean(),
  sharedHost: z.object({ apps: z.array(z.string()), others: z.number().int() }),
});
export type OriginPullState = z.infer<typeof OriginPullStateSchema>;

interface LockSettings {
  id: string;
  ipAllowlist?: readonly string[] | null;
  cloudflareAop?: boolean | null;
  cloudflareAopCa?: string | null;
}
interface HostSettings {
  domain: string | null;
  domainRedirect?: string | null;
  certType?: string | null;
  extraDomains?: readonly string[] | null;
}

const required = (a: LockSettings): boolean => !!a.cloudflareAop && hasCloudflareLock(a.ipAllowlist);

/** The TLS option the app's HTTPS routers name (see aopTlsLabels): an own certificate is an option of its own per app, even with the same text. */
const tlsOption = (a: LockSettings): string => (!required(a) ? "" : a.cloudflareAopCa ? a.id : "shared");

/** The hosts the app has an HTTPS router for, as traefikLabels renders them (an http-only primary has none; aliases and service domains always do). */
export function httpsHosts(app: HostSettings, serviceHosts: readonly string[]): string[] {
  const hosts = new Set<string>();
  const domain = app.domain?.toLowerCase();
  if (domain) {
    if (app.certType !== "http" && app.certType !== "none") {
      const base = domain.replace(/^www\./, "");
      for (const h of app.domainRedirect ? [base, `www.${base}`] : [domain]) hosts.add(h);
    }
    for (const h of app.extraDomains ?? []) if (h) hosts.add(h.toLowerCase());
  }
  for (const h of serviceHosts) hosts.add(h.toLowerCase());
  return [...hosts];
}

/** Undefined when there is nothing to say: neither the settings nor the running container have to do with the certificate. */
export async function originPullState(
  prisma: Pick<PrismaService, "application" | "deployment">,
  app: LockSettings & HostSettings & { teamId: string; serverId: string; clusterId: string | null; servingDeploymentId?: string | null; originLockRanges?: string | null },
  serviceHosts: readonly string[],
  /** Which of these apps the reader may open (their own teams, within a restricted member's projects). */
  readable: (apps: { id: string; teamId: string; environmentId: string }[]) => Promise<ReadonlySet<string>>,
): Promise<OriginPullState | undefined> {
  const wanted = required(app);
  // the certificate sits on the Cloudflare lock, and originLockRanges says whether the running container has the lock
  if (app.clusterId || (!wanted && !app.originLockRanges)) return undefined;

  let pending = false;
  if (app.servingDeploymentId) {
    const row = await prisma.deployment.findUnique({ where: { id: app.servingDeploymentId }, select: { configSnapshot: true, servedOriginPull: true } });
    const snap = row?.configSnapshot as Partial<ConfigSnapshot> | null | undefined;
    // a deployment without a recorded configuration cannot be compared: never a false "not deployed yet"
    const serving = row?.servedOriginPull ?? (snap ? originPullTag(snap) : null);
    pending = serving !== null && serving !== originPullTag(originPullOf(app));
  }

  const sharedHost: OriginPullState["sharedHost"] = { apps: [], others: 0 };
  const hosts = wanted ? new Set(httpsHosts(app, serviceHosts)) : new Set<string>();
  if (hosts.size) {
    // a neighbour with a www redirect answers on both names whichever one it stores
    const names = [...new Set([...hosts].flatMap((h) => { const base = h.replace(/^www\./, ""); return [h, base, `www.${base}`]; }))];
    const neighbours = await prisma.application.findMany({
      where: {
        id: { not: app.id },
        serverId: app.serverId,
        clusterId: null,
        // an app that never ran, or is stopped, has no router on the host (not by servingDeploymentId: a running app last deployed before that
        // column existed, or adopted in place, has none)
        status: { notIn: ["NEW", "STOPPED"] },
        OR: [{ domain: { in: names, mode: "insensitive" } }, { extraDomains: { hasSome: names } }, { serviceDomains: { some: { hostname: { in: names } } } }],
      },
      select: { id: true, name: true, teamId: true, environmentId: true, domain: true, domainRedirect: true, certType: true, extraDomains: true, ipAllowlist: true, cloudflareAop: true, cloudflareAopCa: true, serviceDomains: { select: { hostname: true } } },
      orderBy: { name: "asc" },
    });
    const differing = neighbours.filter((n) => tlsOption(n) !== tlsOption(app) && httpsHosts(n, n.serviceDomains.map((s) => s.hostname)).some((h) => hosts.has(h)));
    const named = differing.length ? await readable(differing) : new Set<string>();
    sharedHost.apps = differing.filter((n) => named.has(n.id)).map((n) => n.name);
    sharedHost.others = differing.length - sharedHost.apps.length;
  }
  return wanted || pending ? { pending, sharedHost } : undefined;
}
