import { keepsNetRaw } from "../deploy/net-raw";
import { isForeignPrivate, usedImageSteps } from "../deploy/private-images";
import { BuildFailedError } from "../deploy/build-failed.error";
import { loadBuildMemoryLimit } from "../applications/build-slots";
import { BadRequestException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentUpdateRequiredException } from "../agent-gateway/agent-offline.exception";
import { SwarmProxyService } from "./swarm-proxy.service";
import { sendFixed } from "../server-ops/fixed-ops";
import { pollsOf, sendTemplated } from "../server-ops/template-ops";
import { createHash } from "node:crypto";
import { usesServerFolders } from "./data-placement";
import { AGENT_FEATURE_CMD_JOURNAL } from "@tugra/shared";
import { assertScriptFits, planEnv } from "../deploy/env-render";
import { parseSwarmInfo } from "../deploy/swarm-script";
import { appVolumeName, buildBuildOnlyScript, constraintExpr, envFileB64, imageRef, shq, spreadPrefExpr, traefikLabels, type AppSpec, type RegistryAuth } from "../deploy/deploy-script";
import {
  buildOwnContainerScript,
  buildServiceNodesScript,
  buildServiceRetireScript,
  buildStandDownScript,
  buildStandUpScript,
  buildStoodDownRemoveScript,
  buildTasksGoneScript,
  buildVolumesExistScript,
  hasVolume,
  parseServiceNodes,
  stoodDown,
} from "../deploy/service-data-script";
import {
  SWARM_OVERLAY,
  appEnvSecretPrefix,
  buildInspectEntrypointScript,
  buildOverlayEnsureScript,
  buildServiceDeployScript,
  buildServiceLogsScript,
  buildServicePsScript,
  buildServiceRemoveScript,
  buildServiceRestartScript,
  buildServiceScaleScript,
  buildServiceTaskContainerScript,
  parseImageEntrypointCmd,
  parseServiceImageDigest,
  serviceName,
  foreignServiceImageScript,
  updateMonitorSec,
  type AppEnvSecret,
} from "../deploy/service-script";

/** Order-independent short hash of an app's env (sorted-by-key), so a no-op resave that only reorders keys does
 *  NOT rotate the secret. Mirrors swarm-proxy.service.ts's confighash convention. */
export function appEnvConfigHash(env: Record<string, string>, b64Keys?: ReadonlySet<string>): string {
  // `b64Keys` (multiline variables) are tagged `KEY:b64=`: a single-line <-> multiline toggle changes the hash and
  // rolls the secret + service. Without it the body is IDENTICAL to what shipped before.
  const body = Object.keys(env)
    .sort()
    .map((k) => `${k}${b64Keys?.has(k) ? ":b64" : ""}=${env[k]}`)
    .join("\n");
  return createHash("sha256").update(body).digest("hex").slice(0, 12);
}

/** Total rollout poll budget, scaled to the replica count. A flat 300s is far too short for N replicas
 *  updated one at a time (worst case ≈ N × update-monitor), which would make a fine deploy report FAILED
 *  purely from the WS command timing out mid-rollout. */
export function effectivePollSec(replicas: number, healthCmd?: string | null): number {
  const per = updateMonitorSec(healthCmd) + 15; // monitor window + task start/schedule slack
  return Math.min(900, 30 + Math.max(1, replicas) * per);
}

/** Does the app declare a named volume (data on one server's disk)? */
function keepsData(app: Pick<Application, "volumes">): boolean {
  return Array.isArray(app.volumes) && app.volumes.length > 0;
}

/** What a caller (ApplicationsService.executeDeploy) supplies so a swarm deploy survives a hub restart. Only honoured
 *  when the manager's agent advertises the command journal (cmd_journal_v1); otherwise the deploy runs the legacy way. */
export interface SwarmDurableHooks {
  /** Called once the manager is known to journal commands, BEFORE any build/inspect: from here until dispatch nothing
   *  on the cluster is touched, so a hub restart may safely re-queue the deploy from scratch. */
  prepare: () => Promise<void>;
  /** Persist-before-send for the one mutating command (`docker service create/update` + convergence poll): a throw
   *  aborts BEFORE the frame leaves the hub, so a dispatched command is always known to the DB. */
  beforeDispatch: (info: { managerId: string; reqId: string; timeoutMs: number; buildLog: string }) => Promise<void>;
}

