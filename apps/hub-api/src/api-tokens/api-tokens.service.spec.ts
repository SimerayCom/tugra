import { ForbiddenException } from "@nestjs/common";
import { ApiTokensService } from "./api-tokens.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { hashProjectToken, hashToken } from "./api-token.util";
import { onTerminalAccessChange } from "../agent-gateway/terminal.gateway.access";

const audit = { log: jest.fn() } as unknown as AuditService;
const access = {
  requireProjectAccess: jest.fn().mockResolvedValue(undefined),
  requirePermission: jest.fn().mockResolvedValue(undefined),
  accessByTeam: jest.fn().mockResolvedValue(new Map([["team1", { role: "OWNER", teamRoleId: null, restrictedAccess: false, accessedProjects: [], accessedResources: [] }]])),
} as unknown as TeamAccessService;

describe("ApiTokensService", () => {
  it("returns the raw token once and stores only its hash", async () => {
    let saved: Record<string, unknown> = {};
    const prisma = {
      apiToken: {
        create: jest.fn().mockImplementation(({ data }) => {
          saved = data;
          return Promise.resolve({ id: "t1", createdAt: new Date(), expiresAt: null, lastUsedAt: null, ...data });
        }),
      },
    } as unknown as PrismaService;
    const svc = new ApiTokensService(prisma, audit, access);
    const res = await svc.create("u1", { name: "ci", scopes: ["read", "deploy"] });
    expect(res.token).toMatch(/^tugra_pat_/);
    expect(saved.tokenHash).toBe(hashToken(res.token));
    expect(saved.tokenHash).not.toBe(res.token);
    expect(saved.scopes).toEqual(["read", "deploy"]);
    expect(res.view.scopes).toEqual(["read", "deploy"]);
    expect(res.view).not.toHaveProperty("tokenHash");
  });

  it("validates a good token to its owner, carrying scopes + tokenId", async () => {
    const prisma = {
      apiToken: {
        findUnique: jest.fn().mockResolvedValue({ id: "t1", userId: "u9", scopes: ["read", "write"], expiresAt: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    } as unknown as PrismaService;
    const user = await new ApiTokensService(prisma, audit, access).validate("tugra_pat_abc");
    expect(user).toEqual({ userId: "u9", scopes: ["read", "write"], tokenId: "t1" });
  });

  it("rejects expired, unknown, and non-PAT tokens", async () => {
    const prisma = {
      apiToken: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: "t1", userId: "u9", expiresAt: new Date(Date.now() - 1000) }) // expired
          .mockResolvedValueOnce(null), // unknown
        update: jest.fn(),
      },
    } as unknown as PrismaService;
    const svc = new ApiTokensService(prisma, audit, access);
    expect(await svc.validate("tugra_pat_expired")).toBeNull();
    expect(await svc.validate("tugra_pat_unknown")).toBeNull();
    expect(await svc.validate("not-a-pat")).toBeNull(); // never hits DB
  });

  function withToken(token: Record<string, unknown> | null) {
    const update = jest
      .fn()
      .mockResolvedValue({ id: "t1", name: "ci", prefix: "p", scopes: ["read"], expiresAt: null, lastUsedAt: null, createdAt: new Date() });
    const deleteUses = jest.fn().mockResolvedValue({});
    const prisma = { apiToken: { findFirst: jest.fn().mockResolvedValue(token), update }, apiTokenUse: { deleteMany: deleteUses } } as unknown as PrismaService;
    return { svc: new ApiTokensService(prisma, audit, access), update, deleteUses };
  }

  it("asks for terminals opened with a token to be checked again when it is revoked", async () => {
    const seen = jest.fn();
    const off = onTerminalAccessChange(seen);
    const prisma = { apiToken: { findFirst: jest.fn().mockResolvedValue({ id: "t1" }), delete: jest.fn().mockResolvedValue({}) } } as unknown as PrismaService;
    await new ApiTokensService(prisma, audit, access).revoke("u1", "t1");
    expect(seen).toHaveBeenCalledWith({ tokenId: "t1" });
    off();
  });

  it("update renames and NARROWS scopes", async () => {
    const { svc, update } = withToken({ id: "t1", userId: "u1", scopes: ["read", "write", "deploy"] });
    await svc.update("u1", "t1", { name: "renamed", scopes: ["read"] });
    expect(update.mock.calls[0][0].data).toEqual({ name: "renamed", scopes: ["read"] });
  });

  it("update REFUSES to widen scopes (admin not already granted)", async () => {
    const { svc, update } = withToken({ id: "t1", userId: "u1", scopes: ["read"] });
    await expect(svc.update("u1", "t1", { scopes: ["read", "admin"] })).rejects.toThrow(/cannot widen/);
    expect(update).not.toHaveBeenCalled();
  });

  it("update 404s a token the caller does not own", async () => {
    const { svc } = withToken(null);
    await expect(svc.update("u1", "nope", { name: "x" })).rejects.toThrow(/not found/);
  });

  it("rotate issues a fresh secret (new hash + prefix), keeps identity, resets lastUsedAt", async () => {
    const { svc, update, deleteUses } = withToken({ id: "t1", userId: "u1", name: "ci", scopes: ["read"], expiresAt: null });
    const res = await svc.rotate("u1", "t1");
    expect(res.token).toMatch(/^tugra_pat_/);
    const data = update.mock.calls[0][0].data;
    expect(data.tokenHash).toBe(hashToken(res.token));
    expect(data.tokenHash).not.toBe(res.token); // stored hashed, never raw
    expect(data.prefix).toBe(res.token.slice(0, 16));
    expect(data.lastUsedAt).toBeNull();
    expect(deleteUses).toHaveBeenCalledWith({ where: { tokenId: "t1" } }); // history of the retired secret goes
    expect(res.view).not.toHaveProperty("tokenHash");
  });

  it("rotate 404s a token the caller does not own", async () => {
    const { svc } = withToken(null);
    await expect(svc.rotate("u1", "nope")).rejects.toThrow(/not found/);
  });

  it("rotate REFUSES an already-expired token (a fresh secret would be dead on arrival)", async () => {
    const { svc, update } = withToken({ id: "t1", userId: "u1", scopes: ["read"], expiresAt: new Date(Date.now() - 1000) });
    await expect(svc.rotate("u1", "t1")).rejects.toThrow(/expired/);
    expect(update).not.toHaveBeenCalled();
  });

  it("rotate with a new expiry renews an expired token, and null takes the expiry away", async () => {
    const { svc, update } = withToken({ id: "t1", userId: "u1", scopes: ["read"], expiresAt: new Date(Date.now() - 1000) });
    const before = Date.now();
    const res = await svc.rotate("u1", "t1", { expiresInDays: 30 });
    const data = update.mock.calls[0][0].data;
    expect(data.tokenHash).toBe(hashToken(res.token)); // the expired secret never comes back to life
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * 86400_000);
    expect(data).not.toHaveProperty("scopes");
    await svc.rotate("u1", "t1", { expiresInDays: null });
    expect(update.mock.calls[1][0].data.expiresAt).toBeNull();
  });

  it("rotate leaves the expiry alone when none is given", async () => {
    const { svc, update } = withToken({ id: "t1", userId: "u1", scopes: ["read"], expiresAt: new Date(Date.now() + 86400_000) });
    await svc.rotate("u1", "t1");
    expect(update.mock.calls[0][0].data).not.toHaveProperty("expiresAt");
  });

  it("update de-duplicates scopes before storing", async () => {
    const { svc, update } = withToken({ id: "t1", userId: "u1", scopes: ["read", "write"] });
    await svc.update("u1", "t1", { scopes: ["read", "read", "write"] });
    expect(update.mock.calls[0][0].data.scopes).toEqual(["read", "write"]);
  });
});

