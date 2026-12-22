import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { OidcEmailUnverifiedError, OidcService } from "./oidc.service";
import { AuthService } from "./auth.service";
import { bindNonce, oidcRedirectUri, pkceChallenge } from "./oauth-state";
import { InstanceSettingsService } from "../instance/instance-settings.service";
import { CryptoService } from "../crypto/crypto.service";
import * as edition from "../common/edition";

// jose is ESM-flavoured; mocking it keeps the id_token verification deterministic and avoids loading
// the real library in the jest (CommonJS) runtime.
jest.mock("jose", () => ({
  createRemoteJWKSet: jest.fn(() => "JWKS_GETTER"),
  jwtVerify: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { jwtVerify } from "jose";
const mockJwtVerify = jwtVerify as unknown as jest.Mock;

// The SSRF guard does real DNS resolution (tested in safe-url's own spec); mock it here so the service
// tests are offline+deterministic. Default: every endpoint resolves safe; a test overrides it to block.
jest.mock("../notifications/safe-url", () => ({
  assertSafeUrl: jest.fn().mockResolvedValue(undefined),
  allowPrivateTargets: jest.fn(() => false),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { assertSafeUrl } from "../notifications/safe-url";
const mockAssertSafeUrl = assertSafeUrl as jest.Mock;

const SECRET = "access-secret-aaaaaaaaaaaa";
const ISSUER = "https://idp.example.com";
const DISCOVERY = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
};

function makeConfig(overrides: Record<string, string | undefined> = {}): ConfigService {
  const vals: Record<string, string | undefined> = { JWT_ACCESS_SECRET: SECRET, HUB_PUBLIC_URL: "http://localhost:3000", ...overrides };
  return { get: (k: string) => vals[k] } as unknown as ConfigService;
}

const jwt = new JwtService({});

interface SettingsOver {
  oidcEnabled?: boolean;
  oidcIssuer?: string | null;
  oidcClientId?: string | null;
  oidcClientSecretEnc?: string | null;
  oidcAllowedDomains?: string[];
}
function mkSettings(over: SettingsOver = {}) {
  return {
    id: "singleton",
    oidcEnabled: true,
    oidcIssuer: ISSUER,
    oidcClientId: "cid",
    oidcClientSecretEnc: "ENC",
    oidcAllowedDomains: [],
    ...over,
  };
}

function make(settingsOver: SettingsOver = {}, config = makeConfig()) {
  const settings = { get: jest.fn().mockResolvedValue(mkSettings(settingsOver)) } as unknown as InstanceSettingsService;
  const crypto = { decrypt: jest.fn().mockReturnValue("clientsecret") } as unknown as CryptoService;
  const auth = { loginWithOidc: jest.fn().mockResolvedValue({ accessToken: "at", refreshToken: "rt" }) } as unknown as AuthService;
  return { svc: new OidcService(config, jwt, auth, settings, crypto), auth, crypto, settings };
}

function mockFetch(handlers: Record<string, unknown>) {
  global.fetch = jest.fn(async (url: unknown) => {
    const key = Object.keys(handlers).find((k) => String(url).includes(k));
    if (key === undefined) return { ok: false, status: 404, json: async () => ({}) } as Response;
    return { ok: true, json: async () => handlers[key] } as Response;
  }) as unknown as typeof fetch;
}

const BROWSER = "browser-nonce";

/** A state token the way begin() mints it for the browser holding `BROWSER` in its state cookie. */
function stateWith(nonce: string): Promise<string> {
  return jwt.signAsync({ type: "oidc_state", nonce, bnd: bindNonce(BROWSER) }, { secret: SECRET, expiresIn: "10m" });
}

describe("OidcService", () => {
  beforeEach(() => {
    jest.spyOn(edition, "currentEdition").mockReturnValue("community"); // basic OIDC is free: every test runs on Community
    mockJwtVerify.mockReset();
    mockAssertSafeUrl.mockReset().mockResolvedValue(undefined);
    mockFetch({ ".well-known/openid-configuration": DISCOVERY });
  });

  describe("isConfigured", () => {
    it.each(["community", "pro", "cloud"] as const)("is true on the %s edition once issuer, clientId and secret are set and it is enabled", async (ed) => {
      jest.spyOn(edition, "currentEdition").mockReturnValue(ed);
      await expect(make().svc.isConfigured()).resolves.toBe(true);
      await expect(make({ oidcEnabled: false }).svc.isConfigured()).resolves.toBe(false);
      await expect(make({ oidcClientSecretEnc: null }).svc.isConfigured()).resolves.toBe(false);
      await expect(make({ oidcIssuer: null }).svc.isConfigured()).resolves.toBe(false);
      await expect(make({ oidcClientId: null }).svc.isConfigured()).resolves.toBe(false);
    });
  });

  describe("begin", () => {
    it("builds the IdP authorize URL with a state JWT whose nonce matches the URL nonce", async () => {
      const { url, nonce } = await make().svc.begin();
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe(`${ISSUER}/authorize`);
      expect(u.searchParams.get("client_id")).toBe("cid");
      expect(u.searchParams.get("redirect_uri")).toBe("http://localhost:3001/api/auth/oidc/callback");
      expect(u.searchParams.get("response_type")).toBe("code");
      expect(u.searchParams.get("scope")).toBe("openid email profile");
      const urlNonce = u.searchParams.get("nonce")!;
      const state = u.searchParams.get("state")!;
      const payload = await jwt.verifyAsync<{ type: string; nonce: string; bnd: string }>(state, { secret: SECRET });
      expect(payload.type).toBe("oidc_state");
      expect(payload.nonce).toBe(urlNonce); // the nonce is bound in the signed state, not just the URL
      expect(payload.bnd).toBe(bindNonce(nonce)); // only the hash of the browser nonce leaves for the IdP
      expect(url).not.toContain(nonce);
    });

    it.each([
      ["https://panel.example.com", "https://panel.example.com/", "https://panel.example.com/auth/oidc/callback"],
      ["https://hub.example.com", "https://app.example.com", "https://app.example.com/api/auth/oidc/callback"],
      ["http://203.0.113.7:3000", "http://203.0.113.7:3001", "http://203.0.113.7:3001/api/auth/oidc/callback"],
    ])("hub %s with web %s: the callback lands on the panel's own origin", (hub, web, expected) => {
      expect(oidcRedirectUri(hub, web)).toBe(expected);
    });

    it("caches the discovery document across calls (no re-fetch)", async () => {
      const { svc } = make();
      await svc.begin();
      await svc.begin();
      expect(global.fetch).toHaveBeenCalledTimes(1); // discovery fetched once, then served from cache
    });
  });

  describe("handleCallback", () => {
    it("exchanges the code, verifies the id_token + nonce, and logs in via loginWithOidc", async () => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT", access_token: "AT" } });
      mockJwtVerify.mockResolvedValue({ payload: { nonce: "N1", email: "jane@corp.io", name: "Jane" } });
      const { svc, auth, crypto } = make({ oidcAllowedDomains: ["corp.io"] });
      const pair = await svc.handleCallback("code123", await stateWith("N1"), BROWSER);
      expect(crypto.decrypt).toHaveBeenCalledWith("ENC"); // client secret decrypted only here
      expect(mockJwtVerify).toHaveBeenCalledWith("IDT", "JWKS_GETTER", { issuer: ISSUER, audience: "cid" });
      expect(auth.loginWithOidc).toHaveBeenCalledWith("jane@corp.io", "Jane", ["corp.io"]);
      expect(pair).toEqual({ accessToken: "at", refreshToken: "rt" });
    });

    it("PKCE: the verifier sent with the code answers the challenge of that login, and only the challenge leaves with the browser", async () => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      const { svc } = make();
      const logins = [await svc.begin(), await svc.begin()];
      const verifiers: string[] = [];
      for (const { url, nonce } of logins) {
        const u = new URL(url);
        expect(u.searchParams.get("code_challenge_method")).toBe("S256");
        mockJwtVerify.mockResolvedValue({ payload: { nonce: u.searchParams.get("nonce"), email: "jane@corp.io", email_verified: true } });
        await svc.handleCallback("code123", u.searchParams.get("state")!, nonce);
        const call = (global.fetch as jest.Mock).mock.calls.filter(([to]) => String(to).includes("/token")).pop()!;
        const verifier = new URLSearchParams(call[1].body as string).get("code_verifier")!;
        expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/); // RFC 7636 4.1
        expect(pkceChallenge(verifier)).toBe(u.searchParams.get("code_challenge"));
        const state = Buffer.from(u.searchParams.get("state")!.split(".")[1], "base64url").toString();
        expect(url + state).not.toContain(verifier);
        verifiers.push(verifier);
      }
      expect(verifiers[0]).not.toBe(verifiers[1]);
    });

    it("rejects a tampered/invalid state", async () => {
      await expect(make().svc.handleCallback("code123", "not-a-valid-state", BROWSER)).rejects.toThrow(/state/);
    });

    it("rejects a valid state replayed in a browser that did not start the login", async () => {
      const { svc, auth } = make();
      for (const browser of [undefined, "", "another-browser"]) {
        await expect(svc.handleCallback("code123", await stateWith("N1"), browser)).rejects.toThrow(/state/);
      }
      const unbound = await jwt.signAsync({ type: "oidc_state", nonce: "N1" }, { secret: SECRET, expiresIn: "10m" });
      await expect(svc.handleCallback("code123", unbound, BROWSER)).rejects.toThrow(/state/);
      expect(auth.loginWithOidc).not.toHaveBeenCalled();
    });

    it("rejects when the id_token nonce does not match the state nonce (replay)", async () => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      mockJwtVerify.mockResolvedValue({ payload: { nonce: "OTHER", email: "jane@corp.io" } });
      await expect(make().svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/nonce/);
    });

    it("rejects when signature verification fails", async () => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      mockJwtVerify.mockRejectedValue(new Error("bad signature"));
      await expect(make().svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/verification/);
    });

    it("falls back to the userinfo endpoint when the id_token omits email", async () => {
      mockFetch({
        ".well-known/openid-configuration": DISCOVERY,
        "/token": { id_token: "IDT", access_token: "AT" },
        "/userinfo": { sub: "u1", email: "bob@corp.io", email_verified: true, name: "Bob" },
      });
      mockJwtVerify.mockResolvedValue({ payload: { sub: "u1", nonce: "N1" } }); // no email claim
      const { svc, auth } = make();
      await svc.handleCallback("code123", await stateWith("N1"), BROWSER);
      expect(auth.loginWithOidc).toHaveBeenCalledWith("bob@corp.io", "Bob", []);
    });

    it.each([false, "false"])("rejects when the id_token says email_verified is %p, even for an allowlisted domain", async (email_verified) => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      mockJwtVerify.mockResolvedValue({ payload: { nonce: "N1", email: "jane@corp.io", email_verified } });
      await expect(make({ oidcAllowedDomains: ["corp.io"] }).svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/not verified/);
    });

    it.each([false, "false"])("rejects when the email comes from userinfo and that says email_verified is %p, even for an allowlisted domain", async (email_verified) => {
      mockFetch({
        ".well-known/openid-configuration": DISCOVERY,
        "/token": { id_token: "IDT", access_token: "AT" },
        "/userinfo": { sub: "u1", email: "bob@corp.io", email_verified },
      });
      mockJwtVerify.mockResolvedValue({ payload: { sub: "u1", nonce: "N1" } });
      const { svc, auth } = make({ oidcAllowedDomains: ["corp.io"] });
      await expect(svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/not verified/);
      expect(auth.loginWithOidc).not.toHaveBeenCalled();
    });

    // An address nobody vouched for must not open the account that holds it (the instance owner's included).
    it.each([
      ["no allowlist", []],
      ["a domain outside the allowlist", ["other.io"]],
    ])("refuses an email the provider does not vouch for, with %s", async (_n, oidcAllowedDomains) => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      mockJwtVerify.mockResolvedValue({ payload: { nonce: "N1", email: "owner@corp.io" } });
      const { svc, auth } = make({ oidcAllowedDomains });
      await expect(svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toBeInstanceOf(OidcEmailUnverifiedError);
      expect(auth.loginWithOidc).not.toHaveBeenCalled();
    });

    it.each([true, "true"])("accepts any domain when the provider says email_verified is %p", async (email_verified) => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      mockJwtVerify.mockResolvedValue({ payload: { nonce: "N1", email: "jane@corp.io", email_verified } });
      const { svc, auth } = make();
      await svc.handleCallback("code123", await stateWith("N1"), BROWSER);
      expect(auth.loginWithOidc).toHaveBeenCalledWith("jane@corp.io", undefined, []);
    });

    it("accepts a missing email_verified for a domain the owner allowlisted, whatever its case", async () => {
      mockFetch({ ".well-known/openid-configuration": DISCOVERY, "/token": { id_token: "IDT" } });
      mockJwtVerify.mockResolvedValue({ payload: { nonce: "N1", email: "jane@Corp.io" } });
      const { svc, auth } = make({ oidcAllowedDomains: ["corp.io"] });
      await svc.handleCallback("code123", await stateWith("N1"), BROWSER);
      expect(auth.loginWithOidc).toHaveBeenCalledWith("jane@Corp.io", undefined, ["corp.io"]);
    });

    it.each([{ sub: "someone-else" }, {}])("refuses a userinfo answer about another subject (%p)", async (who) => {
      mockFetch({
        ".well-known/openid-configuration": DISCOVERY,
        "/token": { id_token: "IDT", access_token: "AT" },
        "/userinfo": { ...who, email: "bob@corp.io", email_verified: true },
      });
      mockJwtVerify.mockResolvedValue({ payload: { sub: "u1", nonce: "N1" } });
      const { svc, auth } = make();
      await expect(svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/subject/);
      expect(auth.loginWithOidc).not.toHaveBeenCalled();
    });

    it("refuses a discovery document that names another issuer, but tolerates a trailing slash", async () => {
      mockFetch({ ".well-known/openid-configuration": { ...DISCOVERY, issuer: "https://evil.example.com" } });
      await expect(make().svc.begin()).rejects.toThrow(/issuer/);
      mockFetch({ ".well-known/openid-configuration": { ...DISCOVERY, issuer: `${ISSUER}/` } });
      await expect(make().svc.begin()).resolves.toBeTruthy();
    });

    it("rejects an in-flight callback once SSO has been disabled (state still valid, but isConfigured=false)", async () => {
      const { svc } = make({ oidcEnabled: false });
      await expect(svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/not enabled/);
    });

    it("rejects a discovery document whose endpoint points at a blocked (internal/metadata) address", async () => {
      mockFetch({
        ".well-known/openid-configuration": { ...DISCOVERY, token_endpoint: "http://169.254.169.254/token" },
        "169.254.169.254/token": { id_token: "IDT" },
      });
      // The SSRF guard blocks the internal token endpoint declared by the (untrusted) discovery document.
      mockAssertSafeUrl.mockImplementation(async (url: string) => {
        if (url.includes("169.254.169.254")) throw new Error("blocked address");
      });
      await expect(make().svc.handleCallback("code123", await stateWith("N1"), BROWSER)).rejects.toThrow(/endpoint is not allowed/);
    });
  });
});
