import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { contaboOffer } from "./contabo-catalog";
import { OrderOutcomeUnknownError } from "./providers/cloud-provider.interface";
import { ProvisioningService, isPubliclyReachableUrl } from "./provisioning.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { ServersService } from "../servers/servers.service";
import { CloudProviderFactory } from "./providers/provider-factory.service";

const TOKEN = "APITOKEN_SECRET_xyz";
const cred = { id: "cc1", teamId: "t1", provider: "hetzner", apiTokenEnc: "enc" };
const dto = { teamId: "t1", name: "web", cloudCredentialId: "cc1", provider: "hetzner" as const, location: "nbg1", serverType: "cx22" };

function make(over: { createServer?: jest.Mock; access?: Partial<TeamAccessService>; credRow?: unknown } = {}) {
  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const crypto = { decrypt: jest.fn().mockReturnValue(TOKEN), encrypt: jest.fn() } as unknown as CryptoService;
  const client = {
    createServer: over.createServer ?? jest.fn().mockResolvedValue({ providerServerId: "42", publicIp: "1.2.3.4", publicIpv6: null }),
    destroyServer: jest.fn().mockResolvedValue(undefined),
    verifyToken: jest.fn(),
  };
  const providers = { get: jest.fn().mockReturnValue(client), getCreator: jest.fn().mockReturnValue(client) } as unknown as CloudProviderFactory;
  const prisma = {
    cloudCredential: { findUnique: jest.fn().mockResolvedValue("credRow" in over ? over.credRow : cred) },
    server: { update: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), delete: jest.fn().mockResolvedValue(undefined) },
  } as unknown as PrismaService;
  const access = over.access ?? ({ requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService);
  const servers = {
    createServer: jest.fn().mockResolvedValue({
      server: { id: "s1", teamId: "t1" },
      enrollToken: "tugra_en_ABC",
      installCommand: "curl -fsSL https://hub.example.com/install/agent.sh | sh -s -- --hub wss://hub.example.com/agent --token tugra_en_ABC",
    }),
    getForUser: jest.fn().mockResolvedValue({ id: "s1", name: "web", status: "PENDING" }),
    removeMonitorsOf: jest.fn().mockResolvedValue(undefined),
  } as unknown as ServersService;
  const svc = new ProvisioningService(prisma as PrismaService, access as TeamAccessService, audit, crypto, servers, providers);
  return { svc, prisma, access, crypto, servers, providers, client, audit };
}

describe("isPubliclyReachableUrl", () => {
  it("rejects localhost / private / bad; accepts public host + IP", () => {
    expect(isPubliclyReachableUrl("http://localhost:3000")).toBe(false);
    expect(isPubliclyReachableUrl("https://hub.local")).toBe(false);
    expect(isPubliclyReachableUrl("http://127.0.0.1")).toBe(false);
    expect(isPubliclyReachableUrl("http://192.168.1.5")).toBe(false);
    expect(isPubliclyReachableUrl("not a url")).toBe(false);
    expect(isPubliclyReachableUrl("https://hub.example.com")).toBe(true);
    expect(isPubliclyReachableUrl("https://5.6.7.8")).toBe(true);
  });
});

