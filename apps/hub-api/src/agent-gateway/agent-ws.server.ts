import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { randomUUID } from "node:crypto";
import { COMMAND_STATE_BUSY } from "@tugra/shared";
import { WebSocket, WebSocketServer } from "ws";
import type {
  AgentCapability,
  AgentMessage,
  CommandStateMsg,
  Fs2Fields,
  Fs2Op,
  Fs2ResultMsg,
  Fs2Scope,
  FsEntry,
  CoolifySecretClass,
  CoolifySecretRecord,
  CoolifySecretsReqMsg,
  CoolifySshFields,
  CoolifySshReqMsg,
  CoolifySshResultMsg,
  HubEndpointStateMsg,
  TermExitMsg,
  TermOutputMsg,
} from "@tugra/shared";
import { AGENT_RETURN_WINDOW_MS } from "../scheduler/agent-return";
import { sensitiveByDefault } from "./sensitive-command";
import { leaderFence } from "../ha/leader-fence";
import { PROTOCOL_VERSION, checkAgentCompat, canonicalCommand, canonicalCommandSensitive, canonicalOp, opArgsJson, AGENT_FEATURE_OP_CATALOG, agentOpFeature, agentCatalogOnlyFeature, AGENT_FEATURE_CMD_SENSITIVE, canonicalCommandCancel, canonicalCommandStatus, canonicalTermStart, canonicalLogStart, canonicalAgentUpdate, canonicalFs, canonicalLogDrains, canonicalFs2, fs2RequiredCapabilities, AGENT_FEATURE_FS2, AGENT_FEATURE_CTR_PROJECT, canonicalHubEndpoints, canonicalHubProof, canonicalCoolifySecrets, AGENT_FEATURE_COOLIFY_SECRETS, COOLIFY_SECRETS_REFUSAL_CODES, COOLIFY_SECRETS_MAX_REFS_PER_FRAME, COOLIFY_FRAME_MAX_EXP_SEC, canonicalCoolifySsh, AGENT_FEATURE_COOLIFY_SSH } from "@tugra/shared";
import { FsRemoteException } from "../files/fs-errors";
import { HubSigningService } from "./hub-signing.service";
import { AgentCatalogOnlyException, AgentUpdateRequiredException, AgentCommandTimeoutException, AgentDisconnectedException, AgentOfflineException } from "./agent-offline.exception";

/** A sink for one live container-log stream (chunks + terminal exit), keyed by streamId. */
export interface LogListener {
  onChunk(chunk: string): void;
  onExit(exitCode: number): void;
}

/**
 * The terminal gateway registers a delegate so the agent socket can relay
 * interactive-shell traffic without knowing anything about terminals.
 */
export interface TerminalDelegate {
  handleAgentTerminal(serverId: string, msg: TermOutputMsg | TermExitMsg): void;
  handleServerDisconnect(serverId: string): void;
  /** End every live session on a server whose team changed (they were authorized against the old team). */
  endServerSessions?(serverId: string): void;
}
import { MetricsService } from "../metrics/metrics.service";
import { ContainerMetricsService } from "../metrics/container-metrics.service";
import { TrafficMetricsService } from "../traffic/traffic-metrics.service";
import { ServersService } from "../servers/servers.service";
import { requestClientIp } from "../common/observed-ip";

/**
 * The most features an agent's list is read for. Each operation of the agent's catalog is one feature (`op:<name>`, appended after the
 * protocol features), so the bound leaves room for the catalog to grow; past it the ops are what is dropped, which only sends signed scripts.
 */
export const MAX_AGENT_FEATURES = 256;

/** Normalize an agent's advertised feature list (bounded, strings only). */
function featureSet(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(raw)) for (const f of raw.slice(0, MAX_AGENT_FEATURES)) if (typeof f === "string" && f.length <= 64) out.add(f);
  return out;
}

// ws keepalive sweep period. Each tick pings every socket and terminates one that didn't pong since the
// last tick — so a half-open TCP (a crashed/partitioned box that never sent a close) is detected within
// ~one interval and the server flips OFFLINE, instead of sitting ONLINE forever.
const PING_INTERVAL_MS = 30_000;
/** Consecutive sweeps without a pong before a socket is closed. One missed pong is not a dead peer: an agent far from the hub
 *  (another continent, through a CDN) can lose one in a short path blip, and closing it then drops its commands, terminals and
 *  log streams for nothing. Two in a row still finds a half-open TCP within 60-90 s. */
export const KEEPALIVE_MAX_MISSED = 2;

// Close a connection that has not authenticated within this window, so an unauthenticated peer can't camp on
// a socket (default 10s — a real agent signs the challenge in well under a second). Env-overridable.
const AUTH_DEADLINE_MS = Number(process.env.AGENT_WS_AUTH_DEADLINE_MS) || 10_000;
// Cap a single inbound frame (the ws default is 100 MiB). Generous for real agent messages (metrics, command
// output, log chunks) while denying a multi-hundred-MB frame — especially from an unauthenticated peer, whose
// only legitimate messages (enroll/auth) are tiny. Env-overridable.
const MAX_PAYLOAD_BYTES = Number(process.env.AGENT_WS_MAX_PAYLOAD_BYTES) || 64 * 1024 * 1024;

interface ConnState {
  nonce: string;
  serverId?: string;
  authed: boolean;
  remoteIp?: string | null;
  isAlive: boolean; // ws keepalive: pong flips it true; the ping sweep counts a missed one (see KEEPALIVE_MAX_MISSED)
  missedPongs?: number; // consecutive sweeps without a pong
  authTimer?: ReturnType<typeof setTimeout>; // pre-auth deadline; cleared on auth/enroll/close
  /** Per-feature flags the agent advertised in enroll/auth (e.g. cmd_journal_v1). Empty for older agents. */
  features: Set<string>;
}

/**
 * A request id is part of the bytes the hub signs and the agent verifies (`cmd\n<reqId>\n<command>…`), so it must not be able to carry the field
 * separator: a newline in it would shift the boundary between the id and the script without changing the signed bytes. UUIDs and `dep-<cuid>` are
 * what the hub uses; the agent checks the same pattern before it verifies (agent/internal/protocol ValidReqID).
 */
export const REQ_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export function assertValidReqId(reqId: unknown): asserts reqId is string {
  if (typeof reqId !== "string" || !REQ_ID_RE.test(reqId)) throw new Error("invalid request id");
}

/** Options for sendCommand beyond the positional parameters (all optional; the legacy call shape is unchanged). */
export interface SendCommandOptions {
  /** Caller-chosen reqId (must be unique per hub; used as the agent's journal key). Default: a fresh UUID. */
  reqId?: string;
  /** Mark the command `durable` so a cmd_journal_v1 agent journals it (survives a socket drop, never re-run). */
  durable?: boolean;
  /**
   * The script carries secrets: an agent that cannot create its private script file then refuses to run it rather than put it on a shell command
   * line. Left out, it is decided from the capability and the script (sensitiveByDefault); a caller that knows says so, and one that knows it is not
   * (the updater, a cleanup) says false. The flag is SIGNED (canonicalCommandSensitive). A sensitive command is REFUSED (AgentUpdateRequiredException,
   * before beforeSend and again after it) for an agent that does not advertise cmd_sensitive_v1: it is never downgraded to a plain frame.
   *
   * The other direction is deliberately left open: a command with NO flag (a plain frame, as an older hub sends, and every non-sensitive one) still
   * runs on a current agent with the old argv fallback when the private file cannot be created, because the disk cleanup that frees a full disk is
   * such a command and must run there. An older hub does not exist after an upgrade: hub and agents ship together.
   */
  sensitive?: boolean;
  /** Awaited AFTER the online + capability checks and BEFORE the frame is written; a throw aborts the send (nothing
   *  reaches the agent). Lets a caller persist the reqId with a compare-and-set so a crash can never leave a
   *  dispatched command the DB does not know about. */
  beforeSend?: (reqId: string) => Promise<void>;
}

/** What adoptCommand resolved to. */
export type AdoptedCommand =
  | { kind: "result"; exitCode: number; output: string; killed: boolean }
  | { kind: "interrupted"; output: string }
  | { kind: "unknown" }
  | { kind: "no_reply" };

/** A status lookup waiting for a window slot. `abandon` settles its promise without sending anything. */
interface QueuedLookup {
  reqId: string;
  start: () => void;
  abandon: () => void;
}

interface StatePending {
  serverId: string;
  resolve: (r: CommandStateMsg | null) => void;
  timer: NodeJS.Timeout;
}

/** How many `command_status` lookups may be outstanding per agent. The agent answers each from a bounded reply queue; a
 *  window keeps a burst of recoveries from saturating it (it would then answer `busy`). The rest wait their turn. */
export const MAX_STATE_QUERIES_IN_FLIGHT = 32;

/** Backoff between status lookups after the agent answered `busy` (it could not look right now — the command is untouched).
 *  The last step repeats until the adoption deadline. */
const BUSY_RETRY_BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000, 5_000];

