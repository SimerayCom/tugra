/**
 * Matrix row 72, run for real: the probe script of a move's temporary-address check is executed by bash with the REAL curl against a REAL HTTP
 * listener on loopback. The app's host name is resolved to the listener with `curl --resolve` (the way the move reaches a name before DNS
 * points at the new server), and the listener records the Host header it received, so the test proves the request carried the app's name.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildTempProbeScript, parseTempProbe, tempProbeOk } from "./move-temp-probe";

/** bash is run asynchronously: the listener lives in this same process and must be able to answer while the script runs. */
const bash = (script: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string }> =>
  new Promise((resolve) => {
    const c = spawn("bash", ["-c", script], { env });
    let stdout = "";
    c.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    c.on("close", (code) => resolve({ code, stdout }));
  });

const curlOk = spawnSync("curl", ["--version"]).status === 0;
const d = curlOk ? describe : describe.skip;

d("the temporary-address probe (real bash, real curl, real listener)", () => {
  let server: Server;
  let port: number;
  let hosts: string[];
  let answer: { status: number; delayMs?: number; body?: string } = { status: 200 };
  beforeAll(async () => {
    server = createServer((req, res) => {
      hosts.push(String(req.headers.host));
      setTimeout(() => {
        res.statusCode = answer.status;
        res.end(answer.body ?? "hello");
      }, answer.delayMs ?? 0);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    hosts = [];
    answer = { status: 200 };
  });

  const probe = async (over: Partial<Parameters<typeof buildTempProbeScript>[0]> = {}) => {
    const script = buildTempProbeScript({ host: "shop.example.com", address: "127.0.0.1", https: false, port, ...over });
    const r = await bash(script, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    return { code: r.code, out: r.stdout, parsed: parseTempProbe(r.stdout) };
  };

  it("reaches the listener by the app's NAME resolved to the address: the Host header is the app's host name and the status comes back", async () => {
    const r = await probe();
    expect(r.code).toBe(0);
    expect(r.parsed).toEqual({ status: 200, curlExit: 0 });
    expect(hosts).toEqual([`shop.example.com:${port}`]);
    expect(tempProbeOk(r.parsed)).toBe(true);
  });

  it("probes exactly once", async () => {
    await probe();
    expect(hosts).toHaveLength(1);
  });

  it("records the status of an app that answers with an error, and judges only a server error (5xx) as down", async () => {
    for (const [status, ok] of [[204, true], [301, true], [401, true], [404, true], [500, false], [502, false], [503, false]] as const) {
      answer = { status };
      const r = await probe();
      expect(r.parsed).toEqual({ status, curlExit: 0 });
      expect(tempProbeOk(r.parsed)).toBe(ok);
    }
  });

  it("the proxy's own answer for a host it has no router for (404 \"page not found\") is not the app: it is flagged, and never counts as serving", async () => {
    answer = { status: 404, body: "404 page not found\n" };
    const r = await probe();
    expect(r.parsed).toEqual({ status: 404, curlExit: 0, proxyNotFound: true });
    expect(tempProbeOk(r.parsed)).toBe(false);
  });

  it("an app that answers 404 itself (an API without a root page) still counts as serving", async () => {
    answer = { status: 404, body: '{"error":"no such route"}' };
    const r = await probe();
    expect(r.parsed).toEqual({ status: 404, curlExit: 0 });
    expect(tempProbeOk(r.parsed)).toBe(true);
    answer = { status: 200, body: "404 page not found" }; // the words are only the proxy's when the status is 404
    expect(tempProbeOk((await probe()).parsed)).toBe(true);
  });

  it("nothing listening: no status, curl's own exit code (connection refused), never ok", async () => {
    const r = await probe({ port: 1 });
    expect(r.code).toBe(0); // the script always reports; it is the parse that decides
    expect(r.parsed).toEqual({ status: null, curlExit: 7 });
    expect(tempProbeOk(r.parsed)).toBe(false);
  });

  it("a server that accepts and never answers (replies dropped) ends at the time limit with curl exit 28", async () => {
    answer = { status: 200, delayMs: 30_000 };
    const script = buildTempProbeScript({ host: "shop.example.com", address: "127.0.0.1", https: false, port, maxTimeSec: 2 });
    const r = await bash(script, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    expect(parseTempProbe(r.stdout)).toEqual({ status: null, curlExit: 28 });
  }, 20_000);

  it("refuses a name, address or port a shell must never see", () => {
    expect(() => buildTempProbeScript({ host: "a.com; reboot", address: "127.0.0.1", https: true })).toThrow(/host/);
    expect(() => buildTempProbeScript({ host: "a.com", address: "1.2.3.4 -o /etc/x", https: true })).toThrow(/address/);
    expect(() => buildTempProbeScript({ host: "a.com", address: "1.2.3.4", https: true, port: 70000 })).toThrow(/port/);
    expect(() => buildTempProbeScript({ host: "-a.com", address: "1.2.3.4", https: true })).toThrow(/host/);
  });

  it("https goes to 443 by default (with -k: no certificate exists for the name yet) and http to 80; an IPv6 address is bracketed for --resolve", () => {
    const s = buildTempProbeScript({ host: "shop.example.com", address: "5.6.7.8", https: true });
    expect(s).toContain("--resolve 'shop.example.com:443:5.6.7.8'");
    expect(s).toContain("-k");
    expect(s).toContain("'https://shop.example.com/'");
    expect(buildTempProbeScript({ host: "shop.example.com", address: "5.6.7.8", https: false })).toContain("--resolve 'shop.example.com:80:5.6.7.8'");
    expect(buildTempProbeScript({ host: "shop.example.com", address: "2001:db8::1", https: true })).toContain("--resolve 'shop.example.com:443:[2001:db8::1]'");
  });

  it("parseTempProbe reads one marker line and nothing else", () => {
    expect(parseTempProbe("TUGRA_TEMP_PROBE 000 28\n")).toEqual({ status: null, curlExit: 28 });
    expect(parseTempProbe("noise\nTUGRA_TEMP_PROBE 200 0\n")).toEqual({ status: 200, curlExit: 0 });
    expect(parseTempProbe("")).toBeNull();
    expect(parseTempProbe("TUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE 500 0\n")).toBeNull();
    expect(parseTempProbe("TUGRA_TEMP_PROBE abc 0")).toBeNull();
    expect(tempProbeOk(null)).toBe(false);
  });
});
