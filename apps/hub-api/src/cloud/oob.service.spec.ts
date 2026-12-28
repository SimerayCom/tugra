import { BadRequestException, ConflictException, ForbiddenException, HttpException, Logger, NotFoundException } from "@nestjs/common";
import { OobService, oobHttpError } from "./oob.service";
import { OobController } from "./oob.controller";
import { HetznerApiClient, HetznerApiError } from "./providers/hetzner.client";
import { CloudProviderFactory } from "./providers/provider-factory.service";
import { DigitalOceanApiClient } from "./providers/digitalocean.client";
import { VultrApiClient } from "./providers/vultr.client";
import { ContaboApiClient } from "./providers/contabo.client";
import { FAKE_CONSOLE_PASSWORD, FAKE_CONSOLE_URL, FAKE_ROOT_PASSWORD, FakeHetznerApi } from "./testing/fake-hetzner-api";
import { REQUIRE_SCOPES } from "../api-tokens/require-scopes.decorator";
import { IdempotencyInterceptor } from "../common/idempotency.interceptor";
import { lastValueFrom, of } from "rxjs";
import type { CallHandler, ExecutionContext } from "@nestjs/common";
import type { RedisService } from "../redis/redis.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { CryptoService } from "../crypto/crypto.service";
import type { TeamAccessService } from "../common/team-access.service";

const TOKEN = "hz-token";
const baseServer = {
  id: "s1",
  teamId: "t1",
  name: "web-1",
  publicIp: "203.0.113.10",
  provider: "hetzner" as string | null,
  providerServerId: "42" as string | null,
  cloudCredentialId: "cc1" as string | null,
  providerManualLink: false,
};
const cred = { id: "cc1", teamId: "t1", name: "prod project", provider: "hetzner", apiTokenEnc: "enc:" + TOKEN };

function make(over: { server?: Partial<typeof baseServer> | null; cred?: unknown; perms?: string[] | null; deny?: boolean } = {}) {
  const order: string[] = [];
  const api = new FakeHetznerApi().add({ id: 42, name: "web-1", status: "running", ipv4: "203.0.113.10" }).add({ id: 77, name: "db-1", status: "running", ipv4: "198.51.100.7" }).install();
  // Record the moment the provider is first touched, to prove the audit entry is written BEFORE it.
  const rawFetch = (globalThis as { fetch: typeof fetch }).fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((...a: Parameters<typeof fetch>) => {
    order.push("provider");
    return rawFetch(...a);
  }) as typeof fetch;
  const server = over.server === null ? null : { ...baseServer, ...over.server };
  const prisma = {
    server: {
      findUnique: jest.fn().mockResolvedValue(server),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    cloudCredential: { findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ("cred" in over ? over.cred : where.id === "cc1" ? cred : null)) },
  };
  const audit = { log: jest.fn().mockImplementation(async (e: { action: string }) => void order.push(`audit:${e.action}`)) };
  const crypto = { decrypt: jest.fn().mockImplementation((s: string) => s.replace(/^enc:/, "")), encrypt: jest.fn() };
  const perms = new Set(over.perms === undefined ? ["servers:ops", "servers:manage"] : (over.perms ?? []));
  const access = {
    requirePermission: jest.fn().mockImplementation(async (_u: string, _t: string, p: string) => {
      if (over.deny || !perms.has(p)) throw new ForbiddenException("insufficient permission");
    }),
    membershipPermissions: jest.fn().mockResolvedValue(over.perms === null ? null : perms),
  };
  const providers = new CloudProviderFactory(new HetznerApiClient(), new DigitalOceanApiClient(), new VultrApiClient(), new ContaboApiClient());
  const svc = new OobService(prisma as unknown as PrismaService, access as unknown as TeamAccessService, audit as unknown as AuditService, crypto as unknown as CryptoService, providers);
  return { svc, api, prisma, audit, crypto, access, order };
}

