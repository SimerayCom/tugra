import { BadGatewayException, BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { adoptedComposeScript, parseComposeAdopt, type ComposeAdopt } from "../deploy/compose-adopt";
import { buildAdoptConfigScript, convertedCompose, planAdoptConversion, type AdoptConversionPlan } from "../deploy/compose-adopt-convert";
import { buildAdoptEnvReadScript, carryEnv, parseAdoptEnvRead, referenceCarriedEnv } from "../deploy/compose-adopt-env";
import { evaluateEffectiveCompose } from "../deploy/compose-effective";
import { STRICT_STANCE, decideViolations } from "../deploy/compose-policy-rules";
import { composeDir, composeProject } from "../deploy/compose-script";
import { ApplicationsService } from "../applications/applications.service";
import { RenderedComposeReader } from "../deploy/compose-render";
import { classifyPreviewError, parsePreviewError, redactResolvedCompose } from "../deploy/compose-preview";
import { loadProjectCtx } from "../common/resource-project";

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
   * deploy starts it under Tugra's own project on the very same volumes. If the deploy cannot even start, everything is put back and the
   * project starts again from its own files. Off unless ADOPT_CONVERT_ENABLED.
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

      // record it (the old registration kept for the undo), then the values through the app's own environment write
      await this.prisma.application.update({
        where: { id: appId },
        data: { composeFile: file, composeKeptVolumes: converted.keptVolumes, composeAdopt: Prisma.DbNull, composeAdoptPrev: adopt as unknown as Prisma.InputJsonValue },
      });
      try {
        await this.apps.setEnv(userId, appId, carried.env, {});
      } catch (e) {
        await this.restore(appId, adopt);
        throw e;
      }
      // the old project stops (its volumes stay), then Tugra's deploy starts the same services on them
      const down = await this.agentWs.sendCommand(app.serverId, adoptedComposeScript(adopt, "down"), "deploy", DOWN_TIMEOUT_MS).catch(() => ({ exitCode: -1, output: "" }));
      if (down.exitCode !== 0) {
        await this.restore(appId, adopt);
        await this.startAdopted(app.serverId, adopt);
        throw new BadGatewayException("the adopted project could not be stopped; nothing was converted and it runs as before");
      }
      let deploymentId: string | null = null;
      let failed = false;
      try {
        // the deploy runs to its end here (a queued one is accepted as it is: it runs after the one in progress)
        const d = (await this.apps.deploy(userId, appId)) as { id?: string; status?: string } | null | undefined;
        deploymentId = d?.id ?? null;
        failed = d?.status === "FAILED";
      } catch (e) {
        await this.restore(appId, adopt);
        await this.startAdopted(app.serverId, adopt);
        throw e;
      }
      if (failed) {
        // Tugra's copy did not come up: the project runs again from its own files on the same volumes, and the deploy log says why
        await this.apps.stop(userId, appId).catch(() => undefined);
        await this.restore(appId, adopt);
        await this.startAdopted(app.serverId, adopt);
        await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_reverted", target: appId, meta: { deploymentId } });
        throw new BadGatewayException({ statusCode: 502, code: "conversion_deploy_failed", message: "the converted app did not start; the project runs again from its own files", deploymentId });
      }
      await this.audit.log({ actor: userId, action: "app.compose.adopt_converted", target: appId, meta: { project: adopt.project, keptVolumes: converted.keptVolumes, variables: Object.keys(carried.env).length } });
      return { deploymentId, keptVolumes: converted.keptVolumes };
    } finally {
      this.busy.delete(appId);
    }
  }

  /**
   * Undo a conversion: Tugra's copy of the services stops (its project's containers; the kept volumes stay), the adopted registration comes
   * back and the project starts again from its own files on the host, on the same volumes. The app's environment is left as it is.
   */
  async undo(userId: string, appId: string, confirmName: string): Promise<void> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    const prev = parseComposeAdopt(app.composeAdoptPrev);
    if (!prev || app.composeAdopt) throw new BadRequestException("this app has no conversion to undo");
    if (confirmName !== app.name) throw new BadRequestException("type the app's name to confirm: its containers are stopped and started again from the project's own files");
    await this.apps.stop(userId, appId);
    await this.restore(appId, prev);
    if (!(await this.startAdopted(app.serverId, prev))) throw new BadGatewayException("the conversion was undone, but the project did not start from its own files: start it from the app page");
    await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_undone", target: appId, meta: { project: prev.project } });
  }

  /** The adopted registration back as it was (the stored file and the kept names cleared). */
  private async restore(appId: string, adopt: ComposeAdopt): Promise<void> {
    await this.prisma.application.update({
      where: { id: appId },
      data: { composeAdopt: adopt as unknown as Prisma.InputJsonValue, composeAdoptPrev: Prisma.DbNull, composeFile: null, composeKeptVolumes: [] },
    });
  }

  /** `up -d` of the adopted project from its own files; true when it answered 0. */
  private async startAdopted(serverId: string, adopt: ComposeAdopt): Promise<boolean> {
    const r = await this.agentWs.sendCommand(serverId, adoptedComposeScript(adopt, "up -d"), "deploy", DOWN_TIMEOUT_MS).catch(() => ({ exitCode: -1 }));
    return r.exitCode === 0;
  }
}
