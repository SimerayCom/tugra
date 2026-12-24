import type { PrismaService } from "../prisma/prisma.service";
import { LIVE_RUN_STATUSES } from "../migration-runs/core/run-contract";

/** Is the app a resource of the import op of a live migration run that has not passed its point of no return? One cheap read when no run is live. */
export async function heldByMigrationRun(prisma: PrismaService, appId: string): Promise<boolean> {
  const runs = await prisma.migrationRun.findMany({ where: { ponrAt: null, opId: { not: null }, status: { in: [...LIVE_RUN_STATUSES] } }, select: { opId: true }, take: 100 });
  const opIds = runs.map((r) => r.opId).filter((x): x is string => !!x);
  if (!opIds.length) return false;
  return (await prisma.bulkTask.count({ where: { opId: { in: opIds }, kind: "app", resourceType: "application", resourceId: appId } })) > 0;
}