describe("OobService", () => {
  let ctx: ReturnType<typeof make>;
  afterEach(() => ctx?.api.uninstall());

  describe("authorisation + link gates (the provider is never touched)", () => {
    it.each([
      ["power", (c: ReturnType<typeof make>) => c.svc.power("u1", "s1", { action: "power_on" })],
      ["enableRescue", (c: ReturnType<typeof make>) => c.svc.enableRescue("u1", "s1")],
      ["disableRescue", (c: ReturnType<typeof make>) => c.svc.disableRescue("u1", "s1")],
      ["console", (c: ReturnType<typeof make>) => c.svc.console("u1", "s1")],
    ])("%s without servers:ops is refused: no provider call, no audit entry", async (_n, run) => {
      ctx = make({ perms: ["servers:manage"] });
      await expect(run(ctx)).rejects.toBeInstanceOf(ForbiddenException);
      expect(ctx.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "servers:ops");
      expect(ctx.api.requests).toHaveLength(0);
      expect(ctx.audit.log).not.toHaveBeenCalled();
    });

    it("an unknown server is a 404", async () => {
      ctx = make({ server: null });
      await expect(ctx.svc.power("u1", "nope", { action: "power_on" })).rejects.toBeInstanceOf(NotFoundException);
    });

    it("a server with no cloud link is a 409 oob_not_linked", async () => {
      ctx = make({ server: { provider: null, providerServerId: null, cloudCredentialId: null } });
      await expect(ctx.svc.power("u1", "s1", { action: "power_on" })).rejects.toMatchObject({ response: { code: "oob_not_linked" } });
      expect(ctx.api.requests).toHaveLength(0);
    });

    it("a provider without an out-of-band client yet (DigitalOcean) is a clear 400", async () => {
      ctx = make({ server: { provider: "digitalocean" } });
      await expect(ctx.svc.power("u1", "s1", { action: "power_on" })).rejects.toThrow(/not available for digitalocean/);
    });

    it("a deleted credential (the link survives with a null credential id) is a 409 oob_credential_missing", async () => {
      ctx = make({ server: { cloudCredentialId: null } });
      await expect(ctx.svc.power("u1", "s1", { action: "power_on" })).rejects.toMatchObject({ response: { code: "oob_credential_missing" } });
    });

    it("a credential of ANOTHER team is never used", async () => {
      ctx = make({ cred: { ...cred, teamId: "other-team" } });
      await expect(ctx.svc.power("u1", "s1", { action: "power_on" })).rejects.toMatchObject({ response: { code: "oob_credential_missing" } });
      expect(ctx.api.requests).toHaveLength(0);
    });
  });

  describe("typed confirmation", () => {
    it.each(["power_off", "reboot", "shutdown"] as const)("%s needs the server's exact name: missing, empty and wrong are refused before anything happens", async (action) => {
      ctx = make();
      for (const confirmName of [undefined, "", "web-2", "WEB-1", " web-1"]) {
        await expect(ctx.svc.power("u1", "s1", { action, confirmName })).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(ctx.api.requests).toHaveLength(0);
      expect(ctx.audit.log).not.toHaveBeenCalled();
    });

    it.each([
      ["power_off", "poweroff"],
      ["reboot", "reset"],
      ["shutdown", "shutdown"],
    ] as const)("%s with the right name reaches the provider's %s endpoint", async (action, endpoint) => {
      ctx = make();
      const r = await ctx.svc.power("u1", "s1", { action, confirmName: "web-1" });
      expect(ctx.api.requests.map((x) => x.path)).toEqual([`/servers/42/actions/${endpoint}`]);
      expect(r).toMatchObject({ ok: true, action, providerAction: { status: "running", command: endpoint } });
    });

    it("power_on, disable_rescue, enable_rescue and console need no typed name", async () => {
      ctx = make();
      await ctx.svc.power("u1", "s1", { action: "power_on" });
      await ctx.svc.disableRescue("u1", "s1");
      await ctx.svc.enableRescue("u1", "s1");
      await ctx.svc.console("u1", "s1");
      expect(ctx.api.requests.map((x) => x.path)).toEqual([
        "/servers/42/actions/poweron",
        "/servers/42/actions/disable_rescue",
        "/servers/42/actions/enable_rescue",
        "/servers/42/actions/request_console",
      ]);
    });
  });

  describe("audit before the call, with the stored credential's token", () => {
    it("writes the audit entry BEFORE the provider is touched, and sends the decrypted token as a bearer", async () => {
      ctx = make();
      await ctx.svc.power("u1", "s1", { action: "reboot", confirmName: "web-1" });
      expect(ctx.order).toEqual(["audit:server.oob.power.reboot", "provider"]);
      expect(ctx.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "server.oob.power.reboot", target: "s1", meta: { provider: "hetzner", providerServerId: "42", action: "reboot" } });
      expect(ctx.api.requests[0].authorization).toBe(`Bearer ${TOKEN}`);
      expect(ctx.crypto.decrypt).toHaveBeenCalledWith("enc:" + TOKEN);
    });

    it("a provider failure is mapped, and noted in a second `.failed` audit entry (no message, no secret)", async () => {
      ctx = make();
      ctx.api.failNext = { status: 423, code: "locked", message: "server is locked" };
      await expect(ctx.svc.power("u1", "s1", { action: "power_on" })).rejects.toMatchObject({ response: { code: "oob_locked", statusCode: 409 } });
      expect(ctx.order).toEqual(["audit:server.oob.power.power_on", "provider", "audit:server.oob.power.power_on.failed"]);
      expect(ctx.audit.log).toHaveBeenLastCalledWith(expect.objectContaining({ action: "server.oob.power.power_on.failed", meta: expect.objectContaining({ httpStatus: 409 }) }));
    });
  });

  describe("secrets are returned once and never logged or persisted", () => {
    it("enableRescue returns the root password; the audit entry, the DB writes, Logger and console never see it", async () => {
      ctx = make();
      const spies = [jest.spyOn(Logger.prototype, "log"), jest.spyOn(Logger.prototype, "warn"), jest.spyOn(Logger.prototype, "error"), jest.spyOn(Logger.prototype, "debug"), jest.spyOn(console, "log"), jest.spyOn(console, "error"), jest.spyOn(console, "warn")];
      spies.forEach((s) => s.mockImplementation(() => undefined));
      try {
        const r = await ctx.svc.enableRescue("u1", "s1");
        expect(r).toMatchObject({ ok: true, action: "enable_rescue", rootPassword: FAKE_ROOT_PASSWORD, expiresInMinutes: 60 });
        expect(JSON.stringify(ctx.audit.log.mock.calls)).not.toContain(FAKE_ROOT_PASSWORD);
        expect(JSON.stringify(ctx.prisma.server.update.mock.calls)).not.toContain(FAKE_ROOT_PASSWORD);
        expect(ctx.prisma.server.update).not.toHaveBeenCalled();
        for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(FAKE_ROOT_PASSWORD);
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
    });

    it("console returns the wss url + password once; nothing is audited, stored or logged", async () => {
      ctx = make();
      const spy = jest.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const r = await ctx.svc.console("u1", "s1");
        expect(r).toMatchObject({ ok: true, action: "console", wssUrl: FAKE_CONSOLE_URL, password: FAKE_CONSOLE_PASSWORD, validForSeconds: 60 });
        const traces = JSON.stringify([ctx.audit.log.mock.calls, ctx.prisma.server.update.mock.calls, spy.mock.calls]);
        expect(traces).not.toContain(FAKE_CONSOLE_PASSWORD);
        expect(traces).not.toContain("token=");
        expect(traces).not.toContain(TOKEN);
      } finally {
        spy.mockRestore();
      }
    });

    it("a failing call never puts the API token or a secret in the error it throws", async () => {
      ctx = make();
      ctx.api.failNext = { status: 0, code: "", message: "" };
      const err = (await ctx.svc.enableRescue("u1", "s1").catch((e) => e)) as HttpException;
      expect(JSON.stringify(err.getResponse())).not.toContain(TOKEN);
      expect(err.getStatus()).toBe(502);
    });
  });

  describe("error mapping (oobHttpError)", () => {
    const cases: Array<[number, string | undefined, number, string]> = [
      [0, undefined, 502, "oob_provider_unreachable"],
      [401, "unauthorized", 424, "oob_credential_rejected"],
      [403, "forbidden", 424, "oob_credential_rejected"],
      [403, "maintenance", 503, "oob_provider_maintenance"],
      [404, "not_found", 409, "oob_provider_server_missing"],
      [423, "locked", 409, "oob_locked"],
      [423, "protected", 409, "oob_protected"],
      [422, "unsupported_error", 422, "oob_unsupported"],
      [422, "invalid_input", 422, "oob_unsupported"],
      [422, "service_error", 502, "oob_provider_error"],
      [429, "rate_limit_exceeded", 429, "oob_rate_limited"],
      [504, "timeout", 504, "oob_provider_timeout"],
      [500, "server_error", 502, "oob_provider_error"],
    ];
    it.each(cases)("provider %i/%s -> HTTP %i %s (a provider 401/403 is never passed through as Tugra auth failure)", (status, code, http, mapped) => {
      const e = oobHttpError("hetzner", new HetznerApiError("hetzner: boom", status, code ? { code } : undefined));
      expect(e.getStatus()).toBe(http);
      expect(e.getResponse()).toMatchObject({ code: mapped, statusCode: http });
      expect([401, 403]).not.toContain(e.getStatus());
    });
    it("a request timeout is a 504 oob_provider_timeout; for an action it says the outcome is unknown", () => {
      const e = oobHttpError("hetzner", new HetznerApiError("hetzner api timed out", 0, undefined, true), true);
      expect(e.getStatus()).toBe(504);
      expect(e.getResponse()).toMatchObject({ code: "oob_provider_timeout", statusCode: 504 });
      expect(JSON.stringify(e.getResponse())).toMatch(/may or may not|unknown/i);
      const read = oobHttpError("hetzner", new HetznerApiError("hetzner api timed out", 0, undefined, true));
      expect(read.getStatus()).toBe(504);
      expect(JSON.stringify(read.getResponse())).not.toMatch(/may or may not|unknown/i);
      // a plain connection failure stays a 502
      expect(oobHttpError("hetzner", new HetznerApiError("hetzner api unreachable", 0), true).getStatus()).toBe(502);
    });
    it("the real client reports an aborted request as a timeout and a refused connection as unreachable", async () => {
      jest.useFakeTimers();
      const api = new FakeHetznerApi().add({ id: 42, name: "web-1", status: "running" }).install();
      try {
        api.hang = true;
        const pending = new HetznerApiClient().power("hz-token", "42", "reboot");
        const assertion = expect(pending).rejects.toMatchObject({ status: 0, timedOut: true });
        await jest.advanceTimersByTimeAsync(21_000);
        await assertion;
        api.hang = false;
        api.failNext = { status: 0, code: "x", message: "x" };
        await expect(new HetznerApiClient().power("hz-token", "42", "reboot")).rejects.toMatchObject({ status: 0, timedOut: false });
      } finally {
        api.uninstall();
        jest.useRealTimers();
      }
    });
    it("a timed-out power action is audited as failed with 504 and tells the caller to check the state", async () => {
      ctx = make();
      ctx.api.failNext = { status: -1, code: "timeout", message: "timeout" };
      await expect(ctx.svc.power("u1", "s1", { action: "reboot", confirmName: "web-1" })).rejects.toMatchObject({ response: { code: "oob_provider_timeout", statusCode: 504 } });
      expect(ctx.audit.log).toHaveBeenLastCalledWith(expect.objectContaining({ action: "server.oob.power.reboot.failed", meta: expect.objectContaining({ httpStatus: 504 }) }));
    });
    it("a non-provider error becomes a 502, keeping a readable message", () => {
      const e = oobHttpError("hetzner", new Error("weird"));
      expect(e.getStatus()).toBe(502);
    });
  });

  describe("status", () => {
    it("not linked: reports linked=false and calls nothing", async () => {
      ctx = make({ server: { provider: null, providerServerId: null, cloudCredentialId: null } });
      await expect(ctx.svc.status("u1", "s1")).resolves.toMatchObject({ linked: false, supported: false, state: null, canManage: true, canOps: true });
      expect(ctx.api.requests).toHaveLength(0);
    });
    it("linked: returns the live provider state", async () => {
      ctx = make();
      ctx.api.servers.get(42)!.rescue_enabled = true;
      await expect(ctx.svc.status("u1", "s1")).resolves.toMatchObject({
        linked: true,
        provider: "hetzner",
        supported: true,
        manual: false,
        credentialName: "prod project",
        state: { status: "running", rescueEnabled: true, locked: false, publicIpv4: "203.0.113.10" },
        stateError: null,
      });
    });
    it("a provider error is a stateError (the link is still reported), not an exception", async () => {
      ctx = make();
      ctx.api.failNext = { status: 429, code: "rate_limit_exceeded", message: "slow down" };
      const s = await ctx.svc.status("u1", "s1");
      expect(s).toMatchObject({ linked: true, state: null });
      expect(s.stateError).toMatch(/rate limiting/);
    });
    it("a deleted credential is credentialMissing, not linked", async () => {
      ctx = make({ server: { cloudCredentialId: null } });
      await expect(ctx.svc.status("u1", "s1")).resolves.toMatchObject({ linked: false, credentialMissing: true, providerServerId: "42" });
    });
    it("a non-member is refused; a member without servers:ops can read the status but is told so", async () => {
      ctx = make({ perms: null });
      await expect(ctx.svc.status("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
      ctx.api.uninstall();
      ctx = make({ perms: [] });
      await expect(ctx.svc.status("u1", "s1")).resolves.toMatchObject({ canOps: false, canManage: false, linked: true });
    });
    it("a member without servers:ops never makes the hub call the provider with the team's token", async () => {
      ctx = make({ perms: [] });
      const s = await ctx.svc.status("u1", "s1");
      expect(ctx.api.requests).toHaveLength(0);
      expect(ctx.crypto.decrypt).not.toHaveBeenCalled();
      expect(s).toMatchObject({ linked: true, state: null, stateError: null, canOps: false });
    });
    it("a member with servers:ops still gets the live state", async () => {
      ctx = make({ perms: ["servers:ops"] });
      const s = await ctx.svc.status("u1", "s1");
      expect(ctx.api.requests).toHaveLength(1);
      expect(s.state).toMatchObject({ status: "running" });
    });
  });

  describe("linking an existing server", () => {
    const unlinked = { provider: null, providerServerId: null, cloudCredentialId: null };

    it("candidates lists the credential's VMs, flags the IP match and the ones already taken", async () => {
      ctx = make({ server: unlinked });
      ctx.prisma.server.findMany.mockResolvedValue([{ providerServerId: "77" }]);
      const list = await ctx.svc.candidates("u1", "s1", "cc1");
      expect(list.find((c) => c.providerServerId === "42")).toMatchObject({ matchesIp: true, taken: false, name: "web-1" });
      expect(list.find((c) => c.providerServerId === "77")).toMatchObject({ matchesIp: false, taken: true });
    });

    it("links when the public IP matches: manual link written, never destroyable, audited", async () => {
      ctx = make({ server: unlinked });
      await ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" });
      expect(ctx.prisma.server.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { provider: "hetzner", providerServerId: "42", cloudCredentialId: "cc1", providerManualLink: true } });
      expect(ctx.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.oob.link", meta: expect.objectContaining({ ipVerified: true, providerServerId: "42" }) }));
    });

    it("an IP mismatch is refused (409 oob_link_unverified, naming the provider server) unless its name is typed", async () => {
      ctx = make({ server: unlinked });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "77" })).rejects.toMatchObject({ response: { code: "oob_link_unverified", providerServerName: "db-1" } });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "77", confirmProviderName: "wrong" })).rejects.toBeInstanceOf(ConflictException);
      expect(ctx.prisma.server.update).not.toHaveBeenCalled();
      await ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "77", confirmProviderName: "db-1" });
      expect(ctx.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.oob.link", meta: expect.objectContaining({ ipVerified: false }) }));
    });

    it("an unknown public IP also needs the typed provider name", async () => {
      ctx = make({ server: { ...unlinked, publicIp: null as unknown as string } });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" })).rejects.toMatchObject({ response: { code: "oob_link_unverified" } });
    });

    it("a cloud server already linked to another Tugra server is refused", async () => {
      ctx = make({ server: unlinked });
      ctx.prisma.server.findFirst.mockResolvedValue({ id: "other" });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" })).rejects.toThrow(/already linked to another server/);
    });

    it("a provider server that does not exist is a clear error and nothing is written", async () => {
      ctx = make({ server: unlinked });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "999" })).rejects.toMatchObject({ response: { code: "oob_provider_server_missing" } });
      expect(ctx.prisma.server.update).not.toHaveBeenCalled();
    });

    it("needs servers:manage (not just ops), and a credential of the same team", async () => {
      ctx = make({ server: unlinked, perms: ["servers:ops"] });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(ctx.svc.candidates("u1", "s1", "cc1")).rejects.toBeInstanceOf(ForbiddenException);
      ctx.api.uninstall();
      ctx = make({ server: unlinked, cred: { ...cred, teamId: "x" } });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" })).rejects.toBeInstanceOf(NotFoundException);
    });

    it("a server Tugra provisioned cannot be re-linked or unlinked; a hand link can be unlinked", async () => {
      ctx = make();
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" })).rejects.toThrow(/provisioned by Tugra/);
      await expect(ctx.svc.unlink("u1", "s1")).rejects.toThrow(/provisioned by Tugra/);
      ctx.api.uninstall();
      ctx = make({ server: { providerManualLink: true } });
      await ctx.svc.unlink("u1", "s1");
      expect(ctx.prisma.server.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { provider: null, providerServerId: null, cloudCredentialId: null, providerManualLink: false } });
      expect(ctx.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.oob.unlink" }));
    });

    it("a server Tugra is still provisioning (provider set, no provider id yet) cannot be hand-linked", async () => {
      ctx = make({ server: { providerServerId: null } });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" })).rejects.toBeInstanceOf(ConflictException);
      expect(ctx.prisma.server.update).not.toHaveBeenCalled();
      expect(ctx.api.requests).toHaveLength(0);
    });

    it("a server ordered at Contabo whose number never came back can be linked, and stays Tugra's own", async () => {
      const state = jest.spyOn(ContaboApiClient.prototype, "getServerState").mockResolvedValue({ providerServerId: "777", name: "vmi777", status: "running", locked: false, rescueEnabled: false, publicIpv4: "203.0.113.10", publicIpv6: null });
      try {
        ctx = make({ server: { provider: "contabo", providerServerId: null }, cred: { ...cred, provider: "contabo" } });
        await ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "777" });
        expect(ctx.prisma.server.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { provider: "contabo", providerServerId: "777", cloudCredentialId: "cc1", providerManualLink: false } });
      } finally {
        state.mockRestore();
      }
    });

    it("a Tugra-provisioned server whose credential was deleted can only have the SAME VM re-pointed to a new credential, and stays Tugra-owned", async () => {
      ctx = make({ server: { cloudCredentialId: null } });
      await expect(ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "77", confirmProviderName: "db-1" })).rejects.toBeInstanceOf(ConflictException);
      expect(ctx.prisma.server.update).not.toHaveBeenCalled();
      await ctx.svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42" });
      expect(ctx.prisma.server.update).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.server.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { provider: "hetzner", providerServerId: "42", cloudCredentialId: "cc1", providerManualLink: false } });
    });

    it("unlink on a server that is not linked is a 400", async () => {
      ctx = make({ server: unlinked });
      await expect(ctx.svc.unlink("u1", "s1")).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});

