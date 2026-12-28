import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { Observable } from "rxjs";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { LogStreamService, type LogStreamEvent } from "../agent-gateway/log-stream.service";
import { composeAppsByProject, ContainerMetricsService, resolveContainerLabel, type ContainerInventoryRow } from "../metrics/container-metrics.service";
import { clampTail, normalizeSince, normalizeSearch } from "../common/log-filters";
import { LOG_TAIL_ALL, logFileName } from "../common/log-download";
import { sendFixed } from "./fixed-ops";
import { CryptoService } from "../crypto/crypto.service";
import { writeOnlyLogValues } from "../secret-safety/app-write-only";
import { hideInLogStream } from "../secret-safety/log-hide";

// A plain docker container name. The target is also matched against the server's live inventory before
// use, so this is defence in depth against a name that would reach the shell-less docker/grep argv.
const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export type ContainerAction = "start" | "restart" | "stop" | "remove";
// `remove` force-removes (stop + rm) since the UI only exposes it for foreign, non-managed containers.
const DOCKER_CMD: Record<ContainerAction, string> = { start: "start", restart: "restart", stop: "stop", remove: "rm -f" };

/** The command of one lifecycle action; `container` matched CONTAINER_RE. The agent's catalog builds the same bytes (op-container.json). */
export function containerActionScript(action: ContainerAction, container: string): string {
  return `docker ${DOCKER_CMD[action]} ${container}`;
}

export interface HostContainer {
  name: string;
  state: string;
  kind: ContainerInventoryRow["kind"];
  label: string;
  resourceId?: string;
  // Last-known crash/health state from the container-health poll (ContainerState), joined in so a
  // stopped container can be badged "Exit 137" / "OOM" / restart count. Absent when not yet recorded.
  restartCount?: number;
  exitCode?: number;
  oomKilled?: boolean;
  health?: string | null;
  finishedAt?: string | null;
}

/**
 * View the logs of ANY container on a managed host (not just a Tugra app/db), from the server's
 * Containers tab. Writer-level (servers:ops) because container logs can carry secrets, and the target
 * container is validated against the server's live inventory so only a container actually running on
 * that host can be targeted — never an arbitrary name. Reuses the signed `logs` capability + the same
 * log pipeline the app/database viewers use.
 */
