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
const CONTROL = "tugra-nx-test.invalid";
const d = curlOk ? describe : describe.skip;

d("the temporary-address probe (real bash, real curl, real listener)", () => {
  // Every probe starts a real bash and two real curls, and one test runs seven of them: on a loaded machine that outlasts jest's 5 s
  // default, and a test cut off there keeps probing in the background and changes the listener's answers under the next test. The
  // limit fits the work; what each probe asserts is unchanged (curl's own --max-time still bounds a probe that hangs).
  jest.setTimeout(60_000);
  let server: Server;
  let port: number;
  let hosts: string[];
  let answer: { status: number; delayMs?: number; body?: string; location?: string } = { status: 200 };
  /** What the listener (standing in for the proxy) answers for a name it has no router for. */
  let unknown: { status: number; body: string; location?: string } = { status: 404, body: "404 page not found\n" };
  beforeAll(async () => {
    server = createServer((req, res) => {
      const h = String(req.headers.host);
      hosts.push(h);
      const a = h.startsWith(CONTROL) ? unknown : answer;
      setTimeout(() => {
        res.statusCode = a.status;
        if (a.location) res.setHeader("location", a.location.replace("{host}", h.replace(/:\d+$/, "")));
        res.end(a.body ?? "hello");
      }, h.startsWith(CONTROL) ? 0 : answer.delayMs ?? 0);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    hosts = [];
    answer = { status: 200 };
    unknown = { status: 404, body: "404 page not found\n" };
  });

  const probe = async (over: Partial<Parameters<typeof buildTempProbeScript>[0]> = {}) => {
    const script = buildTempProbeScript({ host: "shop.example.com", address: "127.0.0.1", https: false, port, controlHost: CONTROL, ...over });
    const r = await bash(script, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    return { code: r.code, out: r.stdout, parsed: parseTempProbe(r.stdout) };
  };

  it("reaches the listener by the app's NAME resolved to the address: the Host header is the app's host name and the status comes back", async () => {
    const r = await probe();
    expect(r.code).toBe(0);
    expect(r.parsed).toEqual({ status: 200, curlExit: 0, control: "differs" });
    expect(hosts).toEqual([`shop.example.com:${port}`, `${CONTROL}:${port}`]); // the app's name, then the control name nobody serves
    expect(tempProbeOk(r.parsed)).toBe(true);
  });

  it("asks for the app's name exactly once (and once for the control name)", async () => {
    await probe();
    expect(hosts.filter((h) => h.startsWith("shop.example.com"))).toHaveLength(1);
    expect(hosts).toHaveLength(2);
  });

  it("records the status of an app that answers with an error, and judges only a server error (5xx) as down", async () => {
    for (const [status, ok] of [[204, true], [301, true], [401, true], [404, true], [500, false], [502, false], [503, false]] as const) {
      answer = { status };
      const r = await probe();
      expect(r.parsed).toEqual({ status, curlExit: 0, control: "differs" });
      expect(tempProbeOk(r.parsed)).toBe(ok);
    }
  });

  it("an app that answers 404 itself (an API without a root page) still counts as serving", async () => {
    answer = { status: 404, body: '{"error":"no such route"}' };
    const r = await probe();
    expect(r.parsed).toEqual({ status: 404, curlExit: 0, control: "differs" });
    expect(tempProbeOk(r.parsed)).toBe(true);
  });

  it("the proxy answering in the app's place (no router for the name, or one it dropped) is not the app: identical to the unknown name's answer, never ok", async () => {
    answer = { status: 404, body: "404 page not found\n" };
    const r = await probe();
    expect(r.parsed).toEqual({ status: 404, curlExit: 0, control: "same" });
    expect(tempProbeOk(r.parsed)).toBe(false);
    // a catch-all that answers every unknown name with a page of its own: the same page for the app's name is still not the app
    unknown = { status: 200, body: "<h1>parked</h1>" };
    answer = { status: 200, body: "<h1>parked</h1>" };
    expect(tempProbeOk((await probe()).parsed)).toBe(false);
    // ... and a redirect the proxy gives every name (only the name in its target differs) is not the app either
    unknown = { status: 301, body: "Moved Permanently", location: "https://{host}/" };
    answer = { status: 301, body: "Moved Permanently", location: "https://{host}/" };
    expect(tempProbeOk((await probe()).parsed)).toBe(false);
  });

  it("an answer that differs from the unknown name's in status, body or redirect path is the app", async () => {
    answer = { status: 404, body: "404 page not found" }; // no newline: not byte for byte the proxy's
    expect(tempProbeOk((await probe()).parsed)).toBe(true);
    answer = { status: 200, body: "404 page not found\n" };
    expect(tempProbeOk((await probe()).parsed)).toBe(true);
    unknown = { status: 301, body: "Moved Permanently", location: "https://{host}/" };
    answer = { status: 301, body: "Moved Permanently", location: "https://{host}/login" };
    expect(tempProbeOk((await probe()).parsed)).toBe(true);
  });

  it("a control that gets no answer proves nothing: the probe fails closed even though the app's name answered", async () => {
    const script = buildTempProbeScript({ host: "shop.example.com", address: "127.0.0.1", https: false, port, controlHost: CONTROL });
    // the control's request is made to fail by pointing its --resolve at a closed port; the app's request is untouched
    const broken = script.replace(`'${CONTROL}:${port}:127.0.0.1' 'http://${CONTROL}:${port}/'`, `'${CONTROL}:1:127.0.0.1' 'http://${CONTROL}:1/'`);
    expect(broken).not.toBe(script);
    const r = await bash(broken, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    const a = parseTempProbe(r.stdout);
    expect(a).toEqual({ status: 200, curlExit: 0, control: "unknown" });
    expect(tempProbeOk(a)).toBe(false);
  });

  it("a large answer is read only up to 64 KiB (nothing more is written to the target's disk) and still counts as the app", async () => {
    answer = { status: 200, body: "x".repeat(4 * 1024 * 1024) };
    const r = await probe();
    expect(r.parsed).toEqual({ status: 200, curlExit: 0, control: "differs" });
    expect(tempProbeOk(r.parsed)).toBe(true);
    const s = buildTempProbeScript({ host: "shop.example.com", address: "127.0.0.1", https: false, port });
    expect(s).toContain("head -c 65537");
  }, 30_000);

  it("nothing listening: no status, curl's own exit code (connection refused), never ok", async () => {
    const r = await probe({ port: 1 });
    expect(r.code).toBe(0); // the script always reports; it is the parse that decides
    expect(r.parsed).toEqual({ status: null, curlExit: 7, control: "unknown" });
    expect(tempProbeOk(r.parsed)).toBe(false);
  });

  it("a server that accepts and never answers (replies dropped) ends at the time limit with curl exit 28", async () => {
    answer = { status: 200, delayMs: 30_000 };
    const script = buildTempProbeScript({ host: "shop.example.com", address: "127.0.0.1", https: false, port, maxTimeSec: 2, controlHost: CONTROL });
    const r = await bash(script, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    expect(parseTempProbe(r.stdout)).toEqual({ status: null, curlExit: 28, control: "unknown" });
  }, 20_000);

  it("refuses a name, address or port a shell must never see", () => {
    expect(() => buildTempProbeScript({ host: "a.com; reboot", address: "127.0.0.1", https: true })).toThrow(/host/);
    expect(() => buildTempProbeScript({ host: "a.com", address: "1.2.3.4 -o /etc/x", https: true })).toThrow(/address/);
    expect(() => buildTempProbeScript({ host: "a.com", address: "1.2.3.4", https: true, port: 70000 })).toThrow(/port/);
    expect(() => buildTempProbeScript({ host: "-a.com", address: "1.2.3.4", https: true })).toThrow(/host/);
    expect(() => buildTempProbeScript({ host: "a.com", address: "1.2.3.4", https: true, controlHost: "x'; reboot" })).toThrow(/control/);
    expect(() => buildTempProbeScript({ host: "a.com", address: "1.2.3.4", https: true, controlHost: "a.com" })).toThrow(/control/);
    // the control name is a fresh one each time, under .invalid (a name that can never exist)
    expect(buildTempProbeScript({ host: "a.com", address: "1.2.3.4", https: true })).toMatch(/--resolve 'tugra-nx-[0-9a-f]{16}\.invalid:443:1\.2\.3\.4'/);
  });

  it("https goes to 443 by default (with -k: no certificate exists for the name yet) and http to 80; an IPv6 address is bracketed for --resolve", () => {
    const s = buildTempProbeScript({ host: "shop.example.com", address: "5.6.7.8", https: true });
    expect(s).toContain("--resolve 'shop.example.com:443:5.6.7.8'");
    expect(s).toContain("-k");
    expect(s).toContain("'https://shop.example.com/'");
    expect(buildTempProbeScript({ host: "shop.example.com", address: "5.6.7.8", https: false })).toContain("--resolve 'shop.example.com:80:5.6.7.8'");
    expect(buildTempProbeScript({ host: "shop.example.com", address: "2001:db8::1", https: true })).toContain("--resolve 'shop.example.com:443:[2001:db8::1]'");
  });

  it("parseTempProbe reads one marker line of each kind and nothing else", () => {
    expect(parseTempProbe("TUGRA_TEMP_PROBE 000 28\nTUGRA_TEMP_PROBE_CONTROL unknown\n")).toEqual({ status: null, curlExit: 28, control: "unknown" });
    expect(parseTempProbe("noise\nTUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE_CONTROL same\n")).toEqual({ status: 200, curlExit: 0, control: "same" });
    expect(parseTempProbe("TUGRA_TEMP_PROBE 200 0\n")).toBeNull(); // no control: the probe cannot tell the app from the proxy
    expect(parseTempProbe("")).toBeNull();
    expect(parseTempProbe("TUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE 500 0\nTUGRA_TEMP_PROBE_CONTROL differs\n")).toBeNull();
    expect(parseTempProbe("TUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE_CONTROL maybe\n")).toBeNull();
    expect(parseTempProbe("TUGRA_TEMP_PROBE abc 0\nTUGRA_TEMP_PROBE_CONTROL differs")).toBeNull();
    expect(tempProbeOk(null)).toBe(false);
    expect(tempProbeOk({ status: 200, curlExit: 0, control: "unknown" })).toBe(false);
    expect(tempProbeOk({ status: 200, curlExit: 0, control: "differs" })).toBe(true);
  });
});