/** Extra hub-side slack over the agent's own timeout for a durable command, so the agent's timeout result (a
 *  real exit code + output) arrives before the hub gives up on its own. */
export const DURABLE_TIMEOUT_SLACK_MS = 15_000;

interface Pending {
  serverId: string;
  resolve: (r: { exitCode: number; output: string }) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** The result of one file op: metadata-only listing, or an error. */
export interface FsListing {
  entries: FsEntry[];
  truncated: boolean;
}

interface FsPending {
  serverId: string;
  resolve: (r: FsListing) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface Fs2Pending {
  serverId: string;
  resolve: (r: Fs2ResultMsg) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** One sealed-secrets request in flight: records are collected until the agent's final frame. Values are sealed envelopes, never plaintext. */
interface CoolifySecretsPending {
  serverId: string;
  records: CoolifySecretRecord[];
  resolve: (r: CoolifySecretRecord[]) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface CoolifySshPending {
  serverId: string;
  resolve: (r: CoolifySshResultMsg) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** The agent refused or failed a sealed-secrets request. `code` is one of a fixed set (never agent-supplied free text). */
export class CoolifySecretsRemoteException extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "CoolifySecretsRemoteException";
  }
}

/** Most records one request may collect (a hostile agent cannot grow the hub's memory without bound). */
const COOLIFY_SECRETS_MAX_RECORDS = 5000;

/** Slack added to a coolify_ssh_req's `exp` beyond its own timeout (clock skew, queueing). */
const COOLIFY_SSH_EXP_SLACK_SEC = 120;

/** Max concurrent fs2 operations the hub keeps in flight per server (the agent caps itself at the same number). */
export const FS2_MAX_IN_FLIGHT_PER_SERVER = 4;
/** Slack added to an fs2 request's `exp` beyond its own timeout, covering clock skew and queueing. */
const FS2_EXP_SLACK_SEC = 300;

/**
 * Raw WebSocket server for agents. Agents dial OUT to /agent (zero inbound port
 * on managed servers). Protocol is the JSON contract in @tugra/shared.
 * Also sends commands to agents (bulk ops / exec) and correlates results.
 */
/**
 * What this hub does that an agent may rely on, sent with enrolled/auth_ok (an older agent ignores it):
 *  - traffic_window_ids: a traffic window with an id is counted once (TrafficWindowReceipt), so the agent may resend one it is
 *    not sure arrived instead of dropping it.
 */
export const HUB_FEATURES = ["traffic_window_ids"];

@Injectable()
export class AgentWsServer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AgentWsServer.name);
  private wss?: WebSocketServer;
  private pingTimer?: ReturnType<typeof setInterval>;
  private readonly state = new WeakMap<WebSocket, ConnState>();
  private readonly sockets = new Map<string, WebSocket>(); // serverId → socket
  private readonly pending = new Map<string, Pending>(); // reqId → resolver
  private readonly fsPending = new Map<string, FsPending>(); // reqId → file-op resolver
  private readonly fs2Pending = new Map<string, Fs2Pending>(); // reqId → fs2 (write-capable file op) resolver
  private readonly cooSshPending = new Map<string, CoolifySshPending>(); // reqId → coolify_ssh_req (agent install over SSH) resolver
  private readonly fs2Reserved = new Map<string, number>(); // serverId → slots held ahead of a send (see reserveFs2)
  private readonly coolifySecretsPending = new Map<string, CoolifySecretsPending>(); // reqId → sealed-secrets collector
  private readonly statePending = new Map<string, StatePending>(); // reqId → command_status resolver
  private readonly stateInflight = new Map<string, number>(); // serverId → command_status lookups awaiting an answer (≤ MAX_STATE_QUERIES_IN_FLIGHT)
  private readonly stateQueue = new Map<string, QueuedLookup[]>(); // serverId → lookups waiting for a free slot (FIFO)
  private readonly chunkListeners = new Map<string, (chunk: string) => void>(); // reqId → live log sink
  private readonly logListeners = new Map<string, LogListener>(); // streamId → live container-log sink
  private readonly logStreamsByServer = new Map<string, Set<string>>(); // serverId → streamIds (disconnect teardown)
  private startedAt = Date.now();
  private terminalDelegate?: TerminalDelegate;
  // Called when a server comes online so log-drain config can be (re)pushed.
  private logDrainProvider?: (serverId: string) => void;
  // Receives an authed agent's drain_status (D7): serverId comes from the socket, never from the message body.
  private drainStatusSink?: (serverId: string, drains: unknown) => void;
  // Called when a server's agent (re)connects so its QUEUED deploys can be re-driven now that the agent is
  // online again (a hub restart no longer drops queued deploys). Mirrors logDrainProvider's on-online
  // piggyback; invoked AFTER this.sockets.set(...), so isOnline(serverId) is already true in the callback.
  private deployReDriveProvider?: (serverId: string) => void;
  // Hub endpoint list (hub_endpoints_v1): invoked on every (re)connect so the current signed list can be pushed, and with an
  // agent's hub_endpoint_state report. serverId always comes from the authenticated socket, never the message body.
  private hubEndpointsOnConnect?: (serverId: string) => void;
  private hubEndpointStateSink?: (serverId: string, msg: HubEndpointStateMsg) => void;

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly servers: ServersService,
    private readonly metrics: MetricsService,
    private readonly containerMetrics: ContainerMetricsService,
    private readonly hubSign: HubSigningService,
    private readonly traffic: TrafficMetricsService,
  ) {}

  onApplicationBootstrap(): void {
    this.startedAt = Date.now();
    const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer();
    if (!httpServer) {
      this.logger.warn("no http server; agent WS not started");
      return;
    }
    // noServer + manual upgrade routing so a second WS server (the terminal
    // gateway) can share this HTTP server without ws aborting each other's
    // handshakes (two {server,path} servers destroy non-matching upgrades).
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
    this.wss.on("connection", (socket: WebSocket, req: import("node:http").IncomingMessage) =>
      this.onConnection(socket, req),
    );
    httpServer.on("upgrade", (req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
      const pathname = new URL(req.url ?? "", "ws://localhost").pathname;
      if (pathname !== "/agent") return;
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.wss!.emit("connection", ws, req));
    });
    this.logger.log("agent WS listening on /agent");
    // Push a server's granted capabilities to its connected agent whenever they change, so the
    // agent's fail-closed allowlist updates live (no re-enrollment). On (re)connect the set is
    // (re)sent inside enrolled/auth_ok above. Registered here to avoid a servers→agentWs require
    // cycle (agentWs already depends on servers; servers just holds the callback).
    this.servers.setCapabilityPusher((serverId, capabilities) => {
      this.sendToAgent(serverId, { type: "capabilities", capabilities });
      // Log drains are gated on the `logs` capability: re-drive them after every change so a revoke is
      // reflected (the agent clears its v2 sinks) and a re-grant restores them.
      this.logDrainProvider?.(serverId);
    });

    // A server moved to another team: cut the live sessions that were authorized against the OLD team (host
    // terminals, log streams). The agent socket stays up — it is keyed by server id, not by team.
    this.servers.setTeamChangeListener((serverId) => {
      this.terminalDelegate?.endServerSessions?.(serverId);
      this.failLogStreamsFor(serverId);
    });

