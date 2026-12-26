import { createServer, type Server, type Socket } from "node:net";

const BODY = JSON.stringify({ statusCode: 503, code: "hub_starting", message: "no hub copy is ready yet, try again in a moment" });
export const NO_LEADER_RESPONSE =
  `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(BODY)}\r\n` +
  `Retry-After: 2\r\nConnection: close\r\n\r\n${BODY}`;
const LINGER_MS = 5_000;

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
 * The hub port of a copy that does not run the app (it waits for its turn, or it is starting). It knows nothing about HTTP routes,
 * users or agents, so it holds no state another copy would miss.
 */
export class FrontDoor {
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;

  constructor() {
    this.server = createServer({ allowHalfOpen: true, noDelay: true }, (s) => this.accept(s));
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.sockets.delete(socket));
    refuse(socket);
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
    });
  }
}
