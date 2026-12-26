import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { Role } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { TEAM_PERMISSIONS } from "@tugra/shared";
import { TeamsService } from "./teams.service";
import { onTerminalAccessChange } from "../agent-gateway/terminal.gateway.access";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { MailService } from "../mail/mail.service";

const audit = { log: jest.fn() } as unknown as AuditService;
const mail = { send: jest.fn().mockResolvedValue(true), isConfigured: () => true } as unknown as MailService;
const config = { get: () => "http://localhost:3001" } as unknown as ConfigService;

function make(prisma: Partial<PrismaService>, access: Partial<TeamAccessService>) {
  return new TeamsService(prisma as PrismaService, access as TeamAccessService, audit, mail, config);
}

describe("TeamsService", () => {
  it("creates a team with the creator as OWNER and no project", async () => {
    const create = jest.fn().mockResolvedValue({ id: "t1", name: "Acme" });
    const prisma = { team: { create }, project: { create: jest.fn() } } as unknown as PrismaService;
    const svc = make(prisma, {} as TeamAccessService);
    const view = await svc.create("u1", "Acme");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ memberships: { create: { userId: "u1", role: Role.OWNER } } }) }),
    );
    // No "Default" project is made up front.
    expect(prisma.project.create).not.toHaveBeenCalled();
    expect(view.role).toBe(Role.OWNER);
  });

  it("asks for open terminals to be checked again when a member is removed or a role is edited", async () => {
    const seen = jest.fn();
    const off = onTerminalAccessChange(seen);
    const prisma = {
      membership: { findUnique: jest.fn().mockResolvedValue({ role: Role.VIEWER }), delete: jest.fn().mockResolvedValue({}) },
      teamRole: {
        findFirst: jest.fn().mockResolvedValue({ id: "r1", name: "ops", portal: false }),
        update: jest.fn().mockResolvedValue({ id: "r1", name: "ops", permissions: [], portal: false }),
      },
    } as unknown as PrismaService;
    const svc = make(prisma, { requireRole: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService);
    await svc.removeMember("u1", "t1", "u2");
    expect(seen).toHaveBeenLastCalledWith({ userId: "u2" });
    await svc.updateRole("u1", "t1", "r1", { permissions: [] });
    expect(seen).toHaveBeenLastCalledWith({});
    off();
  });

  it("forbids rename for a viewer", async () => {
    const access = { requireRole: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    await expect(make({} as PrismaService, access).rename("u1", "t1", "x")).rejects.toThrow(/nope/);
  });

  it("refuses to delete a team that still has resources", async () => {
    const prisma = {
      server: { count: jest.fn().mockResolvedValue(1) },
      application: { count: jest.fn().mockResolvedValue(0) },
      database: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as PrismaService;
    const access = { teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
    await expect(make(prisma, access).remove("u1", "t1")).rejects.toThrow(ConflictException);
  });

  it("delete requires owner (admin rejected)", async () => {
    const access = { teamRole: jest.fn().mockResolvedValue(Role.ADMIN) } as unknown as TeamAccessService;
    await expect(make({} as PrismaService, access).remove("u1", "t1")).rejects.toThrow(/owner/);
  });

  it("members: whoever reaches only some projects reads only those in the others' grants", async () => {
    const row = (id: string, accessedProjects: string[]) => ({ user: { id, email: `${id}@x.io`, name: id }, role: Role.VIEWER, teamRoleId: null, teamRole: null, restrictedAccess: true, accessedProjects });
    const prisma = { membership: { findMany: jest.fn().mockResolvedValue([row("u1", ["p1"]), row("u2", ["p1", "p2"]), row("u3", ["p3"])]) } } as unknown as PrismaService;
    const as = (over: Record<string, unknown>) =>
      make(prisma, { membershipAccess: jest.fn().mockResolvedValue({ role: Role.VIEWER, teamRoleId: null, restrictedAccess: false, accessedProjects: [], accessedResources: [], teamRole: null, ...over }) } as unknown as TeamAccessService);
    const granted = async (svc: TeamsService) => (await svc.members("u1", "t1")).map((m) => m.accessedProjects);
    expect(await granted(as({ restrictedAccess: true, accessedProjects: ["p1"] }))).toEqual([["p1"], ["p1"], []]);
    expect(await granted(as({ teamRoleId: "r1", accessedProjects: ["p1"], teamRole: { portal: false, projectScoped: true } }))).toEqual([["p1"], ["p1"], []]);
    expect(await granted(as({ role: Role.ADMIN }))).toEqual([["p1"], ["p1", "p2"], ["p3"]]);
    await expect(make(prisma, { membershipAccess: jest.fn().mockResolvedValue(null) } as unknown as TeamAccessService).members("u9", "t1")).rejects.toThrow(/not a member/);
  });

  it("refuses to demote the last owner", async () => {
    const prisma = {
      membership: {
        findUnique: jest.fn().mockResolvedValue({ role: Role.OWNER }),
        count: jest.fn().mockResolvedValue(1),
      },
    } as unknown as PrismaService;
    const access = {
      requireRole: jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue(Role.OWNER),
    } as unknown as TeamAccessService;
    await expect(make(prisma, access).setRole("u1", "t1", "u2", { role: Role.ADMIN })).rejects.toThrow(ConflictException);
  });

  it("invites a user, returns the token, and emails the accept link", async () => {
    const upsert = jest.fn().mockResolvedValue({ id: "i1", email: "b@x.com", role: Role.VIEWER, token: "tok", expiresAt: new Date() });
    const prisma = {
      // 1st user.findUnique = the "already a member?" check (by email → null); 2nd = inviter (by id).
      user: { findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ name: "Alice" }) },
      team: { findUnique: jest.fn().mockResolvedValue({ name: "Platform" }) },
      teamInvitation: { upsert },
    } as unknown as PrismaService;
    const access = { requireRole: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    (mail.send as jest.Mock).mockClear();
    (mail.send as jest.Mock).mockResolvedValue(true);
    const inv = await make(prisma, access).invite("u1", "t1", "B@X.com", Role.VIEWER);
    expect(inv.token).toBe("tok"); // copy-link UX preserved — token still returned
    expect(upsert.mock.calls[0][0].create.email).toBe("b@x.com"); // lowercased
    // emailed to the invitee, carrying the accept link with the EXACT stored token + team name
    expect(mail.send).toHaveBeenCalledTimes(1);
    const storedToken = upsert.mock.calls[0][0].create.token as string;
    const [to, email] = (mail.send as jest.Mock).mock.calls[0];
    expect(to).toBe("b@x.com");
    expect(email.html).toContain(`/invite/${storedToken}`);
    expect(email.html).toContain("Platform");
  });

  it("still creates the invitation (returns the token) when the mailer fails — fail-soft", async () => {
    const upsert = jest.fn().mockResolvedValue({ id: "i1", email: "b@x.com", role: Role.VIEWER, token: "tok", expiresAt: new Date() });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ name: null }) },
      team: { findUnique: jest.fn().mockResolvedValue({ name: "Platform" }) },
      teamInvitation: { upsert },
    } as unknown as PrismaService;
    const access = { requireRole: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    (mail.send as jest.Mock).mockClear();
    (mail.send as jest.Mock).mockResolvedValue(false); // mailer unconfigured / send failed
    const inv = await make(prisma, access).invite("u1", "t1", "b@x.com", Role.VIEWER);
    expect(inv.token).toBe("tok");
    (mail.send as jest.Mock).mockResolvedValue(true); // restore for other tests
  });

  it("rejects inviting an existing member", async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u2" }) },
    } as unknown as PrismaService;
    const access = {
      requireRole: jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue(Role.VIEWER),
    } as unknown as TeamAccessService;
    await expect(make(prisma, access).invite("u1", "t1", "b@x.com", Role.VIEWER)).rejects.toThrow(ConflictException);
  });

  it("rejects accepting an invitation for a different account", async () => {
    const prisma = {
      teamInvitation: { findUnique: jest.fn().mockResolvedValue({ id: "i1", email: "b@x.com", teamId: "t1", expiresAt: new Date(Date.now() + 1e6) }) },
      user: { findUnique: jest.fn().mockResolvedValue({ email: "other@x.com" }) },
    } as unknown as PrismaService;
    await expect(make(prisma, {} as TeamAccessService).acceptInvitation("u2", "tok")).rejects.toThrow(/different account/);
  });
});