describe("OobController route gates", () => {
  const scopesOf = (fn: unknown) => Reflect.getMetadata(REQUIRE_SCOPES, fn as object) as string[] | undefined;
  const p = OobController.prototype;

  it("every acting route needs the deploy scope; the two that return a secret also need read:secrets", () => {
    expect(scopesOf(p.power)).toEqual(["deploy"]);
    expect(scopesOf(p.disableRescue)).toEqual(["deploy"]);
    expect(scopesOf(p.candidates)).toEqual(["deploy"]);
    expect(scopesOf(p.link)).toEqual(["deploy"]);
    expect(scopesOf(p.unlink)).toEqual(["deploy"]);
    expect(scopesOf(p.enableRescue)).toEqual(["deploy", "read:secrets"]);
    expect(scopesOf(p.console)).toEqual(["deploy", "read:secrets"]);
    expect(scopesOf(p.status)).toBeUndefined(); // a read: the default GET scope
  });

  it("the secret-returning routes are never cacheable", () => {
    const headers = (fn: unknown) => Reflect.getMetadata("__headers__", fn as object) as Array<{ name: string; value: string }> | undefined;
    expect(headers(p.enableRescue)).toEqual(expect.arrayContaining([{ name: "Cache-Control", value: "no-store" }]));
    expect(headers(p.console)).toEqual(expect.arrayContaining([{ name: "Cache-Control", value: "no-store" }]));
  });

  it("the two secret-returning POSTs opt out of Idempotency-Key replay (the 24h Redis copy would persist the secret)", async () => {
    const redisCalls: string[] = [];
    const client = new Proxy({}, { get: (_t, prop) => (...a: unknown[]) => { redisCalls.push(String(prop)); return Promise.resolve("OK"); } });
    const redis = { client, get: async () => { redisCalls.push("get"); return null; }, set: async () => { redisCalls.push("set"); }, del: async () => { redisCalls.push("del"); } } as unknown as RedisService;
    const interceptor = new IdempotencyInterceptor(redis, { encrypt: (x: string) => x, decrypt: (x: string) => x } as never);
    for (const handler of [p.enableRescue, p.console]) {
      const ctx = {
        getType: () => "http",
        getHandler: () => handler,
        getClass: () => OobController,
        switchToHttp: () => ({ getRequest: () => ({ method: "POST", headers: { "idempotency-key": "k-1" }, user: { userId: "u1" }, originalUrl: "/api/v1/servers/s1/oob/rescue", body: {} }), getResponse: () => ({ statusCode: 200 }) }),
      } as unknown as ExecutionContext;
      const next: CallHandler = { handle: jest.fn(() => of({ rootPassword: FAKE_ROOT_PASSWORD })) };
      await lastValueFrom(await interceptor.intercept(ctx, next));
      expect(next.handle).toHaveBeenCalledTimes(1);
    }
    expect(redisCalls).toEqual([]); // nothing written to, or read from, Redis
  });

  it("delegates with the caller and the server id", async () => {
    const svc = { status: jest.fn().mockResolvedValue({}), power: jest.fn().mockResolvedValue({}), enableRescue: jest.fn(), disableRescue: jest.fn(), console: jest.fn(), candidates: jest.fn(), link: jest.fn(), unlink: jest.fn() };
    const c = new OobController(svc as never);
    const user = { userId: "u1" } as never;
    await c.status(user, "s1");
    await c.power(user, "s1", { action: "reboot", confirmName: "web-1" });
    await c.enableRescue(user, "s1");
    await c.console(user, "s1");
    await c.candidates(user, "s1", "cc1");
    expect(svc.status).toHaveBeenCalledWith("u1", "s1");
    expect(svc.power).toHaveBeenCalledWith("u1", "s1", { action: "reboot", confirmName: "web-1" });
    expect(svc.candidates).toHaveBeenCalledWith("u1", "s1", "cc1");
  });
});

