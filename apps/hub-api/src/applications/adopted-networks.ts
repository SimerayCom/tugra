import type { PrismaService } from "../prisma/prisma.service";
import { loadProjectCtx } from "../common/resource-project";

/**
 * A Docker network another tool made (Coolify names a resource's private network after the resource's own id), which an app taken over
 * or imported from Coolify still joins. It carries no Tugra label, so the grant check cannot recognise it by itself. It is accepted for a
 * legacy grant only on Tugra's OWN records:
 *  - a Coolify takeover item on the same server whose Coolify resource id IS the network's name, mapped to a Tugra app of the same
 *    team and project as the app that deploys; and
 *  - (checked on the server, by the deploy script) the network has no labels at all and every container on it is this project's - by
 *    what Docker says about it (compose project label and working directory Tugra set, or an exact Tugra name with no compose label),
 *    never by its name alone. The deploying app's own container need not be running (a stopped or crashed app stays deployable).
 * Anything else - another team's or another project's resource, a name nothing in Tugra recorded - is refused. Isolation between teams
 * and projects is kept; a container being on a network is never enough by itself.
 */
/** Who may be on a legacy network of this project: its apps and databases on the server, told apart the way the deploy script checks them. */
export interface ProjectMembers {
  /** Docker-run apps: a member `tugra_<id>` / `tugra_<id>__*` WITHOUT any compose label. */
  apps: string[];
  /** Compose apps: a member named `tugra_<id>-...` whose compose project label is `tugra_<id>` and working dir `/etc/tugra/compose/<id>`. */
  composeApps: string[];
  /** Databases: a member `tugra_db_<id>` without any compose label. */
  dbs: string[];
}

export interface AdoptedNetworkProof {
  /** Which record tied the network to this project, for the deploy log (ids only). */
  record: string;
}

/** A Coolify resource id (the shape Coolify gives its network names). */
const COOLIFY_ID = /^[a-z0-9]{20,32}$/;
/** Tugra ids (cuid): safe in a shell `case` pattern. */
const TUGRA_ID = /^[a-z0-9]{20,32}$/;

interface ProofApp {
  id: string;
  serverId: string;
  teamId: string;
  environmentId: string;
}

/** The Coolify id inside an item reference (`<kind>:<serverRef>:<uuid>[:...]`), or null. */
function coolifyIdOf(itemRef: string | null | undefined): string | null {
  const parts = (itemRef ?? "").split(":");
  return parts.length >= 3 && COOLIFY_ID.test(parts[2]) ? parts[2] : null;
}

export async function adoptedNetworkProof(prisma: PrismaService, app: ProofApp, name: string): Promise<AdoptedNetworkProof | null> {
  if (!COOLIFY_ID.test(name)) return null;
  const project = (await loadProjectCtx(prisma, app.environmentId)).projectId;
  if (!project) return null;
  const sameProject = async (appId: string): Promise<boolean> => {
    const other = await prisma.application.findUnique({ where: { id: appId }, select: { teamId: true, serverId: true, environmentId: true } });
    if (!other || other.teamId !== app.teamId || other.serverId !== app.serverId) return false;
    return (await loadProjectCtx(prisma, other.environmentId)).projectId === project;
  };

  let record: string | null = null;
  // A takeover on this server whose item for that Coolify resource became an app of this project. Only a takeover counts: it read the
  // resource on THIS server itself. (An import task's id comes from a source the hub reads over its API, possibly another host, so it
  // could name any local network: it is not a proof.)
  // Only an item that really took over the resource on this box counts (state "switched", in a takeover that switched): a planned or
  // skipped item may carry a reference copied from an import plan for a resource that never ran here.
  const takeovers = await prisma.coolifyTakeover.findMany({ where: { serverId: app.serverId, status: { in: ["SWAPPED", "VERIFIED"] } }, select: { id: true, items: true } });
  for (const t of takeovers) {
    const items = Array.isArray(t.items) ? (t.items as Array<{ itemRef?: string; appId?: string; state?: string }>) : [];
    for (const i of items) {
      if (i.state === "switched" && coolifyIdOf(i.itemRef) === name && typeof i.appId === "string" && (await sameProject(i.appId))) {
        record = `takeover ${t.id} item ${i.itemRef}`;
        break;
      }
    }
    if (record) break;
  }
  if (!record) return null;

  return { record };
}

/** This project's apps and databases on the app's server (nothing of another project or team). Null when the app has no project. */
export async function projectMembers(prisma: PrismaService, app: ProofApp): Promise<ProjectMembers | null> {
  const project = (await loadProjectCtx(prisma, app.environmentId)).projectId;
  if (!project) return null;
  const [apps, dbs] = await Promise.all([
    prisma.application.findMany({ where: { serverId: app.serverId, teamId: app.teamId }, select: { id: true, environmentId: true, source: true } }),
    prisma.database.findMany({ where: { serverId: app.serverId, teamId: app.teamId }, select: { id: true, environmentId: true } }),
  ]);
  const out: ProjectMembers = { apps: [], composeApps: [], dbs: [] };
  for (const a of apps) {
    if (!TUGRA_ID.test(a.id) || (await loadProjectCtx(prisma, a.environmentId)).projectId !== project) continue;
    (a.source === "COMPOSE" ? out.composeApps : out.apps).push(a.id);
  }
  for (const d of dbs) {
    if (!d.environmentId || !TUGRA_ID.test(d.id) || (await loadProjectCtx(prisma, d.environmentId)).projectId !== project) continue;
    out.dbs.push(d.id);
  }
  return out;
}
