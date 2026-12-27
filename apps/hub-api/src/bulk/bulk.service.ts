import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { onHostNamespaces } from "../common/host-exec";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";

const CONCURRENCY = 10;

export interface PlannedTarget {
  serverId: string;
  run: boolean; // false → SKIPPED (unknown server, not writable, or protected)
  /** Skipped because the server is protected from fleet-wide operations (only with `skipProtected`). */
  protected?: true;
}

/** Why a protected server was left out, in the words a task row and a result show. */
export const PROTECTED_SKIP = "skipped: this server is protected from fleet-wide operations";

/** Why a server of a stopped run was left out. */
export const STOPPED_SKIP = "skipped: the run was stopped before this server";

/** Decide which selected targets the user may act on — needs the domain permission the bulk op
 *  requires (shared across bulk-run, backup/monitor/cleanup bulk config). Pure → unit-tested. */
export function planTargets(
  serverIds: string[],
  servers: { id: string; teamId: string; bulkProtected?: boolean | null }[],
  permsByTeam: Map<string, Set<string>>,
  permission: string,
  opts: { skipProtected?: boolean } = {},
): PlannedTarget[] {
  return serverIds.map((id) => {
    const s = servers.find((x) => x.id === id);
    const perms = s ? permsByTeam.get(s.teamId) : undefined;
    const allowed = !!s && (perms?.has(permission) ?? false);
    // A protected server sits out operations over many servers; one aimed at it alone does not pass skipProtected.
    if (allowed && opts.skipProtected && s?.bulkProtected) return { serverId: id, run: false, protected: true };
    return { serverId: id, run: allowed };
  });
}