it("a server Tugra provisioned is not re-attached through another provider's credential", async () => {
  const { svc, prisma, api } = make({ server: { cloudCredentialId: null }, cred: { ...cred, provider: "contabo" } });
  api.uninstall();
  await expect(svc.link("u1", "s1", { cloudCredentialId: "cc1", providerServerId: "42", confirmProviderName: "web-1" })).rejects.toThrow("provisioned at hetzner");
  expect(prisma.server.update).not.toHaveBeenCalled();
});

describe("OobService with a provider that offers power only", () => {
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });
  it("says so, switches power, and refuses rescue and console before anything is audited or sent", async () => {
    const login = JSON.stringify({ clientId: "a", clientSecret: "b", apiUser: "c", apiPassword: "d" });
    const { svc, audit, api } = make({ server: { provider: "contabo", providerManualLink: true }, cred: { ...cred, provider: "contabo", apiTokenEnc: "enc:" + login } });
    api.uninstall();
    const sent: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      sent.push(url);
      return new Response(JSON.stringify(url.includes("auth.contabo") ? { access_token: "t", expires_in: 300 } : { data: [{ instanceId: 42, name: "vmi42", status: "running" }] }));
    }) as never;
    expect(await svc.status("u1", "s1")).toMatchObject({ linked: true, supported: true, features: { rescue: false, console: false, snapshots: true, firewalls: true, upgradeOffers: true }, state: { name: "vmi42", status: "running" } });
    await expect(svc.power("u1", "s1", { action: "reboot" })).rejects.toMatchObject({ response: { code: "oob_confirm_mismatch" } });
    await svc.power("u1", "s1", { action: "reboot", confirmName: "web-1" });
    expect(sent.at(-1)).toBe("https://api.contabo.com/v1/compute/instances/42/actions/restart");
    const [before, audited] = [sent.length, audit.log.mock.calls.length];
    for (const call of [svc.enableRescue("u1", "s1"), svc.disableRescue("u1", "s1"), svc.console("u1", "s1")]) await expect(call).rejects.toMatchObject({ status: 400, response: { code: "oob_not_offered" } });
    expect([sent.length, audit.log.mock.calls.length]).toEqual([before, audited]);
  });
});

