import { BadRequestException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { parseComposeAdopt } from "../deploy/compose-adopt";
import { buildAdoptConfigScript, planAdoptConversion, type AdoptConversionPlan } from "../deploy/compose-adopt-convert";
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
  ) {}

  /** One read at a time per app, in this process. */
  private readonly busy = new Set<string>();

  async preview(userId: string, appId: string): Promise<AdoptConversionPreview> {
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { id: true, serverId: true, teamId: true, environmentId: true, source: true, composeAdopt: true } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    // a project-scoped member reaches only the apps of their own projects, as everywhere else an app is written
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    const adopt = app.source === "COMPOSE" ? parseComposeAdopt(app.composeAdopt) : null;
    if (!adopt) throw new BadRequestException("this app is not a compose project adopted in place");
    if (this.busy.has(appId)) throw new BadRequestException("a conversion preview is already running for this app");
    this.busy.add(appId);
    try {
      const reader = new RenderedComposeReader();
      const r = await this.agentWs.sendCommand(app.serverId, buildAdoptConfigScript(adopt), "deploy", READ_TIMEOUT_MS, reader.onChunk, undefined, { sensitive: true });
      if (r.exitCode !== 0) {
        const why = parsePreviewError(r.output);
        throw new UnprocessableEntityException(why ? `the project's compose files could not be read: ${classifyPreviewError(why)}` : `reading the project's compose files failed (exit ${r.exitCode})`);
      }
      const read = reader.read(r.output);
      if (read.problem !== undefined) throw new UnprocessableEntityException(`the project's compose files could not be read: ${read.problem}`);
      const plan = planAdoptConversion(read.compose, adopt.project, adopt);
      const red = redactResolvedCompose(read.compose, []);
      await this.audit.log({ actor: userId, action: "app.compose.adopt_conversion_preview", target: appId, meta: { bytes: Buffer.byteLength(red.yaml, "utf8"), blockers: plan.blockers.length } });
      return { resolvedCompose: red.yaml, redactions: red.redactions, plan, generatedAt: new Date().toISOString() };
    } finally {
      this.busy.delete(appId);
    }
  }
}
