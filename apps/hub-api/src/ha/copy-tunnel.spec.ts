import http from "node:http";
import net from "node:net";
import { CopyListener, copyKey, openTunnel, type LeaderTarget } from "./copy-tunnel";
import { FrontDoor } from "./front-door";

const KEY = copyKey("0123456789abcdef");
const LO = "127.0.0.1";

/** Everything here runs over real sockets on the loopback address: the leader's HTTP server only gets what the tunnel gives it. */
describe("a connection that arrives at a waiting copy", () => {
  let hub: http.Server;
  let listener: CopyListener;
  let door: FrontDoor;
  let target: LeaderTarget;
  let doorPort: number;
  let taken: net.Socket[];
  let handler: http.RequestListener;

  beforeEach(async () => {
    taken = [];
    handler = (req, res) => res.end(`${req.method} ${req.url} from ${req.socket.remoteAddress}`);
    hub = http.createServer((req, res) => handler(req, res)); // never listens itself
    listener = new CopyListener(KEY, 4, (s) => {
      taken.push(s);
      hub.emit("connection", s);
    });
    target = { host: LO, port: await listener.listen(0, LO), epoch: 4 };
    door = new FrontDoor(KEY);
    doorPort = await door.listen(0, LO);
    door.setLeader(target);
  });
  afterEach(async () => {
    await door.close();
    listener.close();
  });

  const request = (o: http.RequestOptions = {}, body?: Buffer | string) =>
    new Promise<{ status?: number; body: Buffer }>((resolve, reject) => {
      const req = http.request({ host: LO, port: doorPort, path: "/x", agent: false, ...o }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(parts) }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    });

  /** Send raw bytes on a socket and collect what comes back until it closes. */
  const talk = (s: net.Socket, first?: string) =>
    new Promise<string>((resolve) => {
      let got = "";
      s.on("data", (c: Buffer) => (got += c.toString("latin1")));
      s.on("error", () => undefined);
      s.once("end", () => s.end()); // a tunnel is half-open: it closes when this side is done as well
      s.once("close", () => resolve(got));
      if (first) s.write(first);
    });

  it("is answered by the copy that runs the hub", async () => {
    const r = await request({ path: "/api/v1/servers" });
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe(`GET /api/v1/servers from ${LO}`);
  });

  it("carries several requests on one connection and large bodies in both directions", async () => {
    handler = (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c)).on("end", () => res.end(Buffer.concat(parts)));
    };
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const big = Buffer.alloc(5 * 1024 * 1024, "tugra");
    for (let i = 0; i < 3; i++) {
      const r = await request({ method: "POST", agent }, big);
      expect(r.body.equals(big)).toBe(true);
    }
    expect(taken).toHaveLength(1);
    agent.destroy();
  });

  it("delivers a large last answer completely although the leader closes the connection behind it", async () => {
    const big = Buffer.alloc(8 * 1024 * 1024, "z");
    handler = (_req, res) => {
      res.setHeader("Connection", "close");
      res.end(big);
    };
    const r = await request();
    expect(r.body.length).toBe(big.length);
  });

  it("streams: a chunk arrives before the answer is over", async () => {
    let finish!: () => void;
    handler = (_req, res) => {
      res.write("one");
      finish = () => res.end("two");
    };
    const got = await new Promise<string>((resolve, reject) => {
      http
        .get({ host: LO, port: doorPort, agent: false }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
            if (body === "one") finish();
          });
          res.on("end", () => resolve(body));
        })
        .on("error", reject);
    });
    expect(got).toBe("onetwo");
  });

  it("the hub sees the address the other copy saw, so limits and allowlists judge the real client", async () => {
    const s = await openTunnel(target, "203.0.113.7", KEY);
    await expect(talk(s, "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).resolves.toContain("from 203.0.113.7");
    const v6 = await openTunnel(target, "::ffff:198.51.100.4", KEY);
    await expect(talk(v6, "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).resolves.toContain("from ::ffff:198.51.100.4");
  });

  it("a client cannot choose its address through the front door", async () => {
    const r = await request({ headers: { "X-Forwarded-For": "10.0.0.1" } });
    expect(r.body.toString()).toBe(`GET /x from ${LO}`);
  });

  it("nobody without the key reaches the hub on the internal port", async () => {
    const plain = net.connect(target.port, LO);
    await talk(plain, "GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    const guess = net.connect(target.port, LO);
    await talk(guess, `${"0".repeat(32)} 4 10.0.0.1 ${"0".repeat(64)}\n`);
    await expect(openTunnel(target, LO, copyKey("another-secret!!"))).rejects.toThrow();
    expect(taken).toHaveLength(0);
  });

  it("a recorded handshake is worth nothing on another connection", async () => {
    // A relay that notes what the copy sends to the leader.
    let line = "";
    const relay = net.createServer((c) => {
      const up = net.connect(target.port, LO);
      c.on("data", (d: Buffer) => (line ||= d.toString()));
      c.on("error", () => undefined);
      up.on("error", () => undefined);
      c.pipe(up);
      up.pipe(c);
    });
    await new Promise<void>((r) => relay.listen(0, LO, r));
    const port = (relay.address() as net.AddressInfo).port;
    (await openTunnel({ ...target, port }, "203.0.113.7", KEY)).destroy();
    expect(line).toContain("203.0.113.7");
    expect(taken).toHaveLength(1);
    await talk(net.connect(target.port, LO), line);
    expect(taken).toHaveLength(1);
    relay.close();
  });

  it("refuses bytes that hurry ahead of the handshake and a copy that means another leader", async () => {
    await expect(openTunnel({ ...target, epoch: 3 }, LO, KEY)).rejects.toThrow();
    const s = net.connect(target.port, LO);
    await talk(s, `${"0".repeat(300)}`);
    expect(taken).toHaveLength(0);
  });

  it("does not trust a leader address that is not a hub", async () => {
    const fake = net.createServer((c) => {
      c.on("error", () => undefined);
      c.write(`TUGRA-HA1 ${"a".repeat(32)}\n`);
      c.once("data", () => c.write(`OK ${"b".repeat(64)}\n`));
    });
    await new Promise<void>((r) => fake.listen(0, LO, r));
    door.setLeader({ host: LO, port: (fake.address() as net.AddressInfo).port, epoch: 4 });
    expect((await request()).status).toBe(503);
    fake.close();
  });

  it("answers 503 while the leader cannot be reached or nobody is the leader", async () => {
    listener.close();
    expect((await request()).status).toBe(503);
    door.setLeader(null);
    expect((await request()).status).toBe(503);
  });

  it("cuts the connections to a leader that was replaced, and keeps them while it stays", async () => {
    const c = net.connect(doorPort, LO);
    const over = talk(c, "GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise((r) => c.once("data", r));
    door.setLeader({ ...target }); // the same leader, asked again
    await new Promise((r) => setTimeout(r, 50));
    expect(c.destroyed).toBe(false);
    door.setLeader(null);
    await expect(over).resolves.toContain("200 OK");
  });
});
