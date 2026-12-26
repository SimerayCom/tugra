import type { CallHandler, ExecutionContext } from "@nestjs/common";
import { firstValueFrom, of, from } from "rxjs";
import { TeamAccessService } from "../common/team-access.service";
import { projectConfinement } from "../common/project-confinement";
import type { PrismaService } from "../prisma/prisma.service";
import { ApiAuthGuard } from "./api-auth.guard";
import { CreateApiTokenSchema } from "./dto";
import { PROJECT_TOKEN_ACCESS, projectTokenView, type ProjectTokenAccess } from "./project-token";
import { ProjectTokenInterceptor } from "./project-token.interceptor";

const project = { id: "p1", teamId: "t1", logs: false };

describe("ApiAuthGuard with a token limited to one project", () => {
  const open = (access: ProjectTokenAccess | undefined, logs: boolean) => {
    const handler = () => undefined;
    if (access) Reflect.defineMetadata(PROJECT_TOKEN_ACCESS, access, handler);
    const req = { headers: { authorization: "Bearer tugra_pat_x" }, socket: { remoteAddress: "192.0.2.1" } };
    const ctx = { getHandler: () => handler, getClass: () => class {}, switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    const tokens = { validate: jest.fn().mockResolvedValue({ userId: "u1", scopes: ["read"], tokenId: "k1", project: { ...project, logs } }), recordUse: jest.fn().mockResolvedValue(undefined) };
    return new ApiAuthGuard(tokens as never, { get: jest.fn().mockResolvedValue({ apiEnabled: true, apiAllowedIps: [] }) } as never).canActivate(ctx);
  };

  it("refuses a route nobody opened to it", async () => {
    await expect(open(undefined, true)).rejects.toMatchObject({ response: { code: "project_token_not_allowed" } });
  });
  it("opens a marked route, and one with logs only with the log permission", async () => {
    await expect(open({}, false)).resolves.toBe(true);
    await expect(open({ logs: true }, false)).rejects.toMatchObject({ status: 403 });
    await expect(open({ logs: true }, true)).resolves.toBe(true);
  });
});

describe("ProjectTokenInterceptor", () => {
  const handler = () => undefined;
  Reflect.defineMetadata(PROJECT_TOKEN_ACCESS, { view: "project" }, handler);
  const ctx = (user: object) => ({ getType: () => "http", getHandler: () => handler, switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;

  it("runs the handler, and what it awaits, inside the project and cuts the answer", async () => {
    const seen: unknown[] = [];
    const next: CallHandler = {
      handle: () =>
        from(
          (async () => {
            seen.push(projectConfinement.getStore());
            await new Promise((r) => setTimeout(r, 1));
            seen.push(projectConfinement.getStore());
            return [{ id: "p1", name: "Shop", newField: "x" }];
          })(),
        ),
    };
    expect(await firstValueFrom(new ProjectTokenInterceptor().intercept(ctx({ project }), next))).toEqual([{ id: "p1", name: "Shop" }]);
    expect(seen).toEqual([{ projectId: "p1", logs: false }, { projectId: "p1", logs: false }]);
  });
  it("leaves every other request alone", async () => {
    const body = { anything: 1 };
    expect(await firstValueFrom(new ProjectTokenInterceptor().intercept(ctx({}), { handle: () => of(body) }))).toBe(body);
    expect(projectConfinement.getStore()).toBeUndefined();
  });
});

describe("projectTokenView", () => {
  it("keeps the listed fields only, in one row or many, and leaves an unlisted kind as it is", () => {
    expect(projectTokenView({ id: "a", gitUrl: "https://u:p@example.com", connection: {} }, "application")).toEqual({ id: "a" });
    expect(projectTokenView([{ id: "a", port: 1 }, null], "database")).toEqual([{ id: "a" }, null]);
    expect(projectTokenView({ output: "x" }, undefined)).toEqual({ output: "x" });
  });
  it("the rows inside a project have a list of their own", () => {
    const body = { id: "p", environments: [{ id: "e", variableCount: 3, resources: [{ id: "a", name: "web", serverName: "s", extra: 1 }] }] };
    expect(projectTokenView(body, "project")).toEqual({ id: "p", environments: [{ id: "e", resources: [{ id: "a", name: "web" }] }] });
  });
});

describe("TeamAccessService inside a project token's call", () => {
  const row = (over: object = {}) => ({ userId: "u1", teamId: "t1", role: "OWNER", teamRoleId: null, teamRole: null, restrictedAccess: false, accessedProjects: [], accessedResources: ["other-app"], team: { portalEnabled: false }, ...over });
  const svc = (over: object = {}) => new TeamAccessService({ membership: { findUnique: jest.fn().mockResolvedValue(row(over)), findMany: jest.fn().mockResolvedValue([row(over)]) } } as unknown as PrismaService);
  const inside = <T>(fn: () => Promise<T>, logs = false) => projectConfinement.run({ projectId: "p1", logs }, fn);

  it("an owner may open the project and nothing else", async () => {
    await expect(inside(() => svc().requireProjectAccess("u1", "t1", "p1"))).resolves.not.toThrow();
    await expect(inside(() => svc().requireProjectAccess("u1", "t1", "p2"))).rejects.toMatchObject({ status: 403 });
    await expect(svc().requireProjectAccess("u1", "t1", "p2")).resolves.not.toThrow();
  });
  it("nobody writes: every permission is refused, but the logs' one when the token reads logs and the person holds it", async () => {
    for (const p of ["apps:config", "apps:deploy", "databases", "servers:manage"] as const) await expect(inside(() => svc().requirePermission("u1", "t1", p))).rejects.toMatchObject({ status: 403 });
    await expect(inside(() => svc().requirePermission("u1", "t1", "apps:config"), true)).resolves.not.toThrow();
    await expect(inside(() => svc().requirePermission("u1", "t1", "apps:deploy"), true)).rejects.toMatchObject({ status: 403 });
    await expect(inside(() => svc({ role: "VIEWER" }).requirePermission("u1", "t1", "apps:config"), true)).rejects.toMatchObject({ status: 403 });
  });
  it("a person who may not open the project themselves opens nothing", async () => {
    await expect(inside(() => svc({ role: "VIEWER", restrictedAccess: true, accessedProjects: ["p2"] }).requireProjectAccess("u1", "t1", "p1"))).rejects.toMatchObject({ status: 403 });
  });
});

describe("CreateApiTokenSchema", () => {
  it.each(["write", "deploy", "tests", "delete", "read:secrets", "admin"])("refuses %s for one project", (scope) => {
    expect(CreateApiTokenSchema.safeParse({ name: "x", projectId: "p1", scopes: ["read", scope] }).success).toBe(false);
    expect(CreateApiTokenSchema.safeParse({ name: "x", scopes: ["read", scope] }).success).toBe(true);
  });
  it("takes reading, with or without logs", () => expect(CreateApiTokenSchema.safeParse({ name: "x", projectId: "p1", scopes: ["read", "read:logs"] }).success).toBe(true));
});