@Injectable()
export class ContainerOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly logStream: LogStreamService,
    private readonly containerMetrics: ContainerMetricsService,
    private readonly crypto: CryptoService,
  ) {}

  /** Pre-flight access check (writer + agent online + the container really is on this host). Run from
   *  a guard so `@Sse` returns a real 403/400/503 instead of a committed 200 stream. */
  async assertLogAccess(userId: string, serverId: string, container: string): Promise<void> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("agent offline");
    await this.assertKnownContainer(serverId, container);
  }

  /** The write-only values of the app a container belongs to: hidden here as in the app's own logs. Null for any other container. */
  private async hiddenIn(serverId: string, container: string): Promise<string[] | null> {
    const row = await this.assertKnownContainer(serverId, container);
    const app = row.kind === "app" && row.resourceId ? await this.prisma.application.findUnique({ where: { id: row.resourceId } }) : null;
    return app ? writeOnlyLogValues(this.prisma, this.crypto, app) : null;
  }

  private async assertKnownContainer(serverId: string, container: string): Promise<ContainerInventoryRow> {
    if (!CONTAINER_RE.test(container ?? "")) throw new BadRequestException("invalid container name");
    const inv = await this.containerMetrics.forServer(serverId);
    const row = inv.containers.find((c) => c.name === container);
    if (!row) throw new BadRequestException("unknown container on this server");
    return row;
  }

  async streamLogs(
    userId: string,
    serverId: string,
    container: string,
    opts: { tail?: number; follow?: boolean; since?: string; search?: string },
  ): Promise<Observable<LogStreamEvent>> {
    await this.assertLogAccess(userId, serverId, container);
    const hide = await this.hiddenIn(serverId, container);
    await this.audit.log({ actor: userId, action: "server.container.logs.stream", target: serverId, meta: { container } });
    const search = normalizeSearch(opts.search);
    const stream = this.logStream.stream(serverId, container, { tail: clampTail(opts.tail), follow: opts.follow ?? true, since: normalizeSince(opts.since), search });
    return hideInLogStream(stream, hide, search);
  }

  /** The whole log of one host container as a stream, for a file download (no line cap). */
  async downloadLogs(userId: string, serverId: string, container: string, opts: { since?: string }): Promise<{ stream: Observable<LogStreamEvent>; name: string }> {
    await this.assertLogAccess(userId, serverId, container);
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("agent offline");
    const hide = await this.hiddenIn(serverId, container);
    await this.audit.log({ actor: userId, action: "server.container.logs.download", target: serverId, meta: { container } });
    return {
      stream: hideInLogStream(this.logStream.stream(serverId, container, { tail: LOG_TAIL_ALL, follow: false, since: normalizeSince(opts.since), search: "" }), hide),
      name: logFileName(container),
    };
  }

  /**
   * Host-wide container inventory INCLUDING stopped containers (so the Containers tab can show a stopped
   * container and offer Start — the metrics inventory is running-only). Writer-level (servers:ops), live
   * `docker ps -a` over the agent. Each row carries docker's state + a friendly label/kind so the UI can
   * decide Start vs Stop and which container is Tugra-managed vs foreign.
   */
  async list(userId: string, serverId: string): Promise<{ containers: HostContainer[] }> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("agent offline");
    const containers = await this.liveInventory(serverId);
    // Enrich with last-known crash/health state (exit code, OOM, restart count, health) from the
    // container-health poll so a stopped/crashed container can be badged. DB-only, best-effort: join in
    // list() (NOT liveInventory — action() shares that path and doesn't need these fields).
    const states = await this.prisma.containerState.findMany({
      where: { serverId },
      select: { containerName: true, exitCode: true, oomKilled: true, restartCount: true, health: true, finishedAt: true },
    });
    const stateByName = new Map(states.map((s) => [s.containerName, s]));
    for (const c of containers) {
      const st = stateByName.get(c.name);
      if (!st) continue;
      c.exitCode = st.exitCode;
      c.oomKilled = st.oomKilled;
      c.restartCount = st.restartCount;
      c.health = st.health;
      c.finishedAt = st.finishedAt ? st.finishedAt.toISOString() : null;
    }
    containers.sort((a, b) => a.label.localeCompare(b.label));
    return { containers };
  }

  /**
   * Live `docker ps -a` → rows with state + resolved label/kind. Throws if the agent can't list. Stopped containers are in it (docker
   * stats, the metrics inventory, only sees running ones, so a stopped container would vanish and could not be started again). State is
   * docker's own: running | exited | created | paused | restarting | dead.
   */
  private async liveInventory(serverId: string): Promise<HostContainer[]> {
    const r = await sendFixed(this.agentWs, serverId, "container.list", 15_000);
    if (r.exitCode !== 0) throw new ServiceUnavailableException(`could not list containers (exit ${r.exitCode})`);
    const [apps, dbs, states] = await Promise.all([
      this.prisma.application.findMany({ where: { serverId }, select: { id: true, name: true, source: true, composeAdopt: true } }),
      this.prisma.database.findMany({ where: { serverId }, select: { id: true, name: true } }),
      // The compose project the health poll read: an app's container under its own name is managed too, so it can't be removed here.
      this.prisma.containerState.findMany({ where: { serverId, composeProject: { not: null } }, select: { containerName: true, composeProject: true } }),
    ]);
    const appsById = new Map(apps.map((a) => [a.id, a.name]));
    const dbsById = new Map(dbs.map((d) => [d.id, d.name]));
    const projects = composeAppsByProject(apps);
    const projectOf = new Map(states.map((s) => [s.containerName, s.composeProject]));
    return r.output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [name, state] = l.split("\t");
        const friendly = resolveContainerLabel(name ?? "", appsById, dbsById, undefined, projects.get(projectOf.get(name ?? "") ?? ""));
        return { name: name ?? "", state: state ?? "", kind: friendly.kind, label: friendly.label, resourceId: friendly.resourceId };
      })
      .filter((c) => c.name);
  }

  /**
   * Lifecycle action on a container (start / restart / stop / remove). Writer-level (servers:ops), and the
   * container is validated against the live `docker ps -a` inventory (NOT the running-only metrics list, so a
   * stopped container can still be Started/Removed). Strong guards: Tugra's OWN control-plane stack
   * (hub / web / agent / postgres / redis / updater) can never be touched here; `remove` is allowed
   * ONLY on a foreign (non-Tugra-managed) container and ONLY with a matching name confirmation — a
   * managed app/database must be removed through its own delete so records + volumes are cleaned up.
   */
  async action(userId: string, serverId: string, container: string, action: ContainerAction, confirmName?: string): Promise<void> {
    if (!CONTAINER_RE.test(container ?? "")) throw new BadRequestException("invalid container name");
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("agent offline");
    const inv = await this.liveInventory(serverId);
    const row = inv.find((c) => c.name === container);
    if (!row) throw new BadRequestException("unknown container on this server");
    if (row.kind === "system") throw new BadRequestException("Tugra's own containers can't be managed here");
    if (action === "remove") {
      if (row.kind !== "other") throw new BadRequestException("delete the app or database instead to remove its container");
      if (confirmName !== container) throw new BadRequestException("confirmation name does not match");
    }
    // Verify the docker command actually succeeded. sendCommand resolves even on a non-zero exit (it rejects
    // only on offline/timeout), and the container was just inventory-validated, so exitCode != 0 is a genuine
    // failure — don't audit success or let the UI toast claim it worked.
    const r = await (this.agentWs.supportsOp(serverId, `container.${action}`)
      ? this.agentWs.sendOp(serverId, `container.${action}`, { name: container }, "bulk", 60_000)
      : this.agentWs.sendCommand(serverId, containerActionScript(action, container), "bulk", 60_000));
    if (r.exitCode !== 0) throw new ServiceUnavailableException(`docker ${action} failed (exit ${r.exitCode})`);
    await this.audit.log({ actor: userId, action: `server.container.${action}`, target: serverId, meta: { container } });
  }
}
