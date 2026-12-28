import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { CryptoService } from "../crypto/crypto.service";
import { filterByQuery } from "../common/query-filter";
import { noteSecretRead } from "../secret-safety/secret-reads";
import type { VariableScope } from "./dto";

export const SharedVarViewSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  projectId: z.string().nullable(), // set: applies to this project's apps only
  environmentId: z.string().nullable(), // set: applies to this environment's apps only
  key: z.string(),
  value: z.string().nullable(), // decrypted only for writers, and never for a write-only variable
  writeOnly: z.boolean(),
  valueChangedAt: z.date().nullable(), // null: last set before this was recorded
  lastReadAt: z.date().nullable(),
  canWrite: z.boolean(),
  createdAt: z.date(),
});
export type SharedVarView = z.infer<typeof SharedVarViewSchema>;

@Injectable()
export class SharedVariablesService {
  private readonly logger = new Logger(SharedVariablesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
  ) {}

  /** The variables of one scope: the team's by default, or one project's or one environment's. Scopes are listed apart, never merged.
   *  `valuesLeave: false`: the caller's token gets the list without the values, so it is not recorded as a read of them. */
  async list(userId: string, teamId: string, q?: string, scope: VariableScope = {}, opts: { valuesLeave?: boolean } = {}): Promise<SharedVarView[]> {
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
    const views = vars.map((v) => view(v, teamId, scope, canWrite && !v.writeOnly ? this.crypto.decrypt(v.valueEnc) : null, canWrite));
    // Key only: never x.value (decrypted secret, would be a match oracle).
    const found = filterByQuery(views, q, (x) => [x.key]);
    if (opts.valuesLeave !== false) await this.noteRead(userId, teamId, scope, found.filter((x) => x.value !== null).map((x) => x.id));
    return found;
  }

  /** Values were returned: who got them goes to the audit log, when to the variables. Never stops the read. */
  private async noteRead(userId: string, teamId: string, scope: VariableScope, ids: string[]): Promise<void> {
    if (!ids.length) return;
    noteSecretRead({ userId, kind: "variables", target: scope.environmentId ?? scope.projectId ?? teamId, teamId, names: ids.length, scope: scopeMeta(scope) });
    const many = { where: { id: { in: ids } }, data: { lastReadAt: new Date() } };
    try {
      if (scope.environmentId) await this.prisma.environmentVariable.updateMany(many);
      else if (scope.projectId) await this.prisma.projectVariable.updateMany(many);
      else await this.prisma.sharedVariable.updateMany(many);
    } catch (e) {
      this.logger.warn(`team ${teamId}: the read of its variables was not dated (${e instanceof Error ? e.name : "error"})`);
    }
  }

  async upsert(userId: string, teamId: string, key: string, value: string, scope: VariableScope = {}, writeOnly?: boolean): Promise<SharedVarView> {
    await this.access.requirePermission(userId, teamId, "variables");
    await this.assertScope(userId, teamId, scope);
    const { projectId, environmentId } = scope;
    const old = environmentId
      ? await this.prisma.environmentVariable.findUnique({ where: { environmentId_key: { environmentId, key } } })
      : projectId
        ? await this.prisma.projectVariable.findUnique({ where: { projectId_key: { projectId, key } } })
        : await this.prisma.sharedVariable.findUnique({ where: { teamId_key: { teamId, key } } });
    const update = {
      valueEnc: this.crypto.encrypt(value),
      ...(old && this.sameValue(old.valueEnc, value) ? {} : { valueChangedAt: new Date() }),
      ...(writeOnly === undefined ? {} : { writeOnly }),
    };
    const v = environmentId
      ? await this.prisma.environmentVariable.upsert({ where: { environmentId_key: { environmentId, key } }, create: { environmentId, key, ...update }, update })
      : projectId
        ? await this.prisma.projectVariable.upsert({ where: { projectId_key: { projectId, key } }, create: { projectId, key, ...update }, update })
        : await this.prisma.sharedVariable.upsert({ where: { teamId_key: { teamId, key } }, create: { teamId, key, ...update }, update });
    await this.audit.log({ actor: userId, action: "shared_var.set", target: teamId, meta: { key, ...(v.writeOnly ? { writeOnly: true } : {}), ...scopeMeta(scope) } });
    return view(v, teamId, scope, v.writeOnly ? null : value, true);
  }

  private sameValue(valueEnc: string, value: string): boolean {
    try {
      return this.crypto.decrypt(valueEnc) === value;
    } catch {
      return false; // an unreadable old value is replaced, as before
    }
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

type StoredVariable = { id: string; key: string; createdAt: Date; writeOnly?: boolean; valueChangedAt?: Date | null; lastReadAt?: Date | null };

function view(v: StoredVariable, teamId: string, scope: VariableScope, value: string | null, canWrite: boolean): SharedVarView {
  return { id: v.id, teamId, projectId: scope.projectId ?? null, environmentId: scope.environmentId ?? null, key: v.key, value, writeOnly: v.writeOnly ?? false, valueChangedAt: v.valueChangedAt ?? null, lastReadAt: v.lastReadAt ?? null, canWrite, createdAt: v.createdAt };
}