describe("TeamsService.previewInvitation", () => {
  function prismaFor(inv: { email: string; role: Role; teamId: string; invitedBy: string; expiresAt: Date } | null) {
    return {
      teamInvitation: { findUnique: jest.fn().mockResolvedValue(inv) },
      team: { findUnique: jest.fn().mockResolvedValue({ name: "Acme" }) },
      user: { findUnique: jest.fn().mockResolvedValue({ name: "Ada" }) },
    } as unknown as PrismaService;
  }

  it("returns team/inviter/role/email without an email match (public), expired=false when live", async () => {
    const prisma = prismaFor({ email: "b@x.com", role: Role.ADMIN, teamId: "t1", invitedBy: "u1", expiresAt: new Date(Date.now() + 1e6) });
    const res = await make(prisma, {} as TeamAccessService).previewInvitation("tok");
    expect(res).toEqual({ teamName: "Acme", inviterName: "Ada", role: Role.ADMIN, clientAccess: null, email: "b@x.com", expiresAt: expect.any(Date), expired: false });
  });

  it("flags an expired invitation", async () => {
    const prisma = prismaFor({ email: "b@x.com", role: Role.VIEWER, teamId: "t1", invitedBy: "u1", expiresAt: new Date(Date.now() - 1000) });
    expect((await make(prisma, {} as TeamAccessService).previewInvitation("tok")).expired).toBe(true);
  });

  it("404s an unknown token", async () => {
    await expect(make(prismaFor(null), {} as TeamAccessService).previewInvitation("nope")).rejects.toThrow(NotFoundException);
  });

  it("tolerates a deleted inviter (null name)", async () => {
    const prisma = {
      teamInvitation: { findUnique: jest.fn().mockResolvedValue({ email: "b@x.com", role: Role.VIEWER, teamId: "t1", invitedBy: "gone", expiresAt: new Date(Date.now() + 1e6) }) },
      team: { findUnique: jest.fn().mockResolvedValue({ name: "Acme" }) },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    expect((await make(prisma, {} as TeamAccessService).previewInvitation("tok")).inviterName).toBeNull();
  });
});

describe("TeamsService.get", () => {
  const teamRow = { id: "t1", name: "Shop", iconUpdatedAt: null, color: null, _count: { memberships: 3 } };

  it("returns the team view for a member", async () => {
    const prisma = { team: { findUnique: jest.fn().mockResolvedValue(teamRow) }, membership: { findUnique: jest.fn().mockResolvedValue({ teamRole: null }) } } as unknown as PrismaService;
    const access = { teamRole: jest.fn().mockResolvedValue(Role.ADMIN) } as unknown as TeamAccessService;
    const view = await make(prisma, access).get("u1", "t1");
    expect(view).toEqual({ id: "t1", name: "Shop", role: Role.ADMIN, memberCount: 3, iconUpdatedAt: null, color: null, clientAccess: null, permissions: [...TEAM_PERMISSIONS] });
  });

  it("tells a Client what the portal role grants", async () => {
    const prisma = {
      team: { findUnique: jest.fn().mockResolvedValue(teamRow) },
      membership: { findUnique: jest.fn().mockResolvedValue({ teamRole: { portal: true, permissions: ["apps:deploy"] } }) },
    } as unknown as PrismaService;
    const access = { teamRole: jest.fn().mockResolvedValue(Role.VIEWER) } as unknown as TeamAccessService;
    const view = await make(prisma, access).get("u1", "t1");
    expect(view.clientAccess).toBe("deploy");
    expect(view.permissions).toEqual(["apps:deploy"]);
  });

  it("throws NotFound when the team does not exist", async () => {
    const prisma = { team: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    await expect(make(prisma, {} as TeamAccessService).get("u1", "gone")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("forbids a non-member", async () => {
    const prisma = { team: { findUnique: jest.fn().mockResolvedValue(teamRow) } } as unknown as PrismaService;
    const access = { teamRole: jest.fn().mockResolvedValue(null) } as unknown as TeamAccessService;
    await expect(make(prisma, access).get("u9", "t1")).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe("TeamsService.setMemberAccess", () => {
  it("forbids a non-manager (VIEWER) from changing member access", async () => {
    const access = { requireRole: jest.fn().mockRejectedValue(new ForbiddenException("insufficient role for this team")) } as unknown as TeamAccessService;
    await expect(
      make({} as PrismaService, access).setMemberAccess("viewer", "t1", "target", { restrictedAccess: true, accessedProjects: ["p1"] }),
    ).rejects.toThrow(/insufficient role/);
  });

  it("restricts a member and keeps only projects that belong to the team (drops cross-team ids)", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      membership: { findUnique: jest.fn().mockResolvedValue({ userId: "target", teamId: "t1", role: Role.VIEWER }), update },
      // Only p1 belongs to t1; p-foreign is a cross-team id and must be silently dropped.
      project: { findMany: jest.fn().mockResolvedValue([{ id: "p1" }]) },
    } as unknown as PrismaService;
    const access = { requireRole: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access).setMemberAccess("owner", "t1", "target", {
      restrictedAccess: true,
      accessedProjects: ["p1", "p-foreign"],
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { restrictedAccess: true, accessedProjects: ["p1"] } }),
    );
  });

  it("404s when the target is not a member", async () => {
    const prisma = { membership: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    const access = { requireRole: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await expect(
      make(prisma, access).setMemberAccess("owner", "t1", "ghost", { restrictedAccess: false, accessedProjects: [] }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("TeamsService - custom icon", () => {
  const IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  function pngB64(w = 128, h = 128): string {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "ascii");
    ihdr.writeUInt32BE(w, 8);
    ihdr.writeUInt32BE(h, 12);
    return Buffer.concat([sig, ihdr, IEND]).toString("base64");
  }
  const okAccess = {
    requireRole: jest.fn().mockResolvedValue(undefined),
    teamRole: jest.fn().mockResolvedValue(Role.OWNER),
  };

  it("setIcon validates the PNG and persists the icon + marker (OWNER/ADMIN)", async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      teamIcon: { upsert },
      team: { update },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).setIcon("u1", "t1", pngB64());
    expect(upsert).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { iconUpdatedAt: expect.any(Date) } }));
  });

  it("setIcon rejects a non-PNG payload", async () => {
    const prisma = {} as unknown as PrismaService;
    await expect(make(prisma, okAccess).setIcon("u1", "t1", Buffer.from("not a png").toString("base64"))).rejects.toThrow(/PNG/);
  });

  it("getIcon 404s when the team has no icon", async () => {
    const prisma = { teamIcon: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    await expect(make(prisma, okAccess).getIcon("u1", "t1")).rejects.toThrow(/no icon/);
  });

  it("deleteIcon is idempotent and clears the marker", async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      teamIcon: { deleteMany },
      team: { update },
      $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaService;
    await make(prisma, okAccess).deleteIcon("u1", "t1");
    expect(deleteMany).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { iconUpdatedAt: null } }));
  });
});

describe("TeamsService - accent colour", () => {
  const okAccess = { requireRole: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;

  it("setColor stores the colour (OWNER/ADMIN)", async () => {
    const update = jest.fn().mockResolvedValue({});
    await make({ team: { update } } as unknown as PrismaService, okAccess).setColor("u1", "t1", "#336699");
    expect(okAccess.requireRole).toHaveBeenCalledWith("u1", "t1", expect.anything());
    expect(update).toHaveBeenCalledWith({ where: { id: "t1" }, data: { color: "#336699" } });
  });

  it("setColor(null) clears back to the default accent", async () => {
    const update = jest.fn().mockResolvedValue({});
    await make({ team: { update } } as unknown as PrismaService, okAccess).setColor("u1", "t1", null);
    expect(update).toHaveBeenCalledWith({ where: { id: "t1" }, data: { color: null } });
  });

  it("setColor is forbidden for a non-manager and writes nothing", async () => {
    const update = jest.fn();
    const access = { requireRole: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    await expect(make({ team: { update } } as unknown as PrismaService, access).setColor("u1", "t1", "#336699")).rejects.toThrow(/nope/);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("TeamsService - customer portal (Client role)", () => {
  const manage = { requireRole: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(null) } as unknown as TeamAccessService;

  it("invites a Client into the portal preset on a VIEWER base and stores the role on the invitation", async () => {
    const role = { id: "r1", name: "Client (deploy)", portal: true, permissions: ["apps:deploy"] };
    const upsert = jest.fn().mockResolvedValue({ id: "i1", email: "c@example.com", role: Role.VIEWER, token: "tok", expiresAt: new Date() });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      team: { findUnique: jest.fn().mockResolvedValue({ name: "Acme" }) },
      teamRole: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue(role) },
      teamInvitation: { upsert },
    } as unknown as PrismaService;
    const inv = await make(prisma, manage).invite("u1", "t1", "c@example.com", Role.ADMIN, "deploy");
    expect(prisma.teamRole.create).toHaveBeenCalledWith({ data: { teamId: "t1", name: "Client (deploy)", portal: true, permissions: ["apps:deploy"] } });
    expect(upsert.mock.calls[0][0].create).toMatchObject({ role: Role.VIEWER, teamRoleId: "r1" }); // never the requested ADMIN tier
    expect(inv.clientAccess).toBe("deploy");
  });

  it("reuses an existing preset and refuses a hand-made role that squats on the preset name", async () => {
    const hand = { id: "r9", name: "Client", portal: false, permissions: ["servers:manage"] };
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(null) }, teamRole: { findUnique: jest.fn().mockResolvedValue(hand) } } as unknown as PrismaService;
    await expect(make(prisma, manage).invite("u1", "t1", "c@example.com", Role.VIEWER, "view")).rejects.toThrow(/not a client role/);
  });

  it("an owner cannot be invited as a Client", async () => {
    await expect(make({} as PrismaService, manage).invite("u1", "t1", "c@example.com", Role.OWNER, "view")).rejects.toThrow(ConflictException);
  });

  it("accepting a Client invitation joins the member with the preset role", async () => {
    const tx = jest.fn().mockResolvedValue([]);
    const upsert = jest.fn().mockReturnValue("m");
    const prisma = {
      teamInvitation: { findUnique: jest.fn().mockResolvedValue({ id: "i1", email: "c@example.com", teamId: "t1", role: Role.VIEWER, teamRoleId: "r1", expiresAt: new Date(Date.now() + 1e6) }), delete: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue({ email: "c@example.com" }) },
      membership: { upsert },
      $transaction: tx,
    } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService).acceptInvitation("u2", "tok");
    expect(upsert.mock.calls[0][0].create).toMatchObject({ role: Role.VIEWER, teamRoleId: "r1" });
  });

  it("accepting a plain invitation does not wipe an existing member's custom role", async () => {
    const upsert = jest.fn().mockReturnValue("m");
    const prisma = {
      teamInvitation: { findUnique: jest.fn().mockResolvedValue({ id: "i1", email: "c@example.com", teamId: "t1", role: Role.VIEWER, teamRoleId: null, expiresAt: new Date(Date.now() + 1e6) }), delete: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue({ email: "c@example.com" }) },
      membership: { upsert },
      $transaction: jest.fn().mockResolvedValue([]),
    } as unknown as PrismaService;
    await make(prisma, {} as TeamAccessService).acceptInvitation("u2", "tok");
    expect(upsert.mock.calls[0][0].update).toEqual({ role: Role.VIEWER });
  });

  it("a client role keeps its name and can only carry the deploy permission", async () => {
    const portalRole = { id: "r1", teamId: "t1", name: "Client", portal: true, permissions: [] };
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...portalRole, ...data }));
    const prisma = { teamRole: { findFirst: jest.fn().mockResolvedValue(portalRole), update } } as unknown as PrismaService;
    const svc = make(prisma, manage);
    await expect(svc.updateRole("u1", "t1", "r1", { name: "Boss" })).rejects.toThrow(/cannot be renamed/);
    const out = await svc.updateRole("u1", "t1", "r1", { permissions: ["apps:deploy", "servers:manage", "terminal", "bulk"] });
    expect(update.mock.calls[0][0].data.permissions).toEqual(["apps:deploy"]);
    expect(out.permissions).toEqual(["apps:deploy"]);
  });

  it("refuses to delete a client role while clients still hold it (they would become full-read viewers)", async () => {
    const prisma = {
      teamRole: { findFirst: jest.fn().mockResolvedValue({ portal: true }), deleteMany: jest.fn() },
      membership: { count: jest.fn().mockResolvedValue(2) },
    } as unknown as PrismaService;
    await expect(make(prisma, manage).deleteRole("u1", "t1", "r1")).rejects.toThrow(ConflictException);
    expect(prisma.teamRole.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes an unused client role and an ordinary role as before", async () => {
    const prisma = {
      teamRole: { findFirst: jest.fn().mockResolvedValue({ portal: true }), deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      membership: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as PrismaService;
    await make(prisma, manage).deleteRole("u1", "t1", "r1");
    expect(prisma.teamRole.deleteMany).toHaveBeenCalled();
  });
});

describe("TeamsService: roles limited to projects", () => {
  const manage = { requireRole: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue(Role.OWNER) } as unknown as TeamAccessService;
  const row = { id: "r1", teamId: "t1", name: "Deployer", portal: false, permissions: [], projectScoped: true, projectPermissions: ["apps:deploy"] };

  it("keeps the permissions apart and shows them as one list", async () => {
    const create = jest.fn().mockResolvedValue(row);
    const out = await make({ teamRole: { create } } as unknown as PrismaService, manage).createRole("u1", "t1", { name: "Deployer", permissions: ["apps:deploy"], projectScoped: true });
    expect(create).toHaveBeenCalledWith({ data: { teamId: "t1", name: "Deployer", permissions: [], projectPermissions: ["apps:deploy"], projectScoped: true } });
    expect(out).toEqual({ id: "r1", name: "Deployer", permissions: ["apps:deploy"], portal: false, projectScoped: true });
  });

  it("refuses a permission that reaches past one project, on create and on update", async () => {
    const prisma = { teamRole: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService;
    await expect(make(prisma, manage).createRole("u1", "t1", { name: "X", permissions: ["apps:deploy", "servers:manage"], projectScoped: true })).rejects.toThrow(/servers:manage/);
    await expect(make(prisma, manage).updateRole("u1", "t1", "r1", { permissions: ["apps:config"] })).rejects.toThrow(/apps:config/);
    expect(prisma.teamRole.create).not.toHaveBeenCalled();
    expect(prisma.teamRole.update).not.toHaveBeenCalled();
  });

  it("an ordinary role is stored as before", async () => {
    const create = jest.fn().mockResolvedValue({ id: "r2", name: "Ops", portal: false, permissions: ["servers:ops"], projectScoped: false, projectPermissions: [] });
    await make({ teamRole: { create } } as unknown as PrismaService, manage).createRole("u1", "t1", { name: "Ops", permissions: ["servers:ops"] });
    expect(create).toHaveBeenCalledWith({ data: { teamId: "t1", name: "Ops", permissions: ["servers:ops"] } });
  });

  it("the member's projects can be chosen, the limit itself cannot be lifted", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      membership: { findUnique: jest.fn().mockResolvedValue({ userId: "u2", teamId: "t1", role: Role.VIEWER, teamRoleId: "r1" }), update },
      teamRole: { findUnique: jest.fn().mockResolvedValue({ portal: false, projectScoped: true }) },
      project: { findMany: jest.fn().mockResolvedValue([{ id: "p1" }]) },
    } as unknown as PrismaService;
    await expect(make(prisma, manage).setMemberAccess("u1", "t1", "u2", { restrictedAccess: false, accessedProjects: [] })).rejects.toThrow(ConflictException);
    expect(update).not.toHaveBeenCalled();
    await make(prisma, manage).setMemberAccess("u1", "t1", "u2", { restrictedAccess: true, accessedProjects: ["p1"] });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { restrictedAccess: true, accessedProjects: ["p1"] } }));
  });
});
