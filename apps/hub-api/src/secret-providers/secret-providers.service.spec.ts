import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { SecretProvidersService } from "./secret-providers.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { projectConfinement } from "../common/project-confinement";
import { clientPermissions } from "../teams/client-role";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { VaultApiClient } from "./vault-api.client";
import { InfisicalApiClient } from "./infisical-api.client";
import { SecretStoresService } from "./secret-stores.service";
import { SecretStoreError } from "./store-request";

const row = {
  id: "sp1",
  name: "vault",
  teamId: "t1",
  kind: "vault",
  address: "https://vault.example.com",
  tokenEnc: "enc(TOKENVAL)",
  lastVerifiedAt: null,
  createdAt: new Date(),
  _count: { refs: 0 },
};

function make(
  over: {
    verifyValid?: boolean;
    verifyThrows?: boolean;
    refCount?: number;
    access?: Partial<TeamAccessService>;
    prisma?: Partial<PrismaService>;
  } = {},
) {
  const audit = { log: jest.fn() } as unknown as AuditService;
  const crypto = {
    encrypt: jest.fn((s: string) => `enc(${s})`),
    decrypt: jest.fn((s: string) => s.replace(/^enc\(|\)$/g, "")),
  } as unknown as CryptoService;
  const verify = over.verifyThrows
    ? jest.fn().mockRejectedValue(new Error("unreachable"))
    : jest.fn().mockResolvedValue({ valid: over.verifyValid ?? true });
  const vault = { verify } as unknown as VaultApiClient;
  const infisicalVerify = jest.fn().mockResolvedValue({ valid: over.verifyValid ?? true });
  const infisical = { verify: infisicalVerify } as unknown as InfisicalApiClient;
  const access =
    over.access ??
    ({ requirePermission: jest.fn().mockResolvedValue(undefined), permissionsByTeam: jest.fn() } as unknown as TeamAccessService);
  const prisma =
    over.prisma ??
    ({
      secretProvider: {
        create: jest.fn().mockResolvedValue(row),
        update: jest.fn().mockResolvedValue(row),
        findUnique: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([row]),
        delete: jest.fn(),
      },
      secretRef: { count: jest.fn().mockResolvedValue(over.refCount ?? 0) },
    } as unknown as PrismaService);
  const svc = new SecretProvidersService(prisma as PrismaService, access as TeamAccessService, audit, crypto, new SecretStoresService(vault, infisical));
  return { svc, prisma, access, crypto, vault, verify, audit, infisicalVerify };
}

