import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

const FLUSH_MS = 1_000;

/**
 * Ends the connections of a hub copy that stops, so that it can give the lease back.
 *
 * Node's server.close() waits for agent and terminal connections as long as they live, and does not know the connections another copy
 * passed on at all. Here both count: running requests get a moment to finish, then everything is closed and the clients connect again,
 * to the next copy.
 */
export class Connections {
  private readonly sockets = new Set<Socket>();
  private running = 0;

  constructor(private readonly server: Server) {
    server.on("connection", (s: Socket) => {
      this.sockets.add(s);
      s.once("close", () => this.sockets.delete(s));
    });
    server.on("request", (_req: IncomingMessage, res: ServerResponse) => {
      this.running += 1;
      res.once("close", () => (this.running -= 1));
    });
  }

  /** Call it together with the app's own close: it starts to end connections once the server takes no new ones. */
  async end(graceMs: number): Promise<void> {
    while (this.server.listening) await sleep(50);
    for (const until = Date.now() + graceMs; this.running > 0 && Date.now() < until; ) await sleep(50);
    for (const s of this.sockets) s.destroySoon(); // what was written still goes out
    const cut = setTimeout(() => this.sockets.forEach((s) => s.destroy()), FLUSH_MS);
    cut.unref();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
