import { createServer, type Server, type Socket } from "node:net";
import { Logger } from "@nestjs/common";
import { join, openTunnel, type LeaderTarget } from "./copy-tunnel";

const BODY = JSON.stringify({ statusCode: 503, code: "hub_starting", message: "no hub copy is ready yet, try again in a moment" });
export const NO_LEADER_RESPONSE =
  `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(BODY)}\r\n` +
  `Retry-After: 2\r\nConnection: close\r\n\r\n${BODY}`;
const LINGER_MS = 5_000;
const LOG_EVERY_MS = 30_000;

/** Answer whatever was asked with 503. The answer waits for the first bytes, so the client reads it instead of a reset. */
export function refuse(socket: Socket): void {
  const answer = () => {
    socket.end(NO_LEADER_RESPONSE);
    socket.resume();
  };
  socket.setTimeout(LINGER_MS, () => socket.destroy());
  if (socket.readableLength > 0) answer();
  else socket.once("data", answer);
}

/**
 * The hub port of a copy that does not run the app (it waits for its turn, or it is starting). Every connection goes on to the copy that
 * runs the hub; without one the answer is 503. It knows nothing about HTTP routes, users or agents, so it holds no state another copy
 * would miss: sessions, live logs, uploads and agents are all in one place, whichever copy a client reached.
 */
export class FrontDoor {
  private readonly logger = new Logger("HubCopies");
  private readonly sockets = new Set<Socket>();
  /** Connections to a leader, with the epoch they were opened for. */
  private readonly tunnels = new Map<Socket, number>();
  private readonly server: Server;
  private leader: LeaderTarget | null = null;
  private loggedAt = 0;

  constructor(private readonly key: Buffer) {
    this.server = createServer({ allowHalfOpen: true, noDelay: true, keepAlive: true, keepAliveInitialDelay: 30_000 }, (s) => void this.accept(s));
  }

  /**
   * Who runs the hub now. Connections to an earlier leader are cut: it may have disappeared without a word (a dead machine), and an agent
   * or a browser only connects again once it notices.
   */
  setLeader(leader: LeaderTarget | null): void {
    this.leader = leader;
    for (const [socket, epoch] of this.tunnels) if (epoch !== leader?.epoch) socket.destroy();
  }

  private async accept(socket: Socket): Promise<void> {
    this.sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.sockets.delete(socket));
    const to = this.leader;
    const peer = socket.remoteAddress;
    if (!to || !peer) return refuse(socket);
    let tunnel: Socket;
    try {
      tunnel = await openTunnel(to, peer, this.key);
    } catch (e) {
      if (Date.now() - this.loggedAt >= LOG_EVERY_MS) {
        this.loggedAt = Date.now();
        this.logger.warn(`cannot reach the copy that runs the hub at ${to.host}:${to.port}: ${e instanceof Error ? e.message : String(e)}`);
      }
      return refuse(socket);
    }
    if (socket.destroyed || this.leader?.epoch !== to.epoch) {
      tunnel.destroy(); // the client left or the leader changed meanwhile
      if (!socket.destroyed) refuse(socket);
      return;
    }
    this.tunnels.set(tunnel, to.epoch);
    tunnel.once("close", () => this.tunnels.delete(tunnel));
    join(socket, tunnel);
  }

  listen(port: number, host?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        const a = this.server.address();
        resolve(typeof a === "object" && a ? a.port : port);
      });
    });
  }

  /** Free the port, so that the app can listen on it. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      for (const s of this.sockets) s.destroy();
      for (const t of this.tunnels.keys()) t.destroy();
    });
  }
}
