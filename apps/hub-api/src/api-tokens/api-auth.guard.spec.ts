import { ExecutionContext, ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { ApiAuthGuard } from "./api-auth.guard";
import { setCountedSink, type CountedEntry } from "../audit/counted-entries";
import type { ApiTokensService } from "./api-tokens.service";
import type { InstanceSettingsService } from "../instance/instance-settings.service";

const PAT = "tugra_pat_abc123";

function ctxFor(remoteAddress: string | undefined, forwardedFor?: string, cfConnectingIp?: string): ExecutionContext {
  const req = {
    headers: {
      authorization: `Bearer ${PAT}`,
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
      ...(cfConnectingIp ? { "cf-connecting-ip": cfConnectingIp } : {}),
    },
    socket: { remoteAddress },
    user: undefined as unknown,
  };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function guard(settings: { apiEnabled: boolean; apiAllowedIps: string[] }, validated = { userId: "u1", scopes: ["read"], tokenId: "t1" } as unknown) {
  const tokens = { validate: jest.fn().mockResolvedValue(validated), recordUse: jest.fn().mockResolvedValue(undefined) } as unknown as ApiTokensService;
  const instance = { get: jest.fn().mockResolvedValue(settings) } as unknown as InstanceSettingsService;
  return Object.assign(new ApiAuthGuard(tokens, instance), { __tokens: tokens });
}

describe("ApiAuthGuard — PAT-only API gating", () => {
  afterEach(() => {
    delete process.env.HUB_TRUSTED_PROXY;
    delete process.env.HUB_TRUSTED_PROXY_CLOUDFLARE;
  });

  it("allows a valid PAT when the API is enabled and no allowlist is set", async () => {
    const ctx = ctxFor("1.2.3.4");
    await expect(guard({ apiEnabled: true, apiAllowedIps: [] }).canActivate(ctx)).resolves.toBe(true);
    expect(ctx.switchToHttp().getRequest().user).toEqual({ userId: "u1", scopes: ["read"], tokenId: "t1" });
  });

  it("blocks every PAT when the API is disabled (kill-switch)", async () => {
    await expect(guard({ apiEnabled: false, apiAllowedIps: [] }).canActivate(ctxFor("1.2.3.4"))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("blocks a PAT whose source IP is outside the allowlist", async () => {
    await expect(
      guard({ apiEnabled: true, apiAllowedIps: ["10.0.0.0/8"] }).canActivate(ctxFor("1.2.3.4")),
    ).rejects.toThrow(/not allowed/);
  });

  it("a working token that is turned away is kept with the reason and the address; a wrong token is not", async () => {
    const seen: CountedEntry[] = [];
    setCountedSink((e) => seen.push(e));
    try {
      await expect(guard({ apiEnabled: false, apiAllowedIps: [] }).canActivate(ctxFor("1.2.3.4"))).rejects.toThrow(/disabled/);
      await expect(guard({ apiEnabled: true, apiAllowedIps: ["10.0.0.0/8"] }).canActivate(ctxFor("1.2.3.4"))).rejects.toThrow(/not allowed/);
      await expect(guard({ apiEnabled: true, apiAllowedIps: [] }, null).canActivate(ctxFor("1.2.3.4"))).rejects.toThrow(UnauthorizedException);
      expect(seen.map((e) => [e.tokenId, e.meta?.ip, e.tally?.key.split(" · ")[1]])).toEqual([["t1", "1.2.3.4", "api_off"], ["t1", "1.2.3.4", "address"]]);
      expect(JSON.stringify(seen)).not.toContain(PAT);
    } finally {
      setCountedSink(null);
    }
  });

  it("allows a PAT whose source IP is inside the allowlist", async () => {
    await expect(
      guard({ apiEnabled: true, apiAllowedIps: ["1.2.3.0/24"] }).canActivate(ctxFor("1.2.3.4")),
    ).resolves.toBe(true);
  });

  it("denies when an allowlist is set but the client IP can't be determined", async () => {
    await expect(
      guard({ apiEnabled: true, apiAllowedIps: ["1.2.3.0/24"] }).canActivate(ctxFor(undefined)),
    ).rejects.toThrow(/not allowed/);
  });

  it("uses the rightmost X-Forwarded-For entry only when HUB_TRUSTED_PROXY=true", async () => {
    process.env.HUB_TRUSTED_PROXY = "true";
    // proxy appends the real client (rightmost); a spoofed leftmost entry is ignored
    await expect(
      guard({ apiEnabled: true, apiAllowedIps: ["1.2.3.0/24"] }).canActivate(ctxFor("10.9.9.9", "9.9.9.9, 1.2.3.4")),
    ).resolves.toBe(true);
  });

  it("denies when a trusted proxy sends a malformed rightmost X-Forwarded-For entry (fail closed)", async () => {
    process.env.HUB_TRUSTED_PROXY = "true";
    await expect(
      guard({ apiEnabled: true, apiAllowedIps: ["10.0.0.0/8"] }).canActivate(ctxFor("10.9.9.9", "1.2.3.4, unknown")),
    ).rejects.toThrow(/not allowed/);
  });

  describe("behind Cloudflare (HUB_TRUSTED_PROXY_CLOUDFLARE=true)", () => {
    const allow = { apiEnabled: true, apiAllowedIps: ["203.0.113.0/24"] };
    beforeEach(() => {
      process.env.HUB_TRUSTED_PROXY = "true";
      process.env.HUB_TRUSTED_PROXY_CLOUDFLARE = "true";
    });
    it("matches the allowlist against CF-Connecting-IP when the observed hop is a Cloudflare edge", async () => {
      await expect(guard(allow).canActivate(ctxFor("172.18.0.5", "104.16.1.1", "203.0.113.7"))).resolves.toBe(true);
    });
    it("denies an off-allowlist client even though it is behind Cloudflare", async () => {
      await expect(guard(allow).canActivate(ctxFor("172.18.0.5", "104.16.1.1", "198.51.100.9"))).rejects.toThrow(/not allowed/);
    });
    it("a forged CF-Connecting-IP on a request that did NOT come through Cloudflare cannot satisfy the allowlist", async () => {
      await expect(guard(allow).canActivate(ctxFor("172.18.0.5", "198.51.100.9", "203.0.113.7"))).rejects.toThrow(/not allowed/);
    });
    it("denies (fail closed) when the Cloudflare hop carries no usable CF-Connecting-IP", async () => {
      await expect(guard({ apiEnabled: true, apiAllowedIps: ["104.16.0.0/13"] }).canActivate(ctxFor("172.18.0.5", "104.16.1.1"))).rejects.toThrow(/not allowed/);
    });
  });

  it("ignores X-Forwarded-For when the proxy is untrusted (default)", async () => {
    // trustProxy off → the socket peer (10.9.9.9) is used, not the spoofable XFF
    await expect(
      guard({ apiEnabled: true, apiAllowedIps: ["1.2.3.0/24"] }).canActivate(ctxFor("10.9.9.9", "1.2.3.4")),
    ).rejects.toThrow(/not allowed/);
  });

  it("rejects an invalid/expired PAT before any gating", async () => {
    await expect(guard({ apiEnabled: true, apiAllowedIps: [] }, null).canActivate(ctxFor("1.2.3.4"))).rejects.toThrow(
      UnauthorizedException,
    );
  });
});

describe("ApiAuthGuard — usage history", () => {
  it("records ip, agent and tool for an authorised PAT call (never the token)", async () => {
    const g = guard({ apiEnabled: true, apiAllowedIps: [] });
    const ctx = ctxFor("203.0.113.7");
    const req = ctx.switchToHttp().getRequest();
    req.method = "POST";
    req.path = "/api/v1/mcp";
    req.headers["user-agent"] = "claude-code/1.0";
    req.body = { method: "tools/call", params: { name: "list_servers" } };
    await g.canActivate(ctx);
    await new Promise((r) => setImmediate(r));
    const rec = (g as unknown as { __tokens: { recordUse: jest.Mock } }).__tokens.recordUse;
    expect(rec).toHaveBeenCalledWith("t1", { ip: "203.0.113.7", userAgent: "claude-code/1.0", action: "mcp:list_servers" });
    expect(JSON.stringify(rec.mock.calls)).not.toContain(PAT);
  });

  it("does not record a blocked call and survives a failing recorder", async () => {
    const blocked = guard({ apiEnabled: false, apiAllowedIps: [] });
    await expect(blocked.canActivate(ctxFor("1.2.3.4"))).rejects.toThrow(ForbiddenException);
    expect((blocked as unknown as { __tokens: { recordUse: jest.Mock } }).__tokens.recordUse).not.toHaveBeenCalled();

    const g = guard({ apiEnabled: true, apiAllowedIps: [] });
    (g as unknown as { __tokens: { recordUse: jest.Mock } }).__tokens.recordUse.mockRejectedValue(new Error("db down"));
    await expect(g.canActivate(ctxFor("1.2.3.4"))).resolves.toBe(true);
  });
});
