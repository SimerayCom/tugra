import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * One claim check for every place an owner puts a hostname on an app (primary domain, extra domains, compose service
 * domains): two apps with the same Host rule would give the proxy two routers for it. A claim is a host plus the path
 * prefix it is routed under: apps of ONE team may share a host under different prefixes, another team's never.
 *
 * Not claims, so not checked: generated (magic) names (but see {@link claimWaitingExtras}), PR previews and app/project moves (the same row).
 * A wildcard value (`*.x`) is compared as written.
 */
export interface HostState {
  domain: string | null;
  domainRedirect: string | null;
  pathPrefix: string | null;
  extraDomains: string[];
  serviceHosts: string[];
}

export type ClaimingApp = { id?: string; teamId: string; source: string } & Partial<Omit<HostState, "serviceHosts">>;

interface Route {
  host: string;
  path: string;
}

const normHost = (h: string): string => h.trim().replace(/\.+$/, "").toLowerCase();

/** What the proxy routes for this state (see traefikLabels). `waiting` also counts extras that wait for a primary. */
export function hostRoutes(s: Partial<HostState>, waiting = false): Route[] {
  const path = (s.pathPrefix ?? "").replace(/\/+$/, "");
  const out: Route[] = [];
  const add = (h: string, p: string) => {
    const host = normHost(h);
    if (host) out.push({ host, path: p });
  };
  const domain = s.domain ? normHost(s.domain) : "";
  if (domain) {
    // a canonical-host redirect (or "both") makes the primary answer for the bare and the www name
    const base = domain.replace(/^www\./, "");
    if (s.domainRedirect) {
      add(base, path);
      add(`www.${base}`, path);
    } else add(domain, path);
  }
  if (domain || waiting) for (const h of s.extraDomains ?? []) add(h, "");
  for (const h of s.serviceHosts ?? []) add(h, path);
  return out;
}

export const HOST_TAKEN = "one of those hostnames is already in use by another application";
const waitingTaken = (host: string): string => `the app's extra domain ${host} is already in use by another application: remove it from the extra domains first`;

/**
 * Run `write`, which turns `app` into `app + next`, in one transaction. Only what the change ADDS is judged, so an app
 * keeps and re-saves what it already holds even where old data has a duplicate. A hub-wide advisory lock keeps two
 * concurrent claims of one host from both passing.
 */
export function claimHosts<T>(
  prisma: PrismaService,
  app: ClaimingApp,
  next: Partial<HostState>,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  /** `sameTeamShares`: an import carries the source's apps as they are, so one team's own duplicates are let through. */
  opts: { sameTeamShares?: boolean } = {},
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const serviceHosts =
      app.id && app.source === "COMPOSE"
        ? (await tx.appServiceDomain.findMany({ where: { applicationId: app.id }, select: { hostname: true } })).map((r) => r.hostname)
        : [];
    // Extras without a primary are not routed, so other apps may take them meanwhile: they are judged when they are set and again when
    // the app gets a primary.
    const before = hostRoutes({ ...app, serviceHosts });
    const after = hostRoutes({ ...app, serviceHosts, ...next }, next.extraDomains !== undefined);
    const waiting = app.domain ? [] : (app.extraDomains ?? []).map(normHost);
    const added = after.filter((a) => !before.some((b) => b.host === a.host && b.path === a.path));
    if (added.length) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"hostname-claim"}))`;
      // Filtered here, not in the query: stored names may differ in case or carry a trailing dot.
      const others = await tx.application.findMany({
        where: { ...(app.id ? { id: { not: app.id } } : {}), OR: [{ domain: { not: null } }, { serviceDomains: { some: {} } }] },
        select: { teamId: true, source: true, domain: true, domainRedirect: true, pathPrefix: true, extraDomains: true, serviceDomains: { select: { hostname: true } } },
      });
      for (const o of others) {
        const foreign = o.teamId !== app.teamId;
        if (!foreign && opts.sameTeamShares) continue;
        // service rows are routed for compose apps only
        const held = hostRoutes({ ...o, serviceHosts: o.source === "COMPOSE" || !o.source ? (o.serviceDomains ?? []).map((d) => d.hostname) : [] });
        const clashes = (r: Route) => held.some((h) => h.host === r.host && (foreign || h.path === r.path));
        const clash = added.find((a) => clashes(a) && !before.some((b) => b.host === a.host && clashes(b)));
        if (clash) throw new BadRequestException(waiting.includes(clash.host) ? waitingTaken(clash.host) : HOST_TAKEN);
      }
    }
    return write(tx);
  });
}

/** A generated name is no claim, but giving one to an app that had no primary puts its waiting extra domains on the proxy: those are judged. */
export function claimWaitingExtras<T>(prisma: PrismaService, app: ClaimingApp, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return claimHosts(prisma, app, { extraDomains: app.extraDomains ?? [] }, write);
}
