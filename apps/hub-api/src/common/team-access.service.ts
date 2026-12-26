import { ForbiddenException, Injectable } from "@nestjs/common";
import { Role } from "@prisma/client";
import { PROJECT_ROLE_PERMISSIONS, TEAM_PERMISSIONS, type TeamPermission } from "@tugra/shared";
import { noteAuthorizedTeam } from "../audit/audit-context";
import { PrismaService } from "../prisma/prisma.service";
import { portalMembershipsHidden } from "./portal-surface";
import { confinedToProject, projectConfinement } from "./project-confinement";
import { teamHiddenByConfinement } from "./team-confinement";

/** Roles that bypass per-resource scoping entirely — they manage the whole team. */
const BYPASS_ROLES: Role[] = [Role.OWNER, Role.ADMIN];

const ALL_PERMISSIONS = new Set<TeamPermission>(TEAM_PERMISSIONS);

/** The effective resource permissions for a member. A custom role grants exactly its (validated)
 *  permission set; otherwise built-in OWNER/ADMIN get everything and VIEWER gets nothing. A custom
 *  role always takes precedence over the enum tier (its enum role is a VIEWER base). A role limited to
 *  projects grants nothing here: see projectRolePermissions. Pure. */
export function resolvePermissions(
  m: { role: Role; teamRole?: { permissions: string[]; projectScoped?: boolean } | null } | null | undefined,
): Set<TeamPermission> {
  if (!m || m.teamRole?.projectScoped) return new Set();
  if (m.teamRole) {
    return new Set(m.teamRole.permissions.filter((p): p is TeamPermission => ALL_PERMISSIONS.has(p as TeamPermission)));
  }
  if (m.role === Role.OWNER || m.role === Role.ADMIN) return new Set(ALL_PERMISSIONS);
  return new Set(); // VIEWER (or unknown) — read only
}

/** What a role limited to projects grants inside the projects its member is given; empty for every other role. Pure. */
export function projectRolePermissions(m: { teamRole?: { projectScoped?: boolean; projectPermissions?: string[] } | null } | null | undefined): Set<TeamPermission> {
  const held = m?.teamRole?.projectScoped ? (m.teamRole.projectPermissions ?? []) : [];
  return new Set(PROJECT_ROLE_PERMISSIONS.filter((p) => held.includes(p)));
}

/** The resource a permission is asked for. The project is looked up only when it decides. */
export interface PermissionScope {
  resourceId: string;
  resolveProjectId: () => Promise<string | null>;
}

/** A member's role plus their per-resource access scoping (see Membership in schema.prisma). */
export interface MembershipAccess {
  role: Role;
  teamRoleId: string | null;
  restrictedAccess: boolean;
  accessedProjects: string[];
  accessedResources: string[];
  /** The custom role, when it is a customer-portal (Client) preset or limited to projects. */
  teamRole?: { portal: boolean; projectScoped?: boolean; projectPermissions?: string[] } | null;
}

/** True when project scoping actually constrains this member. OWNER/ADMIN bypass it; a CUSTOM-role
 *  member is permission-based and team-wide (scoping is only for a plain restricted VIEWER, whose
 *  reads AND writes it gates); unrestricted members aren't constrained. Pure — safe anywhere. */
export function isScoped(m: MembershipAccess | null | undefined): boolean {
  // a customer-portal (Client) role is scoped too: one team can host several customers, and a Client sees and deploys only the projects
  // granted to them. A role limited to projects always is.
  if (m?.teamRole?.projectScoped) return true;
  return !!m && !BYPASS_ROLES.includes(m.role) && m.restrictedAccess && (!m.teamRoleId || !!m.teamRole?.portal);
}

/** Whether the member may access a project. OWNER/ADMIN and unrestricted members: always. Pure. */
export function canAccessProject(m: MembershipAccess | null | undefined, projectId: string | null): boolean {
  if (!m) return false;
  if (!isScoped(m)) return true;
  return projectId != null && m.accessedProjects.includes(projectId);
}

/** Whether the member may access a resource (app/db). A project grant cascades to its resources. Pure. */
export function canAccessResource(
  m: MembershipAccess | null | undefined,
  resourceId: string,
  projectId: string | null,
): boolean {
  if (!m) return false;
  if (!isScoped(m)) return true;
  return m.accessedResources.includes(resourceId) || (projectId != null && m.accessedProjects.includes(projectId));
}