@Injectable()
export class BulkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly config: ConfigService,
  ) {}

  async run(
    userId: string,
    serverIds: string[],
    command: string,
  ): Promise<{ opId: string }> {
    const servers = await this.prisma.server.findMany({
      where: { id: { in: serverIds } },
      select: { id: true, teamId: true, bulkProtected: true },
    });
    const permsByTeam = await this.access.permissionsByTeam(userId);
    const targets = planTargets(serverIds, servers, permsByTeam, "bulk", { skipProtected: true });

    const op = await this.prisma.bulkOperation.create({
      data: { actorId: userId, command },
    });
    const runnable: string[] = [];
    for (const tgt of targets) {
      const task = await this.prisma.bulkTask.create({
        data: {
          opId: op.id,
          serverId: tgt.serverId,
          status: tgt.run ? "PENDING" : "SKIPPED",
          ...(tgt.protected ? { output: PROTECTED_SKIP } : {}),
        },
      });
      if (tgt.run) runnable.push(task.id);
    }
    await this.audit.log({
      actor: userId,
      action: "bulk.run",
      target: op.id,
      meta: { command, total: serverIds.length, run: runnable.length, ...(targets.some((t) => t.protected) ? { protected: targets.filter((t) => t.protected).length } : {}) },
    });

    void this.fanout(runnable, command); // don't block the response
    return { opId: op.id };
  }

  private async fanout(taskIds: string[], command: string): Promise<void> {
    let i = 0;
    const worker = async () => {
      while (i < taskIds.length) {
        const id = taskIds[i++];
        await this.runTask(id, command);
      }
    };
    const n = Math.min(CONCURRENCY, taskIds.length) || 0;
    await Promise.all(Array.from({ length: n }, () => worker()));
  }

  private async runTask(taskId: string, command: string): Promise<void> {
    const t = await this.prisma.bulkTask.findUnique({ where: { id: taskId } });
    if (!t) return;
    // Taken only while it still waits: a stop that came first has already left this server out.
    const taken = await this.prisma.bulkTask.updateMany({
      where: { id: taskId, status: "PENDING" },
      data: { status: "RUNNING", startedAt: new Date() },
    });
    if (taken.count !== 1) return;
    try {
      const timeoutMs = this.config.get<number>("BULK_COMMAND_TIMEOUT_MS") ?? 300_000;
      // The operator means the SERVER: `df`, `free`, `uptime`, `systemctl`, `ss`, `apt`, `hostname` in the agent's own container would
      // answer about the container (or not exist there). The command runs in the host's namespaces; when they cannot be entered it
      // fails with TUGRA_HOST_UNAVAILABLE, never as a command that quietly ran in the container.
      const r = await this.agentWs.sendCommand(t.serverId, onHostNamespaces(command, { deadlineSec: Math.min(3600, Math.max(5, Math.floor(timeoutMs / 1000) - 5)) }), "bulk", timeoutMs);
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: {
          status: "DONE",
          exitCode: r.exitCode,
          output: r.output.slice(0, 65536),
          finishedAt: new Date(),
        },
      });
    } catch (e) {
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: {
          status: "FAILED",
          output: e instanceof Error ? e.message : "failed",
          finishedAt: new Date(),
        },
      });
    }
  }

  /**
   * Stop a command run: the servers it has not reached are skipped, the ones at work finish. Only its starter, and only while they may
   * still run commands on one of its servers. Asking again, or for a run that is over, changes nothing. The answer carries no output.
   */
  async stop(userId: string, opId: string): Promise<{ opId: string; stopped: boolean; tasks: { serverId: string; status: string }[] }> {
    const op = await this.prisma.bulkOperation.findUnique({
      where: { id: opId },
      select: { actorId: true, kind: true, tasks: { select: { serverId: true } } },
    });
    // an import has a cancel of its own
    if (!op || op.kind !== "command") throw new NotFoundException("operation not found");
    if (op.actorId !== userId) throw new ForbiddenException("not your operation");
    const ids = [...new Set(op.tasks.map((t) => t.serverId))];
    const servers = await this.prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, teamId: true } });
    if (!planTargets(ids, servers, await this.access.permissionsByTeam(userId), "bulk").some((p) => p.run)) {
      throw new ForbiddenException("insufficient permission for this team");
    }
    const now = new Date();
    const { count } = await this.prisma.bulkTask.updateMany({
      where: { opId, status: "PENDING" },
      data: { status: "SKIPPED", output: STOPPED_SKIP, finishedAt: now },
    });
    if (count > 0) {
      await this.prisma.bulkOperation.updateMany({ where: { id: opId, cancelRequestedAt: null }, data: { cancelRequestedAt: now } });
      await this.audit.log({ actor: userId, action: "bulk.stop", target: opId, meta: { total: op.tasks.length, skipped: count } });
    }
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId }, select: { serverId: true, status: true }, orderBy: { serverId: "asc" } });
    return { opId, stopped: count > 0, tasks };
  }

  /**
   * An operation of the caller. What a server answered to a command is shown only while they may still run commands on it; none of the
   * servers it reached left to them reads as no such operation. An import has a view and rules of its own.
   */
  async get(userId: string, opId: string) {
    const op = await this.prisma.bulkOperation.findUnique({
      where: { id: opId },
      include: { tasks: { orderBy: { serverId: "asc" } } },
    });
    if (!op) throw new NotFoundException("operation not found");
    if (op.actorId !== userId) throw new ForbiddenException("not your operation");
    // Never expose the importer migration-token columns (even the hash + expiry reveal token liveness).
    const { migrationTokenHash: _h, migrationTokenExpiresAt: _e, ...safe } = op;
    if (op.kind !== "command") return safe;
    // a skipped server was sent nothing: its line holds only the hub's own reason
    const ids = [...new Set(op.tasks.filter((t) => t.status !== "SKIPPED").map((t) => t.serverId))];
    if (ids.length === 0) return safe;
    const servers = await this.prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, teamId: true } });
    const allowed = new Set(planTargets(ids, servers, await this.access.permissionsByTeam(userId), "bulk").filter((p) => p.run).map((p) => p.serverId));
    if (servers.length > 0 && allowed.size === 0) throw new NotFoundException("operation not found");
    return { ...safe, tasks: safe.tasks.map((t) => (t.status === "SKIPPED" || allowed.has(t.serverId) ? t : { ...t, output: null, withheld: true as const })) };
  }
}