describe("ApiTokensService — usage history", () => {
  const info = { ip: "203.0.113.7", userAgent: "claude-code/1.0", action: "mcp:list_servers" };
  function mk(over: Record<string, jest.Mock> = {}) {
    const use = {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({}),
      ...over,
    };
    const apiToken = { findFirst: jest.fn().mockResolvedValue({ id: "t1" }) };
    const prisma = { apiToken, apiTokenUse: use } as unknown as PrismaService;
    return { svc: new ApiTokensService(prisma, audit, access), use, apiToken };
  }

  it("creates a new row for a first use and prunes nothing when under the cap", async () => {
    const { svc, use } = mk();
    await svc.recordUse("t1", info);
    expect(use.findMany).not.toHaveBeenCalled();
    expect(use.create).toHaveBeenCalledWith({ data: expect.objectContaining({ tokenId: "t1", ...info }) });
    expect(use.deleteMany).not.toHaveBeenCalled();
  });

  it("coalesces an identical call inside the window into a counter", async () => {
    const { svc, use } = mk({ findFirst: jest.fn().mockResolvedValue({ id: "u1", at: new Date(Date.now() - 5000), ...info }) });
    await svc.recordUse("t1", info);
    expect(use.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ tokenId: "t1", ...info, at: { gte: expect.any(Date) } }) }));
    expect(use.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: expect.objectContaining({ count: { increment: 1 } }) });
    expect(use.create).not.toHaveBeenCalled();
  });

  it("starts a new row when no identical call is inside the window", async () => {
    const { svc, use } = mk();
    await svc.recordUse("t1", info);
    expect(use.create).toHaveBeenCalledTimes(1);
    expect(use.update).not.toHaveBeenCalled();
  });

  it("keeps the history bounded by deleting everything past the newest 50", async () => {
    const { svc, use } = mk({ count: jest.fn().mockResolvedValue(52), findMany: jest.fn().mockResolvedValue([{ id: "old1" }, { id: "old2" }]) });
    await svc.recordUse("t1", info);
    expect(use.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 50, where: { tokenId: "t1" } }));
    expect(use.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["old1", "old2"] } } });
  });

  it("lists uses only for the caller's own token", async () => {
    const { svc, use, apiToken } = mk({ findMany: jest.fn().mockResolvedValue([{ id: "u1", at: new Date(), ip: "1.1.1.1", userAgent: null, action: "GET /x", count: 3, tokenId: "t1" }]) });
    const rows = await svc.listUses("u1", "t1");
    expect(apiToken.findFirst).toHaveBeenCalledWith({ where: { id: "t1", userId: "u1" }, select: { id: true } });
    expect(rows).toEqual([expect.objectContaining({ id: "u1", count: 3 })]);
    expect(rows[0]).not.toHaveProperty("tokenId");
    expect(use.findMany).toHaveBeenCalledTimes(1);
  });

  it("404s (and never reads history) for someone else's or unknown token", async () => {
    const { svc, use, apiToken } = mk();
    apiToken.findFirst.mockResolvedValue(null);
    await expect(svc.listUses("u2", "t1")).rejects.toThrow(/not found/);
    expect(use.findMany).not.toHaveBeenCalled();
  });
});

