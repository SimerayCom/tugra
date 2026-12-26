import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService, isScoped } from "../common/team-access.service";
import { parse as parseYaml } from "yaml";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { ProxyConfigService } from "../proxy-config/proxy-config.service";
import { SwarmProxyService } from "../clusters/swarm-proxy.service";
import {
  buildProxyDynamicRemoveScript,
  buildProxyDynamicWriteScript,
  buildProxyLogsScript,
  buildProxyRestartScript,
  buildProxySetupScript,
  buildProxyAccessLogCleanupScript,
  buildProxyStatusScript,
  buildProxyStopScript,
} from "../deploy/deploy-script";
import { PROXY_DYNAMIC_NAME_RE } from "./dto";
import { PROXY_NAME } from "../deploy/deploy-script";
import { PROXYNET_MARK, buildProxyNetworkMigrateScript } from "../deploy/proxy-network";
import { originLockFilesFor } from "../applications/origin-lock-guard";

/** What the operator-started proxy network move did (see proxy-network.ts). */
export type ProxyNetworkMigrateResult = "already" | "done";

const MAX_DYNAMIC_CONFIGS = 25;

const PROXY_TIMEOUT_MS = 60_000;

export type ProxyStatus = "running" | "stopped" | "absent";

/** How a Traffic Analytics toggle reached the proxy: applied now, deferred (no running proxy / no ingress yet —
 *  the flag is honored when it is next created), failed (the flag IS saved; retry the same call or Start the
 *  proxy), not-in-pool (swarm: the server is not an ingress-pool manager, so its flag has no effect until it
 *  joins the pool), or cluster-shared (swarm: the ingress is one service and logs when ANY pool node has the
 *  flag, so the effective cluster-wide state differs from the requested one). */
export type TrafficAnalyticsApply = "applied" | "deferred" | "failed" | "not-in-pool" | "cluster-shared";
export interface TrafficAnalyticsState {
  trafficAnalytics: boolean;
  apply: TrafficAnalyticsApply;
  applyError: string | null;
}

function parseStatus(raw: string): ProxyStatus {
  const s = raw.trim().toLowerCase();
  if (s === "running") return "running";
  if (s === "" || s === "absent" || s.includes("no such")) return "absent";
  return "stopped"; // exited | created | paused | restarting | dead
}

