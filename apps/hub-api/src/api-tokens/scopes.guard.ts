import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { requestClientIp } from "../common/observed-ip";
import { noteDenied, routeOf } from "../secret-safety/denied-attempts";
import { REQUIRE_SCOPES } from "./require-scopes.decorator";
import { methodDefaultScope, scopeSatisfies, type Scope } from "./scopes";

/**
 * Enforce API-token scopes. MUST run AFTER ApiAuthGuard (`@UseGuards(ApiAuthGuard, ScopesGuard)`), which
 * populates `req.user.scopes` — a browser session gets `["*"]` (full), a PAT gets its granted scopes.
 * The required scope comes from `@RequireScopes(...)` or, by default, from the HTTP method (fail-safe:
 * mutating routes default to `write`). Not a global guard: global guards run before ApiAuthGuard, so
 * `req.user` wouldn't exist yet.
 */
@Injectable()
export class ScopesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (ctx.getType() !== "http") return true; // WS handles its own auth
    const req = ctx.switchToHttp().getRequest();
    const scopes: string[] | undefined = req.user?.scopes;
    if (!scopes) throw new ForbiddenException("token has no scopes"); // fail-closed (shouldn't happen)
    const required: Scope[] =
      this.reflector.getAllAndOverride<Scope[]>(REQUIRE_SCOPES, [ctx.getHandler(), ctx.getClass()]) ??
      [methodDefaultScope(String(req.method))];
    try {
      assertScopes(scopes, required);
    } catch (e) {
      noteDenied({ userId: req.user.userId, tokenId: req.user.tokenId, surface: "api", reason: "scope", what: routeOf(req), needs: required, ip: requestClientIp(req) });
      throw e;
    }
    return true;
  }
}

/** Refuse a token that lacks one of `required`. The guard's own check, also for a route whose need depends on what the body asks for. */
export function assertScopes(scopes: readonly string[], required: Scope[]): void {
  const missing = required.filter((r) => !scopeSatisfies(scopes, r));
  if (missing.length > 0) {
    // The message stays the same (clients match on it); the body says which scopes the route needs and which the token lacks.
    throw new ForbiddenException({ statusCode: 403, error: "Forbidden", message: "insufficient token scope", requiredScopes: required, missingScopes: missing });
  }
}
