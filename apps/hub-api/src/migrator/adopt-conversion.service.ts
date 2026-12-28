import { BadGatewayException, BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { type Application, AppStatus, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { adoptedComposeScript, parseComposeAdopt, type ComposeAdopt } from "../deploy/compose-adopt";
import { buildAdoptConfigScript, buildProjectTeardownScript, convertedCompose, planAdoptConversion, type AdoptConversionPlan } from "../deploy/compose-adopt-convert";
import { buildAdoptEnvReadScript, carryEnv, parseAdoptEnvRead, referenceCarriedEnv } from "../deploy/compose-adopt-env";
import { evaluateEffectiveCompose } from "../deploy/compose-effective";
import { STRICT_STANCE, decideViolations } from "../deploy/compose-policy-rules";
import { composeDir, composeProject } from "../deploy/compose-script";
import { ApplicationsService } from "../applications/applications.service";
import { RenderedComposeReader } from "../deploy/compose-render";
import { classifyPreviewError, parsePreviewError, redactResolvedCompose } from "../deploy/compose-preview";
import { loadProjectCtx } from "../common/resource-project";
import { assertNoActiveMove } from "../common/app-move-guard";
import { LogDrainPushService } from "../log-drains/log-drain-push.service";

export interface AdoptConversionPreview {
  /** The project's files as compose resolves them, `${VAR}` unresolved and literal environment values redacted. */
  resolvedCompose: string;
  redactions: number;
  plan: AdoptConversionPlan;
  generatedAt: string;
}

const READ_TIMEOUT_MS = 90_000;
const DOWN_TIMEOUT_MS = 180_000;

/** `ADOPT_CONVERT_ENABLED`: the conversion itself is off until it has passed its acceptance run with real data (the preview is always on). */
export function adoptConvertEnabled(): boolean {
  return /^(true|1|on|yes)$/i.test((process.env.ADOPT_CONVERT_ENABLED ?? "").trim());
}

/**
 * The read-only first step of turning a compose project adopted in place into a compose app Tugra holds (see compose-adopt-convert.ts): what
 * the project's files resolve to on the host, and what a conversion would keep (the same volumes and networks), carry (variables, env files)
 * or could not (a build from a host directory). Nothing on the host or in the hub changes; the audit records the size only.
 */
@Injectable()
export class AdoptConversionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly apps: ApplicationsService,
    private readonly logDrainPush: LogDrainPushService,
  ) {}

  /** One read at a time per app, in this process. */
  private readonly busy = new Set<string>();

  async preview(userId: string, appId: string): Promise<AdoptConversionPreview> {
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { id: true, serverId: true, teamId: true, environmentId: true, source: true, composeAdopt: true, allowProxyLabels: true } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    // a project-scoped member reaches only the apps of their own projects, as everywhere else an app is written
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    const adopt = app.source === "COMPOSE" ? parseComposeAdopt(app.composeAdopt) : null;
    if (!adopt) throw new BadRequestException("this app is not a compose project adopted in place");
    if (this.busy.has(appId)) throw new BadRequestException("a conversion preview is already running for this app");
    this.busy.add(appId);
    try {
      const { compose, plan } = await this.readProject(app.serverId, adopt, !!app.allowProxyLabels);
      const red = redactResolvedCompose(compose, []);
      await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_preview", target: appId, meta: { bytes: Buffer.byteLength(red.yaml, "utf8"), blockers: plan.blockers.length } });
      return { resolvedCompose: red.yaml, redactions: red.redactions, plan, generatedAt: new Date().toISOString() };
    } finally {
      this.busy.delete(appId);
    }
  }

  /** The project's files resolved on its server (unredacted: the caller decides what leaves the hub) and the conversion plan. */
  private async readProject(serverId: string, adopt: ComposeAdopt, allowProxyLabels: boolean): Promise<{ compose: string; plan: AdoptConversionPlan }> {
    const reader = new RenderedComposeReader();
    const r = await this.agentWs.sendCommand(serverId, buildAdoptConfigScript(adopt), "deploy", READ_TIMEOUT_MS, reader.onChunk, undefined, { sensitive: true });
    if (r.exitCode !== 0) {
      const why = parsePreviewError(r.output);
      throw new UnprocessableEntityException(why ? `the project's compose files could not be read: ${classifyPreviewError(why)}` : `reading the project's compose files failed (exit ${r.exitCode})`);
    }
    const read = reader.read(r.output);
    if (read.problem !== undefined) throw new UnprocessableEntityException(`the project's compose files could not be read: ${read.problem}`);
    return { compose: read.compose, plan: planAdoptConversion(read.compose, adopt.project, adopt, { allowProxyLabels }) };
  }

  /**
   * Turn the adopted project into a compose app Tugra holds. Everything is read and judged first, and nothing changes when anything stands
   * in the way (a blocker, two values for one key, what the deploy's own compose policy would refuse). Then, in this order: the app is
   * recorded as converted (its file, its kept volume names, its values in its encrypted environment, the old registration kept for the
   * undo); the old project is stopped with `down` WITHOUT `-v` (its volumes stay; two copies never write the same data); the app's normal
   * deploy starts it under Tugra's own project on the very same volumes. If the deploy fails, Tugra's containers are removed, everything is
   * put back and the project starts again from its own files; when their removal cannot be confirmed the old project is NOT started beside
   * them, and the answer says to undo the conversion. `composeAdoptConvertingAt` holds every deploy and start of Tugra's copy while the old
   * project may still run, also across a hub restart. Off unless ADOPT_CONVERT_ENABLED.
   */
  async convert(userId: string, appId: string, confirmName: string): Promise<{ deploymentId: string | null; keptVolumes: string[] }> {
    if (!adoptConvertEnabled()) throw new NotFoundException("stack conversion is not enabled on this hub");
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    const adopt = app.source === "COMPOSE" ? parseComposeAdopt(app.composeAdopt) : null;
    if (!adopt) throw new BadRequestException("this app is not a compose project adopted in place");
    if (confirmName !== app.name) throw new BadRequestException("type the app's name to confirm: its containers are stopped and started again under Tugra");
    await this.access.requirePermission(userId, app.teamId, "apps:deploy");
    await assertNoActiveMove(this.prisma, appId);
    if (this.busy.has(appId)) throw new ConflictException("a conversion or preview is already running for this app");
    this.busy.add(appId);
    try {
      const { compose, plan } = await this.readProject(app.serverId, adopt, !!app.allowProxyLabels);
      if (plan.blockers.length > 0) throw new ConflictException({ statusCode: 409, code: "conversion_blocked", message: "the conversion is blocked", blockers: plan.blockers });
      const converted = convertedCompose(compose, adopt.project);
      // the values, read in the sealed helper: the project's .env and every env file its services load
      const paths = plan.envFiles.map((f) => f.path);
      const er = await this.agentWs.sendCommand(app.serverId, buildAdoptEnvReadScript(adopt, paths), "deploy", READ_TIMEOUT_MS, undefined, undefined, { sensitive: true });
      const reads = parseAdoptEnvRead(er.output, paths.length + 1);
      const unread = reads.slice(1).findIndex((x) => x.state !== "ok");
      if (er.exitCode !== 0 || reads[0].state === "unread" || reads[0].state === "big" || unread >= 0) {
        throw new UnprocessableEntityException(unread >= 0 ? `the env file ${paths[unread]} could not be read (${reads[unread + 1].state})` : "the project's values could not be read");
      }
      const dotenv = reads[0].state === "ok" ? reads[0].content : null;
      const carried = carryEnv(dotenv, plan.envFiles.map((f, i) => ({ service: f.service, content: (reads[i + 1] as { content: string }).content })));
      if (carried.conflicts.length > 0) throw new ConflictException({ statusCode: 409, code: "conversion_env_conflict", message: "two of the project's sources give these variables different values", keys: carried.conflicts });
      const file = referenceCarriedEnv(converted.file, carried.byService);
      // exactly what the deploy will judge: the same policy, the same options
      const nets = Array.isArray(app.composeNetworks) ? (app.composeNetworks as { network?: string }[]).map((r) => r.network).filter((n): n is string => typeof n === "string") : [];
      const violations = evaluateEffectiveCompose(file, carried.env, {
        project: composeProject({ id: app.id }),
        dataRoot: composeDir(app),
        allowHostBinds: !!app.allowPrivilegedDockerOptions,
        allowProxyLabels: !!app.allowProxyLabels,
        hubNetworks: nets,
        exceptions: new Set(),
        keptVolumeNames: converted.keptVolumes,
      });
      const blocking = decideViolations(violations, STRICT_STANCE).blocking;
      if (blocking.length > 0) throw new ConflictException({ statusCode: 409, code: "conversion_policy", message: "Tugra's compose policy would refuse the converted file", violations: blocking.map((v) => v.message) });

      // record it (the old registration kept for the undo) and hold Tugra's copy, then the values through the app's own environment write
      await this.whenIdle(appId, {
        composeFile: file,
        composeKeptVolumes: converted.keptVolumes,
        composeAdopt: Prisma.DbNull,
        composeAdoptPrev: adopt as unknown as Prisma.InputJsonValue,
        composeAdoptConvertingAt: new Date(),
      });
      const envBefore = { envEnc: app.envEnc, envMetaEnc: app.envMetaEnc };
      try {
        await this.apps.setEnv(userId, appId, carried.env, {});
      } catch (e) {
        await this.restore(appId, app.serverId, adopt, envBefore);
        throw e;
      }
      // the old project stops (its volumes stay), then Tugra's deploy starts the same services on them
      const down = await this.agentWs.sendCommand(app.serverId, adoptedComposeScript(adopt, "down"), "deploy", DOWN_TIMEOUT_MS).catch(() => ({ exitCode: -1, output: "" }));
      if (down.exitCode !== 0) {
        await this.restore(appId, app.serverId, adopt, envBefore);
        if (!(await this.startAdopted(app, adopt))) throw restartFailed("the adopted project could not be stopped cleanly", null);
        throw new BadGatewayException("the adopted project could not be stopped; nothing was converted and it runs as before");
      }
      await this.prisma.application.update({ where: { id: appId }, data: { composeAdoptConvertingAt: null } });
      this.repushDrains(app.serverId); // before the deploy: its containers are numbered replicas
      let deploymentId: string | null = null;
      let failure: unknown = null;
      try {
        // the deploy runs to its end here (a queued one is accepted as it is: it runs after the one in progress)
        const d = (await this.apps.deploy(userId, appId, undefined, undefined, { pastGate: true })) as { id?: string; status?: string } | null | undefined;
        deploymentId = d?.id ?? null;
        if (d?.status === "FAILED" || d?.status === "CANCELLED") failure = new BadGatewayException({ statusCode: 502, code: "conversion_deploy_failed", message: "the converted app did not start; the project runs again from its own files", deploymentId });
      } catch (e) {
        failure = e ?? new Error("the deploy failed");
      }
      if (failure) {
        // Tugra's copy did not come up: its containers go, then the project runs again from its own files on the same volumes
        if (!(await this.stopConverted(app, null))) {
          await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_revert_incomplete", target: appId, meta: { deploymentId } });
          throw new BadGatewayException({
            statusCode: 502,
            code: "conversion_revert_incomplete",
            message: "the converted app did not start and its containers could not be confirmed stopped, so the project was not started from its own files (two copies must never write the same data); undo the conversion once the server answers and no deploy is running",
            deploymentId,
          });
        }
        await this.restore(appId, app.serverId, adopt, envBefore);
        const started = await this.startAdopted(app, adopt);
        await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_reverted", target: appId, meta: { deploymentId, started } });
        if (!started) throw restartFailed("the converted app did not start", deploymentId);
        throw failure;
      }
      await this.audit.log({ actor: userId, action: "app.compose.adopt_converted", target: appId, meta: { project: adopt.project, keptVolumes: converted.keptVolumes, variables: Object.keys(carried.env).length } });
      return { deploymentId, keptVolumes: converted.keptVolumes };
    } finally {
      this.busy.delete(appId);
    }
  }

  /**
   * Undo a conversion, also one a hub restart interrupted: the containers of Tugra's copy are removed (the kept volumes stay), the adopted
   * registration comes back and the project starts again from its own files on the host, on the same volumes. Nothing is started unless
   * Tugra's containers are known to be gone. The app's environment is left as it is.
   */
  async undo(userId: string, appId: string, confirmName: string): Promise<void> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.access.requirePermission(userId, app.teamId, "apps:deploy");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    const prev = parseComposeAdopt(app.composeAdoptPrev);
    if (!prev || app.composeAdopt) throw new BadRequestException("this app has no conversion to undo");
    if (confirmName !== app.name) throw new BadRequestException("type the app's name to confirm: its containers are stopped and started again from the project's own files");
    await assertNoActiveMove(this.prisma, appId);
    if (this.busy.has(appId)) throw new ConflictException("a conversion or preview is already running for this app");
    this.busy.add(appId);
    try {
      if (!(await this.stopConverted(app, app.composeAdoptConvertingAt, true))) {
        throw new BadGatewayException("the converted app's containers could not be confirmed stopped; nothing was undone: try again when the server answers");
      }
      await this.restore(appId, app.serverId, prev);
      const started = await this.startAdopted(app, prev);
      await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_undone", target: appId, meta: { project: prev.project, started } });
      if (!started) throw new BadGatewayException("the conversion was undone, but the project did not start from its own files: start it from the app page");
    } finally {
      this.busy.delete(appId);
    }
  }

  /** Write `data` to the app only while it has no deploy running or waiting and no move, under the row lock both start with. */
  private async whenIdle(appId: string, data: Prisma.ApplicationUpdateInput): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${appId} FOR UPDATE`;
      await assertNoActiveMove(tx, appId);
      if (await tx.deployment.count({ where: { appId, status: { in: ["RUNNING", "QUEUED"] } } })) throw new ConflictException("a deploy of this app is running or waiting: try again when it has finished");
      await tx.application.update({ where: { id: appId }, data });
    });
  }

  /**
   * Hold Tugra's copy and remove its containers; true only when they are known to be gone (the hold then stays until `restore` clears it).
   * Otherwise the hold goes back to what it was. A deploy in progress is a refusal: thrown with `strict`, else false.
   */
  private async stopConverted(app: Pick<Application, "id" | "serverId">, heldBefore: Date | null, strict = false): Promise<boolean> {
    try {
      await this.whenIdle(app.id, { composeAdoptConvertingAt: heldBefore ?? new Date() });
    } catch (e) {
      if (strict) throw e;
      return false;
    }
    const r = await this.agentWs.sendCommand(app.serverId, buildProjectTeardownScript(composeProject({ id: app.id })), "deploy", DOWN_TIMEOUT_MS).catch(() => ({ exitCode: -1 }));
    if (r.exitCode === 0) return true;
    await this.prisma.application.update({ where: { id: app.id }, data: { composeAdoptConvertingAt: heldBefore } });
    return false;
  }

  /** The adopted registration back as it was (the stored file, the kept names and the hold cleared); `env`: the environment back too. */
  private async restore(appId: string, serverId: string, adopt: ComposeAdopt, env: Pick<Application, "envEnc" | "envMetaEnc"> | Record<string, never> = {}): Promise<void> {
    await this.prisma.application.update({
      where: { id: appId },
      data: { composeAdopt: adopt as unknown as Prisma.InputJsonValue, composeAdoptPrev: Prisma.DbNull, composeFile: null, composeKeptVolumes: [], composeAdoptConvertingAt: null, ...env },
    });
    this.repushDrains(serverId);
  }

  /** The server's log drains select an adopted stack's containers by other names than a converted one's (log-drain-match.ts). */
  private repushDrains(serverId: string): void {
    void this.logDrainPush.pushForServers([serverId]).catch(() => undefined);
  }

  /** `up -d` of the adopted project from its own files; true when it answered 0. The app's status says which. */
  private async startAdopted(app: Pick<Application, "id" | "serverId">, adopt: ComposeAdopt): Promise<boolean> {
    const r = await this.agentWs.sendCommand(app.serverId, adoptedComposeScript(adopt, "up -d"), "deploy", DOWN_TIMEOUT_MS).catch(() => ({ exitCode: -1 }));
    const ok = r.exitCode === 0;
    await this.prisma.application.update({ where: { id: app.id }, data: { status: ok ? AppStatus.RUNNING : AppStatus.FAILED } });
    return ok;
  }
}

function restartFailed(what: string, deploymentId: string | null): BadGatewayException {
  return new BadGatewayException({ statusCode: 502, code: "conversion_restart_failed", message: `${what}, and the project did not start again from its own files: start it from the app page`, deploymentId });
}
