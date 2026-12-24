import dns from "node:dns";
import fs from "node:fs";
import { join } from "node:path";
import dnsPromises, { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import nodemailer from "nodemailer";
import type { AddressInfo } from "node:net";
import type { Monitor } from "@prisma/client";
import { probeSsl } from "../applications/ssl-probe";
import { probeHttpAt, probeSslAt } from "../cutover/net-probe";
import { realTransport } from "../migration-safety/preview-fetch";
import { assertAllowedSshTarget } from "../importer/ssh";
import { GuardedHttpGet } from "../importer/sources/guarded-get";
import { assertAllowedUrl, guardedLookup } from "../importer/sources/ssrf-guard";
import { customerAddress, customerTarget, isPublicIp, publicLookup } from "./public-ip";
import { DnsLookupService } from "../dns/dns-lookup.service";
import { CreateMonitorSchema } from "../monitors/dto";
import { dnsCheck, httpCheck, pingCheck, tcpCheck } from "../monitors/checkers";
import { assertSafeUrl, safeRequest } from "../notifications/safe-url";
import * as observedIp from "./observed-ip";
import { VaultApiClient } from "../secret-providers/vault-api.client";
import { InfisicalApiClient } from "../secret-providers/infisical-api.client";
import { getProvider } from "../notifications/providers";

/**
 * One hosted hub serves many customers, so nothing a customer types may lead it into the network it runs in. The same
 * inputs keep working on a self-hosted hub, where reaching the operator's own network is the point.
 */
const mon = (o: Partial<Monitor>): Monitor => ({ type: "HTTP", timeoutMs: 1500, maxRedirects: 3, acceptedStatus: [], ignoreTls: false, auto: false, method: "GET", ...o }) as unknown as Monitor;
const PRIVATE = ["10.0.0.5", "172.18.0.2", "192.168.1.10", "100.64.0.1", "[fd12:3456::1]"];

describe("outbound requests of a hosted hub", () => {
  const saved = process.env.TUGRA_EDITION;
  let inside: http.Server; // stands for a service next to the hub
  let hits = 0;
  let port = 0;
  const closers: (() => void)[] = [];
  /** A listener on loopback that is torn down after the test, whether it passed or not. */
  const listen = async (srv: net.Server): Promise<number> => {
    const socks = new Set<net.Socket>();
    srv.on("connection", (s: net.Socket) => void socks.add(s));
    closers.push(() => (socks.forEach((s) => s.destroy()), srv.close()));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    return (srv.address() as AddressInfo).port;
  };

  beforeAll(async () => {
    inside = http.createServer((req, res) => {
      hits++;
      res.end(req.url === "/v1/auth/token/lookup-self" ? "{}" : "internal");
    });
    await new Promise<void>((r) => inside.listen(0, "127.0.0.1", r));
    port = (inside.address() as AddressInfo).port;
  });
  afterAll(() => {
    inside.closeAllConnections();
    inside.close();
  });
  beforeEach(() => {
    hits = 0;
    process.env.TUGRA_EDITION = "cloud";
  });
  afterEach(() => {
    closers.splice(0).forEach((c) => c());
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.TUGRA_EDITION;
    else process.env.TUGRA_EDITION = saved;
  });

  it("does not check an inside address over a connection another part of the hub kept open to it", async () => {
    const kept = await new Promise<net.Socket>((done, fail) => {
      const req = http.get({ host: "localhost", port, agent: http.globalAgent }, (res) => res.resume().on("end", () => setImmediate(() => done(req.socket as net.Socket))));
      req.on("error", fail);
    });
    expect(kept.destroyed).toBe(false);
    hits = 0;
    await httpCheck(mon({ target: `http://localhost:${port}/` }));
    await new GuardedHttpGet(`http://localhost:${port}`, { apiPrefix: "", headers: () => ({}), label: "source" }).get("/x").catch(() => undefined);
    kept.destroy();
    expect(hits).toBe(0);
  });

  it("no request whose address is checked when its name is looked up uses the hub's common connections", () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [join(dir, e.name)] : []));
    const sites = files(join(__dirname, "..")).flatMap((f) => {
      const lines = fs.readFileSync(f, "utf8").split("\n");
      return lines.flatMap((l, i) => (/lookup: .*(guardedLookup|publicLookup|publicOnlyLookup)\b.*,|method.*\.\.\.customerTarget\(/.test(l) ? [{ at: `${f}:${i + 1}`, own: /\bagent: /.test(lines.slice(i - 3, i + 5).join("\n")) }] : []));
    });
    expect(sites.length).toBeGreaterThanOrEqual(6);
    expect(sites.filter((x) => !x.own).map((x) => x.at)).toEqual([]);
  });

  it("does not check a web address inside its own network, by number or by name", async () => {
    for (const host of ["127.0.0.1", "localhost", "2130706433", "[::ffff:127.0.0.1]"]) {
      expect(await httpCheck(mon({ target: `http://${host}:${port}/` }))).toMatchObject({ up: false, msg: expect.stringContaining("public") });
    }
    expect(hits).toBe(0);
  });

  it("does not follow a redirect into its own network", async () => {
    // The first hop is a public name; the test answers for it, then redirects inside.
    const first = http.createServer((_q, res) => res.writeHead(302, { location: `http://127.0.0.1:${port}/` }).end());
    const firstPort = await listen(first);
    const real = http.request;
    jest.spyOn(http, "request").mockImplementation(((url: URL, opts: http.RequestOptions, cb: (r: http.IncomingMessage) => void) =>
      String(url).includes("public.example") ? real(`http://127.0.0.1:${firstPort}/`, { ...opts, lookup: undefined }, cb) : real(url, opts, cb)) as never);
    const res = await httpCheck(mon({ target: "http://public.example/" }));
    expect(res.up).toBe(false);
    expect(hits).toBe(0);
  });

  it("does not open a TCP connection inside its own network", async () => {
    let opened = 0;
    const db = net.createServer((s) => (opened++, s.destroy()));
    const p = await listen(db);
    for (const host of ["127.0.0.1", "localhost"]) expect((await tcpCheck(mon({ type: "TCP", target: `${host}:${p}` }))).up).toBe(false);
    expect(opened).toBe(0);
  });

  it("does not ping inside its own network", async () => {
    for (const target of ["127.0.0.1", "localhost"]) expect(await pingCheck(mon({ type: "PING", target }))).toMatchObject({ up: false, msg: expect.stringContaining("public") });
  });

  it("does not ask a DNS server inside its own network", async () => {
    for (const dnsServer of ["127.0.0.11", "10.0.0.2", "10.0.0.2:53", "[fd00::1]:53"]) {
      expect(await dnsCheck(mon({ type: "DNS", target: "example.com", dnsServer, dnsRecordType: "A" }))).toMatchObject({ up: false, msg: expect.stringContaining("public") });
    }
  });

  it("refuses private addresses for notifications even when the private-target switch is on", async () => {
    for (const h of PRIVATE) await expect(assertSafeUrl(`http://${h}/`, { allowPrivate: true })).rejects.toThrow(/blocked/);
  });

  it("refuses private addresses as an import source, over HTTP and SSH", () => {
    for (const h of PRIVATE) {
      expect(() => assertAllowedUrl(`http://${h}/`)).toThrow(/blocked/);
      expect(() => assertAllowedSshTarget(h)).toThrow(/blocked/);
    }
  });

  it("refuses an import source whose name resolves inside", async () => {
    const err = await new Promise<Error | null>((r) => guardedLookup("localhost", {}, (e) => r(e)));
    expect(err?.message).toMatch(/blocked/);
  });

  it("does not send a secret store's token to a private address", async () => {
    const f = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    await expect(new VaultApiClient().verify("http://10.0.0.5:8200", "tok")).rejects.toThrow(/not allowed/);
    await expect(new InfisicalApiClient().verify("http://10.0.0.5:8080", "cid", "sec")).rejects.toThrow(/not allowed/);
    expect(f).not.toHaveBeenCalled();
  });

  it("does not send mail through a server inside its own network, even when the channel was saved earlier", async () => {
    let opened = 0;
    const smtp = net.createServer((s) => (opened++, s.end("554 no\r\n")));
    const smtpPort = await listen(smtp);
    const send = getProvider("smtp").send({ host: "localhost", port: smtpPort, to: "a@example.com" }, { title: "t", summary: "s", fields: [], links: [], level: "info" } as never);
    await expect(send).rejects.toThrow(/blocked/);
    expect(opened).toBe(0);
  });

  it("does not probe a certificate or a page at an address that is not public", async () => {
    const dial = jest.spyOn(tls, "connect").mockImplementation((() => new net.Socket()) as never);
    expect((await probeSsl("127.0.0.1", 500)).state).toBe("error");
    expect((await probeSslAt("10.0.0.5", "app.example.com")).ok).toBe(false);
    expect(dial).not.toHaveBeenCalled();
    void probeSsl("app.example.com", 500);
    expect(dial.mock.calls[0][0]).toMatchObject({ host: "app.example.com", lookup: publicLookup });
    expect((await probeHttpAt("127.0.0.1", "app.example.com", { tls: false, port })).status).toBeNull();
    expect(hits).toBe(0);
  });

  it("does not read a preview at an address only this network can reach", async () => {
    for (const ip of ["168.63.129.16", "198.18.0.1", "fec0::1", "2002:0a00:0005::1"]) {
      await expect(realTransport({ host: "shop.example.com", path: "/", scheme: "http", ip, publicOnly: true })).rejects.toThrow("blocked-address");
    }
  });

  it("still reaches public targets, pinned to the address that was checked", async () => {
    const answer = (...ips: string[]) => jest.spyOn(dns, "lookup").mockImplementation(((_h: string, _o: unknown, cb: (e: null, a: dns.LookupAddress[]) => void) => cb(null, ips.map((address) => ({ address, family: 4 })))) as never);
    answer("93.184.215.14");
    expect(customerTarget("1.1.1.1").lookup).toBeDefined();
    await expect(customerAddress("site.example")).resolves.toBe("93.184.215.14");
    await expect(customerAddress("8.8.8.8")).resolves.toBe("8.8.8.8");
    jest.restoreAllMocks();
    answer("93.184.215.14", "10.0.0.5"); // one inside address spoils the whole answer
    await expect(customerAddress("site.example")).rejects.toThrow(/public/);
  });

  it("dials the secret store and the mail server at the address that was checked, not at the name", async () => {
    jest.spyOn(dnsPromises, "lookup").mockResolvedValue([{ address: "93.184.215.14", family: 4 }] as never);
    const plain = jest.spyOn(globalThis, "fetch");
    const dial = jest.spyOn(https, "request").mockImplementation(() => {
      throw new Error("stop here");
    });
    await expect(new VaultApiClient().verify("https://vault.example.com", "tok")).rejects.toThrow();
    expect(dial.mock.calls[0][0]).toMatchObject({ host: "93.184.215.14", servername: "vault.example.com" });
    await expect(new InfisicalApiClient().verify("https://app.infisical.com", "cid", "sec")).rejects.toThrow();
    expect(dial.mock.calls[1][0]).toMatchObject({ host: "93.184.215.14", servername: "app.infisical.com", method: "POST" });
    expect(plain).not.toHaveBeenCalled();

    const mail = jest.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: async () => ({}) } as never);
    await getProvider("smtp").send({ host: "mail.example.com", to: "a@example.com" }, { title: "t", summary: "s", fields: [], links: [], level: "info" } as never);
    expect(mail.mock.calls[0][0]).toMatchObject({ host: "93.184.215.14", tls: { servername: "mail.example.com" } });
  });

  it("answers for a customer's domain from public resolvers only", async () => {
    const set = jest.spyOn(dnsPromises.Resolver.prototype, "setServers");
    const own = jest.spyOn(dnsPromises, "resolve4").mockResolvedValue(["172.18.0.2"]);
    jest.spyOn(dnsPromises.Resolver.prototype, "resolve4").mockResolvedValue(["93.184.215.14"] as never);
    await expect(new DnsLookupService().resolve4("db.example.com")).resolves.toEqual(["93.184.215.14"]);
    expect(set).toHaveBeenCalledWith(["1.1.1.1", "8.8.8.8", "9.9.9.9"]);
    expect(own).not.toHaveBeenCalled();
  });

  it.each(["cloud", "community"])("never hands Node a resolver port that aborts the process (%s)", async (edition) => {
    process.env.TUGRA_EDITION = edition;
    const set = jest.spyOn(Resolver.prototype, "setServers").mockImplementation(() => undefined);
    for (const dnsServer of ["1.1.1.1:0", "1.1.1.1:00", "[2606:4700::1111]:0", "1.1.1.1:65536"]) {
      expect(CreateMonitorSchema.safeParse({ name: "m", type: "DNS", target: "example.com", teamId: "t", dnsServer }).success).toBe(false);
      expect(await dnsCheck(mon({ type: "DNS", target: "example.com", dnsServer, dnsRecordType: "A" }))).toMatchObject({ up: false, msg: "invalid DNS server" }); // also one saved earlier
    }
    expect(set).not.toHaveBeenCalled();
    for (const dnsServer of ["1.1.1.1", "1.1.1.1:5353", "::1", "[::1]:53", "[::1]"]) {
      expect(CreateMonitorSchema.safeParse({ name: "m", type: "DNS", target: "example.com", teamId: "t", dnsServer }).success).toBe(true);
    }
  });

  it("unwraps an IPv4 address carried inside a 6to4 one", () => {
    expect(isPublicIp("2002:7f00:1::")).toBe(false);
    expect(isPublicIp("2002:0a00:5::1")).toBe(false);
    expect(isPublicIp("2002:0808:0808::1")).toBe(true);
  });

  it("gives up on an answer that trickles in", async () => {
    process.env.TUGRA_EDITION = "community"; // the test server is on loopback, which only the address check would refuse
    const slow = http.createServer((_q, res) => {
      const t = setInterval(() => res.write("x"), 20);
      res.on("close", () => clearInterval(t));
    });
    const p = await listen(slow);
    jest.spyOn(observedIp, "isSsrfSafeIp").mockReturnValue(true);
    await expect(safeRequest(`http://127.0.0.1:${p}/`, "", {}, { allowPrivate: true, method: "GET", signal: AbortSignal.timeout(200) })).rejects.toThrow();
  });

  it("asks public resolvers when a DNS monitor names none, so names of the services next to it stay private", async () => {
    const set = jest.spyOn(Resolver.prototype, "setServers");
    jest.spyOn(Resolver.prototype, "resolve").mockResolvedValue(["93.184.215.14"] as never);
    expect((await dnsCheck(mon({ type: "DNS", target: "example.com", dnsRecordType: "A" }))).up).toBe(true);
    expect(set).toHaveBeenCalledWith(["1.1.1.1", "8.8.8.8", "9.9.9.9"]);
    expect((await dnsCheck(mon({ type: "DNS", target: "example.com", dnsServer: "[2606:4700:4700::1111]:5353", dnsRecordType: "A" }))).up).toBe(true);
  });

  it("changes nothing on a self-hosted hub", async () => {
    process.env.TUGRA_EDITION = "community";
    expect((await httpCheck(mon({ target: `http://127.0.0.1:${port}/` }))).up).toBe(true);
    expect((await tcpCheck(mon({ type: "TCP", target: `localhost:${port}` }))).up).toBe(true);
    expect(() => assertAllowedUrl("http://10.0.0.5/")).not.toThrow();
    expect(assertAllowedSshTarget("192.168.1.10").host).toBe("192.168.1.10");
    await expect(assertSafeUrl("http://10.0.0.5/", { allowPrivate: true })).resolves.toBeUndefined();
    expect((await probeHttpAt("127.0.0.1", "app.example.com", { tls: false, port })).status).toBe(200);
  });
});
