import { BadRequestException, NotFoundException } from "@nestjs/common";
import { DnsCredentialsService } from "./dns-credentials.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { CloudflareApiClient } from "../tunnel/cloudflare-api.client";
import { ContaboDnsClient } from "./contabo-dns.client";
import { CreateDnsCredentialSchema } from "./dto";
import { DigitalOceanDnsClient } from "./digitalocean-dns.client";

const row = { id: "dc1", name: "cf", teamId: "t1", provider: "cloudflare", apiTokenEnc: "enc(TOKENVAL)", cfAccountId: null, lastVerifiedAt: null, createdAt: new Date() };

function make(over: { verifyValid?: boolean; access?: Partial<TeamAccessService>; prisma?: Partial<PrismaService> } = {}) {
  const audit = { log: jest.fn() } as unknown as AuditService;
  const crypto = { encrypt: jest.fn((s: string) => `enc(${s})`), decrypt: jest.fn((s: string) => s.replace(/^enc\(|\)$/g, "")) } as unknown as CryptoService;
  const verifyToken = jest.fn().mockResolvedValue({ valid: over.verifyValid ?? true });
  const cf = { verifyToken } as unknown as CloudflareApiClient;
  const access =
    over.access ??
    ({ requirePermission: jest.fn().mockResolvedValue(undefined), permissionsByTeam: jest.fn() } as unknown as TeamAccessService);
  const prisma =
    over.prisma ??
    ({
      dnsCredential: {
        create: jest.fn().mockResolvedValue(row),
        update: jest.fn().mockResolvedValue(row),
        findUnique: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([row]),
        delete: jest.fn(),
      },
    } as unknown as PrismaService);
  const verifyDigitalocean = jest.fn().mockResolvedValue({ valid: over.verifyValid ?? true });
  const verifyContabo = jest.fn().mockResolvedValue({ valid: over.verifyValid ?? true });
  const svc = new DnsCredentialsService(prisma as PrismaService, access as TeamAccessService, audit, crypto, cf, { verifyToken: verifyDigitalocean } as unknown as DigitalOceanDnsClient, { verifyToken: verifyContabo } as unknown as ContaboDnsClient);
  return { verifyContabo, svc, prisma, access, crypto, cf, verifyToken, verifyDigitalocean, audit };
}