describe("ApiTokensService: a token limited to one project", () => {
  const project = { id: "p1", name: "Shop", teamId: "team1" };
  function mk(row: Record<string, unknown> | null, found: typeof project | null = project) {
    const stored = row && { id: "t1", userId: "u1", name: "x", prefix: "p", scopes: [], projectId: "p1", projectScopes: ["read", "read:logs"], expiresAt: null, lastUsedAt: null, createdAt: new Date(), ...row };
    const findUnique = jest.fn(({ where }: { where: { tokenHash: string } }) => Promise.resolve(where.tokenHash === hashProjectToken("tugra_pat_x") ? stored : null));
    const update = jest.fn(({ data }) => Promise.resolve({ ...stored, ...data }));
    const create = jest.fn(({ data }) => Promise.resolve({ id: "t1", createdAt: new Date(), lastUsedAt: null, ...data }));
    const prisma = {
      apiToken: { findUnique, findFirst: jest.fn().mockResolvedValue(stored), update, create },
      apiTokenUse: { deleteMany: jest.fn().mockResolvedValue({}) },
      project: { findUnique: jest.fn().mockResolvedValue(found), findMany: jest.fn().mockResolvedValue(found ? [found] : []) },
    } as unknown as PrismaService;
    return { svc: new ApiTokensService(prisma, audit, access), create, update };
  }

  it("keeps its grants and its hash where an earlier version does not find them", async () => {
    const { svc, create } = mk(null);
    const res = await svc.create("u1", { name: "x", scopes: ["read", "read:logs"], projectId: "p1" });
    expect(access.requireProjectAccess).toHaveBeenCalledWith("u1", "team1", "p1");
    expect(create.mock.calls[0][0].data).toMatchObject({ scopes: [], projectId: "p1", projectScopes: ["read", "read:logs"], tokenHash: hashProjectToken(res.token) });
    expect(hashProjectToken(res.token)).not.toBe(hashToken(res.token));
    expect(res.view).toMatchObject({ scopes: ["read", "read:logs"], project: { id: "p1", name: "Shop" } });
  });

  it("is known only to a caller that confines it", async () => {
    const { svc } = mk({});
    expect(await svc.validate("tugra_pat_x")).toBeNull();
    expect(await svc.validate("tugra_pat_x", { projectTokens: true })).toEqual({ userId: "u1", tokenId: "t1", scopes: ["read", "read:logs"], project: { id: "p1", teamId: "team1", logs: true } });
  });

  it("the row decides: one found by its plain hash is still limited", async () => {
    const row = { id: "t1", userId: "u1", scopes: ["admin"], projectId: "p1", projectScopes: ["read"], expiresAt: null };
    const prisma = { apiToken: { findUnique: jest.fn().mockResolvedValue(row), update: jest.fn().mockResolvedValue({}) }, project: { findUnique: jest.fn().mockResolvedValue(project) } } as unknown as PrismaService;
    const svc = new ApiTokensService(prisma, audit, access);
    expect(await svc.validate("tugra_pat_x")).toBeNull();
    expect(await svc.validate("tugra_pat_x", { projectTokens: true })).toMatchObject({ scopes: ["read"], project: { id: "p1", logs: false } });
  });

  it("cannot hold log reading its owner does not have", async () => {
    const { svc, create } = mk(null);
    (access.requirePermission as jest.Mock).mockRejectedValueOnce(new ForbiddenException("insufficient permission"));
    await expect(svc.create("u1", { name: "x", scopes: ["read", "read:logs"], projectId: "p1" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
    await svc.create("u1", { name: "x", scopes: ["read"], projectId: "p1" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not name a project its owner can no longer open", async () => {
    const { svc } = mk({});
    (access.accessByTeam as jest.Mock).mockResolvedValueOnce(new Map());
    expect((await svc.update("u1", "t1", { name: "y" })).project).toEqual({ id: "p1", name: null });
  });

  it("opens nothing when its project is gone, and says so in the list", async () => {
    const { svc } = mk({}, null);
    expect(await svc.validate("tugra_pat_x", { projectTokens: true })).toBeNull();
    expect((await svc.update("u1", "t1", { name: "y" })).project).toEqual({ id: "p1", name: null });
  });

  it("a stored grant it may not hold is ignored, and it cannot be widened", async () => {
    const { svc, update } = mk({ projectScopes: ["read", "admin", "write"] });
    expect(await svc.validate("tugra_pat_x", { projectTokens: true })).toMatchObject({ scopes: ["read"] });
    await expect(svc.update("u1", "t1", { scopes: ["read", "admin"] })).rejects.toThrow(/widen/);
    await svc.update("u1", "t1", { scopes: ["read"] });
    expect(update.mock.calls.at(-1)![0].data).toEqual({ projectScopes: ["read"] });
  });

  it("is not renewed when its owner can no longer open the project", async () => {
    const { svc, update } = mk({});
    (access.requireProjectAccess as jest.Mock).mockRejectedValueOnce(new ForbiddenException("not granted"));
    await expect(svc.rotate("u1", "t1", { expiresInDays: 30 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it("a new secret keeps the limit", async () => {
    const { svc, update } = mk({});
    const res = await svc.rotate("u1", "t1");
    expect(update.mock.calls.at(-1)![0].data.tokenHash).toBe(hashProjectToken(res.token));
    expect(res.view.project).toEqual({ id: "p1", name: "Shop" });
  });
});