/** A customer-portal (Client) membership is invisible outside the portal surface (see portal-surface.ts): every
 *  membership read below goes through this, so any route off the surface answers as "not a member". */
function visible(m: { teamId?: string; teamRole?: { portal: boolean } | null } | null | undefined): boolean {
  if (m?.teamId && teamHiddenByConfinement(m.teamId)) return false; // a team-confined OAuth grant sees one team only
  return !(portalMembershipsHidden() && m?.teamRole?.portal);
}

/** A membership as a project token sees it: read-only, and only that project. None at all when the user may not open the project themselves. */
function confined<T extends MembershipAccess>(m: T): T | null {
  const s = projectConfinement.getStore();
  if (!s) return m;
  if (!canAccessProject(m, s.projectId)) return null;
  return { ...m, role: Role.VIEWER, teamRoleId: null, teamRole: null, restrictedAccess: true, accessedProjects: [s.projectId], accessedResources: [] };
}

const PORTAL_FLAG = { teamRole: { select: { portal: true } } } as const;
const ROLE_LIMITS = { teamRole: { select: { portal: true, projectScoped: true, projectPermissions: true } } } as const;
const ROLE_GRANTS = { teamRole: { select: { permissions: true, portal: true, projectScoped: true, projectPermissions: true } } } as const;
const SCOPED_GRANTS = { role: true, teamRoleId: true, restrictedAccess: true, accessedProjects: true, accessedResources: true, ...ROLE_GRANTS } as const;

