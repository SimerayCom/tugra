import type { PrismaService } from "../prisma/prisma.service";
import { loadProjectCtx } from "../common/resource-project";

/**
 * A Docker network another tool made (Coolify names a resource's private network after the resource's own id), which an app taken over
 * or imported from Coolify still joins. It carries no Tugra label, so the grant check cannot recognise it by itself. It is accepted for a
 * legacy grant only on Tugra's OWN records:
 *  - a Coolify takeover item or an import task on the same server whose Coolify resource id IS the network's name, mapped to a Tugra app
 *    of the same team and project as the app that deploys; and
 *  - (checked on the server, by the deploy script) every container on the network belongs to that same team and project, and the
 *    deploying app's own running container is already on it.
 * Anything else - another team's or another project's resource, a name nothing in Tugra recorded - is refused. Isolation between teams
 * and projects is kept; a container being on a network is never enough by itself.
 */
export interface AdoptedNetworkProof {
  /** Which record tied the network to this project, for the deploy log (ids only). */
  record: string;
  /** Container-name patterns of this project's apps and databases on the server (`tugra_<id>`, `tugra_<id>-*`, `tugra_<id>__*`, `tugra_db_<id>`). */
  members: string[];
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
  // 1. a takeover on this server whose item for that Coolify resource became an app of this project
  const takeovers = await prisma.coolifyTakeover.findMany({ where: { serverId: app.serverId }, select: { id: true, items: true } });
  for (const t of takeovers) {
    const items = Array.isArray(t.items) ? (t.items as Array<{ itemRef?: string; appId?: string }>) : [];
    for (const i of items) {
      if (coolifyIdOf(i.itemRef) === name && typeof i.appId === "string" && (await sameProject(i.appId))) {
        record = `takeover ${t.id} item ${i.itemRef}`;
        break;
      }
    }
    if (record) break;
  }
  // 2. an import task on this server that created an app of this project from that Coolify resource
  if (!record) {
    const tasks = await prisma.bulkTask.findMany({ where: { serverId: app.serverId, itemRef: { contains: name }, resourceType: "application" }, select: { opId: true, itemRef: true, resourceId: true } });
    for (const t of tasks) {
      if (coolifyIdOf(t.itemRef) === name && t.resourceId && (await sameProject(t.resourceId))) {
        record = `import ${t.opId} item ${t.itemRef}`;
        break;
      }
    }
  }
  if (!record) return null;

  // the containers this project may have on the network: its apps and databases on this server
  const [apps, dbs] = await Promise.all([
    prisma.application.findMany({ where: { serverId: app.serverId, teamId: app.teamId }, select: { id: true, environmentId: true } }),
    prisma.database.findMany({ where: { serverId: app.serverId, teamId: app.teamId }, select: { id: true, environmentId: true } }),
  ]);
  const members: string[] = [];
  for (const a of apps) {
    if (!TUGRA_ID.test(a.id) || (await loadProjectCtx(prisma, a.environmentId)).projectId !== project) continue;
    members.push(`tugra_${a.id}`, `tugra_${a.id}-*`, `tugra_${a.id}__*`);
  }
  for (const d of dbs) {
    if (!d.environmentId || !TUGRA_ID.test(d.id) || (await loadProjectCtx(prisma, d.environmentId)).projectId !== project) continue;
    members.push(`tugra_db_${d.id}`);
  }
  return { record, members };
}
