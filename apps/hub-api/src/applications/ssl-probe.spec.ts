import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { sslState, probeSsl, domainSsl, probePqKex, hubKnowsPqGroup, PQ_GROUP, type SslStatus } from "./ssl-probe";

describe("ssl-probe", () => {
  it("classifies cert lifetime by days remaining", () => {
    expect(sslState(90)).toBe("ok");
    expect(sslState(15)).toBe("ok");
    expect(sslState(14)).toBe("expiring");
    expect(sslState(0)).toBe("expiring");
  });

  it("returns an error state for an unresolvable host (graceful)", async () => {
    const r = await probeSsl("nonexistent.invalid.tugra-test", 1000);
    expect(r.state).toBe("error");
    expect(r.daysRemaining).toBeNull();
  });

  it("domainSsl never probes an http-only domain and reports it as none, not error", async () => {
    const probe = jest.fn();
    const r = await domainSsl("hello.1-2-3-4.sslip.io", false, probe);
    expect(r).toEqual({ state: "none", daysRemaining: null, validTo: null, issuer: null });
    expect(probe).not.toHaveBeenCalled();
  });

  it("domainSsl probes an https domain and passes the probe result through (a missing cert stays an error)", async () => {
    const bad: SslStatus = { state: "error", daysRemaining: null, validTo: null, issuer: null };
    const probe = jest.fn().mockResolvedValue(bad);
    expect(await domainSsl("shop.acme.dev", true, probe)).toBe(bad);
    expect(probe).toHaveBeenCalledWith("shop.acme.dev");
  });
});

describe("post-quantum key exchange probe", () => {
  // a hub whose OpenSSL is older than 3.5 can only answer "unknown"
  const withGroup = hubKnowsPqGroup() ? it : it.skip;
  const servers: net.Server[] = [];
  const sockets = new Set<net.Socket>();
  let dir: string;
  let pair: { key: string; cert: string };

  const listen = async (server: net.Server): Promise<number> => {
    servers.push(server);
    server.on("connection", (s: net.Socket) => void sockets.add(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return (server.address() as net.AddressInfo).port;
  };
  const tlsAt = (o: tls.TlsOptions = {}) => listen(tls.createServer({ ...pair, ...o }, (s) => s.end()));
  const ask = (port: number) => probePqKex("app.example.com", { ip: "127.0.0.1", port, timeoutMs: 1500 });

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-probe-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "30", "-subj", "/CN=app.example.com"], { stdio: "ignore", cwd: dir });
    pair = { key: fs.readFileSync(path.join(dir, "k.pem"), "utf8"), cert: fs.readFileSync(path.join(dir, "c.pem"), "utf8") };
  });
  afterAll(async () => {
    // A server is closed only when its last connection is gone.
    sockets.forEach((s) => s.destroy());
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  withGroup("says yes when the server takes the hybrid group", async () => {
    expect(await ask(await tlsAt({ ecdhCurve: `${PQ_GROUP}:X25519` }))).toBe("yes");
  });

  withGroup("says no when the server only has classical groups", async () => {
    expect(await ask(await tlsAt({ ecdhCurve: "X25519" }))).toBe("no");
  });

  withGroup("says no for a server that stops at TLS 1.2", async () => {
    expect(await ask(await tlsAt({ maxVersion: "TLSv1.2" }))).toBe("no");
  });

  it("says unknown, never no, when nothing answers", async () => {
    const closed = await listen(net.createServer());
    await new Promise((r) => servers.pop()!.close(r));
    expect(await ask(closed)).toBe("unknown");
  });

  it("says unknown when the other end stays silent or does not speak TLS", async () => {
    const open: net.Socket[] = [];
    expect(await ask(await listen(net.createServer((s) => void open.push(s))))).toBe("unknown");
    open.forEach((s) => s.destroy());
    expect(await ask(await listen(net.createServer((s) => s.end("HTTP/1.1 400 Bad Request\r\n\r\n"))))).toBe("unknown");
  });
});
