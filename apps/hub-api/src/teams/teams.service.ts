import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { Role } from "@prisma/client";
import { PROJECT_ROLE_PERMISSIONS, TEAM_PERMISSIONS, type TeamPermission } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { MailService } from "../mail/mail.service";
import { teamInviteEmail } from "../mail/templates";
import { TeamAccessService, canAccessProject, resolvePermissions } from "../common/team-access.service";
import { terminalAccessChanged } from "../agent-gateway/terminal.gateway.access";
import { webBaseUrl } from "../common/web-url";
import { filterByQuery } from "../common/query-filter";
import { validatePngIcon } from "../common/png-icon";
import { type ClientAccess, clientAccessOf, clientPermissions, ensureClientRole } from "./client-role";

const MANAGE: Role[] = [Role.OWNER, Role.ADMIN];
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface TeamView {
  id: string;
  name: string;
  role: Role;
  memberCount: number;
  iconUpdatedAt: Date | null;
  color: string | null;
  /** Set when the caller is a Client of this team (customer portal): what the role grants. null for everyone else. */
  clientAccess: ClientAccess | null;
  /** What the caller may do with this team's resources: a custom role grants more or less than the role above says. */
  permissions: TeamPermission[];
}
export interface TeamMemberView {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  teamRoleId: string | null;
  roleName: string | null; // the custom role's name, when one is assigned
  clientAccess: ClientAccess | null; // set for a Client (customer portal) member
  projectScoped: boolean; // the custom role is limited to `accessedProjects`
  restrictedAccess: boolean;
  accessedProjects: string[];
}
export interface TeamRoleView {
  id: string;
  name: string;
  permissions: string[];
  portal: boolean; // a Client (customer portal) preset
  projectScoped: boolean; // limited to the projects each member is given
}

/** A role as the API shows it: one list of permissions, whichever column holds them. */
const roleView = (r: { id: string; name: string; permissions: string[]; portal: boolean; projectScoped?: boolean; projectPermissions?: string[] }): TeamRoleView => ({
  id: r.id,
  name: r.name,
  permissions: r.projectScoped ? (r.projectPermissions ?? []) : r.permissions,
  portal: r.portal,
  projectScoped: !!r.projectScoped,
});
export interface InvitationView {
  id: string;
  email: string;
  role: Role;
  clientAccess: ClientAccess | null;
  token: string;
  expiresAt: Date;
}
export interface MyInvitationView {
  token: string;
  teamName: string;
  role: Role;
  expiresAt: Date;
}
export interface InvitationPreviewView {
  teamName: string;
  inviterName: string | null;
  role: Role;
  clientAccess: ClientAccess | null;
  email: string;
  expiresAt: Date;
  expired: boolean;
}

/** Where a new Client (customer-portal) member starts: restricted to the projects granted to it, none yet. */
const CLIENT_START = { restrictedAccess: true, accessedProjects: [] as string[], accessedResources: [] as string[] };

