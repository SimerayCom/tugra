import { closedToVisitors } from "../common/nobody";
import { withHostContext, type HostContext } from "../common/host-exec";
import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { ApplicationsService } from "../applications/applications.service";
import { hasNetworkOpt, runTag } from "../deploy/deploy-script";
import { ProxyOpsService } from "../server-ops/proxy-ops.service";
import { CryptoService } from "../crypto/crypto.service";
import { DatabasesService } from "../databases/databases.service";
import { ImportExecutorService } from "../importer/import-executor.service";
import { composeProject, composeVolumes } from "../deploy/compose-script";
import { dataMountFor, dbContainerName, pgDataLayout, resolveImage, type DbEngine } from "../databases/database-script";
import { isLiveRunStatus } from "../migration-runs/core/run-contract";
import { exactImageFor } from "../importer/exact-image";
import { writeExactImage } from "../importer/exact-record";
import type { ComposeNetworkRow } from "../deploy/deploy-script";
import type { DbRunSpec } from "../databases/db-run-spec";
import { CoolifyControl } from "../importer/sources/coolify-control";
import { NotificationsService } from "../notifications/notifications.service";
import { validRunCarry, type AppRunCarry } from "../deploy/run-carry";
import { Prisma } from "@prisma/client";
import { validateHostMounts } from "../deploy/docker-options-safety";
import type { AlignResult, CarryResult, CoolifySettingsPort, DeployState, InPlaceWorld, PinExactTarget, WorldLogin, OpApp, OpDatabase, OpService, WorldApp, WorldDatabase, WorldServer, WorldService } from "./inplace-world";
import { lockedAppsWhere } from "../applications/origin-lock-guard";

/** Statuses of a guided run that holds its target server. */
const LIVE_RUN = ["RUNNING", "WAITING", "PAUSED", "ABORTING", "ROLLING_BACK", "REVERSING"] as const;
/** How long Tugra's database container gets to stop (`docker stop -t`): the same grace Coolify's containers get at the switch, so a large database flushes instead of being killed into crash recovery. */
const DB_STOP_GRACE_SEC = 120;
/** Statuses of a takeover that still holds its server. */
const LIVE_TAKEOVER = ["PLANNED", "TESTING", "SWAPPING", "SWAPPED", "VERIFIED", "GIVING_BACK"];

const asList = <T>(v: unknown, pick: (x: Record<string, unknown>) => T | null): T[] =>
  Array.isArray(v) ? v.flatMap((x) => (x && typeof x === "object" ? [pick(x as Record<string, unknown>)] : [])).filter((x): x is T => x !== null) : [];

/**
 * Production binding of {@link InPlaceWorld}: the agent shell, the server's proxy settings, the Tugra apps and the import op's tasks.
 * It adds no rules of its own; the service decides, this only reads and calls the existing services (which re-check permissions themselves).
 */
@Injectable()
export class InPlaceWorldService implements InPlaceWorld {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly apps: ApplicationsService,
    private readonly proxyOps: ProxyOpsService,
    private readonly databases: DatabasesService,
    @Optional() private readonly crypto?: CryptoService,
    // The import op's remap lives in the importer: a database's login is aligned together with the apps built from it.
    @Optional() private readonly importer?: ImportExecutorService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async server(serverId: string): Promise<WorldServer | null> {
    const s = await this.prisma.server.findUnique({ where: { id: serverId }, select: { id: true, teamId: true, name: true, status: true, capabilities: true, proxyBind: true } });
    return s ? { id: s.id, teamId: s.teamId, name: s.name, status: s.status, capabilities: s.capabilities, proxyBind: s.proxyBind ?? "public" } : null;
  }

