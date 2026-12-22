import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { CryptoService } from "../crypto/crypto.service";
import { filterByQuery } from "../common/query-filter";
import type { VariableScope } from "./dto";

export const SharedVarViewSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  projectId: z.string().nullable(), // set: applies to this project's apps only
  environmentId: z.string().nullable(), // set: applies to this environment's apps only
  key: z.string(),
  value: z.string().nullable(), // decrypted only for writers
  canWrite: z.boolean(),
  createdAt: z.date(),
});
export type SharedVarView = z.infer<typeof SharedVarViewSchema>;

@Injectable()
export class SharedVariablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
  ) {}

  /** The variables of one scope: the team's by default, or one project's or one environment's. Scopes are listed apart, never merged. */
  async list(userId: string, teamId: string, q?: string, scope: VariableScope = {}): Promise<SharedVarView[]> {
    const perms = await this.access.permissionsByTeam(userId);
    const teamPerms = perms.get(teamId);
    if (!teamPerms) throw new ForbiddenException("not a member of this team");
    await this.assertScope(userId, teamId, scope);
    const canWrite = teamPerms.has("variables");
    const orderBy = { key: "asc" } as const;
    const vars = scope.environmentId
      ? await this.prisma.environmentVariable.findMany({ where: { environmentId: scope.environmentId }, orderBy })
      : scope.projectId
        ? await this.prisma.projectVariable.findMany({ where: { projectId: scope.projectId }, orderBy })
        : await this.prisma.sharedVariable.findMany({ where: { teamId }, orderBy });
    const views = vars.map((v) => view(v, teamId, scope, canWrite ? this.crypto.decrypt(v.valueEnc) : null, canWrite));
    // Key only: never x.value (decrypted secret, would be a match oracle).
    return filterByQuery(views, q, (x) => [x.key]);
  }

  async upsert(userId: string, teamId: string, key: string, value: string, scope: VariableScope = {}): Promise<SharedVarView> {
    await this.access.requirePermission(userId, teamId, "variables");
    await this.assertScope(userId, teamId, scope);
    const valueEnc = this.crypto.encrypt(value);
    const { projectId, environmentId } = scope;
    const v = environmentId
      ? await this.prisma.environmentVariable.upsert({ where: { environmentId_key: { environmentId, key } }, create: { environmentId, key, valueEnc }, update: { valueEnc } })
      : projectId
        ? await this.prisma.projectVariable.upsert({ where: { projectId_key: { projectId, key } }, create: { projectId, key, valueEnc }, update: { valueEnc } })
        : await this.prisma.sharedVariable.upsert({ where: { teamId_key: { teamId, key } }, create: { teamId, key, valueEnc }, update: { valueEnc } });
    await this.audit.log({ actor: userId, action: "shared_var.set", target: teamId, meta: { key, ...scopeMeta(scope) } });
    return view(v, teamId, scope, value, true);
  }

  async remove(userId: string, id: string): Promise<void> {
    const found = await this.find(id);
    if (!found) throw new NotFoundException("variable not found");
    const { teamId, key, scope } = found;
    await this.access.requirePermission(userId, teamId, "variables");
    await this.assertScope(userId, teamId, scope);
    if (scope.environmentId) await this.prisma.environmentVariable.delete({ where: { id } });
    else if (scope.projectId) await this.prisma.projectVariable.delete({ where: { id } });
    else await this.prisma.sharedVariable.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "shared_var.remove", target: teamId, meta: { key, ...scopeMeta(scope) } });
  }

  /** The variable with this id, whichever scope holds it. */
  private async find(id: string): Promise<{ teamId: string; key: string; scope: VariableScope } | null> {
    const team = await this.prisma.sharedVariable.findUnique({ where: { id } });
    if (team) return { teamId: team.teamId, key: team.key, scope: {} };
    const project = await this.prisma.projectVariable.findUnique({ where: { id }, include: { project: { select: { teamId: true } } } });
    if (project) return { teamId: project.project.teamId, key: project.key, scope: { projectId: project.projectId } };
    const env = await this.prisma.environmentVariable.findUnique({ where: { id }, include: { environment: { select: { project: { select: { teamId: true } } } } } });
    return env ? { teamId: env.environment.project.teamId, key: env.key, scope: { environmentId: env.environmentId } } : null;
  }

  /** The scope exists in this team and the caller may reach its project. */
  private async assertScope(userId: string, teamId: string, scope: VariableScope): Promise<void> {
    if (scope.environmentId) {
      const env = await this.prisma.environment.findFirst({ where: { id: scope.environmentId, project: { teamId } }, select: { projectId: true } });
      if (!env) throw new NotFoundException("environment not found in this team");
      await this.access.requireProjectAccess(userId, teamId, env.projectId);
    } else if (scope.projectId) {
      const project = await this.prisma.project.findFirst({ where: { id: scope.projectId, teamId }, select: { id: true } });
      if (!project) throw new NotFoundException("project not found in this team");
      await this.access.requireProjectAccess(userId, teamId, project.id);
    }
  }

  /** Internal: decrypted team-wide variables, for merging into a deploy's env. */
  async resolvedMap(teamId: string): Promise<Record<string, string>> {
    const vars = await this.prisma.sharedVariable.findMany({ where: { teamId } });
    const out: Record<string, string> = {};
    for (const v of vars) out[v.key] = this.crypto.decrypt(v.valueEnc);
    return out;
  }
}

const scopeMeta = (s: VariableScope) => ({ ...(s.projectId ? { projectId: s.projectId } : {}), ...(s.environmentId ? { environmentId: s.environmentId } : {}) });

function view(v: { id: string; key: string; createdAt: Date }, teamId: string, scope: VariableScope, value: string | null, canWrite: boolean): SharedVarView {
  return { id: v.id, teamId, projectId: scope.projectId ?? null, environmentId: scope.environmentId ?? null, key: v.key, value, canWrite, createdAt: v.createdAt };
}