describe("SecretProvidersService", () => {
  it("create verifies the token against the store BEFORE persisting, encrypts it, stamps lastVerifiedAt, and never leaks it", async () => {
    const { svc, prisma, crypto, verify } = make();
    const v = await svc.create("u1", { teamId: "t1", name: "vault", kind: "vault", address: "https://vault.example.com", token: "TOKENVAL" });
    expect(verify).toHaveBeenCalledWith("https://vault.example.com", "TOKENVAL");
    expect(crypto.encrypt).toHaveBeenCalledWith("TOKENVAL");
    const createArg = (prisma.secretProvider!.create as jest.Mock).mock.calls[0][0];
    expect(createArg.data.tokenEnc).toBe("enc(TOKENVAL)");
    expect(createArg.data.lastVerifiedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(v)).not.toContain("TOKENVAL");
    expect(JSON.stringify(v)).not.toContain("tokenEnc");
    expect(v).toMatchObject({ id: "sp1", kind: "vault", canWrite: true, refCount: 0 });
  });

  it("create requires 'integrations' and does NOT persist when the store rejects the token", async () => {
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const { svc, prisma } = make({ verifyValid: false, access: { requirePermission } as unknown as TeamAccessService });
    await expect(
      svc.create("u1", { teamId: "t1", name: "vault", kind: "vault", address: "https://vault.example.com", token: "bad" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(prisma.secretProvider!.create as jest.Mock).not.toHaveBeenCalled();
  });

  it("create rejects (no persist) when the store is unreachable", async () => {
    const { svc, prisma } = make({ verifyThrows: true });
    await expect(
      svc.create("u1", { teamId: "t1", name: "vault", kind: "vault", address: "https://vault.example.com", token: "x" }),
    ).rejects.toThrow(/could not reach/);
    expect(prisma.secretProvider!.create as jest.Mock).not.toHaveBeenCalled();
  });

  it("update only re-encrypts + re-verifies when a new token is supplied", async () => {
    const { svc, prisma, verify } = make();
    await svc.update("u1", "sp1", { name: "renamed" });
    expect(verify).not.toHaveBeenCalled();
    const d1 = (prisma.secretProvider!.update as jest.Mock).mock.calls[0][0].data;
    expect(d1.tokenEnc).toBeUndefined();
    expect(d1.lastVerifiedAt).toBeUndefined();

    const { svc: svc2, verify: verify2 } = make();
    await svc2.update("u1", "sp1", { token: "NEWTOK" });
    expect(verify2).toHaveBeenCalledWith("https://vault.example.com", "NEWTOK");
  });

  it("update REJECTS an address change with no re-supplied token (never sends the stored token to a new host)", async () => {
    const { svc, verify, crypto, prisma } = make();
    await expect(svc.update("u1", "sp1", { address: "https://vault-2.example.com" })).rejects.toBeInstanceOf(BadRequestException);
    expect(verify).not.toHaveBeenCalled();
    expect(crypto.decrypt).not.toHaveBeenCalled(); // stored token never decrypted for a foreign address
    expect(prisma.secretProvider!.update as jest.Mock).not.toHaveBeenCalled();
  });

  it("update verifies a NEW token against the new address when both are supplied", async () => {
    const { svc, verify } = make();
    await svc.update("u1", "sp1", { address: "https://vault-2.example.com", token: "NEWTOK" });
    expect(verify).toHaveBeenCalledWith("https://vault-2.example.com", "NEWTOK");
  });

  it("remove is blocked (409) while refs still point at the provider", async () => {
    const { svc, prisma } = make({ refCount: 2 });
    await expect(svc.remove("u1", "sp1")).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.secretProvider!.delete as jest.Mock).not.toHaveBeenCalled();
  });

  it("remove deletes when no refs remain", async () => {
    const { svc, prisma } = make({ refCount: 0 });
    await svc.remove("u1", "sp1");
    expect(prisma.secretProvider!.delete as jest.Mock).toHaveBeenCalledWith({ where: { id: "sp1" } });
  });

  it("test re-verifies the stored token and refreshes lastVerifiedAt", async () => {
    const { svc, prisma, verify } = make();
    await svc.test("u1", "sp1");
    expect(verify).toHaveBeenCalledWith("https://vault.example.com", "TOKENVAL");
    expect((prisma.secretProvider!.update as jest.Mock).mock.calls[0][0].data.lastVerifiedAt).toBeInstanceOf(Date);
  });

  it("missing provider is a 404 on update/remove/test", async () => {
    const prisma = {
      secretProvider: { findUnique: jest.fn().mockResolvedValue(null) },
      secretRef: { count: jest.fn() },
    } as unknown as PrismaService;
    const { svc } = make({ prisma });
    await expect(svc.update("u1", "nope", { name: "x" })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.remove("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.test("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("SecretProvidersService: Infisical", () => {
  const address = "https://app.infisical.com";
  const stored = { ...row, kind: "infisical", address, tokenEnc: `enc(${JSON.stringify({ clientId: "cid", clientSecret: "OLD" })})` };
  const withStored = () => {
    const m = make();
    (m.prisma.secretProvider!.findUnique as jest.Mock).mockResolvedValue(stored);
    (m.prisma.secretProvider!.update as jest.Mock).mockResolvedValue(stored);
    return m;
  };

  it("create signs in with the client ID and secret first, and keeps both only encrypted", async () => {
    const m = make();
    (m.prisma.secretProvider!.create as jest.Mock).mockResolvedValue(stored);
    const v = await m.svc.create("u1", { teamId: "t1", name: "inf", kind: "infisical", address, clientId: "cid", token: "SEC" });
    expect(m.infisicalVerify).toHaveBeenCalledWith(address, "cid", "SEC");
    expect(m.verify).not.toHaveBeenCalled();
    expect((m.prisma.secretProvider!.create as jest.Mock).mock.calls[0][0].data.tokenEnc).toBe(`enc(${JSON.stringify({ clientId: "cid", clientSecret: "SEC" })})`);
    expect(JSON.stringify(v)).not.toMatch(/SEC|OLD|clientId/);
  });

  it("refuses a missing client ID, a client ID for Vault and refused credentials, and stores nothing", async () => {
    const m = make({ verifyValid: false });
    await expect(m.svc.create("u1", { teamId: "t1", name: "inf", kind: "infisical", address, token: "SEC" })).rejects.toThrow(/client ID/);
    await expect(m.svc.create("u1", { teamId: "t1", name: "v", kind: "vault", address, token: "SEC", clientId: "cid" })).rejects.toThrow(/Infisical only/);
    await expect(m.svc.create("u1", { teamId: "t1", name: "inf", kind: "infisical", address, clientId: "cid", token: "SEC" })).rejects.toThrow(/rejected this client ID or secret/);
    expect(m.prisma.secretProvider!.create).not.toHaveBeenCalled();
  });

  it("a new secret keeps the stored client ID; a new address needs both", async () => {
    const m = withStored();
    await m.svc.update("u1", "sp1", { token: "NEW" });
    expect(m.infisicalVerify).toHaveBeenCalledWith(address, "cid", "NEW");
    m.infisicalVerify.mockClear();
    await expect(m.svc.update("u1", "sp1", { address: "https://other.example.com", token: "NEW" })).rejects.toThrow(/client ID/);
    await expect(m.svc.update("u1", "sp1", { clientId: "cid2" })).rejects.toThrow(/together/);
    expect(m.infisicalVerify).not.toHaveBeenCalled();
    await m.svc.update("u1", "sp1", { address: "https://other.example.com", clientId: "cid2", token: "NEW" });
    expect(m.infisicalVerify).toHaveBeenCalledWith("https://other.example.com", "cid2", "NEW");
  });

  it("test signs in again with what is stored", async () => {
    const m = withStored();
    await m.svc.test("u1", "sp1");
    expect(m.infisicalVerify).toHaveBeenCalledWith(address, "cid", "OLD");
  });
});

describe("SecretProvidersService.readOnce", () => {
  const setup = (fetched: string | Error, opts: { provider?: object | null; denied?: boolean } = {}) => {
    const fetchSecret = fetched instanceof Error ? jest.fn().mockRejectedValue(fetched) : jest.fn().mockResolvedValue(fetched);
    const findFirst = jest.fn().mockResolvedValue(opts.provider === undefined ? row : opts.provider);
    const requirePermission = opts.denied ? jest.fn().mockRejectedValue(new ForbiddenException("no")) : jest.fn().mockResolvedValue(undefined);
    const audit = { log: jest.fn() } as unknown as AuditService;
    const crypto = { decrypt: (s: string) => s.replace(/^enc\(|\)$/g, "") } as unknown as CryptoService;
    const svc = new SecretProvidersService(
      { secretProvider: { findFirst } } as unknown as PrismaService,
      { requirePermission } as unknown as TeamAccessService,
      audit,
      crypto,
      new SecretStoresService({ fetchSecret } as unknown as VaultApiClient, {} as unknown as InfisicalApiClient),
    );
    return { svc, fetchSecret, findFirst, requirePermission };
  };
  const from = { providerId: "sp1", remoteKey: "secret/orders#DB_PASSWORD" };

  it("reads one secret with the stored token, for someone who may use the team's stores", async () => {
    const m = setup("s3cret value");
    await expect(m.svc.readOnce("u1", "t1", from)).resolves.toEqual({ value: "s3cret value", provider: { id: "sp1", kind: "vault" } });
    expect(m.findFirst).toHaveBeenCalledWith({ where: { id: "sp1", teamId: "t1" } });
    expect(m.requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(m.fetchSecret).toHaveBeenCalledWith("https://vault.example.com", "TOKENVAL", "secret/orders#DB_PASSWORD");
  });

  it("a store of another team is not found, and without the permission the store is not asked", async () => {
    const other = setup("x", { provider: null });
    await expect(other.svc.readOnce("u1", "t2", from)).rejects.toBeInstanceOf(NotFoundException);
    const denied = setup("x", { denied: true });
    await expect(denied.svc.readOnce("u1", "t1", from)).rejects.toBeInstanceOf(ForbiddenException);
    expect(other.fetchSecret).not.toHaveBeenCalled();
    expect(denied.fetchSecret).not.toHaveBeenCalled();
  });

  it("someone limited to projects never gets there: neither a restricted viewer, nor a client, nor a token of one project", async () => {
    const all = ["databases", "integrations"];
    const as = (m: object) => new TeamAccessService({ membership: { findUnique: jest.fn().mockResolvedValue(m) } } as unknown as PrismaService);
    const ask = (access: TeamAccessService) => {
      const fetchSecret = jest.fn().mockResolvedValue("value");
      const stores = new SecretStoresService({ fetchSecret } as unknown as VaultApiClient, {} as unknown as InfisicalApiClient);
      const crypto = { decrypt: (s: string) => s } as unknown as CryptoService;
      const svc = new SecretProvidersService({ secretProvider: { findFirst: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, access, { log: jest.fn() } as unknown as AuditService, crypto, stores);
      return { read: () => svc.readOnce("u1", "t1", from), fetchSecret };
    };
    const viewer = ask(as({ role: "VIEWER", restrictedAccess: true, accessedProjects: ["p1"], teamRole: null }));
    await expect(viewer.read()).rejects.toBeInstanceOf(ForbiddenException);
    // what a client role can carry at most
    const client = ask(as({ role: "VIEWER", restrictedAccess: true, accessedProjects: ["p1"], teamRole: { portal: true, permissions: clientPermissions(all) } }));
    await expect(client.read()).rejects.toBeInstanceOf(ForbiddenException);
    const owner = ask(as({ role: "OWNER", teamRole: null }));
    await expect(projectConfinement.run({ projectId: "p1", logs: true }, owner.read)).rejects.toBeInstanceOf(ForbiddenException);
    for (const t of [viewer, client, owner]) expect(t.fetchSecret).not.toHaveBeenCalled();
    await expect(owner.read()).resolves.toMatchObject({ value: "value" });
  });

  it("refuses a malformed location, an empty value and one with a line break, and never repeats the value", async () => {
    await expect(setup("x").svc.readOnce("u1", "t1", { ...from, remoteKey: "secret/orders" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(setup("").svc.readOnce("u1", "t1", from)).rejects.toThrow(/is empty/);
    const e = await setup("SENTINEL\nX=1").svc.readOnce("u1", "t1", from).catch((err: Error) => err);
    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as Error).message).not.toContain("SENTINEL");
  });

  it("passes on what the store said, and nothing of an unexpected error", async () => {
    await expect(setup(new SecretStoreError("Vault secret not found at \"secret/orders\"", 404)).svc.readOnce("u1", "t1", from)).rejects.toThrow(/could not read the secret from "vault": Vault secret not found/);
    const e = (await setup(new Error("TOKENVAL leaked")).svc.readOnce("u1", "t1", from).catch((err: Error) => err)) as Error;
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).not.toContain("TOKENVAL");
  });
});
