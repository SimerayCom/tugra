import { envFingerprint, type EnvPrint } from "./project-move-env";

/**
 * What a project move's verification reads about each moved app besides where it runs: its variables (names only, fingerprinted), its
 * app-scoped log drains and its uptime monitor. Every lookup stands on its own: one that fails or is not available leaves that fact
 * unknown (absent), and the report then simply has no line for it.
 */
export interface AppExtras {
  envAfter?: EnvPrint | null;
  drainsTotal?: number;
  drainsOnTarget?: number;
  /** null: the app has no address, so there is no monitor to check. */
  monitorPointsAtApp?: boolean | null;
}

interface Deps {
  prisma: unknown;
  apps: unknown;
}
export interface ExtrasApp {
  id: string;
  serverId: string;
  domain: string | null;
  https?: boolean;
}

export async function gatherAppExtras(deps: Deps, apps: readonly ExtrasApp[], targetServerId: string): Promise<Map<string, AppExtras>> {
  const out = new Map<string, AppExtras>(apps.map((a) => [a.id, {}]));
  const ids = apps.map((a) => a.id);
  const prisma = deps.prisma as {
    logDrain?: { findMany(a: unknown): Promise<Array<{ appId: string | null; serverId: string }>> };
    monitor?: { findMany(a: unknown): Promise<Array<{ appId: string | null; target: string }>> };
  };
  const reader = (deps.apps as { envKeyNames?: (id: string) => Promise<string[] | null> }).envKeyNames;

  for (const a of apps) {
    const e = out.get(a.id)!;
    try {
      const names = reader ? await reader.call(deps.apps, a.id) : null;
      e.envAfter = names ? envFingerprint(names) : null;
    } catch {
      e.envAfter = null;
    }
  }

  try {
    const drains = await prisma.logDrain!.findMany({ where: { appId: { in: ids } }, select: { appId: true, serverId: true } });
    for (const a of apps) {
      const mine = drains.filter((d) => d.appId === a.id);
      Object.assign(out.get(a.id)!, { drainsTotal: mine.length, drainsOnTarget: mine.filter((d) => d.serverId === targetServerId).length });
    }
  } catch {
    /* unknown: no line */
  }

  try {
    const monitors = await prisma.monitor!.findMany({ where: { appId: { in: ids }, auto: true }, select: { appId: true, target: true } });
    for (const a of apps) {
      out.get(a.id)!.monitorPointsAtApp = a.domain ? monitors.some((m) => m.appId === a.id && m.target === `${a.https === false ? "http" : "https"}://${a.domain}`) : null;
    }
  } catch {
    /* unknown: no line */
  }
  return out;
}
