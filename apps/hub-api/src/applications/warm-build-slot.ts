import type { Prisma } from "@prisma/client";
import { APP_MOVE_TERMINAL } from "../common/app-move-guard";
import { asGateWait } from "../deploy-gates/claim";
import { runningBuildsWhere } from "./build-slots";

/**
 * The build after a move (app-moves/warm-build.ts) is a favour to the next deploy, so it never competes with real work on its server: it
 * starts only when nothing builds or moves there, and gives way as soon as something wants to. Both sides decide under the server's row
 * lock: a deploy's claim (claimNext) and the start of this build can never both go through.
 */
export type WarmBuildBlocker = "deploy_active" | "server_busy";

type SlotReader = Pick<Prisma.TransactionClient, "deployment" | "appMove" | "projectMove">;

const PROJECT_MOVE_OVER = ["COMPLETED", "ROLLED_BACK", "FAILED"];

/** What keeps the build after a move of `appId` off `host` now, or null when the server is free for it. */
export async function warmBuildBlocker(db: SlotReader, host: string, appId: string): Promise<WarmBuildBlocker | null> {
  // a deploy of the app itself leaves the same cache
  if (await db.deployment.count({ where: { appId, status: { in: ["QUEUED", "RUNNING"] } } })) return "deploy_active";
  const building = runningBuildsWhere(host);
  if (await db.deployment.count({ where: building })) return "server_busy";
  const queued = await db.deployment.findMany({ where: { ...building, status: "QUEUED" }, select: { waitReason: true } });
  // one that its app's gate holds (an approval, a time window) builds nothing for now, however long that takes
  if (queued.some((d) => !asGateWait(d.waitReason))) return "server_busy";
  const here = [{ sourceServerId: host }, { targetServerId: host }];
  if (await db.appMove.count({ where: { OR: here, phase: { notIn: APP_MOVE_TERMINAL } } })) return "server_busy";
  if (await db.projectMove.count({ where: { OR: here, phase: { notIn: PROJECT_MOVE_OVER } } })) return "server_busy";
  return null;
}

/** A build after a move that THIS process (`bootId`) runs on `host`. One that a restarted hub left behind is not at work any more and holds up nothing. */
export function warmBuildRunningWhere(host: string, bootId: string): Prisma.AppMoveWhereInput {
  return {
    targetServerId: host,
    AND: [{ warmBuild: { path: ["state"], equals: "running" } }, { warmBuild: { path: ["owner"], equals: bootId } }],
  };
}