describe("DnsCredentialsService", () => {
  it("create verifies the token with Cloudflare BEFORE persisting, encrypts it, stamps lastVerifiedAt", async () => {
    const { svc, prisma, crypto, verifyToken } = make();
    const v = await svc.create("u1", { teamId: "t1", name: "cf", provider: "cloudflare", apiToken: "TOKENVAL" });
    expect(verifyToken).toHaveBeenCalledWith("TOKENVAL", undefined);
    expect(crypto.encrypt).toHaveBeenCalledWith("TOKENVAL");
    const createArg = (prisma.dnsCredential!.create as jest.Mock).mock.calls[0][0];
    expect(createArg.data.apiTokenEnc).toBe("enc(TOKENVAL)");
    expect(createArg.data.lastVerifiedAt).toBeInstanceOf(Date);
    // the view never leaks the token or its ciphertext
    expect(JSON.stringify(v)).not.toContain("TOKENVAL");
    expect(JSON.stringify(v)).not.toContain("apiTokenEnc");
    expect(v).toMatchObject({ id: "dc1", provider: "cloudflare", canWrite: true });
  });

  it("create forwards cfAccountId to verifyToken so account-owned tokens verify at the account endpoint", async () => {
    const { svc, verifyToken } = make();
    await svc.create("u1", { teamId: "t1", name: "cf", provider: "cloudflare", apiToken: "ACCTOK", cfAccountId: "acc123" });
    expect(verifyToken).toHaveBeenCalledWith("ACCTOK", "acc123");
  });

  it("verifies a DigitalOcean token at DigitalOcean, on create, on a new token and on test, and keeps no account id for it", async () => {
    const stored = { ...row, provider: "digitalocean" };
    const db = { create: jest.fn().mockResolvedValue(stored), update: jest.fn().mockResolvedValue(stored), findUnique: jest.fn().mockResolvedValue(stored) };
    const { svc, verifyToken, verifyDigitalocean } = make({ prisma: { dnsCredential: db } as unknown as PrismaService });
    await svc.create("u1", { teamId: "t1", name: "do", provider: "digitalocean", apiToken: "NEW", cfAccountId: "acc" });
    expect(db.create.mock.calls[0][0].data).toMatchObject({ provider: "digitalocean", cfAccountId: null });
    await svc.update("u1", "dc1", { apiToken: "NEXT" });
    await svc.test("u1", "dc1");
    expect(verifyDigitalocean.mock.calls).toEqual([["NEW"], ["NEXT"], ["TOKENVAL"]]);
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("create requires the 'integrations' permission and rejects (no persist) when Cloudflare rejects the token", async () => {
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const { svc, prisma } = make({ verifyValid: false, access: { requirePermission } as unknown as TeamAccessService });
    await expect(svc.create("u1", { teamId: "t1", name: "cf", provider: "cloudflare", apiToken: "bad" })).rejects.toBeInstanceOf(BadRequestException);
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(prisma.dnsCredential!.create as jest.Mock).not.toHaveBeenCalled();
  });

  it("update only re-encrypts + re-verifies (and refreshes lastVerifiedAt) when a new token is supplied", async () => {
    const { svc, prisma, verifyToken } = make();
    await svc.update("u1", "dc1", { name: "renamed" });
    expect(verifyToken).not.toHaveBeenCalled();
    const d1 = (prisma.dnsCredential!.update as jest.Mock).mock.calls[0][0].data;
    expect(d1.apiTokenEnc).toBeUndefined();
    expect(d1.lastVerifiedAt).toBeUndefined();

    await svc.update("u1", "dc1", { apiToken: "NEWTOK" });
    expect(verifyToken).toHaveBeenCalledWith("NEWTOK", undefined); // no incoming cfAccountId; stored is null → user-token path
    const d2 = (prisma.dnsCredential!.update as jest.Mock).mock.calls[1][0].data;
    expect(d2.apiTokenEnc).toBe("enc(NEWTOK)");
    expect(d2.lastVerifiedAt).toBeInstanceOf(Date);
  });

  it("list returns team creds with canWrite from the 'integrations' permission, never the token", async () => {
    const permissionsByTeam = jest.fn().mockResolvedValue(new Map([["t1", new Set(["integrations"])]]));
    const prisma = { dnsCredential: { findMany: jest.fn().mockResolvedValue([row]) } } as unknown as PrismaService;
    const { svc } = make({ access: { permissionsByTeam } as unknown as TeamAccessService, prisma });
    const out = await svc.list("u1");
    expect(out).toEqual([expect.objectContaining({ id: "dc1", provider: "cloudflare", canWrite: true })]);
    expect(JSON.stringify(out)).not.toContain("apiTokenEnc");
  });

  it("test re-verifies the stored (decrypted) token and refreshes lastVerifiedAt", async () => {
    const { svc, prisma, verifyToken, crypto } = make();
    await expect(svc.test("u1", "dc1")).resolves.toEqual({ ok: true });
    expect(crypto.decrypt).toHaveBeenCalledWith("enc(TOKENVAL)");
    expect(verifyToken).toHaveBeenCalledWith("TOKENVAL", undefined); // stored cfAccountId is null → user-token path
    expect((prisma.dnsCredential!.update as jest.Mock).mock.calls[0][0].data).toEqual({ lastVerifiedAt: expect.any(Date) });
  });

  it("resolveToken decrypts the token for internal use after enforcing 'integrations' on the credential's team", async () => {
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const { svc, crypto } = make({ access: { requirePermission } as unknown as TeamAccessService });
    const out = await svc.resolveToken("u1", "dc1");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(crypto.decrypt).toHaveBeenCalledWith("enc(TOKENVAL)");
    expect(out).toEqual({ token: "TOKENVAL", cfAccountId: null, provider: "cloudflare", teamId: "t1" });
  });

  it("resolveToken 404s a missing credential (before any decrypt)", async () => {
    const prisma = { dnsCredential: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    const { svc, crypto } = make({ prisma });
    await expect(svc.resolveToken("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
    expect(crypto.decrypt).not.toHaveBeenCalled();
  });

  it("cloudflareCredentialsForTeam lists only that team's cloudflare creds (id + account id, never the token)", async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: "dc1", cfAccountId: "acc1" }]);
    const prisma = { dnsCredential: { findMany } } as unknown as PrismaService;
    const { svc } = make({ prisma });
    await expect(svc.cloudflareCredentialsForTeam("t1")).resolves.toEqual([{ id: "dc1", cfAccountId: "acc1" }]);
    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { teamId: "t1", provider: "cloudflare" }, select: { id: true, cfAccountId: true } });
  });

  it("credentialsForTeam lists the team's credentials of every supported provider (never the token)", async () => {
    const rows = [{ id: "dc1", cfAccountId: null, provider: "digitalocean" }];
    const findMany = jest.fn().mockResolvedValue(rows);
    const { svc } = make({ prisma: { dnsCredential: { findMany } } as unknown as PrismaService });
    await expect(svc.credentialsForTeam("t1")).resolves.toEqual(rows);
    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { teamId: "t1", provider: { in: ["cloudflare", "digitalocean", "contabo"] } }, select: { id: true, cfAccountId: true, provider: true } });
  });

  it("remove / update / test 404 when the credential is missing", async () => {
    const prisma = { dnsCredential: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    const { svc } = make({ prisma });
    await expect(svc.remove("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.update("u1", "nope", { name: "x" })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.test("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("DnsCredentialsService with Contabo", () => {
  const contabo = { clientId: "a", clientSecret: "b", apiUser: "c", apiPassword: "d" };

  it("checks and keeps its four values together, encrypted, and shows none of them", async () => {
    const { svc, prisma, verifyContabo, verifyToken } = make();
    const v = await svc.create("u1", { teamId: "t1", name: "co", provider: "contabo", contabo });
    expect(verifyContabo).toHaveBeenCalledWith(JSON.stringify(contabo));
    expect(verifyToken).not.toHaveBeenCalled();
    expect((prisma.dnsCredential!.create as jest.Mock).mock.calls[0][0].data).toMatchObject({ provider: "contabo", apiTokenEnc: `enc(${JSON.stringify(contabo)})`, cfAccountId: null });
    expect(JSON.stringify(v)).not.toContain("clientSecret");
  });

  it("an update takes only the kind of login the provider uses", async () => {
    const { svc, prisma } = make();
    await expect(svc.update("u1", "dc1", { contabo })).rejects.toThrow(BadRequestException); // the row is a Cloudflare one
    (prisma.dnsCredential!.findUnique as jest.Mock).mockResolvedValue({ ...row, provider: "contabo" });
    await expect(svc.update("u1", "dc1", { apiToken: "t" })).rejects.toThrow(BadRequestException);
    expect(prisma.dnsCredential!.update as jest.Mock).not.toHaveBeenCalled();
    await svc.update("u1", "dc1", { contabo });
    expect((prisma.dnsCredential!.update as jest.Mock).mock.calls[0][0].data.apiTokenEnc).toBe(`enc(${JSON.stringify(contabo)})`);
  });

  it("the request names one kind of login, the provider's own", () => {
    const ok = (v: object) => CreateDnsCredentialSchema.safeParse({ teamId: "t1", name: "x", ...v }).success;
    expect([ok({ provider: "contabo", contabo }), ok({ provider: "cloudflare", apiToken: "t" })]).toEqual([true, true]);
    for (const bad of [{ provider: "contabo", apiToken: "t" }, { provider: "cloudflare", contabo }, { provider: "cloudflare" }, { provider: "contabo", contabo, apiToken: "t" }]) expect(ok(bad)).toBe(false);
  });
});