@Injectable()
export class TeamsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  async list(userId: string, q?: string): Promise<TeamView[]> {
    const roles = await this.access.roleByTeam(userId);
    const ids = [...roles.keys()];
    if (!ids.length) return [];
    const teams = await this.prisma.team.findMany({
      where: { id: { in: ids } },
      include: { _count: { select: { memberships: true } } },
      orderBy: { createdAt: "asc" },
    });
    const [client, permissions] = await Promise.all([this.clientAccessByTeam(userId), this.access.permissionsByTeam(userId)]);
    const views = teams.map((t) => ({
      id: t.id,
      name: t.name,
      role: roles.get(t.id)!,
      memberCount: t._count.memberships,
      iconUpdatedAt: t.iconUpdatedAt,
      color: t.color,
      clientAccess: client.get(t.id) ?? null,
      permissions: [...(permissions.get(t.id) ?? [])],
    }));
    return filterByQuery(views, q, (t) => [t.name, t.role]);
  }

  async get(userId: string, id: string): Promise<TeamView> {
    const team = await this.prisma.team.findUnique({
      where: { id },
      include: { _count: { select: { memberships: true } } },
    });
    if (!team) throw new NotFoundException("team not found");
    const role = await this.access.teamRole(userId, id);
    if (!role) throw new ForbiddenException("not a member of this team");
    const mine = await this.prisma.membership.findUnique({ where: { userId_teamId: { userId, teamId: id } }, select: { teamRole: { select: { portal: true, permissions: true } } } });
    const clientAccess = clientAccessOf(mine?.teamRole);
    return { id: team.id, name: team.name, role, memberCount: team._count.memberships, iconUpdatedAt: team.iconUpdatedAt, color: team.color, clientAccess, permissions: [...resolvePermissions({ role, teamRole: mine?.teamRole })] };
  }

  /** The teams where the caller is a Client (customer portal), with what the role grants. */
  private async clientAccessByTeam(userId: string): Promise<Map<string, ClientAccess>> {
    const rows = await this.prisma.membership.findMany({
      where: { userId, teamRole: { is: { portal: true } } },
      select: { teamId: true, teamRole: { select: { portal: true, permissions: true } } },
    });
    const out = new Map<string, ClientAccess>();
    for (const r of rows) {
      const a = clientAccessOf(r.teamRole);
      if (a) out.set(r.teamId, a);
    }
    return out;
  }

  async create(userId: string, name: string): Promise<TeamView> {
    // A new team starts empty: no project is made up front. The first project is chosen (or created) when the
    // first resource is added, and the quick path names it after the team (never "Default").
    const team = await this.prisma.team.create({
      data: { name, memberships: { create: { userId, role: Role.OWNER } } },
    });
    await this.audit.log({ actor: userId, action: "team.create", target: team.id });
    return { id: team.id, name: team.name, role: Role.OWNER, memberCount: 1, iconUpdatedAt: null, color: null, clientAccess: null, permissions: [...resolvePermissions({ role: Role.OWNER })] };
  }

  async rename(userId: string, id: string, name: string): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    await this.prisma.team.update({ where: { id }, data: { name } });
    await this.audit.log({ actor: userId, action: "team.rename", target: id });
  }

  /** Set (or clear with null) the team's accent colour. OWNER/ADMIN. */
  async setColor(userId: string, id: string, color: string | null): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    await this.prisma.team.update({ where: { id }, data: { color } });
    await this.audit.log({ actor: userId, action: "team.color.set", target: id });
  }

  /** Raw icon bytes for the GET endpoint (any team member). 404 when the team has no custom icon. */
  async getIcon(userId: string, id: string): Promise<{ mime: string; data: Buffer; version: string | null }> {
    if (!(await this.access.teamRole(userId, id))) throw new ForbiddenException("not a member of this team");
    const icon = await this.prisma.teamIcon.findUnique({ where: { teamId: id } });
    if (!icon) throw new NotFoundException("no icon");
    const team = await this.prisma.team.findUnique({ where: { id }, select: { iconUpdatedAt: true } });
    return { mime: icon.mime, data: Buffer.from(icon.data), version: team?.iconUpdatedAt?.toISOString() ?? null };
  }

  /** Store (or replace) the team's custom icon from a base64-encoded PNG. OWNER/ADMIN + validated. */
  async setIcon(userId: string, id: string, pngBase64: string): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    const buf = Buffer.from(pngBase64, "base64"); // tolerant decode; the PNG check below is the real gate
    if (buf.length === 0) throw new BadRequestException("icon is empty");
    validatePngIcon(buf);
    await this.prisma.$transaction([
      this.prisma.teamIcon.upsert({
        where: { teamId: id },
        create: { teamId: id, mime: "image/png", data: buf, sizeBytes: buf.length },
        update: { mime: "image/png", data: buf, sizeBytes: buf.length },
      }),
      this.prisma.team.update({ where: { id }, data: { iconUpdatedAt: new Date() } }),
    ]);
    await this.audit.log({ actor: userId, action: "team.icon.set", target: id, meta: { sizeBytes: buf.length } });
  }

  /** Remove the team's custom icon (idempotent — a no-op when none is set). OWNER/ADMIN. */
  async deleteIcon(userId: string, id: string): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    await this.prisma.$transaction([
      this.prisma.teamIcon.deleteMany({ where: { teamId: id } }), // deleteMany: removing a missing icon is a no-op
      this.prisma.team.update({ where: { id }, data: { iconUpdatedAt: null } }),
    ]);
    await this.audit.log({ actor: userId, action: "team.icon.delete", target: id });
  }

  async remove(userId: string, id: string): Promise<void> {
    await this.requireOwner(userId, id);
    const [servers, apps, dbs] = await Promise.all([
      this.prisma.server.count({ where: { teamId: id } }),
      this.prisma.application.count({ where: { teamId: id } }),
      this.prisma.database.count({ where: { teamId: id } }),
    ]);
    if (servers + apps + dbs > 0) {
      throw new ConflictException("team has resources; remove servers/apps/databases first");
    }
    await this.prisma.team.delete({ where: { id } }); // memberships + invitations cascade
    await this.audit.log({ actor: userId, action: "team.remove", target: id });
    terminalAccessChanged();
  }

  async members(userId: string, id: string): Promise<TeamMemberView[]> {
    const me = await this.access.membershipAccess(userId, id);
    if (!me) throw new ForbiddenException("not a member");
    const ms = await this.prisma.membership.findMany({
      where: { teamId: id },
      include: { user: { select: { id: true, email: true, name: true } }, teamRole: { select: { name: true, portal: true, permissions: true, projectScoped: true } } },
      orderBy: { role: "asc" },
    });
    return ms.map((m) => ({
      userId: m.user.id,
      email: m.user.email,
      name: m.user.name,
      role: m.role,
      teamRoleId: m.teamRoleId,
      roleName: m.teamRole?.name ?? null,
      clientAccess: clientAccessOf(m.teamRole),
      projectScoped: !!m.teamRole?.projectScoped,
      restrictedAccess: m.restrictedAccess,
      accessedProjects: m.accessedProjects.filter((p) => canAccessProject(me, p)), // a project the caller may not open is not named to them
    }));
  }

  /** Set a member's per-resource access scoping (restrict them to a set of projects). Manager-only;
   *  granted project ids are validated to belong to this team. OWNER/ADMIN bypass scoping regardless,
   *  so this is only meaningful for a VIEWER. */
  async setMemberAccess(
    userId: string,
    id: string,
    targetUserId: string,
    input: { restrictedAccess: boolean; accessedProjects: string[] },
  ): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    const target = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId: targetUserId, teamId: id } },
    });
    if (!target) throw new NotFoundException("member not found");
    // Project scoping is only meaningful for a plain VIEWER — a custom role is permission-based and
    // team-wide, so refuse to set an (unenforceable) scope on one rather than imply false confinement.
    // A customer-portal (Client) role is the exception: it is scoped to the projects of its customer. So is a role limited to
    // projects, whose limit is the role's own and cannot be lifted for one member.
    if (target.teamRoleId) {
      const role = await this.prisma.teamRole.findUnique({ where: { id: target.teamRoleId }, select: { portal: true, projectScoped: true } });
      if (role?.projectScoped && !input.restrictedAccess) throw new ConflictException("this member's role is limited to projects; give them another role to lift that");
      if (!role?.portal && !role?.projectScoped) throw new ConflictException("project scoping doesn't apply to a member with a custom role");
    }
    // Only keep project ids that actually belong to this team (drop cross-team / stale ids).
    const owned = await this.prisma.project.findMany({
      where: { id: { in: input.accessedProjects }, teamId: id },
      select: { id: true },
    });
    const validIds = new Set(owned.map((p) => p.id));
    const accessedProjects = [...new Set(input.accessedProjects)].filter((pid) => validIds.has(pid));
    await this.prisma.membership.update({
      where: { userId_teamId: { userId: targetUserId, teamId: id } },
      data: { restrictedAccess: input.restrictedAccess, accessedProjects },
    });
    await this.audit.log({
      actor: userId,
      action: "team.member.access",
      target: id,
      meta: { targetUserId, restrictedAccess: input.restrictedAccess, projects: accessedProjects.length },
    });
    terminalAccessChanged({ userId: targetUserId });
  }

  /**
   * Assign a member a built-in role OR a custom team role. Manager-only (built-in ADMIN/OWNER); a
   * custom-role member can't reach here, so it can't self-escalate. A custom role grants only
   * resource permissions and sits on a VIEWER enum base (never OWNER), so owner powers stay put.
   */
  async setRole(
    userId: string,
    id: string,
    targetUserId: string,
    input: { role?: Role; teamRoleId?: string | null },
  ): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    const target = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId: targetUserId, teamId: id } },
    });
    if (!target) throw new NotFoundException("member not found");

    if (input.teamRoleId) {
      const customRole = await this.prisma.teamRole.findFirst({ where: { id: input.teamRoleId, teamId: id } });
      if (!customRole) throw new NotFoundException("role not found");
      // Moving an owner onto a custom role is a demotion — keep at least one owner, owner-gated.
      if (target.role === Role.OWNER) {
        await this.requireOwner(userId, id);
        await this.assertNotLastOwner(id);
      }
      await this.prisma.membership.update({
        where: { userId_teamId: { userId: targetUserId, teamId: id } },
        // a Client (portal) role starts confined to no project: the owner grants the customer's projects; it never inherits the whole team.
        // So does a role limited to projects, and losing that role leaves a viewer of the same projects
        data: { role: Role.VIEWER, teamRoleId: input.teamRoleId, ...((customRole.portal || customRole.projectScoped) && target.teamRoleId !== input.teamRoleId ? { restrictedAccess: true, accessedProjects: [], accessedResources: [] } : {}) },
      });
      await this.audit.log({ actor: userId, action: "team.member.role", target: id, meta: { targetUserId, teamRoleId: input.teamRoleId } });
      terminalAccessChanged({ userId: targetUserId });
      return;
    }

    const role = input.role ?? Role.VIEWER;
    // Promoting to or demoting an OWNER is owner-only.
    if (role === Role.OWNER || target.role === Role.OWNER) await this.requireOwner(userId, id);
    // Never leave a team without an owner.
    if (target.role === Role.OWNER && role !== Role.OWNER) await this.assertNotLastOwner(id);
    await this.prisma.membership.update({
      where: { userId_teamId: { userId: targetUserId, teamId: id } },
      data: { role, teamRoleId: null }, // clear any custom role when a built-in role is set
    });
    await this.audit.log({ actor: userId, action: "team.member.role", target: id, meta: { targetUserId, role } });
    terminalAccessChanged({ userId: targetUserId });
  }

  // ---- custom roles (granular permission presets) ---------------------------

  /** Keep only valid, de-duplicated permission strings from the shared catalog. */
  private validPermissions(perms: string[]): string[] {
    const valid = new Set<string>(TEAM_PERMISSIONS);
    return [...new Set(perms)].filter((p) => valid.has(p));
  }

  async listRoles(userId: string, id: string): Promise<TeamRoleView[]> {
    if (!(await this.access.teamRole(userId, id))) throw new ForbiddenException("not a member");
    const roles = await this.prisma.teamRole.findMany({ where: { teamId: id }, orderBy: { name: "asc" } });
    return roles.map(roleView);
  }

  /** Where a role's permissions are kept: apart for one limited to projects, which can only hold what stays inside one of them. */
  private roleGrants(perms: string[], projectScoped: boolean) {
    const permissions = this.validPermissions(perms);
    if (!projectScoped) return { permissions };
    const extra = permissions.filter((p) => !(PROJECT_ROLE_PERMISSIONS as readonly string[]).includes(p));
    if (extra.length) throw new BadRequestException(`not available for a role limited to projects: ${extra.join(", ")}`);
    return { permissions: [], projectPermissions: permissions };
  }

  async createRole(userId: string, id: string, input: { name: string; permissions: string[]; projectScoped?: boolean }): Promise<TeamRoleView> {
    // Managing the role CATALOG is built-in-admin only (a custom role can't grant team administration).
    await this.access.requireRole(userId, id, MANAGE);
    const name = input.name.trim();
    if (!name) throw new ConflictException("role name is required");
    const grants = this.roleGrants(input.permissions, !!input.projectScoped);
    const created = await this.prisma.teamRole
      .create({ data: { teamId: id, name, ...grants, ...(input.projectScoped ? { projectScoped: true } : {}) } })
      .catch(() => {
        throw new ConflictException("a role with this name already exists");
      });
    await this.audit.log({ actor: userId, action: "team.role.create", target: id, meta: { name, ...(input.projectScoped ? { projectScoped: true } : {}) } });
    return roleView(created);
  }

  /** The team's customer-portal preset for `access`, created on first use. Assign it to a member with setRole. */
  async ensureClientPreset(userId: string, id: string, access: ClientAccess): Promise<TeamRoleView> {
    await this.access.requireRole(userId, id, MANAGE);
    const r = await ensureClientRole(this.prisma, id, access);
    return roleView(r);
  }

  async updateRole(
    userId: string,
    id: string,
    roleId: string,
    input: { name?: string; permissions?: string[] },
  ): Promise<TeamRoleView> {
    await this.access.requireRole(userId, id, MANAGE);
    const role = await this.prisma.teamRole.findFirst({ where: { id: roleId, teamId: id } });
    if (!role) throw new NotFoundException("role not found");
    // A Client preset keeps its name and can only ever carry the portal permissions (deploy), so editing it can't
    // turn a customer account into a team operator.
    if (role.portal && input.name !== undefined && input.name.trim() !== role.name) {
      throw new ConflictException("a client role cannot be renamed");
    }
    const grants = input.permissions !== undefined && !role.portal ? this.roleGrants(input.permissions, role.projectScoped) : {};
    const updated = await this.prisma.teamRole
      .update({
        where: { id: roleId },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.permissions !== undefined
            ? role.portal ? { permissions: clientPermissions(input.permissions) } : grants
            : {}),
        },
      })
      .catch(() => {
        throw new ConflictException("a role with this name already exists");
      });
    await this.audit.log({ actor: userId, action: "team.role.update", target: id, meta: { roleId } });
    terminalAccessChanged();
    return roleView(updated);
  }

  async deleteRole(userId: string, id: string, roleId: string): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    // Deleting a client role would turn its members into plain viewers (full read of the team), so it is refused
    // until the clients are removed or moved.
    const target = await this.prisma.teamRole.findFirst({ where: { id: roleId, teamId: id }, select: { portal: true } });
    if (target?.portal && (await this.prisma.membership.count({ where: { teamId: id, teamRoleId: roleId } })) > 0) {
      throw new ConflictException("remove or move the clients with this role first");
    }
    // Members assigned this role revert to their enum role (teamRoleId → null via onDelete: SetNull).
    await this.prisma.teamRole.deleteMany({ where: { id: roleId, teamId: id } });
    await this.audit.log({ actor: userId, action: "team.role.delete", target: id, meta: { roleId } });
    terminalAccessChanged();
  }

  async removeMember(userId: string, id: string, targetUserId: string): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    const target = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId: targetUserId, teamId: id } },
    });
    if (!target) throw new NotFoundException("member not found");
    if (target.role === Role.OWNER) {
      await this.requireOwner(userId, id);
      await this.assertNotLastOwner(id);
    }
    await this.prisma.membership.delete({
      where: { userId_teamId: { userId: targetUserId, teamId: id } },
    });
    await this.audit.log({ actor: userId, action: "team.member.remove", target: id, meta: { targetUserId } });
    terminalAccessChanged({ userId: targetUserId });
  }

  async invite(userId: string, id: string, email: string, role: Role, clientAccess?: ClientAccess): Promise<InvitationView> {
    await this.access.requireRole(userId, id, MANAGE);
    if (role === Role.OWNER && clientAccess) throw new ConflictException("an owner cannot be a client");
    if (role === Role.OWNER) await this.requireOwner(userId, id);
    const addr = email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email: addr } });
    if (existing && (await this.access.teamRole(existing.id, id))) {
      throw new ConflictException("user is already a member");
    }
    const token = `tugra_inv_${randomBytes(24).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    // A Client invitation lands in the team's portal preset (a VIEWER-based custom role), never a built-in tier.
    const clientRole = clientAccess ? await ensureClientRole(this.prisma, id, clientAccess) : null;
    const teamRoleId = clientRole?.id ?? null;
    const inv = await this.prisma.teamInvitation.upsert({
      where: { teamId_email: { teamId: id, email: addr } },
      create: { teamId: id, email: addr, role: clientRole ? Role.VIEWER : role, teamRoleId, token, invitedBy: userId, expiresAt },
      update: { role: clientRole ? Role.VIEWER : role, teamRoleId, token, invitedBy: userId, expiresAt },
    });
    await this.audit.log({ actor: userId, action: "team.invite", target: id, meta: { email: addr, role: inv.role, ...(clientAccess ? { clientAccess } : {}) } });
    // Email the invite too (on top of the copy-link the caller still gets back). Load the
    // personalization, then FIRE-AND-FORGET the SMTP send AFTER the DB write so a mail hiccup can
    // never block invitation creation (MailService.send is already fail-soft / never-throws).
    const [team, inviter] = await Promise.all([
      this.prisma.team.findUnique({ where: { id }, select: { name: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
    ]);
    const acceptUrl = `${webBaseUrl(this.config)}/invite/${token}`;
    void this.mail
      .send(addr, teamInviteEmail({ inviterName: inviter?.name ?? null, teamName: team?.name ?? "a team", acceptUrl }))
      .then((sent) => this.audit.log({ actor: userId, action: "team.invite.sent", target: id, meta: { email: addr, delivered: sent } }))
      .catch(() => undefined);
    return { id: inv.id, email: inv.email, role: inv.role, clientAccess: clientRole ? clientAccessOf(clientRole) : null, token: inv.token, expiresAt: inv.expiresAt };
  }

  async teamInvitations(userId: string, id: string): Promise<InvitationView[]> {
    await this.access.requireRole(userId, id, MANAGE);
    const invs = await this.prisma.teamInvitation.findMany({
      where: { teamId: id },
      include: { teamRole: { select: { portal: true, permissions: true } } },
      orderBy: { createdAt: "desc" },
    });
    return invs.map((i) => ({ id: i.id, email: i.email, role: i.role, clientAccess: clientAccessOf(i.teamRole), token: i.token, expiresAt: i.expiresAt }));
  }

  async revokeInvitation(userId: string, id: string, invId: string): Promise<void> {
    await this.access.requireRole(userId, id, MANAGE);
    await this.prisma.teamInvitation.deleteMany({ where: { id: invId, teamId: id } });
    await this.audit.log({ actor: userId, action: "team.invite.revoke", target: id });
  }

  async myInvitations(userId: string): Promise<MyInvitationView[]> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) return [];
    const invs = await this.prisma.teamInvitation.findMany({
      where: { email: user.email.toLowerCase(), expiresAt: { gt: new Date() } },
      include: { team: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    });
    return invs.map((i) => ({ token: i.token, teamName: i.team.name, role: i.role, expiresAt: i.expiresAt }));
  }

  /**
   * PUBLIC preview of an invitation by its token — no email match (the viewer isn't logged in yet).
   * Reveals the team, inviter, role, and the invited address so the /invite page can render and the
   * signup form can pre-fill the email; the token is the invite secret (emailed only to that address)
   * and acceptance is still gated by email-match + expiry, so a leaked token can't join.
   */
  async previewInvitation(token: string): Promise<InvitationPreviewView> {
    const inv = await this.prisma.teamInvitation.findUnique({ where: { token }, include: { teamRole: { select: { portal: true, permissions: true } } } });
    if (!inv) throw new NotFoundException("invitation not found");
    const [team, inviter] = await Promise.all([
      this.prisma.team.findUnique({ where: { id: inv.teamId }, select: { name: true } }),
      this.prisma.user.findUnique({ where: { id: inv.invitedBy }, select: { name: true } }),
    ]);
    return {
      teamName: team?.name ?? "a team",
      inviterName: inviter?.name ?? null,
      role: inv.role,
      clientAccess: clientAccessOf(inv.teamRole),
      email: inv.email,
      expiresAt: inv.expiresAt,
      expired: inv.expiresAt.getTime() < Date.now(),
    };
  }

  async acceptInvitation(userId: string, token: string): Promise<void> {
    const inv = await this.prisma.teamInvitation.findUnique({ where: { token } });
    if (!inv) throw new NotFoundException("invitation not found");
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.email.toLowerCase() !== inv.email) {
      throw new ForbiddenException("invitation is for a different account");
    }
    if (inv.expiresAt.getTime() < Date.now()) throw new GoneException("invitation expired");
    await this.prisma.$transaction([
      this.prisma.membership.upsert({
        where: { userId_teamId: { userId, teamId: inv.teamId } },
        // A Client (portal) invite starts confined to no project: the owner grants the customer's projects, it never sees the whole team.
        create: { userId, teamId: inv.teamId, role: inv.role, teamRoleId: inv.teamRoleId, ...(inv.teamRoleId ? CLIENT_START : {}) },
        // A plain invite leaves an existing member's custom role alone; only a Client invite sets one.
        update: { role: inv.role, ...(inv.teamRoleId ? { teamRoleId: inv.teamRoleId, ...CLIENT_START } : {}) },
      }),
      this.prisma.teamInvitation.delete({ where: { id: inv.id } }),
    ]);
    await this.audit.log({ actor: userId, action: "team.invite.accept", target: inv.teamId });
    terminalAccessChanged({ userId }); // accepting can replace an existing member's role
  }

  async declineInvitation(userId: string, token: string): Promise<void> {
    const inv = await this.prisma.teamInvitation.findUnique({ where: { token } });
    if (!inv) return;
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (user && user.email.toLowerCase() === inv.email) {
      await this.prisma.teamInvitation.delete({ where: { id: inv.id } });
    }
  }

  // ── helpers ──
  private async requireOwner(userId: string, teamId: string): Promise<void> {
    if ((await this.access.teamRole(userId, teamId)) !== Role.OWNER) {
      throw new ForbiddenException("only the team owner can do this");
    }
  }

  private async assertNotLastOwner(teamId: string): Promise<void> {
    const owners = await this.prisma.membership.count({ where: { teamId, role: Role.OWNER } });
    if (owners <= 1) throw new ConflictException("a team must keep at least one owner");
  }
}
