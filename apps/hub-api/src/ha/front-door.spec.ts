import http from "node:http";
import net from "node:net";
import { FrontDoor } from "./front-door";

const get = (port: number, path = "/health") =>
  new Promise<{ status?: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on("error", reject);
  });

describe("FrontDoor of a copy that waits", () => {
  let door: FrontDoor;
  let port: number;
  beforeEach(async () => {
    door = new FrontDoor(Buffer.alloc(32));
    port = await door.listen(0, "127.0.0.1");
  });
  afterEach(() => door.close());

  it("answers 503 and when to come back", async () => {
    const r = await get(port);
    expect(r.status).toBe(503);
    expect(r.headers["retry-after"]).toBe("2");
    expect(JSON.parse(r.body)).toMatchObject({ statusCode: 503, code: "hub_starting" });
  });

  it("close() frees the port although a client still holds a connection", async () => {
    const c = net.connect(port, "127.0.0.1");
    c.on("error", () => undefined);
    await new Promise((r) => c.once("connect", r));
    const closed = new Promise((r) => c.once("close", r));
    c.resume();
    await door.close();
    await closed;
    const next = net.createServer();
    await new Promise<void>((resolve, reject) => next.once("error", reject).listen(port, "127.0.0.1", () => resolve()));
    await new Promise((r) => next.close(r));
  });
});
