import { Injectable, NotFoundException } from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { loadProjectCtx } from "../common/resource-project";
import { canAccessResource, isScoped, TeamAccessService } from "../common/team-access.service";
import { CryptoService } from "../crypto/crypto.service";
import type { ErrorHost } from "../errors/host";
import { PrismaService } from "../prisma/prisma.service";

/** What this hub answers error tracking (errors/host.ts). */
@Injectable()
export class TugraErrorHost implements ErrorHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
  ) {}

  /** The same as for the app's logs and its Observe data. */
  async requireApp(userId: string, appId: string): Promise<void> {
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { id: true, teamId: true, environmentId: true } });
    if (!app) throw new NotFoundException("application not found");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
  }

  /** A connected service belongs to no project, so who may only see some projects, and a token for one, does not see it. */
  async requireTeam(userId: string, teamId: string, to: "read" | "change"): Promise<void> {
    await this.access.requirePermission(userId, teamId, "apps:config");
    if (to === "change") await this.access.requirePermission(userId, teamId, "integrations");
    await this.access.requireResourceAccess(userId, teamId, { resourceId: teamId, resolveProjectId: () => Promise.resolve(null) });
  }

  async readable(userId: string): Promise<{ teamIds: string[]; apps: Map<string, { name: string; teamId: string }> }> {
    const [permissions, members] = await Promise.all([this.access.permissionsByTeam(userId), this.access.accessByTeam(userId)]);
    const teams = [...permissions].filter(([id, held]) => held.has("apps:config") && members.has(id)).map(([id]) => id);
    const apps = await this.prisma.application.findMany({ where: { teamId: { in: teams } }, select: { id: true, name: true, teamId: true, environment: { select: { projectId: true } } } });
    return {
      teamIds: teams.filter((id) => !isScoped(members.get(id))),
      apps: new Map(apps.filter((a) => canAccessResource(members.get(a.teamId), a.id, a.environment.projectId)).map((a) => [a.id, { name: a.name, teamId: a.teamId }])),
    };
  }

  async deployments(appId: string, commits: readonly string[]): Promise<Map<string, { id: string; at: Date }>> {
    if (!commits.length) return new Map();
    const rows = await this.prisma.deployment.findMany({ where: { appId, status: "SUCCESS", commitSha: { in: [...commits] } }, orderBy: { createdAt: "desc" }, select: { id: true, commitSha: true, liveAt: true, createdAt: true } });
    // the first time each one went live: a later deployment of the same commit did not bring the error
    return new Map(rows.map((d) => [d.commitSha!, { id: d.id, at: d.liveAt ?? d.createdAt }]));
  }

  encrypt(plain: string): string {
    return this.crypto.encrypt(plain);
  }
  decrypt(sealed: string): string {
    return this.crypto.decrypt(sealed);
  }
  record(entry: Parameters<ErrorHost["record"]>[0]): Promise<void> {
    return this.audit.log(entry);
  }
}
