import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { canAccessProject, canAccessResource, TeamAccessService } from "../common/team-access.service";

export const RotationItemSchema = z.object({
  /** Where the variable is set. */
  scope: z.enum(["app", "environment", "project", "team"]),
  /** The app, environment, project or team it is set on. */
  id: z.string(),
  name: z.string(),
  projectName: z.string().nullable(),
  key: z.string(),
  writeOnly: z.boolean(),
  /** null: the value is older than this record. */
  valueChangedAt: z.date().nullable(),
  /** null: never returned to anybody since reads are recorded. */
  lastReadAt: z.date().nullable(),
});
export type RotationItem = z.infer<typeof RotationItemSchema>;

export const RotationListSchema = z.object({
  items: z.array(RotationItemSchema), // the oldest value first; a value of unknown age before all others
  unread: z.array(z.string()), // names of apps whose variables could not be read, so that the list is never taken for complete
});
export type RotationList = z.infer<typeof RotationListSchema>;

type Placed = Pick<RotationItem, "scope" | "id" | "name" | "projectName">;

/** Every variable of a team with the age of its value and when it was last read, for deciding what to renew. Names only, never a value. */
@Injectable()
export class RotationService {
  private readonly logger = new Logger(RotationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly crypto: CryptoService,
  ) {}

  /** The variables whose value the caller may set: apps they configure, and the shared variables when they manage those. */
  async list(userId: string, teamId: string): Promise<RotationList> {
    const perms = await this.access.membershipPermissions(userId, teamId);
    if (!perms) throw new ForbiddenException("not a member of this team");
    const [apps, shared] = await Promise.all([this.appVariables(userId, teamId, perms.has("apps:config")), perms.has("variables") ? this.sharedVariables(userId, teamId) : []]);
    const at = (d: Date | null) => d?.getTime() ?? 0;
    const items = [...apps.items, ...shared].sort((a, b) => at(a.valueChangedAt) - at(b.valueChangedAt) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    return { items, unread: apps.unread };
  }

  private async appVariables(userId: string, teamId: string, teamWide: boolean): Promise<RotationList> {
    const member = await this.access.membershipAccess(userId, teamId);
    const rows = await this.prisma.application.findMany({
      where: { teamId, isPreview: false },
      select: {
        id: true, name: true, env: true, envEnc: true, writeOnlyEnv: true,
        environment: { select: { project: { select: { id: true, name: true } } } },
        variableHistory: { select: { key: true, valueChangedAt: true, lastReadAt: true } },
      },
      orderBy: { name: "asc" },
    });
    const items: RotationItem[] = [];
    const unread: string[] = [];
    for (const app of rows) {
      const project = app.environment?.project ?? null;
      if (!canAccessResource(member, app.id, project?.id ?? null)) continue;
      if (!teamWide) {
        // a role limited to projects holds its permissions only at the apps of those projects
        const here = await this.access.membershipPermissions(userId, teamId, { resourceId: app.id, resolveProjectId: async () => project?.id ?? null });
        if (!here?.has("apps:config")) continue;
      }
      const names = this.names(app);
      if (!names) {
        unread.push(app.name);
        continue;
      }
      const hidden = new Set(app.writeOnlyEnv);
      const dated = new Map(app.variableHistory.map((h) => [h.key, h]));
      for (const key of names) {
        const h = dated.get(key);
        items.push({ scope: "app", id: app.id, name: app.name, projectName: project?.name ?? null, key, writeOnly: hidden.has(key), valueChangedAt: h?.valueChangedAt ?? null, lastReadAt: h?.lastReadAt ?? null });
      }
    }
    return { items, unread };
  }

  private async sharedVariables(userId: string, teamId: string): Promise<RotationItem[]> {
    const member = await this.access.membershipAccess(userId, teamId);
    const columns = { key: true, writeOnly: true, valueChangedAt: true, lastReadAt: true } as const;
    const [team, project, environment] = await Promise.all([
      this.prisma.sharedVariable.findMany({ where: { teamId }, select: { ...columns, team: { select: { name: true } } } }),
      this.prisma.projectVariable.findMany({ where: { project: { teamId } }, select: { ...columns, project: { select: { id: true, name: true } } } }),
      this.prisma.environmentVariable.findMany({ where: { environment: { project: { teamId } } }, select: { ...columns, environment: { select: { id: true, name: true, project: { select: { id: true, name: true } } } } } }),
    ]);
    const item = (v: Pick<RotationItem, "key" | "writeOnly" | "valueChangedAt" | "lastReadAt">, place: Placed): RotationItem => ({
      ...place, key: v.key, writeOnly: v.writeOnly, valueChangedAt: v.valueChangedAt, lastReadAt: v.lastReadAt,
    });
    return [
      ...team.map((v) => item(v, { scope: "team", id: teamId, name: v.team.name, projectName: null })),
      ...project.filter((v) => canAccessProject(member, v.project.id)).map((v) => item(v, { scope: "project", id: v.project.id, name: v.project.name, projectName: v.project.name })),
      ...environment.filter((v) => canAccessProject(member, v.environment.project.id)).map((v) => item(v, { scope: "environment", id: v.environment.id, name: v.environment.name, projectName: v.environment.project.name })),
    ];
  }

  private names(app: { env: unknown; envEnc: string | null }): string[] | null {
    try {
      return Object.keys((app.envEnc ? JSON.parse(this.crypto.decrypt(app.envEnc)) : (app.env ?? {})) as Record<string, unknown>);
    } catch {
      this.logger.warn("the variables of an app could not be read for the rotation list");
      return null;
    }
  }
}