describe("ProvisioningService.provision", () => {
  const saved = process.env.HUB_PUBLIC_URL;
  beforeEach(() => (process.env.HUB_PUBLIC_URL = "https://hub.example.com"));
  afterEach(() => (saved === undefined ? delete process.env.HUB_PUBLIC_URL : (process.env.HUB_PUBLIC_URL = saved)));

  it("provisions: creates the row, calls the provider with cloud-init carrying the enroll token, updates the row", async () => {
    const { svc, servers, client, prisma } = make();
    const res = await svc.provision("u1", dto);
    // row created with the provisioning link
    expect((servers.createServer as jest.Mock).mock.calls[0]).toEqual(["u1", "web", "t1", "https://hub.example.com", { provider: "hetzner", cloudCredentialId: "cc1" }]);
    // cloud-init passed to the provider contains the enroll one-liner (and thus the token)
    const userData = (client.createServer as jest.Mock).mock.calls[0][1].userData as string;
    expect(userData).toContain("--token tugra_en_ABC");
    expect(userData).toContain("get.docker.com");
    // row updated with provider id + ip
    expect((prisma.server!.update as jest.Mock)).toHaveBeenCalledWith({ where: { id: "s1" }, data: { providerServerId: "42", publicIp: "1.2.3.4", publicIpv6: null } });
    expect(res).toMatchObject({ id: "s1" });
  });

  it("rejects when HUB_PUBLIC_URL is not publicly reachable (no DB writes)", async () => {
    process.env.HUB_PUBLIC_URL = "http://localhost:3000";
    const { svc, servers } = make();
    await expect(svc.provision("u1", dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(servers.createServer as jest.Mock).not.toHaveBeenCalled();
  });

  it("rejects an unknown location / server type", async () => {
    const { svc } = make();
    await expect(svc.provision("u1", { ...dto, location: "moon" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.provision("u1", { ...dto, serverType: "cx11" })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("provisions with a DigitalOcean credential: validates against the DO catalog and reaches the DO client", async () => {
    const doCred = { id: "cc2", teamId: "t1", provider: "digitalocean", apiTokenEnc: "enc" };
    const { svc, providers, client, servers } = make({ credRow: doCred });
    await svc.provision("u1", { ...dto, cloudCredentialId: "cc2", provider: "digitalocean", location: "fra1", serverType: "s-2vcpu-4gb" });
    expect(providers.getCreator as jest.Mock).toHaveBeenCalledWith("digitalocean");
    expect((servers.createServer as jest.Mock).mock.calls[0][4]).toEqual({ provider: "digitalocean", cloudCredentialId: "cc2" });
    expect((client.createServer as jest.Mock).mock.calls[0]).toEqual([
      TOKEN,
      expect.objectContaining({ name: "web", location: "fra1", serverType: "s-2vcpu-4gb", image: "ubuntu-24.04" }),
    ]);
  });

  it("provisions with a Vultr credential", async () => {
    const vCred = { id: "cc3", teamId: "t1", provider: "vultr", apiTokenEnc: "enc" };
    const { svc, providers } = make({ credRow: vCred });
    await svc.provision("u1", { ...dto, cloudCredentialId: "cc3", provider: "vultr", location: "ewr", serverType: "vc2-1c-2gb" });
    expect(providers.getCreator as jest.Mock).toHaveBeenCalledWith("vultr");
  });

  it("validates keys per provider: a Hetzner key is rejected for a DO credential", async () => {
    const doCred = { id: "cc2", teamId: "t1", provider: "digitalocean", apiTokenEnc: "enc" };
    const { svc, client } = make({ credRow: doCred });
    await expect(svc.provision("u1", { ...dto, cloudCredentialId: "cc2", provider: "digitalocean" })).rejects.toBeInstanceOf(BadRequestException);
    expect(client.createServer as jest.Mock).not.toHaveBeenCalled();
  });

  it("rejects a dto.provider that does not match the credential's provider", async () => {
    const { svc, servers } = make();
    await expect(svc.provision("u1", { ...dto, provider: "vultr" })).rejects.toBeInstanceOf(BadRequestException);
    expect(servers.createServer as jest.Mock).not.toHaveBeenCalled();
  });

  it("404s a credential from another team", async () => {
    const { svc } = make({ credRow: { id: "cc1", teamId: "OTHER", provider: "hetzner", apiTokenEnc: "enc" } });
    await expect(svc.provision("u1", dto)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("forbids a non-manager", async () => {
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("nope")) } as unknown as TeamAccessService;
    const { svc } = make({ access });
    await expect(svc.provision("u1", dto)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("tears down the VM and drops the row if persisting the provider result fails (no orphaned billing VM)", async () => {
    const { svc, prisma, client } = make();
    (prisma.server!.update as jest.Mock).mockRejectedValue(new Error("db connection lost"));
    let err: Error | undefined;
    try {
      await svc.provision("u1", dto);
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(client.destroyServer as jest.Mock).toHaveBeenCalledWith(TOKEN, "42"); // VM torn down (no DB needed)
    expect(prisma.server!.delete as jest.Mock).toHaveBeenCalledWith({ where: { id: "s1" } });
  });

  it("compensates (deletes the row) when the provider create fails, without leaking the token", async () => {
    const createServer = jest.fn().mockRejectedValue(new Error("hetzner: server_type is invalid"));
    const { svc, prisma } = make({ createServer });
    let err: Error | undefined;
    try {
      await svc.provision("u1", dto);
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(err!.message).not.toContain(TOKEN);
    expect((prisma.server!.delete as jest.Mock)).toHaveBeenCalledWith({ where: { id: "s1" } });
    expect(prisma.server!.update as jest.Mock).not.toHaveBeenCalled();
  });
});

describe("ProvisioningService: a paid order at Contabo", () => {
  const saved = process.env.HUB_PUBLIC_URL;
  beforeEach(() => (process.env.HUB_PUBLIC_URL = "https://hub.example.com"));
  afterEach(() => (saved === undefined ? delete process.env.HUB_PUBLIC_URL : (process.env.HUB_PUBLIC_URL = saved)));
  const credRow = { id: "cc4", teamId: "t1", provider: "contabo", apiTokenEnc: "enc" };
  const offer = contaboOffer()!;
  const plan = offer.plans[0]!;
  const order = { monthlyCents: plan.monthlyCents, currency: offer.currency, periodMonths: offer.periodMonths };
  const buy = { teamId: "t1", name: "web", cloudCredentialId: "cc4", provider: "contabo" as const, location: "eu", serverType: plan.value, order };

  it("every plan on offer has a price", () => {
    expect(offer.plans.length).toBeGreaterThan(0);
    for (const p of offer.plans) expect(p.monthlyCents).toBeGreaterThan(0);
  });

  it("goes out once the listed price is repeated, and the audit log keeps what was agreed to", async () => {
    const { svc, client, audit } = make({ credRow });
    await svc.provision("u1", buy);
    expect((client.createServer as jest.Mock).mock.calls).toEqual([[TOKEN, expect.objectContaining({ name: "web", location: "eu", serverType: plan.value, image: offer.defaultImage })]]);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.provision", meta: expect.objectContaining({ provider: "contabo", order }) }));
  });

  it("nothing is ordered, and no row made, without the price or with another one", async () => {
    const { svc, client, servers } = make({ credRow });
    await expect(svc.provision("u1", { ...buy, order: undefined })).rejects.toBeInstanceOf(BadRequestException);
    for (const other of [{ ...order, monthlyCents: order.monthlyCents - 1 }, { ...order, currency: "USD" }, { ...order, periodMonths: 12 }]) {
      await expect(svc.provision("u1", { ...buy, order: other })).rejects.toBeInstanceOf(ConflictException);
    }
    expect(client.createServer).not.toHaveBeenCalled();
    expect(servers.createServer).not.toHaveBeenCalled();
  });

  it("a second click does not order a second server", async () => {
    const { svc, client, prisma, servers, audit } = make({ credRow });
    (prisma.server!.findFirst as jest.Mock).mockResolvedValue({ id: "s0" });
    await expect(svc.provision("u1", buy)).rejects.toBeInstanceOf(ConflictException);
    expect(client.createServer).not.toHaveBeenCalled();
    expect(servers.removeMonitorsOf).toHaveBeenCalledWith("s1");
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.provision.failed", meta: { provider: "contabo", stage: "repeated", sameNameAs: "s0" } }));
    expect((prisma.server!.findFirst as jest.Mock).mock.calls[0][0].where).toMatchObject({ teamId: "t1", name: "web", provider: "contabo", id: { not: "s1" } });
    expect(prisma.server!.delete as jest.Mock).toHaveBeenCalledWith({ where: { id: "s1" } });
  });

  it("an order without a clear answer keeps the row and says not to order again", async () => {
    const { svc, prisma, audit } = make({ credRow, createServer: jest.fn().mockRejectedValue(new OrderOutcomeUnknownError("no answer")) });
    await expect(svc.provision("u1", buy)).rejects.toThrow(/before you order again/);
    expect(prisma.server!.delete as jest.Mock).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.provision.unknown" }));
  });

  it("a server whose number could not be saved is neither forgotten nor deleted", async () => {
    const { svc, prisma, client } = make({ credRow });
    (prisma.server!.update as jest.Mock).mockRejectedValue(new Error("db connection lost"));
    await expect(svc.provision("u1", buy)).rejects.toThrow(/contabo number 42/);
    expect(client.destroyServer).not.toHaveBeenCalled();
    expect(prisma.server!.delete as jest.Mock).not.toHaveBeenCalled();
  });

  it("a refused order leaves nothing behind", async () => {
    const { svc, prisma } = make({ credRow, createServer: jest.fn().mockRejectedValue(new Error("contabo: product not available")) });
    await expect(svc.provision("u1", buy)).rejects.toThrow(/product not available/);
    expect(prisma.server!.delete as jest.Mock).toHaveBeenCalledWith({ where: { id: "s1" } });
  });

  it("`order` is refused where nothing asks for it", async () => {
    await expect(make().svc.provision("u1", { ...dto, order })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("ProvisioningService.destroyVm", () => {
  it("no-ops when the credential is already gone", async () => {
    const { svc, client, prisma } = make({ credRow: null });
    expect(await svc.destroyVm("hetzner", "cc1", "42")).toBe(false);
    expect(client.destroyServer as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.cloudCredential!.findUnique as jest.Mock).toHaveBeenCalled();
  });

  it("destroys the VM with the decrypted token", async () => {
    const { svc, client, crypto } = make();
    expect(await svc.destroyVm("hetzner", "cc1", "42")).toBe(true);
    expect(crypto.decrypt).toHaveBeenCalledWith("enc");
    expect(client.destroyServer as jest.Mock).toHaveBeenCalledWith(TOKEN, "42");
  });
});
