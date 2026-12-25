import {
  HttpException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { HttpAdapterHost, ModuleRef } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { TermExitMsg, TermOutputMsg } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { loadProjectCtx } from "../common/resource-project";
import { ApiTokensService } from "../api-tokens/api-tokens.service";
import { scopeSatisfies } from "../api-tokens/scopes";
import { AuditService } from "../audit/audit.service";
import { isApiToken } from "../api-tokens/api-token.util";
import { InstanceSettingsService } from "../instance/instance-settings.service";
import { requestClientIp } from "../common/observed-ip";
import { ipMatchesAllowlist } from "../common/ip-allowlist";
import { parseCookies, TG_ACCESS } from "../common/cookies";
import { webBaseUrl } from "../common/web-url";
import { isEmailVerificationPending } from "../common/email-verified.guard";
import { TwoFactorPolicyService } from "../auth/two-factor-policy.service";
import { onTerminalAccessChange, type TerminalAccessChange } from "./terminal.gateway.access";
import type { AccessTokenPayload } from "../auth/strategies/jwt.strategy";
import { containerName } from "../deploy/deploy-script";
import { resolveComposeContainer } from "../applications/compose-container";
import { dbContainerName } from "../databases/database-script";
import { AgentWsServer, type TerminalDelegate } from "./agent-ws.server";
import { SwarmDeployService } from "../clusters/swarm-deploy.service";

const SUBPROTOCOL = "tugra.bearer";

/** How long an open shell stays up while the periodic access check keeps failing to get an answer (e.g. database restart). */
const RECHECK_GRACE_MS = 5 * 60_000;

interface Session {
  ws: WebSocket;
  serverId: string;
  userId: string;
  /** Set when the shell was opened with an API token. */
  tokenId?: string;
  /** Resolves false on a definite "no"; rejects when no answer could be had. */
  stillAllowed: () => Promise<boolean>;
  confirmedAt: number;
}

interface Caller {
  userId: string;
  tokenId?: string;
}

interface TargetRef {
  type: "application" | "database" | "server";
  id: string;
}

/**
 * Bidirectional web terminal. A browser opens a WebSocket to /terminal (token
 * carried in the Sec-WebSocket-Protocol header), the hub authenticates + RBAC-
 * checks it, then relays an interactive PTY to/from the target's agent. Terminal
 * = remote code execution → WRITE role required + audited.
 */
@Injectable()
export class TerminalGateway
  implements OnApplicationBootstrap, OnModuleDestroy, TerminalDelegate
{
  private readonly logger = new Logger(TerminalGateway.name);
  private wss?: WebSocketServer;
  private readonly sessions = new Map<string, Session>();
  private readonly byServer = new Map<string, Set<string>>();
  // Bound at construction: a check started from a request handler must not run inside that request's async context.
  private readonly detached = AsyncResource.bind((fn: () => void) => fn());
  private readonly unsubscribe = onTerminalAccessChange((change) => this.detached(() => this.recheckSessions(change)));

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly agentWs: AgentWsServer,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly apiTokens: ApiTokensService,
    private readonly audit: AuditService,
    private readonly instance: InstanceSettingsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer();
    if (!httpServer) {
      this.logger.warn("no http server; terminal WS not started");
      return;
    }
    // noServer + manual upgrade routing (shares the HTTP server with /agent).
    this.wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols: Set<string>) =>
        protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false,
    });
    this.wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
      void this.onConnection(ws, req);
    });
    httpServer.on(
      "upgrade",
      (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
        const pathname = new URL(req.url ?? "", "ws://localhost").pathname;
        if (pathname !== "/terminal") return;
        // Defense-in-depth against cross-site WebSocket hijacking: a browser upgrade carries an
        // Origin header we pin to the SPA origin. Non-browser clients (CLI/agent) send no Origin and
        // authenticate with a subprotocol token (never an ambient cookie), so they're allowed.
        if (!this.originAllowed(req)) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        this.wss!.handleUpgrade(req, socket, head, (ws) => this.wss!.emit("connection", ws, req));
      },
    );
    this.agentWs.setTerminalDelegate(this);
    this.logger.log("terminal WS listening on /terminal");
  }

  /** Per-resource scoping, as on every other route: a restricted member opens a shell only in the apps and databases of their projects. */
  private requireInScope(userId: string, r: { id: string; teamId: string; environmentId: string | null }): Promise<void> {
    return this.access.requireResourceAccess(userId, r.teamId, { resourceId: r.id, resolveProjectId: () => loadProjectCtx(this.prisma, r.environmentId).then((c) => c.projectId) });
  }

  private async onConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
    const token = this.extractToken(req);
    const caller = await this.authenticate(token, req);
    if (!caller) return ws.close(1008, "unauthorized");
    const { userId } = caller;

    const url = new URL(req.url ?? "", "ws://localhost");
    let serverId: string;
    let target: string;
    let auditTarget: string;
    let kind: "container" | "host";
    let ref: TargetRef;
    try {
      const appId = url.searchParams.get("app");
      const serverParam = url.searchParams.get("server");
      if (appId) {
        const app = await this.prisma.application.findUnique({ where: { id: appId } });
        if (!app) return ws.close(1008, "not found");
        await this.access.requirePermission(userId, app.teamId, 'terminal');
        await this.requireInScope(userId, app);
        serverId = app.serverId;
        if (app.clusterId) {
          // Swarm app: exec into a RUNNING replica on whichever node hosts it (resolved via the manager) —
          // NOT app.serverId (only an anchor). resolveTaskExec picks an ONLINE node with "terminal" granted.
          const swarmDeploy = this.moduleRef.get(SwarmDeployService, { strict: false });
          try {
            const picked = await swarmDeploy.resolveTaskExec(app);
            serverId = picked.serverId;
            target = picked.container;
          } catch (e) {
            // Surface the specific reason (e.g. "grant 'terminal' to a node…") instead of a generic close.
            return ws.close(1011, (e instanceof Error ? e.message : "could not resolve a replica").slice(0, 120));
          }
        } else if (app.source === "COMPOSE") {
          // Compose stacks have multiple containers — the caller picks one.
          // Validate it belongs to THIS app's project (can't exec into others).
          try {
            target = await resolveComposeContainer(this.agentWs, app, url.searchParams.get("container") ?? "");
          } catch (e) {
            return e instanceof ServiceUnavailableException ? ws.close(1011, "agent offline") : ws.close(1008, "invalid container");
          }
        } else {
          target = containerName(app);
        }
        auditTarget = app.id;
        kind = "container";
        ref = { type: "application", id: app.id };
      } else if (url.searchParams.get("database")) {
        const dbId = url.searchParams.get("database")!;
        const db = await this.prisma.database.findUnique({ where: { id: dbId } });
        if (!db) return ws.close(1008, "not found");
        await this.access.requirePermission(userId, db.teamId, 'terminal');
        await this.requireInScope(userId, db);
        serverId = db.serverId;
        target = dbContainerName(db);
        auditTarget = db.id;
        kind = "container";
        ref = { type: "database", id: db.id };
      } else if (serverParam) {
        const server = await this.prisma.server.findUnique({ where: { id: serverParam } });
        if (!server) return ws.close(1008, "not found");
        await this.access.requirePermission(userId, server.teamId, 'terminal');
        serverId = server.id;
        target = "";
        auditTarget = server.id;
        kind = "host";
        ref = { type: "server", id: server.id };
      } else {
        return ws.close(1008, "no target");
      }
    } catch {
      return ws.close(1008, "forbidden");
    }

    if (!this.agentWs.isOnline(serverId)) return ws.close(1011, "agent offline");
    // The terminal capability must be granted for this server (off by default, least privilege).
    if (!(await this.agentWs.isCapabilityGranted(serverId, "terminal"))) {
      return ws.close(1008, "terminal capability not granted for this server");
    }

    const sessionId = randomUUID();
    const cols = toSize(url.searchParams.get("cols"), 80);
    const rows = toSize(url.searchParams.get("rows"), 24);
    await this.audit.log({ actor: userId, action: "terminal.open", target: auditTarget, meta: { kind } });
    // The client may have left during the lookups above, before anything listened for it: no shell nobody would close.
    if (ws.readyState !== WebSocket.OPEN) return;
    const stillAllowed = () => this.stillAllowed(token, req, userId, ref);
    this.sessions.set(sessionId, { ws, serverId, userId, tokenId: caller.tokenId, stillAllowed, confirmedAt: Date.now() });
    (this.byServer.get(serverId) ?? this.addServerSet(serverId)).add(sessionId);
    this.agentWs.sendToAgent(serverId, { type: "term_start", sessionId, target, cols, rows, capability: "terminal" });

    ws.on("message", (raw) => this.onClientMessage(sessionId, serverId, raw.toString()));
    ws.on("close", () => this.endSession(sessionId, true));
    ws.on("error", () => this.endSession(sessionId, true));

    // Keep the socket alive through idle-timeout proxies (Cloudflare/Traefik ~100s): a server-driven ping
    // every 25s (the browser auto-replies pong). Two consecutive missed pongs ⇒ the peer is gone → terminate.
    let pongMissed = 0;
    ws.on("pong", () => { pongMissed = 0; });
    const heartbeat = setInterval(() => {
      // Self-clear when the socket is gone or the ws impl has no ping (test mocks) — so a dangling 25s
      // timer never fires ws.ping() on a non-ws object and never keeps a jest worker alive.
      if (typeof ws.ping !== "function" || ws.readyState !== WebSocket.OPEN) return clearInterval(heartbeat);
      if (pongMissed >= 2) { clearInterval(heartbeat); return ws.terminate(); }
      pongMissed += 1;
      ws.ping();
      this.recheck(sessionId);
    }, 25_000);
    heartbeat.unref?.();
    ws.on("close", () => clearInterval(heartbeat));
  }

  private onClientMessage(sessionId: string, serverId: string, raw: string): void {
    if (!this.sessions.has(sessionId)) return; // closed by the hub; the client may still be talking
    let msg: { type?: string; data?: string; cols?: number; rows?: number };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "term_input") {
      this.agentWs.sendToAgent(serverId, { type: "term_input", sessionId, data: String(msg.data ?? "") });
    } else if (msg.type === "term_resize") {
      this.agentWs.sendToAgent(serverId, {
        type: "term_resize",
        sessionId,
        cols: toSize(msg.cols, 80),
        rows: toSize(msg.rows, 24),
      });
    } else if (msg.type === "term_close") {
      this.endSession(sessionId, true);
    }
  }

  // ── TerminalDelegate (called by AgentWsServer) ──

  handleAgentTerminal(serverId: string, msg: TermOutputMsg | TermExitMsg): void {
    const sess = this.sessions.get(msg.sessionId);
    // only the server the session was opened on may write into it
    if (!sess || sess.serverId !== serverId) return;
    if (sess.ws.readyState === WebSocket.OPEN) sess.ws.send(JSON.stringify(msg));
    if (msg.type === "term_exit") {
      if (sess.ws.readyState === WebSocket.OPEN) sess.ws.close(1000, "exited");
      this.removeSession(msg.sessionId);
    }
  }

  handleServerDisconnect(serverId: string): void {
    const ids = this.byServer.get(serverId);
    if (!ids) return;
    for (const id of [...ids]) {
      const sess = this.sessions.get(id);
      if (sess && sess.ws.readyState === WebSocket.OPEN) sess.ws.close(1011, "agent disconnected");
      this.removeSession(id);
    }
  }

  /** The server moved to another team: close every shell opened against the old team (the close handler tells the agent). */
  endServerSessions(serverId: string): void {
    for (const id of [...(this.byServer.get(serverId) ?? [])]) {
      const sess = this.sessions.get(id);
      if (!sess) continue;
      if (sess.ws.readyState === WebSocket.OPEN) sess.ws.close(1008, "server moved to another team");
      this.endSession(id, true); // idempotent with the ws close handler (the session is already gone by then)
    }
  }

  // ── access re-checks ──

  private recheckSessions(change: TerminalAccessChange): void {
    for (const [id, sess] of [...this.sessions]) {
      if (change.userId && sess.userId !== change.userId) continue;
      if (change.tokenId && sess.tokenId !== change.tokenId) continue;
      this.recheck(id);
    }
  }

  private recheck(sessionId: string): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    if (Date.now() - sess.confirmedAt >= RECHECK_GRACE_MS) return this.cut(sessionId, 1011, "could not confirm access");
    void sess.stillAllowed().then(
      (allowed) => {
        if (allowed) sess.confirmedAt = Date.now();
        else this.cut(sessionId, 1008, "access revoked");
      },
      (e: unknown) => this.logger.warn(`terminal access check failed, will retry: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  private cut(sessionId: string, code: number, reason: string): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    if (sess.ws.readyState === WebSocket.OPEN) sess.ws.close(code, reason);
    this.endSession(sessionId, true);
  }

  /** The checks made when the shell was opened, asked again. */
  private async stillAllowed(token: string, req: IncomingMessage, userId: string, ref: TargetRef): Promise<boolean> {
    if (isApiToken(token)) {
      if (!(await this.authenticate(token, req))) return false;
    } else if (await this.sessionRestricted(userId)) {
      return false;
    }
    try {
      if (ref.type === "server") {
        const server = await this.prisma.server.findUnique({ where: { id: ref.id } });
        if (!server) return false;
        await this.access.requirePermission(userId, server.teamId, "terminal");
        return true;
      }
      const resource =
        ref.type === "application"
          ? await this.prisma.application.findUnique({ where: { id: ref.id } })
          : await this.prisma.database.findUnique({ where: { id: ref.id } });
      if (!resource) return false;
      await this.access.requirePermission(userId, resource.teamId, "terminal");
      await this.requireInScope(userId, resource);
      return true;
    } catch (e) {
      if (e instanceof HttpException) return false;
      throw e;
    }
  }

  /** The account rules the HTTP guards apply to a signed-in session (not to API tokens). */
  private async sessionRestricted(userId: string): Promise<boolean> {
    if (await isEmailVerificationPending(this.config, this.prisma, userId)) return true;
    return this.moduleRef.get(TwoFactorPolicyService, { strict: false }).setupRequired(userId);
  }

  // ── helpers ──

  private endSession(sessionId: string, notifyAgent: boolean): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    if (notifyAgent) this.agentWs.sendToAgent(sess.serverId, { type: "term_close", sessionId });
    this.removeSession(sessionId);
  }

  private removeSession(sessionId: string): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    this.sessions.delete(sessionId);
    const set = this.byServer.get(sess.serverId);
    if (set) {
      set.delete(sessionId);
      if (set.size === 0) this.byServer.delete(sess.serverId);
    }
  }

  private addServerSet(serverId: string): Set<string> {
    const set = new Set<string>();
    this.byServer.set(serverId, set);
    return set;
  }

  private async authenticate(token: string, req: IncomingMessage): Promise<Caller | null> {
    if (!token) return null;
    if (isApiToken(token)) {
      const u = await this.apiTokens.validate(token);
      if (!u) return null;
      // An interactive root shell is the single most powerful PAT capability, so it requires the
      // highest scope — a read/write/deploy token must NOT open a terminal. (The HTTP guard pipeline
      // never ran for this WS entry point, so the scope check is enforced here explicitly.)
      if (!scopeSatisfies(u.scopes ?? [], "admin")) return null;
      // The terminal is a PAT entry point outside the HTTP guard pipeline, so it must apply the SAME
      // instance-level API gating as ApiAuthGuard — otherwise the kill-switch / IP allowlist wouldn't
      // cover the most sensitive PAT capability (an interactive server shell).
      const settings = await this.instance.get();
      if (!settings.apiEnabled) return null;
      if (settings.apiAllowedIps.length > 0) {
        const ip = requestClientIp(req);
        if (!ip || !ipMatchesAllowlist(ip, settings.apiAllowedIps)) return null;
      }
      return { userId: u.userId, tokenId: u.tokenId };
    }
    let userId: string;
    try {
      const payload = await this.jwt.verifyAsync<AccessTokenPayload | { sub: string; type: string }>(token, {
        secret: this.config.get<string>("JWT_ACCESS_SECRET"),
      });
      // Accept a normal access JWT (bearer/cookie) OR a short-lived terminal ticket (subprotocol).
      if (payload.type !== "access" && payload.type !== "term_ticket") return null;
      userId = payload.sub;
    } catch {
      return null;
    }
    return (await this.sessionRestricted(userId).catch(() => true)) ? null : { userId };
  }

  /**
   * Whether a WS upgrade's Origin is allowed. Missing Origin → non-browser client (CLI/agent),
   * allowed. Present Origin → must equal the SPA origin, blocking cross-site WebSocket hijacking of
   * a cookie/ticket session from any other (even same-site sibling) origin.
   */
  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).origin === new URL(webBaseUrl(this.config)).origin;
    } catch {
      return false;
    }
  }

  private extractToken(req: IncomingMessage): string {
    // Subprotocol carries a bearer/PAT/term_ticket token; on a same-origin browser upgrade the
    // access JWT rides in the httpOnly cookie instead (JS can't set the subprotocol from a cookie).
    const header = req.headers["sec-websocket-protocol"];
    if (header) {
      const parts = (Array.isArray(header) ? header.join(",") : header)
        .split(",")
        .map((s) => s.trim());
      const idx = parts.indexOf(SUBPROTOCOL);
      if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
    }
    return parseCookies(req.headers.cookie)[TG_ACCESS] ?? "";
  }

  onModuleDestroy(): void {
    this.unsubscribe();
    this.wss?.close();
  }
}

function toSize(v: string | number | null | undefined, fallback: number): number {
  const n = typeof v === "number" ? v : parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 && n <= 1000 ? Math.floor(n) : fallback;
}
