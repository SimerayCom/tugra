import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { connect, createServer, isIP, type Server, type Socket } from "node:net";
import { Logger } from "@nestjs/common";

/**
 * How a waiting hub copy passes a connection on to the copy that runs the hub.
 *
 * The waiting copy does not look into the bytes: HTTP, uploads, event streams, terminals and agent WebSockets all go through the same
 * way, so there is nothing per feature that could be forgotten. The leader's HTTP server treats the connection as its own.
 *
 * The leader decides about rate limits, allowlists and trusted proxies from the address of the peer, so it has to learn the address the
 * waiting copy saw, and nobody else may be able to claim one. Each side therefore proves that it knows the installation's key for THIS
 * connection (fresh random values from both sides, so a recorded exchange is useless on another connection):
 *
 *   leader  -> copy:   TUGRA-HA1 <leader nonce>
 *   copy    -> leader: <copy nonce> <epoch> <peer address> <mac>
 *   leader  -> copy:   OK <mac>
 *
 * The bytes after that are the client's own, unencrypted like the hub port itself: the port belongs on a private network.
 */
const HELLO = "TUGRA-HA1";
const LINE_MAX = 256;
const HANDSHAKE_MS = 5_000;
const KEEPALIVE_MS = 30_000;
const LOG_EVERY_MS = 30_000;

export interface LeaderTarget {
  host: string;
  port: number;
  epoch: number;
}

/** Every copy has the same .env, so the key needs no setting of its own. Derived, so the secret itself never signs anything here. */
export function copyKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", "tugra hub copies v1", 32));
}

const mac = (key: Buffer, ...parts: (string | number)[]): string => createHmac("sha256", key).update(parts.join("\n")).digest("hex");
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * One line of the handshake. Each side speaks only after the other's line, so a byte behind the newline is a peer that does not keep to it.
 * The promise settles in the same turn as the line arrives: whoever reads next is attached before more bytes can come.
 */
function readLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const done = (err: Error | null, line = "") => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("end", onClose);
      if (err) reject(err);
      else resolve(line);
    };
    const onData = (chunk: Buffer) => {
      got += chunk.toString("latin1");
      const nl = got.indexOf("\n");
      if (nl < 0 && got.length <= LINE_MAX) return;
      if (nl < 0 || nl > LINE_MAX || nl !== got.length - 1) return done(new Error("unexpected data in the handshake"));
      done(null, got.slice(0, nl));
    };
    const onClose = () => done(new Error("closed during the handshake"));
    const timer = setTimeout(() => done(new Error("no handshake in time")), HANDSHAKE_MS);
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("end", onClose);
  });
}

/** The leader's side: takes connections from the other copies and gives them to the hub's HTTP server. */
export class CopyListener {
  private readonly logger = new Logger("HubCopies");
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;
  private loggedAt = 0;

  constructor(
    private readonly key: Buffer,
    private readonly epoch: number,
    private readonly take: (socket: Socket) => void,
  ) {
    // Half-open like Node's own HTTP server: a client may close its sending side and still wait for the answer.
    this.server = createServer({ allowHalfOpen: true, noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEPALIVE_MS }, (s) => void this.accept(s));
  }

  private async accept(socket: Socket): Promise<void> {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    try {
      const mine = randomBytes(16).toString("hex");
      socket.write(`${HELLO} ${mine}\n`);
      const m = /^([0-9a-f]{32}) (\d{1,10}) ([0-9a-fA-F:.]{2,45}) ([0-9a-f]{64})$/.exec(await readLine(socket));
      if (!m) throw new Error("not a hub copy");
      const [, theirs, epoch, peer, proof] = m as unknown as [string, string, string, string, string];
      if (!same(proof, mac(this.key, "copy", mine, theirs, epoch, peer))) throw new Error("wrong key (every copy needs the same .env)");
      if (Number(epoch) !== this.epoch) throw new Error("it means another leader");
      if (isIP(peer) === 0) throw new Error("no client address");
      // From here on the connection is the client's: everything that asks for the peer gets the address the other copy saw.
      Object.defineProperty(socket, "remoteAddress", { value: peer, configurable: true });
      Object.defineProperty(socket, "remoteFamily", { value: isIP(peer) === 6 ? "IPv6" : "IPv4", configurable: true });
      // Same turn: the client's first byte can only follow the OK, and by then the HTTP server reads.
      socket.write(`OK ${mac(this.key, "leader", mine, theirs)}\n`);
      this.take(socket);
    } catch (e) {
      socket.destroy();
      if (Date.now() - this.loggedAt < LOG_EVERY_MS) return;
      this.loggedAt = Date.now();
      this.logger.warn(`refused a connection on the port for hub copies: ${e instanceof Error ? e.message : String(e)}`);
    }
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

  /** Take no new connections. The open ones stay until the hub has ended its requests (drain.ts). */
  refuseNew(): void {
    this.server.close(() => undefined);
  }

  close(): void {
    this.refuseNew();
    for (const s of this.sockets) s.destroy();
  }
}

/** The waiting copy's side: a connection to the leader on which the client's bytes can follow. */
export async function openTunnel(to: LeaderTarget, peer: string, key: Buffer): Promise<Socket> {
  const socket = connect({ host: to.host, port: to.port, allowHalfOpen: true, noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEPALIVE_MS });
  let failure: Error | null = null;
  socket.on("error", (e) => {
    failure = e;
    socket.destroy();
  });
  try {
    const hello = /^TUGRA-HA1 ([0-9a-f]{32})$/.exec(await readLine(socket));
    if (!hello) throw new Error("the leader's address is not a hub");
    const theirs = hello[1] as string;
    const mine = randomBytes(16).toString("hex");
    const from = peer.replace(/%.*$/, ""); // an IPv6 zone means nothing on another machine
    socket.write(`${mine} ${to.epoch} ${from} ${mac(key, "copy", theirs, mine, to.epoch, from)}\n`);
    const ok = /^OK ([0-9a-f]{64})$/.exec(await readLine(socket));
    if (!ok || !same(ok[1] as string, mac(key, "leader", theirs, mine))) throw new Error("the leader could not prove that it is one");
    return socket;
  } catch (e) {
    socket.destroy();
    throw failure ?? e;
  }
}

/** Connect a client to its tunnel until both are done. What one side already sent still reaches the other when the first one closes properly. */
export function join(client: Socket, tunnel: Socket): void {
  const follow = (from: Socket, to: Socket) => {
    from.pipe(to);
    from.once("close", (hadError: boolean) => {
      if (hadError || !from.readableEnded) return to.destroy();
      to.end();
      to.setTimeout(KEEPALIVE_MS, () => to.destroy()); // the last bytes, not a client that never leaves
    });
  };
  follow(client, tunnel);
  follow(tunnel, client);
  // The hub has said its last word: a client that then neither reads nor hangs up must not hold both connections. (The other way round is
  // normal: a client may close its sending side and wait long for the answer.)
  tunnel.once("end", () => client.setTimeout(KEEPALIVE_MS, () => client.destroy()));
}
