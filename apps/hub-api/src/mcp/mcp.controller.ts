import { Body, Controller, Get, HttpCode, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { ProjectTokenAccess } from "../api-tokens/project-token";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { AuthUser } from "../auth/strategies/jwt.strategy";
import { RedisService } from "../redis/redis.service";
import { setBounded } from "../common/bounded-map";
import { teamConfinement } from "../common/team-confinement";
import { requestClientIp } from "../common/observed-ip";
import { McpService } from "./mcp.service";

const BURST_WINDOW_SEC = 10;
const BURST_MAX = 30;
// Hard cap on a single JSON-RPC batch. A batch executes every message in one HTTP POST, so without a cap one
// request could fan a mutate tool (deploy/stop/restart/rollback) across every resource the token can reach.
const MAX_BATCH = 20;
/** Users whose calls this process counts itself while Redis does not answer. */
const MAX_LOCAL_BURSTS = 10_000;

/** Minimal Express response shape we use (avoids a hard @types/express dependency — same pattern as
 *  oidc.controller's RedirectResponse). */
export interface McpHttpResponse {
  status(code: number): McpHttpResponse;
  setHeader(name: string, value: string): McpHttpResponse;
}

/**
 * MCP (Model Context Protocol) endpoint — `POST /api/v1/mcp`. Sits behind the same ApiAuthGuard +
 * ScopesGuard as the REST API, so a PAT (or browser session), the `apiEnabled` kill-switch and the API
 * IP-allowlist all apply automatically. `@RequireScopes("read")` lets any non-empty-scope token in;
 * per-tool scope is enforced inside McpService. Streamable-HTTP JSON transport (no SSE/stdio).
 */
@Controller("mcp")
@UseGuards(ApiAuthGuard, ScopesGuard)
@RequireScopes("read")
export class McpController {
  private readonly localBursts = new Map<string, { until: number; n: number }>();

  constructor(
    private readonly mcp: McpService,
    private readonly redis: RedisService,
  ) {}

  @Post()
  @ProjectTokenAccess() // which tools: McpTool.projectToken
  @HttpCode(200)
  async handle(@CurrentUser() user: AuthUser, @Body() body: unknown, @Res({ passthrough: true }) res: McpHttpResponse, @Req() req?: Parameters<typeof requestClientIp>[0]) {
    const ip = req ? requestClientIp(req) : null;
    const ctx = { userId: user.userId, scopes: user.scopes, tokenId: user.tokenId, ...(user.project ? { projectToken: true } : {}), ...(ip ? { ip } : {}) };
    // An OAuth grant is bound to the one team picked on the consent screen: every membership read below sees only
    // that team. PATs and sessions carry no team and run unconfined, exactly as before.
    if (user.oauthTeamId) return teamConfinement.run({ teamId: user.oauthTeamId }, () => this.dispatch(ctx, user, body, res));
    return this.dispatch(ctx, user, body, res);
  }

  private async dispatch(
    ctx: { userId: string; scopes: string[]; tokenId?: string; projectToken?: boolean; ip?: string },
    user: AuthUser,
    body: unknown,
    res: McpHttpResponse,
  ) {

    // Reject an oversized batch outright — bounds how many actions one POST can fan out (esp. mutate tools).
    if (Array.isArray(body) && body.length > MAX_BATCH) {
      res.status(400);
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: `batch too large (max ${MAX_BATCH} messages)` } };
    }

    // Per-user burst limit (fixed 10s window), charged by NUMBER OF MESSAGES (a batch of k costs k), so a
    // batch can't smuggle many tool calls past the limit as a single request. While Redis does not answer, this process
    // counts by itself: an agent that runs in a loop must not lose its limit just then.
    const cost = Array.isArray(body) ? Math.max(1, body.length) : 1;
    const n = await this.redis.incrBy(`mcp:burst:${user.userId}`, cost, BURST_WINDOW_SEC).catch(() => this.localBurst(user.userId, cost));
    if (n > BURST_MAX) {
      res.status(429);
      return { jsonrpc: "2.0", id: null, error: { code: -32000, message: "rate limit exceeded" } };
    }

    // JSON-RPC batch (array) or a single message. Notifications produce no response body.
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => this.mcp.handle(ctx, m)))).filter((r) => r !== null);
      if (out.length === 0) {
        res.status(202);
        return undefined;
      }
      return out;
    }
    const r = await this.mcp.handle(ctx, body as never);
    if (r === null) {
      res.status(202);
      return undefined;
    }
    return r;
  }

  /** The same window, counted in this process. */
  private localBurst(userId: string, cost: number, now = Date.now()): number {
    const cur = this.localBursts.get(userId);
    const open = cur && cur.until > now ? cur : { until: now + BURST_WINDOW_SEC * 1000, n: 0 };
    open.n += cost;
    setBounded(this.localBursts, userId, open, MAX_LOCAL_BURSTS);
    return open.n;
  }

  @Get()
  getNotSupported(@Res({ passthrough: true }) res: McpHttpResponse) {
    // This server does not open an SSE stream; MCP clients should POST.
    res.status(405).setHeader("Allow", "POST");
    return { jsonrpc: "2.0", id: null, error: { code: -32000, message: "GET not supported; use POST" } };
  }
}