/** Shared team membership / role checks (used by servers, monitors, channels). */
@Injectable()
export class TeamAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async roleByTeam(userId: string): Promise<Map<string, Role>> {
    const ms = await this.prisma.membership.findMany({
      where: { userId },
      select: { teamId: true, role: true, ...PORTAL_FLAG },
    });
    return new Map(ms.filter(visible).map((m) => [m.teamId, confinedToProject() ? Role.VIEWER : m.role]));
  }

  async teamIds(userId: string): Promise<string[]> {
    return [...(await this.roleByTeam(userId)).keys()];
  }

  async teamRole(userId: string, teamId: string): Promise<Role | null> {
    if (teamHiddenByConfinement(teamId)) return null;
    const m = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId, teamId } },
      select: { role: true, ...PORTAL_FLAG },
    });
    if (!m || !visible(m)) return null;
    return confinedToProject() ? Role.VIEWER : m.role;
  }

  async requireRole(
    userId: string,
    teamId: string,
    roles: Role[],
  ): Promise<void> {
    const r = await this.teamRole(userId, teamId);
    if (!r || !roles.includes(r)) {
      throw new ForbiddenException("insufficient role for this team");
    }
    noteAuthorizedTeam(teamId);
  }

  // ---- granular resource permissions (custom roles) -------------------------

  /** Enforce a resource permission; throws 403 if the member's effective set lacks it. A member whose role is limited to projects
   *  passes only where `scope` names a resource of one of them. */
  async requirePermission(userId: string, teamId: string, permission: TeamPermission, scope?: PermissionScope): Promise<void> {
    if (teamHiddenByConfinement(teamId)) throw new ForbiddenException("insufficient permission for this team");
    // a project token writes nothing; what it may still pass is the permission the logs are guarded with, if the user holds it
    const limit = projectConfinement.getStore();
    if (limit && !(limit.logs && permission === "apps:config")) throw new ForbiddenException("insufficient permission for this team");
    const m = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId, teamId } },
      select: SCOPED_GRANTS,
    });
    if (!m || !visible(m) || !(await this.permissionsAt(m, scope)).has(permission)) {
      throw new ForbiddenException("insufficient permission for this team");
    }
    noteAuthorizedTeam(teamId);
  }

  /** The team-wide permissions, or for a role limited to projects its own at a resource of a project it was given. */
  private async permissionsAt(m: MembershipAccess & Parameters<typeof resolvePermissions>[0], scope?: PermissionScope): Promise<Set<TeamPermission>> {
    const inProject = projectRolePermissions(m);
    if (!inProject.size) return resolvePermissions(m);
    return scope && canAccessResource(m, scope.resourceId, await scope.resolveProjectId()) ? inProject : new Set();
  }

  /** The member's effective permissions for ONE team (single lookup), or null if not a member; with `scope`, those they hold at that resource. */
  async membershipPermissions(userId: string, teamId: string, scope?: PermissionScope): Promise<Set<TeamPermission> | null> {
    if (teamHiddenByConfinement(teamId)) return null;
    const m = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId, teamId } },
      select: SCOPED_GRANTS,
    });
    if (!m || !visible(m)) return null;
    return confinedToProject() ? new Set() : this.permissionsAt(m, scope);
  }

  /** Bulk effective permissions for every team the user belongs to (list-view canWrite, no N+1). */
  async permissionsByTeam(userId: string): Promise<Map<string, Set<TeamPermission>>> {
    const ms = await this.prisma.membership.findMany({
      where: { userId },
      select: { teamId: true, role: true, ...ROLE_GRANTS },
    });
    return new Map(ms.filter(visible).map((m) => [m.teamId, confinedToProject() ? new Set<TeamPermission>() : resolvePermissions(m)]));
  }

  // ---- per-resource scoping -------------------------------------------------

  /** True when the member reaches this team through a customer-portal (Client) role. Not hidden by the portal
   *  surface: callers use it to redact internals from a Client's reads. */
  async isPortalMember(userId: string, teamId: string): Promise<boolean> {
    const m = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId, teamId } },
      select: { teamRole: { select: { portal: true } } },
    });
    return !!m?.teamRole?.portal;
  }

  /** The member's role + scoping for one team (null if not a member). */
  async membershipAccess(userId: string, teamId: string): Promise<MembershipAccess | null> {
    if (teamHiddenByConfinement(teamId)) return null;
    const m = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId, teamId } },
      select: { role: true, teamRoleId: true, restrictedAccess: true, accessedProjects: true, accessedResources: true, ...ROLE_LIMITS },
    });
    return m && visible(m) ? confined(m) : null;
  }

  /** Bulk scoping for every team the user belongs to (for list-view filtering, no N+1). */
  async accessByTeam(userId: string): Promise<Map<string, MembershipAccess>> {
    const ms = await this.prisma.membership.findMany({
      where: { userId },
      select: { teamId: true, role: true, teamRoleId: true, restrictedAccess: true, accessedProjects: true, accessedResources: true, ...ROLE_LIMITS },
    });
    return new Map(
      ms.filter(visible).flatMap((row) => {
        const m = confined(row);
        return m ? [[row.teamId, m] as [string, MembershipAccess]] : [];
      }),
    );
  }

  /**
   * Enforce resource access; throws 403 if the member can't reach it. The resource's projectId is
   * resolved LAZILY (only for a genuinely restricted member) so the common unrestricted path costs
   * a single membership read and never touches the environment/project tables.
   */
  async requireResourceAccess(
    userId: string,
    teamId: string,
    resource: { resourceId: string; resolveProjectId: () => Promise<string | null> },
  ): Promise<void> {
    const m = await this.membershipAccess(userId, teamId);
    if (!m) throw new ForbiddenException("no access to this resource");
    // OWNER/ADMIN or unrestricted: no project lookup needed
    if (isScoped(m) && !canAccessResource(m, resource.resourceId, await resource.resolveProjectId())) {
      throw new ForbiddenException("no access to this resource");
    }
    noteAuthorizedTeam(teamId);
  }

  /** Enforce project access; throws 403 if the member can't reach it. */
  async requireProjectAccess(userId: string, teamId: string, projectId: string): Promise<void> {
    const m = await this.membershipAccess(userId, teamId);
    if (!canAccessProject(m, projectId)) {
      throw new ForbiddenException("no access to this project");
    }
    noteAuthorizedTeam(teamId);
  }

  /** Grant a member access to a project (idempotent — Postgres array push may duplicate, callers
   *  should only call on fresh creates; used for grant-on-create + the management endpoint). */
  async grantProjectAccess(userId: string, teamId: string, projectId: string): Promise<void> {
    await this.prisma.membership.updateMany({
      where: { userId, teamId, NOT: { accessedProjects: { has: projectId } } },
      data: { accessedProjects: { push: projectId } },
    });
  }

  /** Grant a member access to a single resource (app/db id). */
  async grantResourceAccess(userId: string, teamId: string, resourceId: string): Promise<void> {
    await this.prisma.membership.updateMany({
      where: { userId, teamId, NOT: { accessedResources: { has: resourceId } } },
      data: { accessedResources: { push: resourceId } },
    });
  }
}
