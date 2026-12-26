import { ConflictException } from "@nestjs/common";
import type { Prisma, TestWorker } from "@prisma/client";

/**
 * A server opened to test runs is for tests only, unless a person says that they may run beside apps (`besideApps`). Tests-only is held from
 * both sides: no run is given room while something else lives there, and no app or database is put there while it takes tests.
 */
export interface Living {
  apps: number;
  databases: number;
  /** Running containers that are neither of these nor Tugra's helpers: another panel's, or the hub's own. */
  containers: number;
  /** A swarm can place any of its services on its nodes. */
  swarm: boolean;
}

type Db = Pick<Prisma.TransactionClient, "application" | "containerState" | "database" | "server">;

const HUB = /^tugra-(hub-api|web|postgres|redis)-\d+$/;
/** The agent, the proxy, test runs and short-lived helpers are on every server Tugra looks after. */
const isHelper = (name: string): boolean => name.startsWith("tugra-") && !HUB.test(name);

export async function livesOn(db: Db, serverId: string): Promise<Living> {
  const [apps, databases, states, server] = await Promise.all([
    db.application.count({ where: { serverId } }),
    db.database.count({ where: { serverId } }),
    db.containerState.findMany({ where: { serverId, status: { in: ["running", "restarting", "paused"] } }, select: { containerName: true } }),
    db.server.findUnique({ where: { id: serverId }, select: { swarmRole: true } }),
  ]);
  return { apps, databases, containers: states.filter((s) => !isHelper(s.containerName)).length, swarm: !!server?.swarmRole };
}

export const isFree = (l: Living): boolean => l.apps + l.databases + l.containers === 0 && !l.swarm;

export function describeLiving(l: Living): string {
  const parts = [l.apps && `${l.apps} app(s)`, l.databases && `${l.databases} database(s)`, l.containers && `${l.containers} running container(s)`, l.swarm && "a swarm node"];
  return parts.filter(Boolean).join(", ");
}

/** Refuse to put an app or a database on a server that is for tests only. A worker that is turned off, or was opened by a former team, holds nothing back. */
export function assertTakesApps(server: { teamId: string; testWorker: Pick<TestWorker, "besideApps" | "enabled" | "teamId"> | null }): void {
  const w = server.testWorker;
  if (!w || w.besideApps || !w.enabled || w.teamId !== server.teamId) return;
  throw new ConflictException({ message: "this server is for test runs only; choose another one, or turn its test runs off first", code: "SERVER_TESTS_ONLY" });
}