  async opApps(opId: string, teamId: string, serverId: string): Promise<OpApp[] | null> {
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { id: true } });
    if (!op) return null;
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId, kind: "app", status: "DONE", resourceType: "application" }, select: { itemRef: true, resourceId: true, result: true } });
    const ids = tasks.map((t) => t.resourceId).filter((x): x is string => !!x);
    // only apps of this team that sit on this server: an op of another team contributes nothing
    const rows = await this.prisma.application.findMany({ where: { id: { in: ids }, teamId, serverId }, select: { id: true } });
    const ok = new Set(rows.map((r) => r.id));
    return tasks.flatMap((t) => {
      if (!t.resourceId || !t.itemRef || !ok.has(t.resourceId)) return [];
      const res = t.result && typeof t.result === "object" ? (t.result as Record<string, unknown>) : {};
      const prefix = typeof res.containerPrefix === "string" ? res.containerPrefix : undefined;
      return [{ appId: t.resourceId, itemRef: t.itemRef, ...(prefix ? { containerPrefix: prefix } : {}) }];
    });
  }

  async app(appId: string): Promise<WorldApp | null> {
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { id: true, teamId: true, serverId: true, name: true, domain: true, extraDomains: true, pathPrefix: true, volumes: true, hostMounts: true, gitBranch: true, source: true } });
    if (!a) return null;
    const svc = await this.prisma.appServiceDomain.findMany({ where: { applicationId: appId }, select: { hostname: true } });
    return {
      id: a.id,
      teamId: a.teamId,
      serverId: a.serverId,
      name: a.name,
      hosts: [...(a.domain ? [a.domain] : []), ...(a.extraDomains ?? []), ...svc.map((s) => s.hostname)],
      ...(a.domain && a.pathPrefix ? { paths: { [a.domain.trim().toLowerCase()]: a.pathPrefix } } : {}),
      volumes: asList(a.volumes, (x) => (typeof x.name === "string" && typeof x.path === "string" ? { name: x.name, path: x.path } : null)),
      hostMounts: asList(a.hostMounts, (x) => (typeof x.hostPath === "string" && typeof x.containerPath === "string" ? { hostPath: x.hostPath, containerPath: x.containerPath, readOnly: x.readOnly !== false } : null)),
      ...(a.gitBranch ? { gitBranch: a.gitBranch } : {}),
      source: a.source,
    };
  }

  async opDatabases(opId: string, teamId: string, serverId: string): Promise<OpDatabase[] | null> {
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { id: true } });
    if (!op) return null;
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId, kind: "database", status: "DONE", resourceType: "database" }, select: { itemRef: true, resourceId: true } });
    const ids = tasks.map((t) => t.resourceId).filter((x): x is string => !!x);
    const rows = await this.prisma.database.findMany({ where: { id: { in: ids }, teamId, serverId }, select: { id: true } });
    const ok = new Set(rows.map((r) => r.id));
    return tasks.flatMap((t) => (t.resourceId && t.itemRef && ok.has(t.resourceId) ? [{ databaseId: t.resourceId, itemRef: t.itemRef }] : []));
  }

  async opServices(opId: string, teamId: string, serverId: string): Promise<OpService[] | null> {
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { id: true } });
    if (!op) return null;
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId, kind: "service", status: "DONE", resourceType: "application" }, select: { itemRef: true, resourceId: true } });
    const ids = tasks.map((t) => t.resourceId).filter((x): x is string => !!x);
    const rows = await this.prisma.application.findMany({ where: { id: { in: ids }, teamId, serverId }, select: { id: true } });
    const ok = new Set(rows.map((r) => r.id));
    return tasks.flatMap((t) => (t.resourceId && t.itemRef && ok.has(t.resourceId) ? [{ appId: t.resourceId, itemRef: t.itemRef }] : []));
  }

  async service(appId: string): Promise<WorldService | null> {
    const base = await this.app(appId);
    if (!base) return null;
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { source: true, composeFile: true, composePath: true, gitUrl: true, composeAdopt: true, clusterId: true, composeNetworks: true } });
    if (!a) return null;
    const row = { id: appId, composeFile: a.composeFile, composeAdopt: a.composeAdopt };
    const serviceDomains = await this.prisma.appServiceDomain.findMany({ where: { applicationId: appId }, select: { service: true, hostname: true, port: true }, orderBy: { hostname: "asc" } });
    return {
      ...base,
      project: composeProject(row),
      composeFile: a.composeFile ?? null,
      composeVolumes: composeVolumes(row).map((v) => ({ key: v.key, dockerName: v.dockerName, external: v.external })),
      networks: asList(a.composeNetworks, (x) => (typeof x.network === "string" && typeof x.service === "string" && Array.isArray(x.aliases) ? { network: x.network, service: x.service, aliases: x.aliases.filter((y): y is string => typeof y === "string") } : null)),
      usable: a.source === "COMPOSE" && !!a.composeFile && !a.composePath && !a.gitUrl && !a.composeAdopt && !a.clusterId,
      serviceDomains,
    };
  }

  async setComposeNetworks(userId: string, appId: string, rows: ComposeNetworkRow[]): Promise<void> {
    await this.apps.setComposeNetworks(userId, appId, rows);
  }

  async setServiceDomains(userId: string, appId: string, rows: Array<{ service: string; hostname: string; port: number }>): Promise<void> {
    await this.apps.setServiceDomains(userId, appId, rows);
  }

  async appNetworks(appId: string): Promise<{ networks: string[]; settable: boolean } | null> {
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { networks: true, source: true, clusterId: true, isPreview: true, dockerOptions: true } });
    if (!a) return null;
    // the same cases `ApplicationsService.setNetworks` refuses: a compose or swarm app, a preview, and an app whose raw `--network` owns its networking
    return { networks: a.networks ?? [], settable: a.source !== "COMPOSE" && !a.clusterId && !a.isPreview && !hasNetworkOpt(a.dockerOptions) };
  }

  async setAppNetworks(userId: string, appId: string, networks: string[]): Promise<void> {
    await this.apps.setNetworks(userId, appId, { networks });
  }

  async appDbNetwork(appId: string): Promise<{ on: boolean; settable: boolean } | null> {
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { dbNetwork: true, source: true, clusterId: true, isPreview: true, dockerOptions: true } });
    if (!a) return null;
    // the same cases `ApplicationsService.setDbNetwork` refuses (and a preview, which the takeover never moves)
    return { on: a.dbNetwork === true, settable: a.source !== "COMPOSE" && !a.clusterId && !a.isPreview && !hasNetworkOpt(a.dockerOptions) };
  }

  async setAppDbNetwork(userId: string, appId: string, on: boolean): Promise<void> {
    await this.apps.setDbNetwork(userId, appId, on);
  }

  async carryAppHostMounts(appId: string, mounts: Array<{ hostPath: string; containerPath: string; readOnly: boolean }>, dropVolumePaths: string[]): Promise<void> {
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { volumes: true } });
    if (!a) return;
    const clean = validateHostMounts(mounts); // the same rules as the app's own setting: absolute, no docker socket, no protected system path
    const drop = new Set(dropVolumePaths);
    const volumes = asList(a.volumes, (x) => (typeof x.name === "string" && typeof x.path === "string" ? x : null)).filter((v) => !drop.has(v.path as string));
    await this.prisma.application.update({ where: { id: appId }, data: { hostMounts: clean as unknown as Prisma.InputJsonValue, volumes: volumes as unknown as Prisma.InputJsonValue } });
  }

  async createAdoptComposeDeployment(appId: string): Promise<string> {
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { composeFile: true } });
    if (!a?.composeFile) throw new Error("compose app has no stored compose file");
    const now = new Date();
    const dep = await this.prisma.deployment.create({
      data: {
        appId,
        status: "SUCCESS",
        kind: "DEPLOY",
        trigger: "takeover",
        requestedBy: "takeover",
        startedAt: now,
        durationMs: 0,
        exitCode: 0,
        logs: "service adopted from Coolify (no build)",
        configSnapshot: { snapV: 2, source: "COMPOSE", composeFile: a.composeFile } as object,
      },
    });
    return dep.id;
  }

  async database(databaseId: string): Promise<WorldDatabase | null> {
    const d = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { id: true, teamId: true, serverId: true, name: true, engine: true, version: true, image: true, volumes: true, pgParentMount: true, hostPort: true } });
    if (!d) return null;
    const engine = d.engine as DbEngine;
    return {
      id: d.id,
      teamId: d.teamId,
      serverId: d.serverId,
      name: d.name,
      engine: d.engine,
      image: d.image ?? resolveImage(engine, d.version),
      dataMount: dataMountFor(engine, pgDataLayout({ engine: d.engine, version: d.version, image: d.image, pgParentMount: d.pgParentMount })),
      volumes: asList(d.volumes, (x) => (typeof x.name === "string" && typeof x.path === "string" ? { name: x.name, path: x.path } : null)),
      hostPort: d.hostPort ?? null,
    };
  }

  /**
   * Coolify's API with the token of the import session the takeover (or the run that carries it) was made from: the run's own session when it has
   * one, else the takeover's. Only an active Coolify API session of the same actor counts; an agent-only session holds no token (null). The token is
   * decrypted in memory for the client and never stored, logged or returned.
   */
  async coolifySettings(t: { actorId: string; runId: string | null; sessionId: string | null }): Promise<CoolifySettingsPort | null> {
    if (!this.crypto) return null;
    const run = t.runId ? await this.prisma.migrationRun.findUnique({ where: { id: t.runId }, select: { sessionId: true } }) : null;
    const sessionId = run?.sessionId ?? t.sessionId;
    if (!sessionId) return null;
    const s = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    if (!s || s.actorId !== t.actorId || s.sourceKind !== "coolify" || s.status !== "active" || s.expiresAt.getTime() < Date.now() || s.transport === "agent") return null;
    try {
      return CoolifyControl.http(s.baseUrl, this.crypto.decrypt(s.tokenEnc));
    } catch {
      return null; // an SSRF-refused base URL or an undecryptable token: no API, the guard still stands
    }
  }

  async databaseBackupOn(databaseId: string): Promise<boolean> {
    const d = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { backupEnabled: true, backupCron: true } });
    if (!!d?.backupEnabled && !!d.backupCron) return true;
    // the move carried Coolify's schedule and holds it off until the switch (so the two never back up the same data at once): the release
    // turns it on with the switch itself, so after the switch the database is backed up as it was at Coolify
    if (!d?.backupCron) return false;
    const held = await this.prisma.migrationHeldSetting.findFirst({ where: { kind: "backup", targetId: databaseId, enabled: true, releasedAt: null }, select: { id: true } });
    return !!held;
  }

  async appEnvKeys(appId: string): Promise<string[] | null> {
    if (!this.crypto) return null;
    const r = await this.prisma.application.findUnique({ where: { id: appId }, select: { env: true, envEnc: true } });
    if (!r) return null;
    try {
      const env = r.envEnc ? (JSON.parse(this.crypto.decrypt(r.envEnc)) as Record<string, unknown>) : ((r.env ?? {}) as Record<string, unknown>);
      // the names only: no value is kept or returned
      return env && typeof env === "object" && !Array.isArray(env) ? Object.keys(env) : null;
    } catch {
      return null;
    }
  }

  async notify(teamId: string, event: string, ctx: Record<string, unknown>): Promise<void> {
    await this.notifications?.fireForEvent(teamId, event, ctx);
  }

  async databaseLogin(databaseId: string): Promise<WorldLogin | null> {
    const c = await this.databases.readLogin(databaseId);
    return c ? { username: c.username, password: c.password, database: c.database, ...(c.rootPassword ? { rootPassword: c.rootPassword } : {}) } : null;
  }

  async alignDatabaseLogin(userId: string, opId: string, databaseId: string, login: WorldLogin): Promise<AlignResult> {
    if (!this.importer) return { result: "failed", staleApps: 0 };
    const cur = await this.databases.readLogin(databaseId);
    const row = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { status: true } });
    if (!cur || !row) return { result: "failed", staleApps: 0 };
    const same = cur.username === login.username && cur.password === login.password && cur.database === login.database && (cur.rootPassword ?? null) === (login.rootPassword ?? null);
    // a failed earlier try can have left Tugra's container up with the old login: it is stopped (and proved stopped) before the record changes
    if (!same && (row.status === "RUNNING" || row.status === "PROVISIONING")) await this.stopDatabase(userId, databaseId);
    return this.importer.alignDatabaseLogin(userId, opId, databaseId, login);
  }

  async alignDatabaseRunSpec(userId: string, databaseId: string, spec: DbRunSpec): Promise<{ result: "same" | "set" | "refused"; differs: string[] }> {
    let r = await this.databases.alignRunSpec(userId, databaseId, spec);
    if (r.result === "running") {
      // a failed earlier try can have left Tugra's container up with another spec: it is stopped (and proved stopped) before the record changes
      try {
        await this.stopDatabase(userId, databaseId);
      } catch {
        return { result: "refused", differs: [] };
      }
      r = await this.databases.alignRunSpec(userId, databaseId, spec);
    }
    return r.result === "running" ? { result: "refused", differs: [] } : { result: r.result, differs: r.differs };
  }

  async alignAppRunCarry(_userId: string, appId: string, carry: AppRunCarry): Promise<"set" | "same" | "refused"> {
    if (!validRunCarry(carry)) return "refused";
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { runCarry: true } });
    if (!a) return "refused";
    if (JSON.stringify(a.runCarry ?? null) === JSON.stringify(carry)) return "same";
    await this.prisma.application.update({ where: { id: appId }, data: { runCarry: carry as unknown as Prisma.InputJsonValue } });
    return "set";
  }

  async appEnvMap(appId: string): Promise<Record<string, string> | null> {
    if (!this.crypto) return null;
    const r = await this.prisma.application.findUnique({ where: { id: appId }, select: { env: true, envEnc: true } });
    if (!r) return null;
    try {
      const env = r.envEnc ? (JSON.parse(this.crypto.decrypt(r.envEnc)) as unknown) : (r.env ?? {});
      if (!env || typeof env !== "object" || Array.isArray(env)) return null;
      return Object.fromEntries(Object.entries(env as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      return null;
    }
  }

  async carryAppEnv(userId: string, appId: string, vars: Readonly<Record<string, string>>): Promise<"set" | "same" | "refused"> {
    const have = await this.appEnvMap(appId);
    if (!have) return "refused";
    const next = { ...have, ...vars };
    if (Object.keys(vars).every((k) => have[k] === vars[k])) return "same";
    try {
      // the app's own write path: validates the values, keeps the other variables and their flags, encrypts, audits counts only
      await this.apps.setEnv(userId, appId, next);
      return "set";
    } catch {
      return "refused";
    }
  }

  async reapplyEnvRemap(userId: string, opId: string, between?: () => Promise<void>): Promise<"applied" | "nothing" | "failed"> {
    if (this.importer) return this.importer.remapEnvReapply(userId, opId, between);
    await between?.();
    return "nothing";
  }

  async carryBackfill(userId: string, runId: string, opId: string): Promise<CarryResult> {
    // an import made by this release has everything: no session and no source is needed
    if (!this.importer || (await this.importer.carryPending(opId)) === 0) return { state: "current", carried: 0, apps: [] };
    const run = await this.prisma.migrationRun.findUnique({ where: { id: runId }, select: { sessionId: true } });
    const r = await this.importer.backfillCarry(userId, { opId, sessionId: run?.sessionId ?? null });
    return { state: r.state, carried: r.carried, apps: [...new Set([...r.blocked.map((b) => b.name), ...r.failed])].slice(0, 20) };
  }

  async closedApps(opId: string): Promise<string[]> {
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId, status: "DONE", resourceType: "application", resourceId: { not: null } }, select: { resourceId: true } });
    const apps = await this.prisma.application.findMany({ where: { id: { in: tasks.map((t) => t.resourceId!) } }, select: { name: true, ipAllowlist: true }, orderBy: { name: "asc" } });
    return apps.filter((a) => closedToVisitors(a.ipAllowlist)).map((a) => a.name);
  }

  async carryPending(opId: string): Promise<number> {
    return this.importer ? this.importer.carryPending(opId) : 0;
  }

  async runDatabase(userId: string, databaseId: string): Promise<{ ok: boolean }> {
    const v = await this.databases.provision(userId, databaseId);
    return { ok: v.status === "RUNNING" };
  }

  /**
   * Stop Tugra's container (with the grace Coolify's get) and PROVE it stopped: the database service swallows a failed `docker stop`, and a Coolify container started on the same
   * data while Tugra's still runs would corrupt it. Anything but a plain "not running" answer is an error, so the give-back never goes on.
   */
  async stopDatabase(userId: string, databaseId: string): Promise<void> {
    await this.databases.stop(userId, databaseId, { graceSec: DB_STOP_GRACE_SEC });
    const row = await this.prisma.database.findUnique({ where: { id: databaseId }, select: { serverId: true } });
    if (!row) throw new Error("database not found");
    const r = await this.agentWs.sendCommand(row.serverId, `docker inspect -f '{{.State.Running}}' ${dbContainerName({ id: databaseId })} 2>/dev/null || echo absent`, "deploy", 30_000);
    const out = r.output.trim().split(/\r?\n/).pop() ?? "";
    if (out !== "false" && out !== "absent") throw new Error("database still running");
  }

  async appMentions(appId: string, needles: readonly string[]): Promise<boolean | null> {
    if (!this.crypto) return null;
    const r = await this.prisma.application.findUnique({ where: { id: appId }, select: { env: true, envEnc: true } });
    if (!r) return null;
    try {
      const env = r.envEnc ? (JSON.parse(this.crypto.decrypt(r.envEnc)) as Record<string, unknown>) : ((r.env ?? {}) as Record<string, unknown>);
      if (!env || typeof env !== "object" || Array.isArray(env)) return null;
      // values are only searched, never kept or returned
      return Object.values(env).some((v) => typeof v === "string" && needles.some((n) => v.includes(n)));
    } catch {
      return null;
    }
  }

  exec(serverId: string, script: string, timeoutMs = 60_000, opts?: HostContext): Promise<{ exitCode: number; output: string }> {
    return this.agentWs.sendCommand(serverId, withHostContext(script, opts), "deploy", timeoutMs);
  }

  async setProxyBind(serverId: string, bind: "public" | "loopback" | "none"): Promise<void> {
    await this.prisma.server.update({ where: { id: serverId }, data: { proxyBind: bind } });
  }

  async startProxy(userId: string, serverId: string): Promise<void> {
    await this.proxyOps.start(userId, serverId);
  }

  async proxyStatus(userId: string, serverId: string): Promise<"running" | "stopped" | "absent"> {
    return (await this.proxyOps.status(userId, serverId)).status;
  }

  async lockedAppNames(serverId: string): Promise<string[]> {
    return (await this.prisma.application.findMany({ where: lockedAppsWhere(serverId), select: { name: true }, orderBy: { name: "asc" } })).map((a) => a.name);
  }

  async serverBusy(serverId: string, exceptRunId?: string): Promise<boolean> {
    // a takeover a former team left behind holds nothing: work that does blocks moving the server to another team
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { teamId: true } });
    const [takeovers, runs, locks] = await Promise.all([
      this.prisma.coolifyTakeover.count({ where: { serverId, teamId: server?.teamId, status: { in: LIVE_TAKEOVER }, ...(exceptRunId ? { OR: [{ runId: null }, { runId: { not: exceptRunId } }] } : {}) } }),
      this.prisma.migrationRun.count({ where: { targetServerId: serverId, status: { in: [...LIVE_RUN] }, ...(exceptRunId ? { id: { not: exceptRunId } } : {}) } }),
      // another open run that locks this machine without targeting it: a copy run whose source host it is (its FREEZE stops Coolify's writers here)
      this.prisma.migrationRunServerLock.count({ where: { serverId, run: { targetServerId: { not: serverId }, ...(exceptRunId ? { id: { not: exceptRunId } } : {}) } } }),
    ]);
    return takeovers + runs + locks > 0;
  }

  async runLive(runId: string): Promise<boolean> {
    const run = await this.prisma.migrationRun.findUnique({ where: { id: runId }, select: { status: true } });
    return !!run && isLiveRunStatus(run.status);
  }

  async createAdoptDeployment(appId: string, commitSha: string | null): Promise<string> {
    const now = new Date();
    const dep = await this.prisma.deployment.create({
      data: { appId, status: "SUCCESS", kind: "DEPLOY", trigger: "takeover", requestedBy: "takeover", startedAt: now, durationMs: 0, exitCode: 0, logs: "image adopted from Coolify (no build)", ...(commitSha ? { commitSha } : {}) },
    });
    await this.prisma.deployment.update({ where: { id: dep.id }, data: { imageTag: runTag({ id: appId }, dep.id) } });
    return dep.id;
  }

  async dropAdoptDeployment(deploymentId: string): Promise<void> {
    await this.prisma.deployment.deleteMany({ where: { id: deploymentId, trigger: "takeover" } });
  }

  async setRestartPolicy(userId: string, appId: string, policy: "no" | "always" | "unless-stopped" | "on-failure"): Promise<void> {
    await this.apps.setRestartPolicy(userId, appId, policy === "unless-stopped" ? null : policy);
  }

  async runAdopted(userId: string, appId: string, deploymentId: string): Promise<{ ok: boolean }> {
    const dep = await this.apps.rollback(userId, appId, deploymentId);
    return { ok: dep?.status === "SUCCESS" };
  }

  async rebuild(userId: string, appId: string): Promise<{ deploymentId: string }> {
    const dep = await this.apps.deploy(userId, appId, {}, undefined, { pastGate: true });
    return { deploymentId: (dep as { id: string }).id };
  }

  async deployState(deploymentId: string): Promise<DeployState> {
    const d = await this.prisma.deployment.findUnique({ where: { id: deploymentId }, select: { status: true } });
    if (!d) return "unknown";
    return d.status === "QUEUED" || d.status === "RUNNING" || d.status === "SUCCESS" || d.status === "FAILED" ? d.status : "FAILED";
  }

  async pinExact(userId: string, target: PinExactTarget): Promise<"pinned" | "same" | "unknown" | "refused"> {
    const deps = { prisma: this.prisma, apps: this.apps, databases: this.databases };
    if (target.kind === "service") {
      const members: Record<string, string> = {};
      const localFrom: Record<string, string> = {};
      for (const m of target.members) {
        if (m.local) {
          members[m.service] = m.local;
          localFrom[m.service] = m.image;
          continue;
        }
        const e = exactImageFor(m.image, m.repoDigests, m.version);
        if (e) members[m.service] = e.ref;
      }
      return Object.keys(members).length > 0 ? (await writeExactImage(deps, userId, { kind: "service", id: target.id, members, ...(Object.keys(localFrom).length > 0 ? { localFrom } : {}) })).state : "unknown";
    }
    if (target.local) return (await writeExactImage(deps, userId, { kind: target.kind, id: target.id, ref: target.local, localFrom: target.image })).state;
    const e = exactImageFor(target.image, target.repoDigests, target.version);
    return e ? (await writeExactImage(deps, userId, { kind: target.kind, id: target.id, ref: e.ref })).state : "unknown";
  }

  async stopApp(userId: string, appId: string): Promise<void> {
    await this.apps.stop(userId, appId);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  now(): Date {
    return new Date();
  }

  mono(): number {
    return performance.now();
  }
}