/**
 * Deploys an app as a Docker Swarm SERVICE. Owns the swarm-specific command building + dispatch to
 * the cluster's MANAGER; the Deployment-row lifecycle (status/notify/logs) stays in ApplicationsService,
 * which calls `deploy()` and interprets the returned exit code with the SAME 0/3/other contract it uses for
 * the classic rolling/recreate paths. Manager is re-resolved fresh on every call — never snapshotted.
 */
@Injectable()
export class SwarmDeployService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly swarmProxy: SwarmProxyService,
  ) {}

  /** Resolve the live swarm manager for a cluster, or throw a clear error. DEGRADED is allowed (a live
   *  manager can still schedule); only NONE/FORMING/DISSOLVING block. */
  async resolveManager(clusterId: string): Promise<string> {
    const cluster = await this.prisma.cluster.findUnique({
      where: { id: clusterId },
      select: { swarmStatus: true, swarmManagerId: true },
    });
    if (!cluster) throw new BadRequestException("cluster not found");
    if (cluster.swarmStatus !== "ACTIVE" && cluster.swarmStatus !== "DEGRADED") {
      throw new BadRequestException(`cluster swarm is ${cluster.swarmStatus} — form the swarm before deploying`);
    }
    if (!cluster.swarmManagerId) throw new BadRequestException("cluster has no swarm manager");
    const mgr = await this.prisma.server.findUnique({ where: { id: cluster.swarmManagerId }, select: { status: true } });
    const primaryDbOnline = !!mgr && mgr.status === "ONLINE";
    // fast path: primary online in the DB AND its agent socket is up (the DB status alone is stale across a hub
    // restart — nothing flips a never-reconnecting server to OFFLINE, and a fresh hub has no sockets to close).
    if (primaryDbOnline && this.agentWs.isOnline(cluster.swarmManagerId)) return cluster.swarmManagerId;
    // failover: `docker service …` is cluster-wide from ANY manager, so fall back to another manager with the
    // 'swarm' capability for this cluster. A backup with a LIVE agent socket wins regardless of its DB status
    // (stale after a restart); otherwise one the DB says is ONLINE (legacy behaviour, the dispatch reports failure).
    const backups = await this.prisma.server.findMany({
      where: { clusterId, swarmRole: "MANAGER", capabilities: { has: "swarm" }, NOT: { id: cluster.swarmManagerId } },
      select: { id: true, status: true },
    });
    const liveBackup = backups.find((b) => this.agentWs.isOnline(b.id));
    if (liveBackup) return liveBackup.id;
    if (primaryDbOnline) return cluster.swarmManagerId; // nobody has a socket: keep the primary, the caller surfaces the dispatch failure
    const dbBackup = backups.find((b) => b.status === "ONLINE");
    if (dbBackup) return dbBackup.id;
    throw new ServiceUnavailableException("swarm manager is offline");
  }

  /** The cluster manager a deploy could be dispatched to RIGHT NOW (resolves like deploy() AND has a live agent
   *  socket — the DB status alone can be stale after a hub restart), or null. Never throws. Used to gate the
   *  re-drive of queued deploys so one is never driven at an unreachable manager. */
  async liveManager(clusterId: string): Promise<string | null> {
    try {
      const id = await this.resolveManager(clusterId);
      return this.agentWs.isOnline(id) ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * Build + push (GIT) then create/update the swarm service on the manager, polling to convergence.
   * Returns the combined output, exit code (0 converged / 3 auto-rolled-back / other failed) and the
   * swarm-pinned image digest. `spec` must already be env-resolved and have registryPush set for GIT.
   */
  async deploy(
    app: Application,
    spec: AppSpec,
    deploymentId: string,
    opts: { noCache?: boolean; timeoutMs: number; onChunk?: (c: string) => void; durable?: SwarmDurableHooks } = { timeoutMs: 300_000 },
  ): Promise<{ exitCode: number; output: string; digest: string | null; registryRef: string | null }> {
    const managerId = await this.resolveManager(app.clusterId!);
    // Durable (hub-restart-surviving) mode needs a journaling agent on the manager; an older agent keeps the legacy path.
    const durable = opts.durable && this.agentWs.agentSupports(managerId, AGENT_FEATURE_CMD_JOURNAL) ? opts.durable : null;
    if (durable) await durable.prepare();

    let ref: string;
    let auth = spec.registryAuth ?? null;
    let buildLog = "";
    let registryRef: string | null = null;

    if (app.source === "GIT") {
      if (!spec.registryPush) {
        throw new BadRequestException("a registry is required to deploy a GIT app to a swarm cluster");
      }
      // Build + push on the dedicated build server if set, else on the manager itself. The image MUST land
      // on a registry every node can pull from (a swarm task can be scheduled onto any node).
      const buildTarget = app.buildServerId ?? managerId;
      const buildSpec = { ...spec, buildMemoryLimitMb: await loadBuildMemoryLimit(this.prisma, buildTarget) };
      const br = await this.agentWs.sendCommand(
        buildTarget,
        buildBuildOnlyScript(buildSpec, deploymentId, opts.noCache ?? false),
        "deploy",
        opts.timeoutMs,
        opts.onChunk,
        undefined,
        { sensitive: true }, // the build script carries the app's build environment, git and registry credentials
      );
      buildLog = br.output;
      if (br.exitCode !== 0) throw new BuildFailedError(br.exitCode, br.output, "image build failed");
      ref = spec.registryPush.tag;
      auth = spec.registryPush.auth;
      registryRef = spec.registryPush.tag;
    } else {
      // IMAGE source: the upstream image is already registry-hosted; the manager logs in (if private) and
      // --with-registry-auth distributes the token to task nodes.
      ref = imageRef(spec);
      if (isForeignPrivate(ref, spec.foreignImageRepos)) {
        const own = await this.agentWs.sendCommand(managerId, foreignServiceImageScript(serviceName(app), ref, auth), "swarm", 300_000, opts.onChunk, undefined, { sensitive: true });
        if (own.exitCode !== 0) throw new BuildFailedError(own.exitCode, own.output, "image not available to this app");
      }
      // every node that runs a task keeps a copy: say it when the image is private (best-effort, the manager only asks the registry)
      const said = usedImageSteps(spec, `printf '%s\\n' ${shq(ref)}`);
      if (said.length) await this.agentWs.sendCommand(managerId, said.join("\n"), "swarm", 90_000, opts.onChunk, undefined, { sensitive: true }).catch(() => undefined);
    }

    // A routed (domain) swarm app needs the cluster's swarm-mode Traefik up before its service labels can be
    // discovered. Ensure it (idempotent; refuses on a classic-proxy collision) before deploying.
    if (spec.domain) await this.swarmProxy.ensure(app.clusterId!);

    const svc = await this.dispatchService(
      managerId,
      app,
      spec,
      ref,
      auth,
      opts.onChunk,
      durable ? { reqId: `dep-${deploymentId}`, beforeDispatch: (reqId, timeoutMs) => durable.beforeDispatch({ managerId, reqId, timeoutMs, buildLog }) } : undefined,
    );
    const output = buildLog ? `${buildLog}\n${svc.output}` : svc.output;
    return { exitCode: svc.exitCode, output, digest: parseServiceImageDigest(output), registryRef };
  }

  /** Roll a swarm app back to a specific image ref (a prior deployment's registryImage/digest) WITHOUT
   *  rebuilding — a `docker service update --image <ref>` with the app's current config, mirroring the
   *  classic rollback philosophy (old image, current env/limits). */
  async rollbackTo(
    app: Application,
    spec: AppSpec,
    ref: string,
    auth: RegistryAuth | null,
    opts: { onChunk?: (c: string) => void } = {},
  ): Promise<{ exitCode: number; output: string; digest: string | null }> {
    const managerId = await this.resolveManager(app.clusterId!);
    // A routed app needs the swarm-mode Traefik up before rollback too (it may have gone down since the last
    // deploy, or the manager may have been replaced) — same as deploy().
    if (spec.domain) await this.swarmProxy.ensure(app.clusterId!);
    const svc = await this.dispatchService(managerId, app, spec, ref, auth, opts.onChunk);
    return { exitCode: svc.exitCode, output: svc.output, digest: parseServiceImageDigest(svc.output) };
  }

  /** The swarm node id of a server whose record has none (it could not be read when the swarm was formed), read from the server and stored. */
  private async readNodeId(serverId: string): Promise<string | null> {
    const r = await sendFixed(this.agentWs, serverId, "swarm.info", 30_000); // an offline or outdated agent says so itself
    const info = r.exitCode === 0 ? parseSwarmInfo(r.output) : null;
    if (info?.localNodeState !== "active" || !info.nodeId) return null;
    await this.prisma.server.update({ where: { id: serverId }, data: { swarmNodeId: info.nodeId } });
    return info.nodeId;
  }

  /** The server that holds the data of an app nobody recorded a server for: where its service runs (or last ran), else, for a service that does not
   *  exist yet, the app's own server when it is a node of the swarm, else the primary manager. Recorded, so it is asked once. */
  private async findDataServer(managerId: string, app: Application, note: (c: string) => void): Promise<string> {
    const r = await this.agentWs.sendCommand(managerId, buildServiceNodesScript(serviceName(app)), "swarm", 60_000);
    if (r.exitCode !== 0) throw new Error("TUGRA: could not ask the swarm where this app keeps its data; nothing was changed");
    const found = parseServiceNodes(r.output);
    const members = await this.prisma.server.findMany({ where: { clusterId: app.clusterId!, swarmRole: { not: null } }, select: { id: true, swarmNodeId: true } });
    let serverId: string | null = null;
    if (found.exists) {
      const nodes = found.running.length > 0 ? found.running : found.seen;
      serverId = nodes.length === 1 ? (members.find((m) => m.swarmNodeId === nodes[0])?.id ?? null) : null;
      if (!serverId) {
        throw new Error("TUGRA: this app keeps data on a server's disk and the swarm does not name the one server it ran on, so where its data is is not certain; nothing was changed. Take the app out of the cluster, check its volumes, then add it again");
      }
      // It stays where it runs now, with the data it has now; what an earlier task wrote on another node is not looked at.
      if (found.seen.length > 1) note("TUGRA: this app ran on more than one node before; it stays on the one it runs on now. If data is missing, look at its volumes on the other nodes\n");
    } else {
      const cluster = await this.prisma.cluster.findUnique({ where: { id: app.clusterId! }, select: { swarmManagerId: true } });
      serverId = members.find((m) => m.id === app.serverId)?.id ?? cluster?.swarmManagerId ?? managerId;
    }
    await this.prisma.application.update({ where: { id: app.id }, data: { constraintServerId: serverId } });
    return serverId;
  }

  /** Assemble the overlay-ensure + service create/update script and dispatch it to the manager. Shared by
   *  deploy() (freshly built/resolved ref) and rollbackTo() (a prior ref, no build). */
  private async dispatchService(
    managerId: string,
    app: Application,
    spec: AppSpec,
    ref: string,
    auth: RegistryAuth | null,
    onChunk?: (c: string) => void,
    durable?: { reqId: string; beforeDispatch: (reqId: string, timeoutMs: number) => Promise<void> },
  ): Promise<{ exitCode: number; output: string }> {
    // Said in the live log and kept with the deployment.
    let said = "";
    const note = (c: string): void => {
      said += c;
      onChunk?.(c);
    };
    if (usesServerFolders(app)) note("TUGRA: the folders of the server this app mounts are not mounted in a cluster; what it writes there is lost with the next deploy\n");
    const replicas = Math.max(1, app.replicas ?? 1);
    const pollSec = effectivePollSec(replicas, spec.healthCmd);
    // A routed (domain) app is reached by the swarm-mode Traefik over the overlay via its SERVICE labels →
    // no host port. A domain-less app instead publishes a routing-mesh port (reachable on any-node:hostPort).
    const routed = !!spec.domain;
    const labels = routed ? traefikLabels(spec) : [];
    const publish = !routed && app.hostPort ? [`${app.hostPort}:${spec.containerPort ?? 80}`] : [];
    // Structured placement → rendered docker expressions. Shared by deploy() and rollbackTo().
    const constraints = (spec.placementConstraints ?? []).map(constraintExpr);
    const placementPrefs = spec.placementSpreadLabelKey ? [spreadPrefExpr(spec.placementSpreadLabelKey)] : [];
    // named-volume mounts for a stateful app, and a hard node-pin. The pin resolves the pinned
    // Server's LIVE swarm node id and adds a node.id== constraint alongside any user placement, so the app's
    // single replica always lands on the node holding its data.
    const mounts = (spec.volumes ?? []).map((v) => ({ source: appVolumeName(app, v.name), target: v.path }));
    if (mounts.length > 0 && replicas > 1) throw new Error("TUGRA: an app that keeps data on a server's disk runs one replica; set its replicas to 1, then deploy again");
    const dataServerId = app.constraintServerId ?? (mounts.length > 0 ? await this.findDataServer(managerId, app, note) : null);
    if (dataServerId) {
      const pinned = await this.prisma.server.findUnique({ where: { id: dataServerId }, select: { swarmNodeId: true, clusterId: true } });
      if (mounts.length > 0 && pinned?.clusterId !== app.clusterId) {
        throw new Error("TUGRA: the server that holds this app's data is not in the app's cluster any more; nothing was changed. Add the server to the cluster again, or choose the cluster again in the app's settings to start without that data");
      }
      const nodeId = pinned?.swarmNodeId ?? (mounts.length > 0 ? await this.readNodeId(dataServerId) : null);
      if (nodeId) {
        // The auto-pin clears user placement when it's set, so `constraints` is normally empty here; dedupe
        // defensively so we never emit the same node.id== flag twice.
        const pin = constraintExpr({ type: "nodeId", op: "eq", value: nodeId });
        if (!constraints.includes(pin)) constraints.push(pin);
      } else if (mounts.length > 0) {
        // Without the pin the scheduler could start it on another node, on an empty volume.
        throw new Error("TUGRA: could not find the swarm node that holds this app's data; check that its server is online and in the cluster's swarm, then deploy again");
      }
    }
    // move env into an encrypted Docker secret instead of plaintext in the Raft store — but ONLY if
    // the image has a shell to run the loader wrapper. Pull+inspect the image on the manager to learn its real
    // Entrypoint/Cmd (the wrapper must re-supply them) and whether it has a shell; a shell-less image
    // (distroless/scratch) falls back to the classic plaintext env path so it is never silently broken.
    const env = spec.env && typeof spec.env === "object" ? spec.env : {};
    // Multiline variables travel as `KEY:b64=<base64>` lines decoded by an in-container wrapper. They are NEVER
    // downgraded to plaintext `--env-add` (a PEM key would land in the Raft store): no shell+base64 => fail closed.
    const plan = planEnv(env, spec.envMeta, "swarm");
    const mlKeys = [...plan.b64Keys].sort();
    if (mlKeys.length > 0) {
      const clash = Object.keys(env).find((k) => k.endsWith(":b64"));
      if (clash !== undefined) throw new Error(`TUGRA: env var ${JSON.stringify(clash.slice(0, 40))} cannot end in ":b64" when multiline variables are used`);
    }
    let envSecret: AppEnvSecret | null = null;
    let imageEntrypoint: string[] = [];
    let imageCmd: string[] = [];
    let envFallbackNoShell = false;
    if (Object.keys(env).length > 0) {
      const insp = await this.agentWs.sendCommand(managerId, buildInspectEntrypointScript(ref, auth, mlKeys.length > 0 ? { probeBase64: true } : {}), "swarm", 120_000);
      if (insp.exitCode !== 0) throw new Error(`could not pull/inspect ${ref} to protect its env vars:\n${insp.output}`);
      const parsed = parseImageEntrypointCmd(insp.output);
      // Use a secret only when the image has a shell AND a real command to re-exec — an image with neither
      // entrypoint nor cmd can't be wrapped (`exec "$@"` would be a no-op → silent crash loop), so fall back.
      if (parsed.hasShell && (parsed.entrypoint.length > 0 || parsed.cmd.length > 0)) {
        if (mlKeys.length > 0 && !parsed.hasBase64) {
          throw new Error(`TUGRA: multiline variables (${mlKeys.join(", ")}) need a shell and base64 in the image; ${ref} lacks them`);
        }
        const ml = mlKeys.length > 0;
        const confighash = appEnvConfigHash(plan.fileEnv, ml ? plan.b64Keys : undefined);
        envSecret = { name: `${appEnvSecretPrefix(serviceName(app))}-${confighash}`, confighash, credsB64: envFileB64(plan.fileEnv, plan.b64Keys), ...(ml ? { ml: true } : {}) };
        imageEntrypoint = parsed.entrypoint;
        imageCmd = parsed.cmd;
      } else {
        if (mlKeys.length > 0) throw new Error(`TUGRA: multiline variables (${mlKeys.join(", ")}) need a shell and base64 in the image; ${ref} lacks them`);
        // shell-less/command-less image → keep env plaintext; flag it so a previously-WRAPPED service is
        // recreated (its stale sh-wrapper entrypoint can't be reset by `docker service update`).
        envFallbackNoShell = true;
      }
    }
    const script = [
      buildOverlayEnsureScript(SWARM_OVERLAY),
      buildServiceDeployScript({
        markNonce: spec.markNonce ?? null,
        keepNetRaw: keepsNetRaw(spec),
        serviceName: serviceName(app),
        ref,
        replicas,
        network: SWARM_OVERLAY,
        env,
        envSecret,
        imageEntrypoint,
        imageCmd,
        envFallbackNoShell,
        registryAuth: auth,
        memoryMb: spec.memoryMb ?? null,
        cpus: spec.cpus ?? null,
        reserveMemoryMb: spec.reserveMemoryMb ?? null,
        reserveCpus: spec.reserveCpus ?? null,
        healthCmd: spec.healthCmd ?? null,
        labels,
        customLabels: spec.customLabels ?? null,
        scrubContainerLabels: spec.customLabelsScrub ?? false,
        publish,
        constraints,
        placementPrefs,
        mounts,
        pollSec,
      }),
    ].join("\n");
    // multiline values are base64'd into this one `bash -c` argument (twice, via the secret body): fail clearly up front
    if (mlKeys.length > 0) assertScriptFits(script);
    const timeoutMs = (pollSec + 30) * 1000;
    const withNotes = (r: { exitCode: number; output: string }) => (said ? { exitCode: r.exitCode, output: `${said}${r.output}` } : r);
    if (mounts.length === 0 || !dataServerId) return withNotes(await this.sendService(managerId, script, timeoutMs, onChunk, durable));
    // Known before the app's own container is stopped for the service
    if (!this.agentWs.isOnline(managerId)) throw new ServiceUnavailableException("swarm manager is offline");
    let notSent = false;
    const hooks = durable && {
      reqId: durable.reqId,
      beforeDispatch: (reqId: string, ms: number) =>
        durable.beforeDispatch(reqId, ms).catch((e: unknown) => {
          notSent = true;
          throw e;
        }),
    };
    return withNotes(await this.withVolumesFree(app, managerId, dataServerId, () => this.sendService(managerId, script, timeoutMs, onChunk, hooks), (e) => notSent || e instanceof AgentUpdateRequiredException));
  }

  /**
   * One writer per volume: an app that joins a cluster on the server it already runs on still has its own container there, on the same volumes. That
   * container stops before the service starts, runs again when the service never came up, and is removed once the service runs. When the outcome is
   * unknown (the call was cut off) it stays stopped: the service may still start.
   */
  private async withVolumesFree(app: Application, managerId: string, serverId: string, send: () => Promise<{ exitCode: number; output: string }>, notSent: (e: unknown) => boolean): Promise<{ exitCode: number; output: string }> {
    const name = serviceName(app);
    const down = await this.agentWs.sendCommand(serverId, buildStandDownScript(name), "swarm", ((app.stopGracePeriodSec ?? 10) + 60) * 1000);
    if (down.exitCode !== 0) throw new Error("TUGRA: could not free this app's volumes on the server that holds its data; the service was not changed");
    const stopped = stoodDown(down.output);
    // A deploy that was queued again after a hub restart finds the container stopped by its first try: the app's status still says that it ran.
    const wasUp = stopped || app.status === "RUNNING";
    let r: { exitCode: number; output: string };
    try {
      r = await send();
    } catch (e) {
      if (wasUp && notSent(e)) await this.standUp(managerId, serverId, name); // the service was never asked for
      throw e;
    }
    if (r.exitCode === 0) {
      await this.agentWs.sendCommand(serverId, buildStoodDownRemoveScript(name), "swarm", 60_000).catch(() => undefined);
    } else if (r.exitCode !== 3 && wasUp) {
      if (await this.standUp(managerId, serverId, name)) return { exitCode: r.exitCode, output: `${r.output}\nTUGRA: the app's previous container runs again` };
      if (stopped) return { exitCode: r.exitCode, output: `${r.output}\nTUGRA: the app's previous container is stopped; its data is untouched on its server` };
    }
    return r;
  }

  /** Only while the swarm says that there is no service: one that exists may start a task at any time, on the same volumes. */
  private async standUp(managerId: string, serverId: string, name: string): Promise<boolean> {
    const asked = await this.agentWs.sendCommand(managerId, buildServiceNodesScript(name), "swarm", 60_000).catch(() => null);
    if (asked?.exitCode !== 0 || parseServiceNodes(asked.output).exists) return false;
    return (await this.agentWs.sendCommand(serverId, buildStandUpScript(name), "swarm", 120_000).catch(() => null))?.exitCode === 0;
  }

  /** The end of a deploy whose outcome was read after the hub came back: what withVolumesFree does when it is there to see it. */
  async settleOwnContainer(app: Application, managerId: string | null, exitCode: number, wasRunning: boolean): Promise<void> {
    if (!keepsData(app) || !app.constraintServerId) return;
    const name = serviceName(app);
    if (exitCode === 0) await this.agentWs.sendCommand(app.constraintServerId, buildStoodDownRemoveScript(name), "swarm", 60_000).catch(() => undefined);
    else if (exitCode !== 3 && wasRunning && managerId) await this.standUp(managerId, app.constraintServerId, name);
  }

  /** Is a volume of the app on this server already? Throws when the server does not say. */
  async hasVolumesOn(app: Application, serverId: string): Promise<boolean> {
    const names = (Array.isArray(app.volumes) ? (app.volumes as unknown as { name: string }[]) : []).map((v) => appVolumeName(app, v.name));
    if (names.length === 0) return false;
    const r = await this.agentWs.sendCommand(serverId, buildVolumesExistScript(names), serverId === app.serverId ? "deploy" : "swarm", 30_000);
    if (r.exitCode !== 0) throw new ServiceUnavailableException("the server did not say whether it has the app's volumes");
    return hasVolume(r.output);
  }

  /** Does the app's own container run on its own server? No answer counts as no. */
  async ownContainerRuns(app: Application): Promise<boolean> {
    const r = await this.agentWs.sendCommand(app.serverId, buildOwnContainerScript(serviceName(app)), "deploy", 30_000).catch(() => null);
    return r?.exitCode === 0 && r.output.trim() === "true";
  }

  private sendService(
    managerId: string,
    script: string,
    timeoutMs: number,
    onChunk?: (c: string) => void,
    durable?: { reqId: string; beforeDispatch: (reqId: string, timeoutMs: number) => Promise<void> },
  ): Promise<{ exitCode: number; output: string }> {
    if (!durable) return this.agentWs.sendCommand(managerId, script, "swarm", timeoutMs, onChunk, undefined, { sensitive: true });
    // Durable dispatch: the agent journals this exact command (reqId), so a hub restart re-adopts its real outcome
    // (DeployRecoveryService) instead of guessing — the command is NEVER re-sent, so no double-apply.
    return this.agentWs.sendCommand(managerId, script, "swarm", timeoutMs, onChunk, undefined, {
      reqId: durable.reqId,
      durable: true,
      sensitive: true, // the swarm deploy script carries the service's environment and registry credentials
      beforeSend: (reqId) => durable.beforeDispatch(reqId, timeoutMs),
    });
  }

  // ── lifecycle (all dispatched to the cluster manager under the "swarm" capability) ──

  /** Scale (stop = 0, start = stored replica count) AND wait for convergence — same sizing/return shape as
   *  restart(), so stop/start actually confirms the tasks reached the target instead of returning the instant
   *  Swarm accepted the request. */
  async scale(app: Application, replicas: number): Promise<{ exitCode: number; output: string }> {
    if (replicas > 0) this.assertDataPlace(app);
    const managerId = await this.resolveManager(app.clusterId!);
    const pollSec = effectivePollSec(Math.max(1, replicas), app.healthCmd);
    const name = serviceName(app);
    const args = { name, replicas: String(replicas), polls: pollsOf(pollSec) };
    return sendTemplated(this.agentWs, managerId, "service.scale", args, buildServiceScaleScript(name, replicas, pollSec), (pollSec + 30) * 1000);
  }

  async restart(app: Application): Promise<{ exitCode: number; output: string }> {
    this.assertDataPlace(app);
    const managerId = await this.resolveManager(app.clusterId!);
    const replicas = Math.max(1, app.replicas ?? 1);
    const pollSec = effectivePollSec(replicas, app.healthCmd);
    // the catalog's operation is the plain restart; one that keeps data has another script and goes signed
    const name = serviceName(app);
    const args = { name, replicas: String(replicas), polls: pollsOf(pollSec) };
    return sendTemplated(this.agentWs, managerId, "service.restart", args, buildServiceRestartScript(name, replicas, pollSec, keepsData(app)), (pollSec + 30) * 1000);
  }

  /** A start or restart makes a new task: without a recorded server it could land on a node that does not have the app's data. A deploy finds and records it. */
  private assertDataPlace(app: Application): void {
    if (keepsData(app) && !app.constraintServerId) {
      throw new BadRequestException("the server that holds this app's data is not recorded yet; deploy the app instead, which finds it and keeps the app there");
    }
  }

  /** The app leaves this cluster: its service goes, so nothing keeps writing to the volumes its next container will use. Throws unless the service and
   *  its last task are gone. */
  async retire(app: Application): Promise<void> {
    const managerId = await this.resolveManager(app.clusterId!);
    const r = await this.agentWs.sendCommand(managerId, buildServiceRetireScript(serviceName(app)), "swarm", 60_000);
    if (r.exitCode !== 0) throw new ServiceUnavailableException("the swarm did not remove it");
    // its last task may take a moment to end; a deploy that follows at once must find the volumes free
    if (!app.constraintServerId) return;
    const gone = await this.agentWs.sendCommand(app.constraintServerId, buildTasksGoneScript(serviceName(app)), "swarm", 90_000).catch(() => null);
    if (gone?.exitCode !== 0) throw new ServiceUnavailableException("its last task may still be ending on the server that holds the data");
  }

  async remove(app: Application): Promise<void> {
    const managerId = await this.resolveManager(app.clusterId!);
    const name = serviceName(app);
    await sendTemplated(this.agentWs, managerId, "service.remove", { name }, buildServiceRemoveScript(name));
  }

  async status(app: Application): Promise<{ exitCode: number; output: string }> {
    const managerId = await this.resolveManager(app.clusterId!);
    const name = serviceName(app);
    return sendTemplated(this.agentWs, managerId, "service.ps", { name }, buildServicePsScript(name));
  }

  async logs(app: Application, tail = 200, since?: string): Promise<{ exitCode: number; output: string }> {
    const managerId = await this.resolveManager(app.clusterId!);
    const name = serviceName(app);
    return sendTemplated(this.agentWs, managerId, "service.logs", { name, tail: String(Math.max(0, Math.floor(tail))) }, buildServiceLogsScript(name, tail, since));
  }

  /** Resolve a RUNNING replica to open a shell into: {serverId of the node hosting it, its container name}.
   *  Picks a node that is ONLINE and has the "terminal" capability (opt-in), preferring the manager (one
   *  round-trip). A swarm task can be rescheduled after this resolves (TOCTOU) — the exec just fails and the
   *  user retries; that's the same graceful-degradation the deploy path already accepts. */
  async resolveTaskExec(app: Application): Promise<{ serverId: string; container: string }> {
    const managerId = await this.resolveManager(app.clusterId!);
    const svc = serviceName(app);
    const ps = await sendTemplated(this.agentWs, managerId, "service.ps", { name: svc }, buildServicePsScript(svc));
    if (ps.exitCode !== 0) throw new ServiceUnavailableException("could not list the service's tasks");
    // Nodes (by hostname) currently running a task of this service.
    const nodesRunning = new Set<string>();
    for (const line of ps.output.split("\n").map((l) => l.trim()).filter(Boolean)) {
      try {
        const j = JSON.parse(line);
        if (String(j.CurrentState ?? "").startsWith("Running") && j.Node) nodesRunning.add(String(j.Node));
      } catch {
        /* skip malformed line */
      }
    }
    if (nodesRunning.size === 0) throw new BadRequestException("no running replica to open a shell into");

    const members = await this.prisma.server.findMany({
      where: { clusterId: app.clusterId! },
      select: { id: true, hostname: true, status: true, capabilities: true },
    });
    // Candidate = a member whose hostname runs a task, is ONLINE, and has "terminal" granted (opt-in cap).
    const candidates = members.filter(
      (m) => m.hostname && nodesRunning.has(m.hostname) && m.status === "ONLINE" && m.capabilities.includes("terminal"),
    );
    if (candidates.length === 0) {
      throw new BadRequestException("grant the 'terminal' capability to a node running this app's replicas to open a shell");
    }
    // Prefer the manager (single round-trip; likeliest to have terminal granted).
    const pick = candidates.find((m) => m.id === managerId) ?? candidates[0];
    // Use the "swarm" capability for the task-container lookup: it is GUARANTEED granted on any cluster
    // member (joinWorker refuses a node lacking it), whereas "deploy" is revocable independent of swarm
    // membership — using "deploy" here could fail with a confusing "deploy not granted" on a node an
    // operator deliberately locked down to just terminal + swarm.
    const r = await sendTemplated(this.agentWs, pick.id, "service.task-container", { name: svc }, buildServiceTaskContainerScript(svc));
    const container = r.output.split("\n").map((l) => l.trim()).find(Boolean);
    if (r.exitCode !== 0 || !container) throw new BadRequestException("could not resolve the replica's container");
    return { serverId: pick.id, container };
  }
}
