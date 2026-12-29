import { randomUUID } from "node:crypto";
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma, PrismaClient } from "@prisma/client";
import { WARM_BUILD_STALE_MS, parseWarmBuild } from "../app-moves/warm-build";

/**
 * A cleanup removes unused images and build cache, which is what a build that runs there works with. So a cleanup takes the server first:
 * under the row lock a deploy's claim takes too (claimNext), it looks whether something runs and, when nothing does, writes a hold that
 * keeps new builds in the queue. The transaction is over before the server is asked anything. The hold ends by itself soon after its hub
 * is gone; while the cleanup runs it is renewed, and only its owner drops it. Every way to a cleanup goes through here.
 */
// the hold itself is 3 minutes, by the database's clock (the two statements below)
export const HOLD_RENEW_MS = 60_000;

/** Why a cleanup did not start: something runs there, or the hub could not find out. An unread answer is never taken for "nothing runs". */
export type CleanupBlock = "busy" | "unknown";

export class CleanupBlocked extends Error {
  constructor(readonly block: CleanupBlock) {
    super(block === "busy" ? "a deployment, a build or another cleanup is running on this server" : "could not find out whether a build is running on this server");
  }
}

/** The same as an answer to a person: nothing was removed, and an approval that waits still does. */
export function cleanupRefusal(block: CleanupBlock): ConflictException | ServiceUnavailableException {
  return block === "busy"
    ? new ConflictException({ statusCode: 409, message: "a deployment, a build or another cleanup is running on this server: nothing was removed; clean up again when it has finished", code: "server_busy" })
    : new ServiceUnavailableException({ statusCode: 503, message: "could not find out whether a build is running on this server: nothing was removed; try again", code: "server_state_unknown" });
}

export interface CleanupHold {
  /** Keep it for longer. False: it is no longer ours. */
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

type Db = Pick<PrismaClient, "$transaction" | "$executeRaw">;

/** Lock the server's row for the rest of the transaction; true: a cleanup holds the server. */
export async function lockServer(tx: Pick<Prisma.TransactionClient, "$queryRaw">, serverId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ held: boolean | null }[]>`SELECT id, ("cleanupHoldUntil" > (now() AT TIME ZONE 'UTC')) AS held FROM "Server" WHERE id = ${serverId} FOR UPDATE`;
  return rows?.[0]?.held === true;
}

/** The same for a swarm app's build, whose server is chosen only when it starts: any manager of the cluster, or the app's build server. */
export async function lockClusterBuild(tx: Pick<Prisma.TransactionClient, "$queryRaw">, clusterId: string, buildServerId: string | null): Promise<boolean> {
  const rows = await tx.$queryRaw<{ held: boolean | null }[]>`SELECT id, ("cleanupHoldUntil" > (now() AT TIME ZONE 'UTC')) AS held FROM "Server" WHERE ("clusterId" = ${clusterId} AND "swarmRole" = 'MANAGER') OR id = ${buildServerId ?? ""} ORDER BY id FOR UPDATE`;
  return (rows ?? []).some((r) => r.held === true);
}

/**
 * A deployment that runs on the server or builds on it (a swarm app builds on a manager of its cluster), a move that still makes its image
 * (on the new server, or on the old one when the new one is small), or the build after a move.
 */
async function somethingRuns(tx: Prisma.TransactionClient, serverId: string, now: number): Promise<boolean> {
  const deploys = await tx.deployment.count({
    where: { status: "RUNNING", application: { OR: [{ serverId }, { buildServerId: serverId }, { cluster: { servers: { some: { id: serverId, swarmRole: "MANAGER" } } } }] } },
  });
  if (deploys > 0) return true;
  const warm = await tx.appMove.findMany({ where: { targetServerId: serverId, warmBuild: { path: ["state"], equals: "running" } }, select: { warmBuild: true } });
  // one that says "running" long after any build ends was left behind by a hub that went away
  const recent = (at: number): boolean => now - at < WARM_BUILD_STALE_MS;
  if (warm.some((m) => recent(Date.parse(parseWarmBuild(m.warmBuild)?.at ?? "")))) return true;
  const at = { OR: [{ sourceServerId: serverId }, { targetServerId: serverId }] };
  /** Under way, and its plan has none of `done`. */
  const making = (m: { plan: unknown; heartbeatAt: Date | null }, ...done: string[]): boolean =>
    !!m.heartbeatAt && recent(m.heartbeatAt.getTime()) && !done.some((k) => (m.plan as Record<string, unknown> | null)?.[k]);
  // before its app stops a move makes the image (a cheap one has none); volumes that travel after that (`imageReadyAt`) need nothing a cleanup removes
  const moves = await tx.appMove.findMany({ where: { phase: "PRECHECK", ...at }, select: { plan: true, heartbeatAt: true } });
  if (moves.some((m) => making(m, "imageReadyAt", "cheap"))) return true;
  // a project move makes the images of all its apps first
  const projects = await tx.projectMove.findMany({ where: { phase: "MOVING", ...at }, select: { plan: true, heartbeatAt: true } });
  return projects.some((m) => making(m, "prebuilt"));
}

/** Take the server for a cleanup. Throws {@link CleanupBlocked}. */
export async function takeCleanupHold(db: Db, serverId: string): Promise<CleanupHold> {
  const owner = randomUUID();
  let free: boolean;
  try {
    free = await db.$transaction(async (tx) => {
      if (await lockServer(tx, serverId)) return false;
      if (await somethingRuns(tx, serverId, Date.now())) return false;
      await tx.$executeRaw`UPDATE "Server" SET "cleanupHoldBy" = ${owner}, "cleanupHoldUntil" = (now() AT TIME ZONE 'UTC') + interval '3 minutes' WHERE id = ${serverId}`;
      return true;
    });
  } catch {
    throw new CleanupBlocked("unknown");
  }
  if (!free) throw new CleanupBlocked("busy");
  return {
    // one that has run out is not taken back: a build may have started since
    renew: async () =>
      (await db.$executeRaw`UPDATE "Server" SET "cleanupHoldUntil" = (now() AT TIME ZONE 'UTC') + interval '3 minutes' WHERE id = ${serverId} AND "cleanupHoldBy" = ${owner} AND "cleanupHoldUntil" > (now() AT TIME ZONE 'UTC')`) === 1,
    release: async () => {
      await db.$executeRaw`UPDATE "Server" SET "cleanupHoldBy" = NULL, "cleanupHoldUntil" = NULL WHERE id = ${serverId} AND "cleanupHoldBy" = ${owner}`.catch(() => undefined); // it runs out by itself
    },
  };
}

/** Run `fn` while the hold is kept, then drop it, however `fn` ended. */
export async function whileHeld<T>(hold: CleanupHold, fn: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => void hold.renew().catch(() => undefined), HOLD_RENEW_MS);
  timer.unref?.();
  try {
    if (!(await hold.renew().catch(() => false))) throw new CleanupBlocked("unknown"); // it ran out before the work began
    return await fn();
  } finally {
    clearInterval(timer);
    await hold.release();
  }
}
