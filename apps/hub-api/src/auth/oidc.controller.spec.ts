import type { ConfigService } from "@nestjs/config";
import { TG_OAUTH_STATE } from "../common/cookies";
import { OidcController } from "./oidc.controller";
import { OidcEmailUnverifiedError, type OidcService } from "./oidc.service";

function run(handleCallback: jest.Mock, cookie: string | undefined) {
  const ctrl = new OidcController(
    { handleCallback } as unknown as OidcService,
    { get: () => "https://panel.example.com" } as unknown as ConfigService,
  );
  const res = { redirect: jest.fn(), cookie: jest.fn(), clearCookie: jest.fn(), setHeader: jest.fn(), getHeader: jest.fn(), append: jest.fn() };
  return ctrl.callback("c", "s", { headers: { cookie } }, res as never).then(() => res.redirect.mock.calls[0][0] as string);
}

describe("OidcController callback failures", () => {
  const cookie = `${TG_OAUTH_STATE}=n`;

  it("tells an unverified email apart from any other failure, without leaking the reason", async () => {
    await expect(run(jest.fn().mockRejectedValue(new OidcEmailUnverifiedError()), cookie)).resolves.toBe("https://panel.example.com/login?error=sso_email");
    await expect(run(jest.fn().mockRejectedValue(new Error("secret detail")), cookie)).resolves.toBe("https://panel.example.com/login?error=sso");
  });

  it("sends the browser back to the login page when the provider cannot be reached at the start", async () => {
    const oidc = { isConfigured: async () => true, begin: jest.fn().mockRejectedValue(new Error("sso provider unreachable")) };
    const res = { redirect: jest.fn(), cookie: jest.fn() };
    await new OidcController(oidc as unknown as OidcService, { get: () => "https://panel.example.com" } as unknown as ConfigService).start(res as never);
    expect(res.redirect).toHaveBeenCalledWith("https://panel.example.com/login?error=sso");
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it("does not try to finish a login this browser did not start", async () => {
    const handle = jest.fn();
    await expect(run(handle, undefined)).resolves.toBe("https://panel.example.com/login?error=sso_origin");
    expect(handle).not.toHaveBeenCalled();
  });
});