    // ws keepalive: ping every socket each interval; terminate one that didn't pong since the last tick.
    // terminate() fires `close`, which runs the same teardown as a graceful drop (markOffline + reject
    // pending), so a half-open connection can no longer leave a server stuck ONLINE.
    this.pingTimer = setInterval(() => this.keepaliveSweep(), PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  /** One keepalive tick: terminate any socket that didn't pong since the last tick (dead / half-open),
   *  otherwise mark it pending-pong and ping it. Extracted so it is unit-testable without a timer. */
  keepaliveSweep(): void {
    for (const socket of this.wss?.clients ?? []) {
      const st = this.state.get(socket);
      if (!st) {
        socket.terminate();
        continue;
      }
      if (st.isAlive === false) {
        const missed = (st.missedPongs ?? 0) + 1;
        st.missedPongs = missed;
        if (missed >= KEEPALIVE_MAX_MISSED) {
          this.logger.warn(`agent ${st.serverId ?? st.remoteIp ?? "?"}: no pong for ${missed} keepalive sweeps (${(missed * PING_INTERVAL_MS) / 1000} s), closing the socket`);
          socket.terminate();
          continue;
        }
      } else {
        st.missedPongs = 0;
      }
      st.isAlive = false;
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }
  }

  /** Close a socket that is still unauthenticated when the handshake deadline fires. Extracted so the
   *  decision is unit-testable without a real timer (mirrors keepaliveSweep). */
  closeIfUnauthed(socket: WebSocket): void {
    const st = this.state.get(socket);
    if (!st || st.authed) return;
    this.logger.warn(`agent handshake timeout from ${st.remoteIp ?? "?"} — closing unauthenticated socket`);
    try {
      socket.close(1008, "auth timeout");
    } catch {
      socket.terminate();
    }
  }

  private clearAuthTimer(st: ConnState): void {
    if (st.authTimer) {
      clearTimeout(st.authTimer);
      st.authTimer = undefined;
    }
  }

  private onConnection(socket: WebSocket, req?: import("node:http").IncomingMessage): void {
    const nonce = randomUUID();
    // Trust X-Forwarded-For (and, in Cloudflare mode, a verified CF-Connecting-IP) only when the hub is explicitly
    // behind a reverse proxy; otherwise the raw TCP peer address (which an agent cannot spoof) is used.
    const remoteIp = requestClientIp(req);
    // Close the socket if it hasn't authenticated by the deadline (an unauthenticated peer can otherwise
    // hold a connection open indefinitely). Cleared on successful enroll/auth and on close.
    const authTimer = setTimeout(() => this.closeIfUnauthed(socket), AUTH_DEADLINE_MS);
    authTimer.unref?.();
    this.state.set(socket, { nonce, authed: false, remoteIp, isAlive: true, authTimer, features: new Set() });
    this.send(socket, { type: "challenge", nonce });

    // ws keepalive: a pong marks the socket alive again for the next sweep (see startKeepalive).
    socket.on("pong", () => {
      const s = this.state.get(socket);
      if (s) {
        s.isAlive = true;
        s.missedPongs = 0;
      }
    });
    socket.on("message", (raw) => void this.onMessage(socket, raw.toString()));
    socket.on("close", () => {
      const st = this.state.get(socket);
      if (st) this.clearAuthTimer(st);
      // Act ONLY if this socket is still the CURRENT connection for the server. A superseded socket's late
      // close (e.g. a half-open connection the keepalive terminates ~60s after the agent already reconnected
      // on a fresh socket) must NOT flip a live agent OFFLINE, nor reject the NEW socket's pending commands /
      // kill its terminals. The replaced socket's own resources were already torn down at supersede time.
      if (st?.authed && st.serverId && this.sockets.get(st.serverId) === socket) {
        this.sockets.delete(st.serverId);
        this.rejectPendingFor(st.serverId);
        this.failLogStreamsFor(st.serverId);
        this.terminalDelegate?.handleServerDisconnect(st.serverId);
        void this.servers.markOffline(st.serverId);
      }
    });
    socket.on("error", () => undefined);
  }

  private async onMessage(socket: WebSocket, raw: string): Promise<void> {
    const st = this.state.get(socket);
    if (!st) return;

    let msg: AgentMessage;
    try {
      msg = JSON.parse(raw) as AgentMessage;
    } catch {
      return this.fail(socket, "bad json");
    }

    try {
      switch (msg.type) {
        case "enroll": {
          // Compatibility gate BEFORE enroll so an incompatible agent never consumes its one-time token.
          if (this.rejectedForCompat(socket, msg.protocol, msg.agentVersion, `enroll from ${st.remoteIp ?? "?"}`)) return;
          const { serverId, seal } = await this.servers.enroll({
            token: msg.token,
            publicKey: msg.publicKey,
            agentVersion: msg.agentVersion,
            hostname: msg.hostname,
            observedIp: st.remoteIp,
          });
          st.serverId = serverId;
          st.authed = true;
          st.features = featureSet(msg.features);
          this.clearAuthTimer(st);
          this.adoptSocket(serverId, socket);
          // Re-assert ONLINE on the live socket: if a prior socket closed during the enroll/auth await, its
          // close handler may have landed markOffline AFTER the status write — heal it immediately (conditional,
          // no notification) rather than waiting for the next heartbeat.
          await this.servers.healOnline(serverId, { force: true });
          this.send(socket, {
            type: "enrolled",
            serverId,
            seal,
            hubKey: this.hubSign.publicKeySpkiBase64,
            ...this.hubProofFor(st, msg.hubNonce),
            capabilities: await this.servers.grantedCapabilities(serverId),
            hubFeatures: HUB_FEATURES,
          });
          this.logDrainProvider?.(serverId);
          this.deployReDriveProvider?.(serverId);
          this.hubEndpointsOnConnect?.(serverId);
          return;
        }
        case "auth": {
          // Compatibility gate BEFORE authenticate so an incompatible agent never flips the server ONLINE.
          // serverId is attacker-controlled on an unauthenticated socket — bound it before it reaches the log.
          if (this.rejectedForCompat(socket, msg.protocol, msg.agentVersion, `auth for server ${String(msg.serverId).slice(0, 64).replace(/[^\x20-\x7e]/g, "?")}`)) return;
          const res = await this.servers.authenticate(
            msg.serverId,
            st.nonce,
            msg.signature,
            st.remoteIp,
            msg.agentVersion,
          );
          if (res !== "ok") {
            // Only "unknown" (the server row is gone / never enrolled) tells the agent to re-enroll; a
            // bad signature on a known server is a generic rejection so the agent keeps its identity.
            if (res === "unknown") return this.fail(socket, "reenroll", "reenroll");
            // Surface a persistent bad-signature (e.g. a key/volume restored from a different server):
            // the agent keeps retrying with the same bad key, so without this the server just shows
            // OFFLINE with no hint why.
            this.logger.warn(`agent auth rejected (bad signature) for server ${msg.serverId} from ${st.remoteIp ?? "?"}`);
            return this.fail(socket, "auth failed");
          }
          st.serverId = msg.serverId;
          st.authed = true;
          st.features = featureSet(msg.features);
          this.clearAuthTimer(st);
          this.adoptSocket(msg.serverId, socket);
          // Re-assert ONLINE on the live socket (see the enroll path): a prior socket closing during the auth
          // await could otherwise land markOffline after authenticate's markOnline, leaving a live agent OFFLINE.
          await this.servers.healOnline(msg.serverId, { force: true });
          this.send(socket, {
            type: "auth_ok",
            serverId: msg.serverId,
            hubKey: this.hubSign.publicKeySpkiBase64,
            ...this.hubProofFor(st, msg.hubNonce),
            capabilities: await this.servers.grantedCapabilities(msg.serverId),
            hubFeatures: HUB_FEATURES,
          });
          this.logDrainProvider?.(msg.serverId);
          this.deployReDriveProvider?.(msg.serverId);
          this.hubEndpointsOnConnect?.(msg.serverId);
          return;
        }
        case "metrics": {
          if (!st.authed || !st.serverId) return this.fail(socket, "not authed");
          await this.metrics.ingest(st.serverId, msg.sample);
          return;
        }
        case "container_metrics": {
          if (!st.authed || !st.serverId) return this.fail(socket, "not authed");
          await this.containerMetrics.ingest(st.serverId, msg);
          return;
        }
        case "traffic_metrics": {
          if (!st.authed || !st.serverId) return this.fail(socket, "not authed");
          // serverId is the authenticated socket's, never the message body's. ingest() never throws.
          await this.traffic.ingest(st.serverId, msg);
          return;
        }
        case "drain_status": {
          if (!st.authed || !st.serverId) return; // ignored (not authed)
          this.drainStatusSink?.(st.serverId, (msg as { drains?: unknown }).drains);
          return;
        }
        case "hub_endpoint_state": {
          if (!st.authed || !st.serverId) return;
          this.hubEndpointStateSink?.(st.serverId, msg);
          return;
        }
        case "heartbeat": {
          // Only the current socket's heartbeat counts. Touch lastSeenAt (in memory; flushed in one batched
          // statement every 30 s, display only: liveness is the socket's ping/pong), and self-heal a stale
          // status: if a live agent socket exists but the row is not ONLINE (a reconnect race or a hub restart
          // left it OFFLINE), flip it back — no server_online notification (reconciling truth, not a real edge).
          // healOnline is free in steady state (confirmed ONLINE in memory); a markOffline clears that.
          if (st.authed && st.serverId && this.sockets.get(st.serverId) === socket) {
            await this.servers.touch(st.serverId);
            // Re-check AFTER the touch round-trip: if this socket closed meanwhile, its close handler already
            // ran markOffline — healing unconditionally would resurrect a now-dead server (no socket, nothing
            // to re-correct it, no lastSeenAt sweeper). Only heal while we are still the current socket.
            if (this.sockets.get(st.serverId) === socket) await this.servers.healOnline(st.serverId);
          }
          return;
        }
        case "host_info": {
          if (!st.authed || !st.serverId) return this.fail(socket, "not authed");
          await this.servers.saveHostInfo(st.serverId, msg.info);
          return;
        }
        case "command_log": {
          // Bound like command_result: only the authed socket of the server the command was sent to may feed its
          // live log (deploy reqIds are now predictable `dep-<id>`, so an unbound sink would let any socket inject
          // lines — including fake TUGRA markers — into another server's deploy stream).
          if (!st.authed || !st.serverId) return;
          const p = this.pending.get(msg.reqId);
          if (!p || p.serverId !== st.serverId) return;
          this.chunkListeners.get(msg.reqId)?.(msg.chunk);
          return;
        }
        case "term_output":
        case "term_exit": {
          if (st.authed && st.serverId) {
            this.terminalDelegate?.handleAgentTerminal(st.serverId, msg);
          }
          return;
        }
        // a stream answers only from the server it was started on (another agent that learnt the id cannot write into it)
        case "log_chunk": {
          if (st.authed && st.serverId && this.logStreamsByServer.get(st.serverId)?.has(msg.streamId)) this.logListeners.get(msg.streamId)?.onChunk(msg.chunk);
          return;
        }
        case "log_exit": {
          if (st.authed && st.serverId && this.logStreamsByServer.get(st.serverId)?.has(msg.streamId)) this.logListeners.get(msg.streamId)?.onExit(msg.exitCode);
          return;
        }
        case "command_result": {
          // Only the authed socket of the server the command was sent to may resolve it (fs_result isolation):
          // a reply relayed by a different agent must never settle another server's command.
          if (!st.authed || !st.serverId) return;
          const p = this.pending.get(msg.reqId);
          if (p && p.serverId === st.serverId) {
            clearTimeout(p.timer);
            this.pending.delete(msg.reqId);
            this.chunkListeners.delete(msg.reqId);
            p.resolve({ exitCode: msg.exitCode, output: msg.output });
          }
          return;
        }
        case "command_state": {
          if (!st.authed || !st.serverId) return;
          const p = this.statePending.get(msg.reqId);
          if (!p || p.serverId !== st.serverId) return;
          clearTimeout(p.timer);
          this.statePending.delete(msg.reqId);
          this.releaseStateSlot(st.serverId);
          p.resolve(msg);
          return;
        }
        case "agent_update_result": {
          // Pre-handoff self-update outcome (best-effort log). Success is observed via the reconnect's
          // refreshed agentVersion, not here — so we only surface early failures for diagnostics.
          if (!msg.ok) {
            this.logger.warn(
              `agent ${st.serverId} self-update to ${msg.targetVersion} failed at ${msg.phase}: ${msg.error ?? ""}`,
            );
            // Recorded so the update stops counting as in flight and the panel says why (only for an update the hub sent).
            if (st.authed && st.serverId && msg.phase !== "noop") {
              void this.servers
                .recordAgentUpdateFailure(st.serverId, { to: msg.targetVersion, phase: msg.phase, error: msg.error ?? "" })
                .catch((e) => this.logger.warn(`could not record the failed agent update of ${st.serverId}: ${e instanceof Error ? e.message : e}`));
            }
          }
          return;
        }
        case "fs_result": {
          // Only accept a reply on an authed socket, and only for a request WE registered for THIS server
          // (a reply from a different agent must never resolve another's pending file op).
          if (!st.authed || !st.serverId) return;
          const p = this.fsPending.get(msg.reqId);
          if (!p || p.serverId !== st.serverId) return;
          clearTimeout(p.timer);
          this.fsPending.delete(msg.reqId);
          if (msg.ok) {
            p.resolve({ entries: msg.entries ?? [], truncated: msg.truncated ?? false });
          } else {
            p.reject(new Error(msg.error || "file operation failed"));
          }
          return;
        }
        case "fs2_result": {
          // Same rule as fs_result: only from the authed socket that OWNS the pending request's server.
          if (!st.authed || !st.serverId) return;
          const p = this.fs2Pending.get(msg.reqId);
          if (!p || p.serverId !== st.serverId) return;
          clearTimeout(p.timer);
          this.fs2Pending.delete(msg.reqId);
          if (msg.ok) p.resolve(msg);
          else p.reject(new FsRemoteException(msg.code, msg.error));
          return;
        }
        case "coolify_secrets_result": {
          // Only from the authed socket of the server the request went to, like fs2_result. Nothing here is logged or parsed: the records
          // are relayed to the waiting caller exactly as they came (envelopes or fixed codes).
          if (!st.authed || !st.serverId) return;
          this.onCoolifySecretsResult(st.serverId, msg);
          return;
        }
        case "coolify_ssh_result": {
          // Same rule as fs2_result: only from the authed socket that OWNS the pending request's server. Never logged: it carries facts only.
          if (!st.authed || !st.serverId) return;
          const p = this.cooSshPending.get(msg.reqId);
          if (!p || p.serverId !== st.serverId) return;
          clearTimeout(p.timer);
          this.cooSshPending.delete(msg.reqId);
          p.resolve(msg);
          return;
        }
        default:
          return;
      }
    } catch {
      return this.fail(socket, "rejected");
    }
  }

  /**
   * Send a command to a connected agent and await its result. When onChunk is
   * given, the agent's live command_log chunks are delivered to it as they
   * arrive (used for streaming build logs).
   */
  async sendCommand(
    serverId: string,
    command: string,
    capability: AgentCapability,
    timeoutMs = 20_000,
    onChunk?: (chunk: string) => void,
    onStart?: (reqId: string) => void,
    opts: SendCommandOptions = {},
  ): Promise<{ exitCode: number; output: string }> {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      // Typed so an HTTP-reached caller gets a clean 503 (not a masked 500). Still an Error whose
      // message contains "offline", so catch/message callers and schedulers are unaffected.
      throw new AgentOfflineException();
    }
    // Hub-side capability grant check BEFORE signing: never sign a command for a capability the
    // server hasn't been granted.
    if (!(await this.isCapabilityGranted(serverId, capability))) {
      throw new ForbiddenException(`capability "${capability}" is not granted for this server`);
    }
    // The server takes catalog operations only under this capability: say so instead of sending what its agent will refuse.
    if (this.agentSupports(serverId, agentCatalogOnlyFeature(capability))) throw new AgentCatalogOnlyException(capability);
    const reqId = opts.reqId ?? randomUUID();
    assertValidReqId(reqId);
    if (this.pending.has(reqId)) throw new Error(`a command with reqId ${reqId} is already in flight`);
    // A command that carries secrets goes only to an agent that can keep it off a shell command line: refuse BEFORE anything is persisted or sent.
    const sensitive = opts.sensitive ?? sensitiveByDefault(command, capability);
    if (sensitive && !this.agentSupports(serverId, AGENT_FEATURE_CMD_SENSITIVE)) throw new AgentUpdateRequiredException();
    // Persist-before-send hook (durable deploys): a throw here aborts BEFORE anything reaches the agent, so a
    // crash can never leave a dispatched command the DB does not know about.
    if (opts.beforeSend) await opts.beforeSend(reqId);
    // Re-check the socket: the await above may have outlived the connection (and the agent that reconnected may be an older one).
    const live = this.sockets.get(serverId);
    if (!live || live.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    if (sensitive && !this.agentSupports(serverId, AGENT_FEATURE_CMD_SENSITIVE)) throw new AgentUpdateRequiredException();
    const durable = opts.durable === true;
    const hubTimeoutMs = durable ? timeoutMs + DURABLE_TIMEOUT_SLACK_MS : timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        this.chunkListeners.delete(reqId);
        reject(new AgentCommandTimeoutException("command timed out"));
      }, hubTimeoutMs);
      // Don't let a stray command timer keep the process alive (clean teardown).
      timer.unref?.();
      this.pending.set(reqId, { serverId, resolve, reject, timer });
      if (onChunk) this.chunkListeners.set(reqId, onChunk);
      this.send(live, this.signOutbound({ type: "command", reqId, command, timeoutMs, capability, ...(durable ? { durable: true } : {}), ...(sensitive ? { sensitive: true } : {}) }));
      // Expose the reqId to the caller AFTER the command is on the wire, so a cancel can target it.
      onStart?.(reqId);
    });
  }

  /**
   * Protocol v3: run an operation of the agent's closed catalog (the agent builds the script from these arguments). Only for an agent that
   * advertises the operation (supportsOp); the same capability grant, request tracking and result as sendCommand. Not durable, not sensitive:
   * a catalog operation carries no secret and is not journaled.
   */
  async sendOp(serverId: string, op: string, args: Readonly<Record<string, string>>, capability: AgentCapability, timeoutMs = 20_000, onChunk?: (chunk: string) => void): Promise<{ exitCode: number; output: string }> {
    if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/.test(op) || op.length > 64) throw new Error(`invalid operation name ${op}`);
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    if (!this.supportsOp(serverId, op)) throw new AgentUpdateRequiredException();
    if (!(await this.isCapabilityGranted(serverId, capability))) throw new ForbiddenException(`capability "${capability}" is not granted for this server`);
    const live = this.sockets.get(serverId);
    if (!live || live.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    const reqId = randomUUID();
    const argsJson = opArgsJson(args);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        this.chunkListeners.delete(reqId);
        reject(new AgentCommandTimeoutException("command timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, { serverId, resolve, reject, timer });
      if (onChunk) this.chunkListeners.set(reqId, onChunk);
      this.send(live, this.signOutbound({ type: "op", reqId, op, args: argsJson, timeoutMs, capability }));
    });
  }

  /** Does the connected agent run this catalog operation (protocol v3)? False for an older agent: the caller sends the signed script. */
  supportsOp(serverId: string, op: string): boolean {
    return this.agentSupports(serverId, AGENT_FEATURE_OP_CATALOG) && this.agentSupports(serverId, agentOpFeature(op));
  }

  /** Does the connected agent for this server advertise a feature flag (e.g. cmd_journal_v1)? False when offline
   *  or for an older agent that sent none — callers then take the legacy path. */
  agentSupports(serverId: string, feature: string): boolean {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    return this.state.get(socket)?.features.has(feature) ?? false;
  }

  /**
   * Ask a cmd_journal_v1 agent what happened to a durable command (signed command_status → command_state). Resolves
   * null when the agent does not answer within timeoutMs (an old agent ignores the unknown type) and rejects with
   * AgentDisconnectedException if its socket drops meanwhile. Read-only: the agent never re-runs anything.
   */
  queryCommand(serverId: string, reqId: string, timeoutMs = 10_000): Promise<CommandStateMsg | null> {
    assertValidReqId(reqId);
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    return new Promise<CommandStateMsg | null>((resolve) => {
      // At most MAX_STATE_QUERIES_IN_FLIGHT outstanding per agent; the timeout starts when the lookup is actually sent.
      this.takeStateSlot(serverId, reqId, () => {
        const sock = this.sockets.get(serverId);
        if (!sock || sock.readyState !== WebSocket.OPEN) {
          this.releaseStateSlot(serverId);
          resolve(null); // the connection went away while this lookup waited its turn; the caller's own pending carries the drop
          return;
        }
        const prev = this.statePending.get(reqId);
        if (prev) {
          clearTimeout(prev.timer);
          this.releaseStateSlot(prev.serverId);
          prev.resolve(null);
        }
        const timer = setTimeout(() => {
          if (this.statePending.get(reqId)?.timer === timer) {
            this.statePending.delete(reqId);
            this.releaseStateSlot(serverId);
          }
          resolve(null);
        }, timeoutMs);
        timer.unref?.();
        this.statePending.set(reqId, { serverId, resolve, timer });
        this.send(sock, this.signOutbound({ type: "command_status", reqId }));
      }, () => resolve(null));
    });
  }

  private takeStateSlot(serverId: string, reqId: string, start: () => void, abandon: () => void): void {
    const n = this.stateInflight.get(serverId) ?? 0;
    if (n < MAX_STATE_QUERIES_IN_FLIGHT) {
      this.stateInflight.set(serverId, n + 1);
      start();
      return;
    }
    const q = this.stateQueue.get(serverId) ?? [];
    q.push({ reqId, start, abandon }); // the slot is handed to it by releaseStateSlot (the count stays)
    this.stateQueue.set(serverId, q);
  }

  private releaseStateSlot(serverId: string): void {
    const q = this.stateQueue.get(serverId);
    const next = q?.shift();
    if (q && q.length === 0) this.stateQueue.delete(serverId);
    if (next) {
      next.start();
      return;
    }
    const n = (this.stateInflight.get(serverId) ?? 1) - 1;
    if (n <= 0) this.stateInflight.delete(serverId);
    else this.stateInflight.set(serverId, n);
  }

  /**
   * Adopt a durable command another hub process dispatched: register the result/chunk listeners FIRST (so a
   * command_result racing the status query is never lost), ask the agent for its state, then either return the
   * journaled result (done), await the live command_result until `deadlineMs` (running), or report that the
   * outcome cannot be known (interrupted / unknown / no reply from an old agent). Rejects with
   * AgentDisconnectedException if the agent drops while we wait, so the caller can release the lease again.
   */
  async adoptCommand(serverId: string, reqId: string, onChunk: (chunk: string) => void, deadlineMs: number): Promise<AdoptedCommand> {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    if (this.pending.has(reqId)) throw new Error(`a command with reqId ${reqId} is already in flight`);
    let settle!: (r: AdoptedCommand) => void;
    let fail!: (e: Error) => void;
    const outcome = new Promise<AdoptedCommand>((res, rej) => {
      settle = res;
      fail = rej;
    });
    const timer = setTimeout(() => {
      this.pending.delete(reqId);
      this.chunkListeners.delete(reqId);
      settle({ kind: "no_reply" });
    }, Math.max(1_000, deadlineMs));
    timer.unref?.();
    // The pending entry resolves on the LIVE command_result (running case). Its killed flag is unknown on that
    // path (the live frame has none), so a follow-up status query fills it in below.
    this.pending.set(reqId, {
      serverId,
      resolve: ({ exitCode, output }) => void this.finishAdopted(serverId, reqId, exitCode, output).then(settle, fail),
      reject: fail,
      timer,
    });
    this.chunkListeners.set(reqId, onChunk);
    // Race the status query against the live outcome: a command_result (or a drop / the deadline) that lands
    // while we ask must win immediately rather than wait out the query timer.
    type Step = { t: "state"; s: CommandStateMsg | null } | { t: "out"; o: AdoptedCommand } | { t: "err"; e: unknown };
    const asOutcome = (): Promise<Step> =>
      outcome.then(
        (o): Step => ({ t: "out", o }),
        (e): Step => ({ t: "err", e }),
      );
    for (let attempt = 0; ; attempt++) {
      const step: Step = await Promise.race([
        this.queryCommand(serverId, reqId).then(
          (s): Step => ({ t: "state", s }),
          (e): Step => ({ t: "err", e }),
        ),
        asOutcome(),
      ]);
      if (step.t === "out") {
        this.dropStatePending(reqId);
        return step.o;
      }
      if (step.t === "err") {
        this.dropPending(reqId);
        this.dropStatePending(reqId);
        throw step.e;
      }
      const state = step.s;
      if (!this.pending.has(reqId)) return outcome; // the live result already landed while we asked
      if (!state) {
        this.dropPending(reqId);
        return { kind: "no_reply" };
      }
      switch (state.state) {
        case "done":
          this.dropPending(reqId);
          return { kind: "result", exitCode: state.exitCode ?? -1, output: state.output ?? "", killed: state.killed === true };
        case "running":
          // Seed the live stream with what ran so far, then wait for command_result (or the deadline / a drop).
          if (state.output) onChunk(state.output);
          return outcome;
        case "interrupted":
          this.dropPending(reqId);
          return { kind: "interrupted", output: state.output ?? "" };
        case COMMAND_STATE_BUSY: {
          // The agent could not look the command up right now (its reply queue is saturated). That says NOTHING about the
          // command: keep the live result listener registered and ask again after a backoff — until the live result
          // arrives, the lookup answers, or the adoption deadline (the pending timer) ends it as a no-reply. Never "unknown".
          const wait = BUSY_RETRY_BACKOFF_MS[Math.min(attempt, BUSY_RETRY_BACKOFF_MS.length - 1)];
          let nap: NodeJS.Timeout | undefined;
          const napped = new Promise<Step | null>((res) => {
            nap = setTimeout(() => res(null), wait);
            nap.unref?.();
          });
          const next = await Promise.race([napped, asOutcome()]);
          clearTimeout(nap);
          if (next === null) continue; // time to ask again
          if (next.t === "out") return next.o;
          if (next.t === "err") {
            this.dropPending(reqId);
            throw next.e;
          }
          continue;
        }
        default:
          this.dropPending(reqId);
          return { kind: "unknown" };
      }
    }
  }

  /** After a live command_result during adoption, ask the journal whether it was a cancel kill (best-effort). */
  private async finishAdopted(serverId: string, reqId: string, exitCode: number, output: string): Promise<AdoptedCommand> {
    let killed = false;
    if (exitCode !== 0) {
      try {
        const st = await this.queryCommand(serverId, reqId, 5_000);
        killed = st?.state === "done" && st.killed === true;
      } catch {
        /* best-effort: a drop here leaves killed=false (FAILED, never a false CANCELLED) */
      }
    }
    return { kind: "result", exitCode, output, killed };
  }

  private dropStatePending(reqId: string): void {
    // A lookup of this caller that is still WAITING for a slot is abandoned with it: it must never be sent later (it would take a
    // window slot for an answer nobody reads).
    for (const [serverId, q] of this.stateQueue) {
      const kept = q.filter((l) => l.reqId !== reqId);
      for (const gone of q) if (gone.reqId === reqId) gone.abandon();
      if (kept.length === 0) this.stateQueue.delete(serverId);
      else if (kept.length !== q.length) this.stateQueue.set(serverId, kept);
    }
    const p = this.statePending.get(reqId);
    if (p) {
      clearTimeout(p.timer);
      this.statePending.delete(reqId);
      this.releaseStateSlot(p.serverId);
    }
  }

  private dropPending(reqId: string): void {
    const p = this.pending.get(reqId);
    if (p) clearTimeout(p.timer);
    this.pending.delete(reqId);
    this.chunkListeners.delete(reqId);
  }

  /** Cancel an in-flight command by reqId — signs a `command_cancel` the agent verifies, then kills that
   *  command's process group. Best-effort + fire-and-forget: the original command's `command_result` still
   *  arrives (with a non-zero exit) and resolves its sendCommand promise. Returns false (no-op) if the agent is
   *  offline, so a caller that needs the kill to have been delivered can refuse instead of pretending. */
  cancelCommand(serverId: string, reqId: string): boolean {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    this.send(socket, this.signOutbound({ type: "command_cancel", reqId }));
    return true;
  }

  /**
   * Send a signed file operation to a connected agent and await its result. Fail-closed on
   * the "files" capability: never sign an fs_req for a server that hasn't been granted it. The agent runs
   * the op inside a sandboxed, read-only helper container; this only ever returns metadata, never content.
   */
  async sendFsReq(serverId: string, op: "list", volume: string, path: string, timeoutMs = 35_000): Promise<FsListing> {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new AgentOfflineException();
    }
    const capability: AgentCapability = "files";
    if (!(await this.isCapabilityGranted(serverId, capability))) {
      throw new ForbiddenException(`capability "${capability}" is not granted for this server`);
    }
    const reqId = randomUUID();
    return new Promise<FsListing>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fsPending.delete(reqId);
        reject(new AgentCommandTimeoutException("file operation timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.fsPending.set(reqId, { serverId, resolve, reject, timer });
      this.send(socket, this.signOutbound({ type: "fs_req", reqId, op, volume, path, capability }));
    });
  }

  /**
   * The checks every fs2 request must pass BEFORE anything is signed (and, for an upload, before its body is read):
   * the agent is online, it speaks fs2_v1, and EVERY capability in the (scope, op) set is granted. Returns that
   * set (the last element is the signed capability).
   */
  async assertFs2Ready(serverId: string, scope: Fs2Scope, op: Fs2Op): Promise<AgentCapability[]> {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    if (!this.agentSupports(serverId, AGENT_FEATURE_FS2)) {
      throw new HttpException(
        { statusCode: 409, code: "agent_too_old", message: "this server's agent is too old for file writes — update the agent" },
        409,
      );
    }
    const required = fs2RequiredCapabilities(scope, op);
    if (required.length === 0) throw new HttpException({ statusCode: 400, code: "bad_request", message: "unsupported file operation" }, 400);
    for (const capability of required) {
      if (!(await this.isCapabilityGranted(serverId, capability))) {
        throw new ForbiddenException({
          statusCode: 403,
          message: `capability "${capability}" is not granted for this server`,
          code: "capability_not_granted",
          capability,
          serverId,
        });
      }
    }
    return required;
  }

  /** 409 `agent_too_old` unless this server's agent can check a container's compose project. */
  assertCtrProjectReady(serverId: string): void {
    if (!this.agentSupports(serverId, AGENT_FEATURE_CTR_PROJECT)) {
      throw new HttpException(
        { statusCode: 409, code: "agent_too_old", message: "this server's agent is too old for the files of this container — update the agent" },
        409,
      );
    }
  }

  /** Number of fs2 operations currently awaiting an agent reply for this server. */
  fs2InFlight(serverId: string): number {
    let n = 0;
    for (const p of this.fs2Pending.values()) if (p.serverId === serverId) n++;
    return n;
  }

  /**
   * Hold one of the per-server fs2 slots BEFORE a long, expensive step (an upload body being staged), so the request
   * is refused with 429 `busy` up front instead of after the whole body has been received. Returns an idempotent
   * release; pass it to `sendFs2` (which converts the reservation into its pending entry) or call it on failure.
   */
  reserveFs2(serverId: string): () => void {
    if (this.fs2InFlight(serverId) + (this.fs2Reserved.get(serverId) ?? 0) >= FS2_MAX_IN_FLIGHT_PER_SERVER) {
      throw new HttpException({ statusCode: 429, code: "busy", message: "too many file operations in flight for this server" }, 429);
    }
    this.fs2Reserved.set(serverId, (this.fs2Reserved.get(serverId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.fs2Reserved.get(serverId) ?? 1) - 1;
      if (left <= 0) this.fs2Reserved.delete(serverId);
      else this.fs2Reserved.set(serverId, left);
    };
  }

  /**
   * Send a signed fs2 file operation (write-capable volume ops and container-filesystem ops) and await its
   * result. Order: online -> fs2_v1 -> every required capability -> per-server in-flight cap -> sign (with an
   * `exp`) -> send. A failed op rejects with FsRemoteException(code), a drop with AgentDisconnectedException, a
   * deadline with AgentCommandTimeoutException.
   */
  async sendFs2(
    serverId: string,
    req: Omit<Fs2Fields, "reqId" | "exp" | "capability" | "timeoutMs">,
    timeoutMs: number,
    opts: { reservation?: () => void } = {},
  ): Promise<Fs2ResultMsg> {
    const required = await this.assertFs2Ready(serverId, req.scope, req.op);
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException(); // the await above may have outlived it
    // An agent without the flag signs-checks the frame without this field and drops it silently.
    if (req.composeProject) this.assertCtrProjectReady(serverId);
    // A caller that reserved a slot up front (reserveFs2) was already admitted; everyone else is checked here.
    if (!opts.reservation && this.fs2InFlight(serverId) + (this.fs2Reserved.get(serverId) ?? 0) >= FS2_MAX_IN_FLIGHT_PER_SERVER) {
      throw new HttpException({ statusCode: 429, code: "busy", message: "too many file operations in flight for this server" }, 429);
    }
    const reqId = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + Math.ceil(timeoutMs / 1000) + FS2_EXP_SLACK_SEC;
    return new Promise<Fs2ResultMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fs2Pending.delete(reqId);
        reject(new AgentCommandTimeoutException("file operation timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.fs2Pending.set(reqId, { serverId, resolve, reject, timer });
      opts.reservation?.(); // the reserved slot is now the pending entry: net occupancy is unchanged
      this.send(socket, this.signOutbound({ type: "fs2_req", ...req, reqId, timeoutMs, exp, capability: required[required.length - 1] }));
    });
  }

  /**
   * Ask the agent on `serverId` for sealed Coolify values (typed, signed `coolify_secrets_req`; it never rides the command path, so nothing
   * is journaled or streamed to a log). Order: online -> the agent speaks coolify_secrets_v1 -> the capability is granted -> one request
   * per server at a time -> sign (server id inside the signature) -> send. Resolves with the records (sealed envelopes or fixed codes);
   * rejects with CoolifySecretsRemoteException(code) when the agent refuses or fails, AgentDisconnectedException on a drop and
   * AgentCommandTimeoutException on the deadline.
   */
  async sendCoolifySecrets(
    serverId: string,
    req: { runId: string; classes: CoolifySecretClass[]; refs: string[]; recipientKey: string },
    timeoutMs: number,
  ): Promise<CoolifySecretRecord[]> {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    if (!this.agentSupports(serverId, AGENT_FEATURE_COOLIFY_SECRETS)) {
      throw new HttpException({ statusCode: 409, code: "agent_too_old", message: "this server's agent is too old for the sealed secret read - update the agent" }, 409);
    }
    if (!(await this.isCapabilityGranted(serverId, "coolify_secrets"))) {
      throw new ForbiddenException({ statusCode: 403, message: 'capability "coolify_secrets" is not granted for this server', code: "capability_not_granted", capability: "coolify_secrets", serverId });
    }
    if (req.refs.length === 0 || req.refs.length > COOLIFY_SECRETS_MAX_REFS_PER_FRAME || req.classes.length === 0) {
      throw new HttpException({ statusCode: 400, code: "bad_request", message: "invalid sealed-secrets request" }, 400);
    }
    for (const p of this.coolifySecretsPending.values()) {
      if (p.serverId === serverId) throw new HttpException({ statusCode: 429, code: "busy", message: "a sealed read is already running on this server" }, 429);
    }
    const live = this.sockets.get(serverId);
    if (!live || live.readyState !== WebSocket.OPEN) throw new AgentOfflineException(); // the await above may have outlived it
    const reqId = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + Math.min(Math.ceil(timeoutMs / 1000) + 60, COOLIFY_FRAME_MAX_EXP_SEC);
    const msg: CoolifySecretsReqMsg = {
      type: "coolify_secrets_req", reqId, runId: req.runId, classes: req.classes, refs: req.refs, recipientKey: req.recipientKey, exp, capability: "coolify_secrets",
    };
    msg.sig = this.hubSign.sign(canonicalCoolifySecrets({ serverId, reqId, runId: msg.runId, classes: msg.classes, refs: msg.refs, recipientKey: msg.recipientKey, exp, capability: msg.capability }));
    return new Promise<CoolifySecretRecord[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.coolifySecretsPending.delete(reqId);
        reject(new AgentCommandTimeoutException("sealed secret read timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.coolifySecretsPending.set(reqId, { serverId, records: [], resolve, reject, timer });
      this.send(live, msg as unknown as Record<string, unknown>);
    });
  }

  private onCoolifySecretsResult(serverId: string, msg: { reqId: string; ok: boolean; code?: string; records?: CoolifySecretRecord[]; final?: boolean }): void {
    const p = typeof msg.reqId === "string" ? this.coolifySecretsPending.get(msg.reqId) : undefined;
    if (!p || p.serverId !== serverId) return;
    const finish = (): void => {
      clearTimeout(p.timer);
      this.coolifySecretsPending.delete(msg.reqId);
    };
    if (!msg.ok) {
      finish();
      const code = (COOLIFY_SECRETS_REFUSAL_CODES as readonly string[]).includes(msg.code ?? "") ? (msg.code as string) : "failed";
      p.reject(new CoolifySecretsRemoteException(code));
      return;
    }
    if (Array.isArray(msg.records)) {
      if (p.records.length + msg.records.length > COOLIFY_SECRETS_MAX_RECORDS) {
        finish();
        p.reject(new CoolifySecretsRemoteException("failed"));
        return;
      }
      p.records.push(...msg.records);
    }
    if (msg.final) {
      finish();
      p.resolve(p.records);
    }
  }

  /**
   * Send one signed coolify_ssh_req (probe, install or remove the Tugra agent on a Coolify-known server over Coolify's own SSH key, from
   * the agent on the Coolify host) and await its result. Order: online -> coolify_ssh_v1 -> the `coolify_ssh` capability is granted ->
   * sign (with an `exp`) -> send. The frame may carry an enroll token (install) or a container id (uninstall): it is never logged here,
   * and the caller must not log it either. A drop rejects with AgentDisconnectedException, a deadline with AgentCommandTimeoutException.
   */
  async sendCoolifySsh(
    serverId: string,
    req: Pick<CoolifySshReqMsg, "op" | "coolifyServerUuid" | "scriptSha256" | "payloadSha256" | "useSudo" | "expectedHostKeyFp" | "script" | "payload">,
    timeoutMs: number,
  ): Promise<CoolifySshResultMsg> {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new AgentOfflineException();
    if (!this.agentSupports(serverId, AGENT_FEATURE_COOLIFY_SSH)) {
      throw new HttpException({ statusCode: 409, code: "agent_too_old", message: "this server's agent is too old to install agents over SSH — update the agent" }, 409);
    }
    if (!(await this.isCapabilityGranted(serverId, "coolify_ssh"))) {
      throw new ForbiddenException({ statusCode: 403, message: 'capability "coolify_ssh" is not granted for this server', code: "capability_not_granted", capability: "coolify_ssh", serverId });
    }
    const live = this.sockets.get(serverId);
    if (!live || live.readyState !== WebSocket.OPEN) throw new AgentOfflineException(); // the awaits above may have outlived it
    const reqId = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + Math.ceil(timeoutMs / 1000) + COOLIFY_SSH_EXP_SLACK_SEC;
    return new Promise<CoolifySshResultMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cooSshPending.delete(reqId);
        reject(new AgentCommandTimeoutException("coolify ssh request timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.cooSshPending.set(reqId, { serverId, resolve, reject, timer });
      this.send(live, this.signOutbound({ type: "coolify_ssh_req", ...req, reqId, exp, capability: "coolify_ssh" }));
    });
  }

  /** Sign command/term_start (capability included) so the agent can verify + scope. */
  private signOutbound(msg: Record<string, unknown>): Record<string, unknown> {
    if (msg.type === "command" || msg.type === "command_cancel" || msg.type === "command_status" || msg.type === "op") assertValidReqId(msg.reqId); // never sign an id that could shift the field boundary
    if (msg.type === "command") {
      // A sensitive command is signed in its own form: the flag is inside the signed bytes, so it cannot be stripped or added without the signature failing.
      const canonical = msg.sensitive === true ? canonicalCommandSensitive : canonicalCommand;
      msg.sig = this.hubSign.sign(canonical(msg.reqId as string, msg.command as string, msg.timeoutMs as number, msg.capability as string));
    } else if (msg.type === "op") {
      msg.sig = this.hubSign.sign(canonicalOp(msg.reqId as string, msg.op as string, msg.args as string, msg.timeoutMs as number, msg.capability as string));
    } else if (msg.type === "command_cancel") {
      msg.sig = this.hubSign.sign(canonicalCommandCancel(msg.reqId as string));
    } else if (msg.type === "command_status") {
      msg.sig = this.hubSign.sign(canonicalCommandStatus(msg.reqId as string));
    } else if (msg.type === "term_start") {
      msg.sig = this.hubSign.sign(
        canonicalTermStart(
          msg.sessionId as string,
          msg.target as string,
          msg.cols as number,
          msg.rows as number,
          msg.capability as string,
        ),
      );
    } else if (msg.type === "log_start") {
      msg.sig = this.hubSign.sign(
        canonicalLogStart(
          msg.streamId as string,
          msg.target as string,
          msg.tail as number,
          msg.follow as boolean,
          (msg.since as string) ?? "",
          (msg.search as string) ?? "",
          msg.capability as string,
        ),
      );
    } else if (msg.type === "agent_update") {
      msg.sig = this.hubSign.sign(
        canonicalAgentUpdate(
          msg.reqId as string,
          msg.targetVersion as string,
          msg.image as string,
          msg.sha256 as string,
          msg.capability as string,
        ),
      );
    } else if (msg.type === "log_drains_v2") {
      // Signed (and capability-gated on the agent) so only the hub can set an app's log egress; the serverId is
      // inside the signature so a frame captured for server A cannot be replayed to server B.
      msg.sig = this.hubSign.sign(
        canonicalLogDrains(msg.serverId as string, msg.rev as number, msg.drainsJson as string, msg.capability as string),
      );
    } else if (msg.type === "hub_endpoints") {
      // The signed endpoint list: serverId is inside the signature (a frame captured for server A never verifies on B) and
      // the agent checks it against its OWN stored id.
      msg.sig = this.hubSign.sign(canonicalHubEndpoints(msg.serverId as string, msg.rev as number, msg.endpointsJson as string));
    } else if (msg.type === "fs2_req") {
      msg.sig = this.hubSign.sign(canonicalFs2(msg as unknown as Fs2Fields));
    } else if (msg.type === "coolify_ssh_req") {
      msg.sig = this.hubSign.sign(canonicalCoolifySsh(msg as unknown as CoolifySshFields));
    } else if (msg.type === "fs_req") {
      msg.sig = this.hubSign.sign(
        canonicalFs(
          msg.reqId as string,
          msg.op as string,
          msg.volume as string,
          msg.path as string,
          msg.capability as string,
        ),
      );
    }
    return msg;
  }

  /**
   * Fire-and-forget a signed self-update to a connected agent. Fail-closed on the "deploy" capability
   * (sendToAgent itself does NOT gate). Result is NOT awaited — the agent recreates its container and the
   * new version becomes visible when it reconnects via auth (see ServersService.authenticate). The
   * targetVersion/image/sha256 must come ONLY from the hub's verified manifest, never a caller.
   */
  async sendAgentUpdate(serverId: string, targetVersion: string, image: string, sha256: string): Promise<boolean> {
    if (!(await this.isCapabilityGranted(serverId, "deploy"))) return false;
    return this.sendToAgent(serverId, {
      type: "agent_update",
      reqId: randomUUID(),
      targetVersion,
      image,
      sha256,
      capability: "deploy",
    });
  }

  // ── Live container-log follow ──

  /**
   * Start a signed `docker logs --follow` session on an agent and route its chunks/exit to a
   * listener. Throws (ForbiddenException / "agent offline") if the "logs" capability isn't granted
   * or the agent is down — same fail-closed gate as sendCommand. Returns the minted streamId.
   */
  async startLogStream(
    serverId: string,
    params: { target: string; tail: number; follow: boolean; since?: string; search?: string; service?: boolean },
    listener: LogListener,
  ): Promise<string> {
    if (!this.isOnline(serverId)) throw new Error("agent offline");
    if (!(await this.isCapabilityGranted(serverId, "logs"))) {
      throw new ForbiddenException(`capability "logs" is not granted for this server`);
    }
    const streamId = randomUUID();
    this.logListeners.set(streamId, listener);
    (this.logStreamsByServer.get(serverId) ?? this.addLogStreamSet(serverId)).add(streamId);
    // signOutbound signs log_start with canonicalLogStart automatically. The agent may have dropped
    // during the await above (its disconnect teardown ran before this stream was registered), so if
    // delivery fails, end the stream now instead of leaking the listener + slot until max-duration.
    const delivered = this.sendToAgent(serverId, {
      type: "log_start",
      streamId,
      target: params.target,
      tail: params.tail,
      follow: params.follow,
      since: params.since ?? "",
      search: params.search ?? "",
      // Swarm apps: follow `docker service logs` (aggregated across replicas). Not signed — see LogStartMsg.
      service: params.service ?? false,
      capability: "logs",
    });
    if (!delivered) {
      this.removeLogStream(serverId, streamId);
      listener.onExit(-1);
    }
    return streamId;
  }

  /** Stop a log stream: tell the agent to kill the process and drop the listener. */
  stopLogStream(serverId: string, streamId: string): void {
    this.sendToAgent(serverId, { type: "log_stop", streamId });
    this.removeLogStream(serverId, streamId);
  }

  private removeLogStream(serverId: string, streamId: string): void {
    this.logListeners.delete(streamId);
    const set = this.logStreamsByServer.get(serverId);
    if (set) {
      set.delete(streamId);
      if (set.size === 0) this.logStreamsByServer.delete(serverId);
    }
  }

  private addLogStreamSet(serverId: string): Set<string> {
    const set = new Set<string>();
    this.logStreamsByServer.set(serverId, set);
    return set;
  }

  /** Register the terminal gateway as the relay for interactive-shell traffic. */
  setTerminalDelegate(delegate: TerminalDelegate): void {
    this.terminalDelegate = delegate;
  }

  /** Register a provider that pushes a server's log-drain config when it connects. */
  setLogDrainProvider(fn: (serverId: string) => void): void {
    this.logDrainProvider = fn;
  }

  /** Register the sink for agent drain_status messages (LogDrainPushService). */
  setDrainStatusSink(fn: (serverId: string, drains: unknown) => void): void {
    this.drainStatusSink = fn;
  }

  /** Register a provider that re-drives a server's QUEUED deploys when its agent (re)connects. Invoked on
   *  every (re)connect right after the socket is registered, so the callback's online gate holds by
   *  construction (isOnline(serverId) === true). */
  setDeployReDriveProvider(fn: (serverId: string) => void): void {
    this.deployReDriveProvider = fn;
  }

  /** Register the hub-endpoint hooks (HubEndpointsService): on-connect push + the agent's state reports. */
  setHubEndpointsHooks(hooks: { onConnect: (serverId: string) => void; onState: (serverId: string, msg: HubEndpointStateMsg) => void }): void {
    this.hubEndpointsOnConnect = hooks.onConnect;
    this.hubEndpointStateSink = hooks.onState;
  }

  /** Ids of every server whose agent socket is currently open. */
  connectedServerIds(): string[] {
    return [...this.sockets.entries()].filter(([, s]) => s.readyState === WebSocket.OPEN).map(([id]) => id);
  }

  /** The proof that THIS endpoint holds the hub key: a signature over (the challenge it issued, the nonce the agent chose),
   *  only for an agent that sent a well-formed nonce (older agents get the reply exactly as before). */
  private hubProofFor(st: ConnState, hubNonce: unknown): { hubProof?: string } {
    if (typeof hubNonce !== "string" || hubNonce.length < 16 || hubNonce.length > 128) return {};
    return { hubProof: this.hubSign.sign(canonicalHubProof(st.nonce, hubNonce)) };
  }

  /** Fire-and-forget a message to a connected agent. Returns false if offline. */
  sendToAgent(serverId: string, msg: Record<string, unknown>): boolean {
    const socket = this.sockets.get(serverId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    this.send(socket, this.signOutbound(msg));
    return true;
  }

  /** This hub has only just started and the server's agent has not come back to it yet (see scheduler/agent-return.ts). */
  isReturning(serverId: string): boolean {
    return Date.now() - this.startedAt < AGENT_RETURN_WINDOW_MS && !this.isOnline(serverId);
  }

  /** Is an agent for this server currently connected? */
  isOnline(serverId: string): boolean {
    const socket = this.sockets.get(serverId);
    return !!socket && socket.readyState === WebSocket.OPEN;
  }

  /** Whether the hub may act on `capability` for this server. The granted set is enforced
   *  verbatim — [] = none (fail-safe), so an unknown/unenrolled server or a fully-revoked one
   *  is denied. Read fresh so a capability toggle applies immediately. */
  async isCapabilityGranted(serverId: string, capability: AgentCapability): Promise<boolean> {
    const granted = await this.servers.grantedCapabilities(serverId);
    return granted.includes(capability);
  }

  /**
   * Make `socket` the CURRENT connection for `serverId`, superseding any prior socket. The agent reconnected
   * (new socket) while an old one may still be half-open; tear the OLD connection's resources down ONCE here
   * (they belong to the replaced socket; the new socket has no pending work yet) and terminate it. Its later
   * close is then inert because the close handler only acts for the current socket. Called from enroll + auth;
   * the caller then re-asserts ONLINE (healOnline) to close the window where a prior socket's late close could
   * land markOffline after the status write.
   */
  private adoptSocket(serverId: string, socket: WebSocket): void {
    const prev = this.sockets.get(serverId);
    if (prev && prev !== socket) {
      this.rejectPendingFor(serverId);
      this.failLogStreamsFor(serverId);
      this.terminalDelegate?.handleServerDisconnect(serverId);
      prev.terminate();
    }
    this.sockets.set(serverId, socket);
  }

  /** Reject (and clean up) every pending command for a server that went away. */
  private rejectPendingFor(serverId: string): void {
    for (const [reqId, p] of this.pending) {
      if (p.serverId !== serverId) continue;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      this.chunkListeners.delete(reqId);
      p.reject(new AgentDisconnectedException("agent disconnected"));
    }
    for (const [reqId, p] of this.fsPending) {
      if (p.serverId !== serverId) continue;
      clearTimeout(p.timer);
      this.fsPending.delete(reqId);
      p.reject(new AgentDisconnectedException("agent disconnected"));
    }
    for (const [reqId, p] of this.fs2Pending) {
      if (p.serverId !== serverId) continue;
      clearTimeout(p.timer);
      this.fs2Pending.delete(reqId);
      p.reject(new AgentDisconnectedException("agent disconnected"));
    }
    for (const [reqId, p] of this.coolifySecretsPending) {
      if (p.serverId !== serverId) continue;
      clearTimeout(p.timer);
      this.coolifySecretsPending.delete(reqId);
      p.reject(new AgentDisconnectedException("agent disconnected"));
    }
    for (const [reqId, p] of this.cooSshPending) {
      if (p.serverId !== serverId) continue;
      clearTimeout(p.timer);
      this.cooSshPending.delete(reqId);
      p.reject(new AgentDisconnectedException("agent disconnected"));
    }
    // The lookups still WAITING for a slot belong to this connection too: settle them as "no answer" (retryable) BEFORE the
    // slots of the sent ones are released, or releasing would dispatch them onto the very socket that is going away.
    const waiting = this.stateQueue.get(serverId) ?? [];
    this.stateQueue.delete(serverId);
    for (const l of waiting) l.abandon();
    for (const [reqId, p] of this.statePending) {
      if (p.serverId !== serverId) continue;
      clearTimeout(p.timer);
      this.statePending.delete(reqId);
      this.releaseStateSlot(serverId);
      p.resolve(null); // no answer from a connection that is gone; adoptCommand's own pending reject carries the drop
    }
    this.stateInflight.delete(serverId); // a fresh window for whatever socket comes next
  }

  /** On agent disconnect, end every live log stream for that server so its SSE client closes
   *  (the agent's process is already gone — there's nothing left to stop). */
  private failLogStreamsFor(serverId: string): void {
    const set = this.logStreamsByServer.get(serverId);
    if (!set) return;
    for (const streamId of [...set]) {
      const listener = this.logListeners.get(streamId);
      this.removeLogStream(serverId, streamId);
      listener?.onExit(-1);
    }
  }

  private send(socket: WebSocket, msg: object): void {
    if (!leaderFence.open()) return; // a hub copy that lost its lease sends nothing more: another copy may already run the hub
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  }

  private fail(socket: WebSocket, message: string, code?: string, closeCode?: number): void {
    // `code` is an optional machine-readable reason. "reenroll" tells an agent to discard its identity;
    // "agent_incompatible" tells it to keep its identity and update. `closeCode` sets the WS close status
    // (e.g. 1008 policy-violation for an incompatible agent); omitted → a plain close.
    this.send(socket, code ? { type: "error", message, code } : { type: "error", message });
    if (closeCode !== undefined) socket.close(closeCode, code);
    else socket.close();
  }

  /** The operator's minimum required agent version, read lazily from the env so it is testable and
   *  re-read per connection. Unset (the default) means the agent-version gate is off. */
  private minAgentVersion(): string | null {
    return process.env.HUB_MIN_AGENT_VERSION?.trim() || null;
  }

  /**
   * Apply the protocol/version compatibility gate. Returns true (and has already rejected + closed the
   * socket) when the agent is incompatible and must be turned away; false when it may proceed. A protocol
   * that is merely NEWER than the hub's is logged and ACCEPTED (never a hard reject), so a hub rollback
   * can't strand an agent that already self-updated. No DB write happens here: the socket is
   * unauthenticated at this point, so an unverified peer must not be able to stamp state onto a server row.
   */
  private rejectedForCompat(socket: WebSocket, protocol: unknown, agentVersion: unknown, where: string): boolean {
    const compat = checkAgentCompat({ protocol, agentVersion, minAgentVersion: this.minAgentVersion() });
    if (compat.ok) return false;
    if (compat.reason === "protocol_too_new") {
      this.logger.warn(`agent protocol ${String(protocol)} newer than hub ${PROTOCOL_VERSION} (${where}); accepting`);
      return false;
    }
    this.logger.warn(`rejecting incompatible agent (${compat.reason}) on ${where}: ${compat.detail}`);
    this.fail(socket, compat.detail, "agent_incompatible", 1008);
    return true;
  }

  get protocolVersion(): number {
    return PROTOCOL_VERSION;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.wss?.close();
  }
}
