import { Controller, Get, Logger, Query, Req, Res } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { clearOauthStateCookie, CookieResponse, parseCookies, setAuthCookies, setOauthStateCookie, TG_OAUTH_STATE } from "../common/cookies";
import { OidcEmailUnverifiedError, OidcService } from "./oidc.service";

/** Minimal Express response shape we use (avoids a hard @types/express dependency). */
interface RedirectResponse extends CookieResponse {
  redirect(url: string): void;
}

/**
 * OIDC single sign-on (every edition). The browser-facing start + callback, mirroring the GitHub OAuth controller:
 * start redirects to the IdP; callback exchanges the code, sets the httpOnly session cookies and bounces
 * to the SPA. Tokens are delivered only via cookies, never in the URL. Unauthenticated by design (this IS
 * the login). When SSO isn't configured/enabled, start shows a friendly
 * "unconfigured" instead of the consent screen.
 */
@Controller("auth/oidc")
export class OidcController {
  private readonly logger = new Logger(OidcController.name);

  constructor(
    private readonly oidc: OidcService,
    private readonly config: ConfigService,
  ) {}

  private web(): string {
    return (this.config.get<string>("WEB_PUBLIC_URL") ?? "http://localhost:3001").replace(/\/$/, "");
  }

  @Get()
  async start(@Res() res: RedirectResponse): Promise<void> {
    if (!(await this.oidc.isConfigured())) {
      res.redirect(`${this.web()}/login?error=sso_unconfigured`);
      return;
    }
    try {
      const { url, nonce } = await this.oidc.begin();
      setOauthStateCookie(res, nonce);
      res.redirect(url);
    } catch (e) {
      this.fail(res, e); // the provider is unreachable or its discovery document is unusable
    }
  }

  /**
   * The browser-bound state cookie is single-use: it is cleared whatever the outcome. No cookie means the login was
   * started on another host than the redirect URI's (or it expired), so the login page can say that instead of the
   * generic failure.
   */
  @Get("callback")
  async callback(
    @Query("code") code: string,
    @Query("state") state: string,
    @Req() req: { headers?: { cookie?: string | string[] } },
    @Res() res: RedirectResponse,
  ): Promise<void> {
    const nonce = parseCookies(req.headers?.cookie)[TG_OAUTH_STATE];
    clearOauthStateCookie(res);
    if (!nonce) {
      res.redirect(`${this.web()}/login?error=sso_origin`);
      return;
    }
    try {
      const tokens = await this.oidc.handleCallback(code, state, nonce);
      setAuthCookies(res, tokens);
      res.redirect(`${this.web()}/oauth/callback`);
    } catch (e) {
      this.fail(res, e);
    }
  }

  /** The browser only learns that it failed; the reason goes to the hub's log for the owner. */
  private fail(res: RedirectResponse, e: unknown): void {
    this.logger.warn(`OIDC sign-in failed: ${e instanceof Error ? e.message : String(e)}`);
    res.redirect(`${this.web()}/login?error=${e instanceof OidcEmailUnverifiedError ? "sso_email" : "sso"}`);
  }
}
