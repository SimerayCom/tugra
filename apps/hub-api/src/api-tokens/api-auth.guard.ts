import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { InstanceSettingsService } from "../instance/instance-settings.service";
import { requestClientIp } from "../common/observed-ip";
import { ipMatchesAllowlist } from "../common/ip-allowlist";
import { ApiTokensService } from "./api-tokens.service";
import { isApiToken } from "./api-token.util";
import { PROJECT_TOKEN_ACCESS, type ProjectTokenAccess } from "./project-token";
import { describeApiUse } from "./api-token-usage";
import { hubBaseUrl, publicUrlFrom } from "../common/hub-url";
import { normalizeApiPath } from "../common/portal-surface";
import { isOAuthAccessToken, wwwAuthenticate } from "../mcp-oauth/oauth.util";
import { noteDenied, routeOf, type DeniedAttempt } from "../secret-safety/denied-attempts";
import type { McpOAuthService } from "../mcp-oauth/oauth.service";

/**
 * Accepts either a session JWT (delegates to JwtAuthGuard) or a personal access
 * token (`tugra_pat_…`). A superset of JwtAuthGuard, so existing JWT callers are
 * unaffected. Instance-level API gating (kill-switch + IP allowlist) is enforced
 * HERE in the PAT branch only — browser/JWT sessions are never gated.
 */
@Injectable()
export class ApiAuthGuard extends JwtAuthGuard {
  constructor(
    private readonly tokens: ApiTokensService,
    private readonly instance: InstanceSettingsService,
    // MCP OAuth bearer tokens (tugra_oat_…); absent in setups that do not wire the module.
    @Optional() private readonly oauth?: McpOAuthService,
  ) {
    super();
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    try {
      return await this.authenticate(ctx);
    } catch (e) {
      // MCP clients discover the authorization server from this challenge (MCP authorization spec, RFC 9728).
      if (e instanceof UnauthorizedException) {
        const req = ctx.switchToHttp().getRequest();
        if (isMcpRoute(req)) {
          const res = ctx.switchToHttp().getResponse?.();
          const challenge = wwwAuthenticate(`${hubBaseUrl(publicUrlFrom(req))}/.well-known/oauth-protected-resource/api/v1/mcp`);
          const hadToken = typeof req.headers?.authorization === "string" && req.headers.authorization.startsWith("Bearer ");
          res?.setHeader?.("WWW-Authenticate", hadToken ? `${challenge}, error="invalid_token"` : challenge);
        }
      }
      throw e;
    }
  }

  /** Instance-level API gating for token callers: the kill-switch and the IP allowlist. */
  private async gateApi(req: { headers?: unknown }, user: { userId: string; tokenId?: string }): Promise<string | undefined> {
    const settings = await this.instance.get();
    const ip = requestClientIp(req as never);
    if (!settings.apiEnabled) {
      this.denied(req, user, "api_off", ip);
      throw new ForbiddenException("api access is disabled");
    }
    if (settings.apiAllowedIps.length > 0) {
      if (!ip || !ipMatchesAllowlist(ip, settings.apiAllowedIps)) {
        this.denied(req, user, "address", ip);
        throw new ForbiddenException("api access from this address is not allowed");
      }
    }
    return ip ?? undefined;
  }

  /** A working token that was turned away: kept for the owner of the token. */
  private denied(req: object, user: { userId: string; tokenId?: string }, reason: DeniedAttempt["reason"], ip: string | null | undefined, teamId?: string): void {
    noteDenied({ userId: user.userId, tokenId: user.tokenId, surface: isMcpRoute(req) ? "mcp" : "api", reason, what: routeOf(req), ip, teamId });
  }

  private async authenticate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const auth: string | undefined = req.headers?.authorization;
    const raw = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    if (this.oauth && isOAuthAccessToken(raw)) {
      // An OAuth grant is for MCP clients only; it never opens the rest of the REST API.
      if (!isMcpRoute(req)) throw new ForbiddenException("this token can only be used with the MCP endpoint");
      const user = await this.oauth.validateAccessToken(raw);
      if (!user) throw new UnauthorizedException("invalid or expired access token");
      await this.gateApi(req, user);
      req.user = user;
      return true;
    }
    if (isApiToken(raw)) {
      const user = await this.tokens.validate(raw, { projectTokens: true });
      if (!user) throw new UnauthorizedException("invalid or expired api token");
      // PAT-only gating: a killed API or an off-allowlist source blocks the token, never the web session
      // (which takes the branch below). get() is read-only in steady state, so this is per-request safe.
      const ip = await this.gateApi(req, user);
      // A token limited to one project opens only the routes marked for it: a route nobody decided about is closed.
      if (user.project && !openToProjectToken(ctx, user.project.logs)) {
        this.denied(req, user, "project_limit", ip, user.project.teamId);
        throw new ForbiddenException({ statusCode: 403, error: "Forbidden", message: "this token is limited to one project and cannot be used here", code: "project_token_not_allowed" });
      }
      req.user = user;
      // Recent-use history (ip / agent / tool). Best-effort and off the request path: it must never fail or
      // slow an authorised call.
      if (user.tokenId) {
        const tokenId = user.tokenId;
        void Promise.resolve()
          .then(() => this.tokens.recordUse(tokenId, describeApiUse(req, ip ?? null)))
          .catch(() => undefined);
      }
      return true;
    }
    return (await super.canActivate(ctx)) as boolean;
  }
}

function openToProjectToken(ctx: ExecutionContext, logs: boolean): boolean {
  const access = Reflect.getMetadata(PROJECT_TOKEN_ACCESS, ctx.getHandler()) as ProjectTokenAccess | undefined;
  return !!access && (!access.logs || logs);
}

function isMcpRoute(req: { originalUrl?: string; url?: string }): boolean {
  return normalizeApiPath(req.originalUrl ?? req.url ?? "") === "/mcp";
}
