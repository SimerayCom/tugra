import type { TeamAccessService } from "../common/team-access.service";
import { RotationService } from "./rotation.service";

const DAY = (d: number) => new Date(Date.UTC(2026, 10, d));
const crypto = {
  decrypt: (s: string) => {
    if (!s.startsWith("enc:")) throw new Error("bad");
    return s.slice(4);
  },
};
const app = (id: string, project: string, o: object = {}) => ({
  id, name: id, env: {}, envEnc: `enc:${JSON.stringify({ KEY: "top-secret-value" })}`, writeOnlyEnv: [], environment: { project: { id: project, name: project } }, variableHistory: [], ...o,
});

function make(opts: { perms?: string[] | null; perApp?: Record<string, string[]>; member?: object; apps?: object[] } = {}) {
  const prisma = {
    application: { findMany: jest.fn().mockResolvedValue(opts.apps ?? [app("web", "p1"), app("api", "p2")]) },
    sharedVariable: { findMany: jest.fn().mockResolvedValue([{ key: "TEAM", valueEnc: "enc:never", writeOnly: true, valueChangedAt: DAY(2), lastReadAt: null, team: { name: "Team" } }]) },
    projectVariable: { findMany: jest.fn().mockResolvedValue([{ key: "PROJ", writeOnly: false, valueChangedAt: DAY(1), lastReadAt: DAY(3), project: { id: "p1", name: "p1" } }]) },
    environmentVariable: { findMany: jest.fn().mockResolvedValue([{ key: "ENV", writeOnly: false, valueChangedAt: null, lastReadAt: null, environment: { id: "e2", name: "prod", project: { id: "p2", name: "p2" } } }]) },
  };
  const perms = opts.perms === undefined ? ["apps:config", "variables"] : opts.perms;
  const access = {
    membershipPermissions: jest.fn(async (_u: string, _t: string, scope?: { resourceId: string }) => (scope ? new Set(opts.perApp?.[scope.resourceId] ?? []) : perms && new Set(perms))),
    membershipAccess: jest.fn().mockResolvedValue(opts.member ?? { role: "OWNER", restrictedAccess: false, accessedProjects: [], accessedResources: [] }),
  };
  return { prisma, svc: new RotationService(prisma as never, access as unknown as TeamAccessService, crypto as never) };
}
const restricted = { role: "MEMBER", teamRoleId: null, teamRole: null, restrictedAccess: true, accessedProjects: ["p1"], accessedResources: [] };

describe("RotationService", () => {
  it("lists every variable with where it is, its age and its last read: unknown ages first, then the oldest, and no value", async () => {
    const apps = [app("web", "p1", { writeOnlyEnv: ["KEY"], variableHistory: [{ key: "KEY", valueChangedAt: DAY(5), lastReadAt: DAY(6) }, { key: "OLD_NAME", valueChangedAt: DAY(1), lastReadAt: null }] })];
    const out = await make({ apps }).svc.list("u1", "t1");
    expect(out.items.map((i) => [i.scope, i.key, i.valueChangedAt])).toEqual([["environment", "ENV", null], ["project", "PROJ", DAY(1)], ["team", "TEAM", DAY(2)], ["app", "KEY", DAY(5)]]);
    expect(out.items[3]).toEqual({ scope: "app", id: "web", name: "web", projectName: "p1", key: "KEY", writeOnly: true, valueChangedAt: DAY(5), lastReadAt: DAY(6) });
    expect(JSON.stringify(out)).not.toMatch(/top-secret-value|never/);
  });

  it("asks only for the team's own apps and no previews", async () => {
    const { svc, prisma } = make();
    await svc.list("u1", "t1");
    expect(prisma.application.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { teamId: "t1", isPreview: false } }));
    expect(prisma.projectVariable.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { project: { teamId: "t1" } } }));
  });

  it("somebody outside the team gets nothing", async () => {
    await expect(make({ perms: null }).svc.list("u1", "t1")).rejects.toThrow(/not a member/);
  });

  it("without the permission for variables or apps those are not named", async () => {
    expect((await make({ perms: [] }).svc.list("u1", "t1")).items).toEqual([]);
    expect((await make({ perms: ["variables"] }).svc.list("u1", "t1")).items.map((i) => i.scope).sort()).toEqual(["environment", "project", "team"]);
  });

  it("a member limited to a project sees that project's apps and variables only", async () => {
    const items = (await make({ member: restricted }).svc.list("u1", "t1")).items;
    expect(items.map((i) => i.key).sort()).toEqual(["KEY", "PROJ", "TEAM"]);
    expect(items.find((i) => i.scope === "app")!.id).toBe("web");
  });

  it("a role that holds its permissions inside a project lists the apps it may configure there", async () => {
    const { svc } = make({ perms: [], member: restricted, perApp: { web: ["apps:config"] } });
    expect((await svc.list("u1", "t1")).items.map((i) => i.id)).toEqual(["web"]);
  });

  it("names an app whose variables cannot be read instead of leaving it out silently", async () => {
    const out = await make({ perms: ["apps:config"], apps: [app("web", "p1"), app("broken", "p1", { envEnc: "garbage" })] }).svc.list("u1", "t1");
    expect(out.unread).toEqual(["broken"]);
    expect(out.items).toHaveLength(1);
  });
});