/** Manage the Traefik reverse-proxy on a server (Coolify "Proxy" parity). */
@Injectable()
export class ProxyOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly proxyConfig: ProxyConfigService,
    private readonly swarmProxy: SwarmProxyService,
  ) {}

  async status(userId: string, serverId: string): Promise<{ status: ProxyStatus }> {
    await this.requireRead(userId, serverId);
    const r = await this.proxyCmd(serverId, "proxy.status", {}, buildProxyStatusScript());
    return { status: parseStatus(r.output) };
  }

  async start(userId: string, serverId: string): Promise<{ status: ProxyStatus }> {
    await this.requireWrite(userId, serverId);
    await this.recreateClassic(serverId);
    await this.audit.log({ actor: userId, action: "server.proxy.start", target: serverId });
    return this.statusAfter(serverId);
  }

  /** Recreate the classic per-server Traefik from the resolved config. Single source of truth
   *  (ProxyConfigService) — SAME resolver as ProxyService.ensureProxy, so `start` and a domained deploy produce
   *  an identical proxy (email, bind mode, DNS-01 creds, access log, and — on the local server — the panel
   *  router). `force: true` omits the reconcile gate: these are explicit operator actions (Start / Restart /
   *  Traffic-Analytics toggle), so pressing the button ALWAYS rebuilds the container even when the config hash
   *  would match — the bind mode / access log are (re)applied here regardless. */
  private async recreateClassic(serverId: string): Promise<void> {
    const cfg = await this.proxyConfig.resolveFor(serverId);
    const r = await this.agentWs.sendCommand(
      serverId,
      buildProxySetupScript({
        acmeEmail: cfg.acmeEmail,
        acmeKeyType: cfg.acmeKeyType,
        bind: cfg.bind,
        dnsProvider: cfg.dnsProvider,
        dnsCreds: cfg.dnsCreds,
        panel: cfg.panel,
        accessLog: cfg.accessLog,
        force: true,
        // the Cloudflare lock's files, as every deploy writes them (a rebuilt proxy reads them from the host dir)
        originLock: await originLockFilesFor(this.prisma, serverId),
      }),
      "deploy",
      PROXY_TIMEOUT_MS,
    );
    // The script removes the old container before `docker run`; a non-zero exit means the proxy is now
    // gone/broken. Fail loudly (and skip the success audit + status probe) rather than reporting success.
    if (r.exitCode !== 0) {
      throw new BadRequestException(`reverse-proxy (Traefik) start failed: ${r.output.trim().slice(-500)}`);
    }
  }

  /**
   * Turn Traffic Analytics (the proxy access log) on/off for a server. Same gate as the other server-settings
   * mutations (servers:manage). The flag write is authoritative and happens FIRST; the proxy is then re-applied
   * so the change takes effect now — the classic Traefik is recreated, a swarm member's cluster ingress is
   * ensured (its confighash folds the flag in, so the service is recreated). When there is no proxy yet the
   * flag simply applies when it is first created ("deferred"). A re-apply failure never rolls the flag back and
   * never passes silently: it is returned as apply="failed" + applyError and recorded in the audit entry.
   */
  async setTrafficAnalytics(userId: string, serverId: string, enabled: boolean): Promise<TrafficAnalyticsState> {
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, teamId: true, clusterId: true, swarmNodeId: true, cluster: { select: { swarmStatus: true } } },
    });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:manage");

    await this.prisma.server.update({ where: { id: serverId }, data: { trafficAnalytics: enabled } });

    let apply: TrafficAnalyticsApply = "applied";
    let applyError: string | null = null;
    try {
      const swarmStatus = server.cluster?.swarmStatus;
      const inSwarm = !!server.clusterId && !!server.swarmNodeId && !!swarmStatus && swarmStatus !== "NONE";
      if (inSwarm) {
        // Swarm ingress: only re-ensure when the cluster ingress already exists (ensure() would otherwise
        // create it as a side effect of a settings toggle). ensure() recomputes the confighash → recreates.
        if (swarmStatus !== "ACTIVE" && swarmStatus !== "DEGRADED") {
          apply = "deferred";
        } else {
          const cur = await this.swarmProxy.status(server.clusterId!);
          if (!(cur.exitCode === 0 && cur.output.trim())) {
            apply = "deferred";
          } else {
            // ONE ingress service for the whole pool: the flag only matters for pool managers, and logging is
            // on when ANY pool node has it — so never claim "applied" when the toggle could not take effect.
            const st = await this.swarmProxy.accessLogState(server.clusterId!, serverId);
            if (!st.inPool) {
              apply = "not-in-pool";
            } else {
              await this.swarmProxy.ensure(server.clusterId!);
              if (st.effective !== enabled) apply = "cluster-shared";
            }
          }
        }
      } else {
        // Classic: re-create only a RUNNING proxy. A stopped one was stopped on purpose (freeing :80/:443,
        // tunnel-only, ...) and recreating it would silently resurrect it; an absent one picks the flag up when
        // ensureProxy/start first creates it. Either way the saved flag is honored then ("deferred").
        const st = await this.proxyCmd(serverId, "proxy.status", {}, buildProxyStatusScript());
        if (parseStatus(st.output) !== "running") {
          apply = "deferred";
        } else {
          await this.recreateClassic(serverId);
          // OFF: the access log holds client IPs — drop it (and its rotation config) rather than leave it behind.
          // Best-effort: a cleanup hiccup must not turn a successful toggle into a failure.
          if (!enabled) {
            try {
              await this.agentWs.sendCommand(serverId, buildProxyAccessLogCleanupScript(), "deploy", PROXY_TIMEOUT_MS);
            } catch {
              /* leave it for the next toggle/recreate */
            }
          }
        }
      }
    } catch (e) {
      apply = "failed";
      applyError = (e instanceof Error ? e.message : "re-apply failed").slice(0, 500);
    }
    await this.audit.log({
      actor: userId,
      action: "server.traffic_analytics.update",
      target: serverId,
      meta: { enabled, apply },
    });
    return { trafficAnalytics: enabled, apply, applyError };
  }

  async stop(userId: string, serverId: string): Promise<{ status: ProxyStatus }> {
    await this.requireWrite(userId, serverId);
    await this.proxyCmd(serverId, "proxy.stop", {}, buildProxyStopScript());
    await this.audit.log({ actor: userId, action: "server.proxy.stop", target: serverId });
    return this.statusAfter(serverId);
  }

  async restart(userId: string, serverId: string): Promise<{ status: ProxyStatus }> {
    await this.requireWrite(userId, serverId);
    await this.proxyCmd(serverId, "proxy.restart", {}, buildProxyRestartScript());
    await this.audit.log({ actor: userId, action: "server.proxy.restart", target: serverId });
    return this.statusAfter(serverId);
  }

  async logs(userId: string, serverId: string, tail = 200): Promise<{ output: string }> {
    await this.requireWrite(userId, serverId);
    const n = Math.max(1, Math.min(1000, Math.floor(tail))); // the bounds buildProxyLogsScript applies (a non-number goes as the script)
    const r = Number.isInteger(n) ? await this.proxyCmd(serverId, "proxy.logs", { tail: String(n) }, buildProxyLogsScript(tail)) : await this.agentWs.sendCommand(serverId, buildProxyLogsScript(tail), "deploy", PROXY_TIMEOUT_MS);
    return { output: r.output.slice(0, 65536) };
  }

  // ── Dynamic configuration files (Coolify "Proxy > Dynamic Configurations" parity) ──────────────────────
  // Operator-authored Traefik dynamic-config YAML, written to the proxy's /dynamic as `user-<name>.yml` (so it
  // never collides with the Tugra-managed panel.yml / tls-*.yml). Server-admin scoped (servers:ops) — a server
  // owner already controls the whole box, so this is NOT the per-app label-hijack surface (that stays blocked).

  async listDynamicConfigs(userId: string, serverId: string): Promise<{ configs: { name: string; content: string; updatedAt: Date }[] }> {
    const teamId = await this.requireRead(userId, serverId);
    // the files may hold the routes and logins of any project on the server
    if (isScoped(await this.access.membershipAccess(userId, teamId))) throw new ForbiddenException("your access is limited to some projects of this team");
    const configs = await this.prisma.proxyDynamicConfig.findMany({
      where: { serverId },
      orderBy: { name: "asc" },
      select: { name: true, content: true, updatedAt: true },
    });
    return { configs };
  }

  async putDynamicConfig(userId: string, serverId: string, name: string, content: string): Promise<void> {
    await this.requireWrite(userId, serverId);
    if (!PROXY_DYNAMIC_NAME_RE.test(name)) throw new BadRequestException("invalid config name");
    // Validate it parses as a YAML mapping (Traefik config is an http:/tls:/tcp: map) BEFORE touching the
    // proxy — a syntax error is caught here with a clear 400 instead of silently taking routes offline on
    // Traefik's next reload.
    let doc: unknown;
    try {
      doc = parseYaml(content);
    } catch (e) {
      throw new BadRequestException(`invalid YAML: ${e instanceof Error ? e.message : "parse error"}`);
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new BadRequestException("the config must be a YAML mapping (e.g. start with `http:` or `tls:`)");
    }
    const existing = await this.prisma.proxyDynamicConfig.findUnique({ where: { serverId_name: { serverId, name } }, select: { id: true } });
    if (!existing && (await this.prisma.proxyDynamicConfig.count({ where: { serverId } })) >= MAX_DYNAMIC_CONFIGS) {
      throw new BadRequestException(`too many dynamic config files (max ${MAX_DYNAMIC_CONFIGS})`);
    }
    // Write to the proxy FIRST — if the agent is offline or the write fails, nothing is persisted (fail-closed).
    const r = await this.agentWs.sendCommand(serverId, buildProxyDynamicWriteScript(name, content), "deploy", PROXY_TIMEOUT_MS);
    if (r.exitCode !== 0) throw new BadRequestException(`writing the dynamic config failed: ${r.output.trim().slice(-500)}`);
    await this.prisma.proxyDynamicConfig.upsert({
      where: { serverId_name: { serverId, name } },
      create: { serverId, name, content },
      update: { content },
    });
    await this.audit.log({ actor: userId, action: "server.proxy.dynamic.put", target: serverId, meta: { name } });
  }

  async deleteDynamicConfig(userId: string, serverId: string, name: string): Promise<void> {
    await this.requireWrite(userId, serverId);
    // The name is part of a shell command below; nothing else has checked it on this route.
    if (!PROXY_DYNAMIC_NAME_RE.test(name)) throw new BadRequestException("invalid config name");
    // Off the proxy FIRST, as in putDynamicConfig: with the agent offline the file would stay live while the panel no longer lists it.
    const r = await this.agentWs.sendCommand(serverId, buildProxyDynamicRemoveScript(name), "deploy", PROXY_TIMEOUT_MS);
    if (r.exitCode !== 0) throw new BadRequestException(`removing the dynamic config failed: ${r.output.trim().slice(-500)}`);
    await this.prisma.proxyDynamicConfig.deleteMany({ where: { serverId, name } });
    await this.audit.log({ actor: userId, action: "server.proxy.dynamic.delete", target: serverId, meta: { name } });
  }

  /**
   * One of the classic proxy's own commands: from the agent's operation catalog (protocol v3) when it has it, else the signed script; the
   * same bytes either way (packages/shared/fixtures/op-proxy.json is checked on both sides).
   */
  private proxyCmd(serverId: string, op: "proxy.status" | "proxy.stop" | "proxy.restart" | "proxy.logs", args: Record<string, string>, script: string): Promise<{ exitCode: number; output: string }> {
    return this.agentWs.supportsOp(serverId, op) ? this.agentWs.sendOp(serverId, op, args, "deploy", PROXY_TIMEOUT_MS) : this.agentWs.sendCommand(serverId, script, "deploy", PROXY_TIMEOUT_MS);
  }

  private async statusAfter(serverId: string): Promise<{ status: ProxyStatus }> {
    const r = await this.proxyCmd(serverId, "proxy.status", {}, buildProxyStatusScript());
    return { status: parseStatus(r.output) };
  }

  private async requireRead(userId: string, serverId: string): Promise<string> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    if (!(await this.access.teamRole(userId, server.teamId))) {
      throw new ForbiddenException("not a member of this team");
    }
    return server.teamId;
  }

  /**
   * Move an existing server's `tugra-proxy` network onto the fixed proxy subnet (proxy-network.ts). Every routed app on the server stops
   * answering for the few seconds the containers are detached and attached again, so it is a planned step: never run by a deploy or an
   * upgrade, only by this call, and only with the server's exact name as confirmation. Refusals change nothing: an overlay (swarm) network,
   * the fixed subnet already taken on the box. Same gate as the proxy's own start/stop (servers:ops).
   */
  async migrateNetwork(userId: string, serverId: string, confirmName: string): Promise<{ result: ProxyNetworkMigrateResult }> {
    await this.requireWrite(userId, serverId);
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { name: true } });
    if (!server || confirmName !== server.name) throw new BadRequestException("type the server's name to confirm: every routed app on it is detached from the proxy for a few seconds");
    const r = await this.agentWs.sendCommand(serverId, buildProxyNetworkMigrateScript(PROXY_NAME), "deploy", PROXY_TIMEOUT_MS);
    const mark = new RegExp(`${PROXYNET_MARK}([a-z-]+)`).exec(r.output)?.[1] ?? null;
    await this.audit.log({ actor: userId, action: "server.proxy.network.migrate", target: serverId, meta: { result: mark ?? `exit ${r.exitCode}` } });
    if (r.exitCode === 0 && (mark === "already" || mark === "done")) return { result: mark };
    if (mark === "not-bridge") throw new BadRequestException("the proxy network here is a swarm overlay; this move is for a single server's bridge network");
    if (mark === "subnet-unavailable") throw new BadRequestException("the fixed proxy subnet is already used by another network on this server; nothing was changed");
    if (mark === "restored") throw new BadRequestException("the fixed network could not be created; the old network was put back and every container attached again");
    throw new BadRequestException(`the proxy network move failed (exit ${r.exitCode}): ${r.output.trim().slice(-300)}`);
  }

  private async requireWrite(userId: string, serverId: string): Promise<void> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
  }
}
