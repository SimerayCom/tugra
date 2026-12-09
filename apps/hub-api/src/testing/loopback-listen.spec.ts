import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";

// supertest 7 starts an unbound server with a wildcard `listen(0)` and then requests http://127.0.0.1:<port>. On a
// wildcard bind, macOS lets another process keep 127.0.0.1 on that port, and the request reaches that process instead
// of the server under test (a stray 401 in the relay's uniform-404 spec). The test setup binds 127.0.0.1 instead.
describe("test harness: supertest binds an unbound server to 127.0.0.1", () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.socket.localAddress}`);
    res.end("ours");
  });
  beforeEach(() => (seen.length = 0));

  it("serves the request on a 127.0.0.1 socket, not a wildcard one", async () => {
    const res = await request(server).get("/x");
    expect(res.status).toBe(200);
    expect(seen).toEqual(["127.0.0.1"]);
  });

  it("concurrent requests on one unbound server share a single bind", async () => {
    const [a, b] = await Promise.all([request(server).get("/a"), request(server).get("/b")]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(seen).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  it("two requests built before either is sent, then awaited one after the other, both complete (no wait on a closed listener)", async () => {
    const first = request(server).get("/1");
    const second = request(server).get("/2");
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(seen).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  it("a piped response from an unbound server is delivered once the bind is up", async () => {
    const { PassThrough } = await import("node:stream");
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on("data", (c: Buffer) => chunks.push(c));
    const ended = new Promise<void>((r) => sink.on("end", () => r()));
    request(server).get("/p").pipe(sink);
    await ended;
    expect(Buffer.concat(chunks).toString()).toBe("ours");
    await new Promise<void>((r) => (server.listening ? server.close(() => r()) : r()));
  });

  it("an already listening server is used as it is", async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const res = await request(server).get("/y");
    expect(res.status).toBe(200);
    expect((server.address() as AddressInfo | null)?.port ?? port).toBe(port);
    await new Promise<void>((r) => (server.listening ? server.close(() => r()) : r()));
  });

  it("a foreign 127.0.0.1 listener can never share the port the harness binds", async () => {
    const foreign = http.createServer((_q, res) => { res.statusCode = 401; res.end("foreign"); });
    await new Promise<void>((r) => foreign.listen(0, "127.0.0.1", () => r()));
    const port = (foreign.address() as AddressInfo).port;
    const ours = http.createServer();
    const outcome = await new Promise<string>((resolve) => {
      ours.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
      ours.once("listening", () => resolve("listening"));
      ours.listen(port, "127.0.0.1");
    });
    if (outcome === "listening") await new Promise<void>((r) => ours.close(() => r()));
    await new Promise<void>((r) => foreign.close(() => r()));
    expect(outcome).toBe("EADDRINUSE");
  });
});
