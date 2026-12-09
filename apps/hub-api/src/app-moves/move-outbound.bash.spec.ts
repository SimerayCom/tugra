/**
 * Matrix row 31, run for real: a target behind a strict ufw / DOCKER-USER rule set needs no inbound port for a move, only outgoing connections
 * that get their answers back. The network check of the move preflight (buildFitProbeScript's `net_check`) is executed by bash with the REAL
 * curl against a REAL HTTP listener on loopback (the hub), against a port nothing listens on (refused), and against a listener that accepts the
 * connection and never answers (what a stateless firewall that drops the replies looks like to the caller). The probe's own parse and the
 * preflight's verdict (evaluateFit) are then applied to what the real script printed.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcp, type Server as TcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { MOVE_EXTRA_TOOLS, evaluateFit, type FitApp, type FitFacts, type FitServer } from "./move-preflight-fit";
import { buildFitProbeScript, parseFitProbe, type FitProbeInput } from "./move-preflight-probe";

const curlOk = spawnSync("curl", ["--version"]).status === 0 && spawnSync("bash", ["-c", "true"]).status === 0;
const d = curlOk ? describe : describe.skip;


/** bash is run asynchronously: the listener lives in this same process and must be able to answer while the script runs. */
const bash = (script: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string }> =>
  new Promise((resolve) => {
    const c = spawn("bash", ["-c", script], { env });
    let stdout = "";
    c.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    c.on("close", (code) => resolve({ code, stdout }));
  });
const input: FitProbeInput = { tools: [], hub: true };
const server = (id: string): FitServer => ({ id, name: id, online: true, agentVersion: "0.1.0-beta.89", arch: "amd64", dns01: false });
const app: FitApp = { name: "blog", source: "IMAGE", prebuildEligible: false, pinSha: null, gitBranch: "main", hasGitCredentials: false, registryRefs: [], localRefs: [], needsDns01: false };
const facts = (net: Record<string, { http: number; curlExit: number }>): FitFacts => {
  const probe = (n: typeof net) => ({ docker: "27.3.1", arch: "amd64", tools: {}, running: null, images: {}, registry: {}, net: n });
  return { server: { source: server("s1"), target: server("s2") }, probe: { source: probe({}), target: probe(net) }, failed: { source: false, target: false }, git: { state: "skipped" }, needTools: { source: MOVE_EXTRA_TOOLS, target: MOVE_EXTRA_TOOLS }, maxImageBytes: 40 * 1024 ** 3, carryRegistryImages: false, live: false };
};

d("the move needs outgoing connections only (row 31; real curl, real listeners)", () => {
  let hub: Server;
  let hubPort: number;
  let silent: TcpServer;
  let silentPort: number;
  const held: Socket[] = [];
  const paths: string[] = [];

  beforeAll(async () => {
    hub = createServer((req, res) => {
      paths.push(String(req.url));
      res.end("ok");
    });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    hubPort = (hub.address() as AddressInfo).port;
    // accepts the TCP connection, reads the request, never writes a byte back
    silent = createTcp((sock) => {
      held.push(sock);
      sock.on("data", () => undefined);
      sock.on("error", () => undefined);
    });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    silentPort = (silent.address() as AddressInfo).port;
  });
  afterAll(async () => {
    for (const s of held) s.destroy();
    await new Promise<void>((r) => hub.close(() => r()));
    await new Promise<void>((r) => silent.close(() => r()));
  });

  /** The fit probe exactly as the agent would run it, on a host with no docker, reaching the hub at `origin`. */
  const probe = async (origin: string) => {
    const r = await bash(buildFitProbeScript(input), { PATH: "/usr/bin:/bin", TUGRA_HUB_ORIGIN: origin });
    return { out: r.stdout, parsed: parseFitProbe(r.stdout, input) };
  };

  it("a hub that answers: the real script prints `hub 200 0`, the parse reads it and the preflight finds nothing to block", async () => {
    const r = await probe(`http://127.0.0.1:${hubPort}`);
    expect(r.out).toContain("TUGRA_FIT_NET hub 200 0");
    expect(paths).toContain("/health");
    expect(r.parsed?.net.hub).toEqual({ http: 200, curlExit: 0 });
    expect(evaluateFit(app, facts(r.parsed!.net)).findings.filter((f) => f.code === "target_unreachable")).toEqual([]);
  });

  it("nothing listening at the hub's address (refused): curl exit 7, a target_unreachable blocker that names the refusal", async () => {
    const r = await probe("http://127.0.0.1:1");
    expect(r.parsed?.net.hub).toEqual({ http: 0, curlExit: 7 });
    const f = evaluateFit(app, facts(r.parsed!.net)).findings.find((x) => x.code === "target_unreachable")!;
    expect(f).toMatchObject({ kind: "blocker", details: { side: "target", target: "hub", curlExit: 7, reason: "refused" } });
  });

  it("a hub that takes the connection and whose replies never come back (what a stateless firewall does): curl exit 28 after the time limit, blocked as a timeout", async () => {
    const t0 = Date.now();
    const r = await probe(`http://127.0.0.1:${silentPort}`);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(9000);
    expect(r.parsed?.net.hub).toEqual({ http: 0, curlExit: 28 });
    const f = evaluateFit(app, facts(r.parsed!.net)).findings.find((x) => x.code === "target_unreachable")!;
    expect(f).toMatchObject({ kind: "blocker", details: { target: "hub", curlExit: 28, reason: "timeout" } });
  }, 40_000);

  it("a host whose agent reported no hub address cannot reach the hub: the script says so (exit 64) and the preflight blocks", async () => {
    const r = await bash(buildFitProbeScript(input), { PATH: "/usr/bin:/bin" });
    const parsed = parseFitProbe(r.stdout, input);
    expect(parsed?.net.hub).toEqual({ http: 0, curlExit: 64 });
    expect(evaluateFit(app, facts(parsed!.net)).findings.find((x) => x.code === "target_unreachable")).toMatchObject({ details: { reason: "no_origin" } });
  });

  it("the probe only ever dials out: it opens no listening port and publishes none", () => {
    const script = buildFitProbeScript({ tools: [], hub: true, netHosts: ["registry-1.docker.io"], registryRefs: ["nginx:1"] });
    expect(script).not.toMatch(/\bnc\b|ncat|socat|-p \d|--publish|\blisten\b|ufw|iptables/);
  });

  it("the preflight's text for an unanswered connection says a move needs outgoing connections only, with their replies allowed back", () => {
    const en = JSON.parse(readFileSync(join(__dirname, "../../../web/src/i18n/locales/en/apps.json"), "utf8")) as Record<string, string>;
    const t = en["moveBlocker_target_unreachable_timeout"];
    expect(t).toMatch(/only needs .*outgoing connections/i);
    expect(t).toMatch(/no (inbound|incoming) port/i);
    expect(t).toMatch(/allow established and returning traffic/i);
  });
});