describe("snapshots, firewalls and upgrade offers", () => {
  const FW = "b943b25a-c8b5-4570-9135-4bbaa7615b81";
  const login = JSON.stringify({ clientId: "client-1", clientSecret: "SECRET-ONE", apiUser: "ops@example.com", apiPassword: "SECRET-TWO" });
  const sshOnly = { protocol: "tcp", destPorts: ["22"], srcCidr: { ipv4: ["AnyIPv4"] }, action: "accept", status: "active", displayName: "ssh" };
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });

  /** A Contabo-linked server; `answer` is what every API call returns, `status` its HTTP status. */
  function contabo(answer: unknown = {}, over: Parameters<typeof make>[0] = {}, status = 200) {
    const c = make({ server: { provider: "contabo", providerManualLink: true }, cred: { ...cred, provider: "contabo", apiTokenEnc: "enc:" + login }, ...over });
    c.api.uninstall();
    const sent: string[] = [];
    global.fetch = jest.fn(async (url: string, init: { method: string }) => {
      if (url.includes("auth.contabo")) return new Response(JSON.stringify({ access_token: "ACCESS-TOKEN", expires_in: 300 }));
      sent.push(`${init.method} ${url.replace("https://api.contabo.com/v1", "")}`);
      c.order.push("provider");
      return new Response(JSON.stringify(answer), { status });
    }) as never;
    return { ...c, sent };
  }
  const actions = (c: ReturnType<typeof contabo>) => c.audit.log.mock.calls.map((x) => (x[0] as { action: string }).action);

  it("every read and write needs servers:ops: nothing is sent or audited without it", async () => {
    const c = contabo({}, { perms: ["servers:manage"] });
    for (const call of [
      c.svc.snapshots("u1", "s1"),
      c.svc.createSnapshot("u1", "s1", { name: "x" }),
      c.svc.deleteSnapshot("u1", "s1", "snap1", { confirmName: "x" }),
      c.svc.rollbackSnapshot("u1", "s1", "snap1", { confirmName: "web-1" }),
      c.svc.firewalls("u1", "s1"),
      c.svc.assignFirewall("u1", "s1", FW, { confirmName: "web-1", acceptAccessRisk: true }),
      c.svc.unassignFirewall("u1", "s1", FW, { confirmName: "web-1" }),
      c.svc.upgradeOffers("u1", "s1"),
    ]) await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    expect(c.sent).toEqual([]);
    expect(c.audit.log).not.toHaveBeenCalled();
  });

  it("Hetzner refuses all of them before anything is audited or sent", async () => {
    const c = make();
    for (const call of [c.svc.snapshots("u1", "s1"), c.svc.createSnapshot("u1", "s1", { name: "x" }), c.svc.firewalls("u1", "s1"), c.svc.upgradeOffers("u1", "s1")]) {
      await expect(call).rejects.toMatchObject({ response: { code: "oob_not_offered" } });
    }
    expect(c.api.requests).toHaveLength(0);
    expect(c.audit.log).not.toHaveBeenCalled();
    c.api.uninstall();
  });

  it("a snapshot is created after its audit entry", async () => {
    const c = contabo();
    await c.svc.createSnapshot("u1", "s1", { name: "nightly" });
    expect(c.order).toEqual(["audit:server.oob.snapshot.create", "provider"]);
    expect(c.sent).toEqual(["POST /compute/instances/42/snapshots"]);
  });

  it("rollback needs the server's name; delete needs the snapshot's", async () => {
    const c = contabo({ data: [{ snapshotId: "snap1", name: "nightly" }] });
    await expect(c.svc.rollbackSnapshot("u1", "s1", "snap1", { confirmName: "nightly" })).rejects.toMatchObject({ response: { code: "oob_confirm_mismatch" } });
    expect(c.sent).toEqual([]);
    await expect(c.svc.deleteSnapshot("u1", "s1", "snap1", { confirmName: "web-1" })).rejects.toMatchObject({ response: { code: "oob_confirm_mismatch" } });
    expect(c.audit.log).not.toHaveBeenCalled();
    await c.svc.rollbackSnapshot("u1", "s1", "snap1", { confirmName: "web-1" });
    await c.svc.deleteSnapshot("u1", "s1", "snap1", { confirmName: "nightly" });
    expect(c.sent.filter((x) => !x.startsWith("GET"))).toEqual(["POST /compute/instances/42/snapshots/snap1/rollback", "DELETE /compute/instances/42/snapshots/snap1"]);
    expect(actions(c)).toEqual(["server.oob.snapshot.rollback", "server.oob.snapshot.delete"]);
  });

  it("a missing snapshot is named as such, not as a missing server", async () => {
    const c = contabo({}, {}, 404);
    await expect(c.svc.rollbackSnapshot("u1", "s1", "snap1", { confirmName: "web-1" })).rejects.toThrow(/that snapshot no longer exists at contabo/);
  });

  it("a Contabo refusal (e.g. the snapshot limit) is a 409 with its words", async () => {
    const c = contabo({ message: "snapshot limit reached" }, {}, 400);
    await expect(c.svc.createSnapshot("u1", "s1", { name: "x" })).rejects.toMatchObject({ status: 409, response: { code: "oob_provider_refused", message: "contabo: snapshot limit reached" } });
    expect(actions(c)).toEqual(["server.oob.snapshot.create", "server.oob.snapshot.create.failed"]);
  });

  it("lists firewalls with what each could cut, without naming the account's other servers", async () => {
    const c = contabo({ data: [{ firewallId: FW, name: "web", status: "active", instances: [{ instanceId: 42, name: "vmi42" }, { instanceId: 7, name: "vmi7" }], rules: { inbound: [sshOnly] } }] });
    const [fw] = await c.svc.firewalls("u1", "s1");
    expect(fw).toMatchObject({ id: FW, assigned: true, serverCount: 2, risks: ["replies"] });
    expect(JSON.stringify(fw)).not.toContain("vmi7");
  });

  it("a firewall that could cut access is assigned only with the server's name AND the accepted risk", async () => {
    const c = contabo({ data: [{ firewallId: FW, name: "web", status: "active", rules: { inbound: [sshOnly] } }] });
    await expect(c.svc.assignFirewall("u1", "s1", FW, { confirmName: "nope", acceptAccessRisk: true })).rejects.toMatchObject({ response: { code: "oob_confirm_mismatch" } });
    await expect(c.svc.assignFirewall("u1", "s1", FW, { confirmName: "web-1" })).rejects.toMatchObject({ status: 409, response: { code: "oob_firewall_access_risk", risks: ["replies"] } });
    expect(c.sent.filter((x) => x.startsWith("POST"))).toEqual([]);
    expect(c.audit.log).not.toHaveBeenCalled();
    await c.svc.assignFirewall("u1", "s1", FW, { confirmName: "web-1", acceptAccessRisk: true });
    expect(c.sent.at(-1)).toBe(`POST /firewalls/${FW}/instances/42`);
    expect(actions(c)).toEqual(["server.oob.firewall.assign"]);
  });

  it("unassign needs the server's name", async () => {
    const c = contabo();
    await expect(c.svc.unassignFirewall("u1", "s1", FW, { confirmName: "x" })).rejects.toMatchObject({ response: { code: "oob_confirm_mismatch" } });
    await c.svc.unassignFirewall("u1", "s1", FW, { confirmName: "web-1" });
    expect(c.sent).toEqual([`DELETE /firewalls/${FW}/instances/42`]);
  });

  it("the routes: reads and assignment need deploy, deleting or rolling back a snapshot needs admin", () => {
    const scopes = (m: keyof OobController) => Reflect.getMetadata(REQUIRE_SCOPES, OobController.prototype[m] as object) as string[] | undefined;
    for (const m of ["snapshots", "createSnapshot", "firewalls", "assignFirewall", "unassignFirewall", "upgradeOffers"] as const) expect(scopes(m)).toEqual(["deploy"]);
    for (const m of ["deleteSnapshot", "rollbackSnapshot"] as const) expect(scopes(m)).toEqual(["admin"]);
  });
});
