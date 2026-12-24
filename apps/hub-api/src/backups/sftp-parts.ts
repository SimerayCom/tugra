/**
 * A run that was killed, or lost, cannot remove its own `<name>.part` from an SFTP server, so the hub does: right after the run, and again at
 * the next run of the same resource until it succeeded (the failed rows are the list of what to do). Best effort: it never touches a row, and
 * every failure is silent. Deleting a failed row removes its `.part` through the ordinary delete script.
 */
import type { PrismaService } from "../prisma/prisma.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { DestinationSpec } from "./destination";
import { parseSftpSwept, sftpSweepScript, type SftpLeftover } from "./sftp-script";

const SWEEP_TIMEOUT_MS = 120_000;
const SWEEP_ROWS = 50;
/** Added to a run's longest duration before a row with no recorded result is taken for over. */
const OVER_SLACK_MS = 3_600_000;

/** Rows already swept after their run was certainly over (lost on a hub restart: they are swept once more). */
const swept = new Set<string>();

export interface FailedRun extends SftpLeftover {
  id: string;
  destinationId: string | null;
  createdAt: Date;
  exitCode?: number | null;
}

export interface SweepContext {
  agentWs: Pick<AgentWsServer, "sendCommand">;
  serverId: string;
  spec: (destinationId: string) => Promise<DestinationSpec>;
  /** The longest a run of this kind can last. */
  maxRunMs: number;
}

export async function sweepSftpParts(ctx: SweepContext, rows: () => Promise<FailedRun[]>): Promise<void> {
  try {
    const byDest = new Map<string, FailedRun[]>();
    for (const r of await rows()) {
      if (!r.destinationId || swept.has(r.id)) continue;
      byDest.set(r.destinationId, [...(byDest.get(r.destinationId) ?? []), r]);
    }
    for (const [destinationId, runs] of byDest) {
      try {
        const dest = await ctx.spec(destinationId);
        if (dest.type !== "SFTP" || !dest.sftp) continue;
        const res = await ctx.agentWs.sendCommand(ctx.serverId, sftpSweepScript(dest.sftp, runs), "backup", SWEEP_TIMEOUT_MS, undefined, undefined, { sensitive: true });
        if (res.exitCode !== 0) continue;
        for (const i of parseSftpSwept(res.output)) {
          const r = runs[i];
          // with no result the run may still be going (between two uploads it has no curl): look again next time
          if (r && (r.exitCode != null || Date.now() - r.createdAt.getTime() > ctx.maxRunMs + OVER_SLACK_MS)) swept.add(r.id);
        }
      } catch {
        /* offline, or a destination that cannot be resolved: the next run tries again */
      }
    }
  } catch {
    /* best effort */
  }
}

const failed = { status: "FAILED" as const, destinationId: { not: null } };
const newest = { orderBy: { createdAt: "desc" as const }, take: SWEEP_ROWS };

/** A database's failed backups, with the names a Postgres cluster backup stores beside the main object. */
export function sweepDatabaseParts(prisma: PrismaService, ctx: SweepContext, databaseId: string): Promise<void> {
  return sweepSftpParts(ctx, async () =>
    (await prisma.backup.findMany({ where: { databaseId, ...failed }, ...newest })).map((b) => {
      const key = `${databaseId}/${b.filename}`;
      return { id: b.id, destinationId: b.destinationId, createdAt: b.createdAt, exitCode: b.exitCode, key, extra: [`${key}.manifest`, `${key}.manifest.gpg`], sidecars: true };
    }),
  );
}

export function sweepVolumeParts(prisma: PrismaService, ctx: SweepContext, appId: string): Promise<void> {
  return sweepSftpParts(ctx, async () =>
    (await prisma.volumeBackup.findMany({ where: { appId, ...failed }, ...newest })).map((b) => ({
      id: b.id,
      destinationId: b.destinationId,
      createdAt: b.createdAt,
      exitCode: b.exitCode,
      key: `${appId}/${b.volumeName}/${b.filename}`,
    })),
  );
}

export function sweepHubParts(prisma: PrismaService, ctx: SweepContext, ns: string): Promise<void> {
  return sweepSftpParts(ctx, async () =>
    (await prisma.hubBackup.findMany({ where: failed, ...newest })).map((b) => ({ id: b.id, destinationId: b.destinationId, createdAt: b.createdAt, key: `${ns}/${b.filename}` })),
  );
}
