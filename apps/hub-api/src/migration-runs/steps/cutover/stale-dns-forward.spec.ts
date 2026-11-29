import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import { H, IP, makeRig, zoneRec, type Rig } from "./testing/cutover-rig";
import { FORWARD_FILE, buildForwardInstallScript, buildForwardRemoveScript, forwardFileYaml, forwardPlan, parseForwardOutput } from "./stale-dns-forward";
import type { Entry } from "./run-cutover-logic";

beforeEach(() => jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

const COOLIFY_ARGS = '["--ping=true","--entrypoints.http.address=:80","--entrypoints.https.address=:443","--providers.file.directory=/traefik/dynamic/","--providers.file.watch=true","--certificatesresolvers.letsencrypt.acme.httpchallenge=true"] null';

describe("the stale-DNS forward file (R39)", () => {
  it("routes each host on :80 and :443 to the new server, HTTPS checked under the host's own name", () => {
    const y = forwardFileYaml(["b.example.com", "a.example.com", "a.example.com"], "203.0.113.7");
    expect(y).toContain('rule: "Host(`a.example.com`)"');
    expect(y).toContain('- url: "http://203.0.113.7"');
    expect(y).toContain('- url: "https://203.0.113.7"');
    expect(y).toContain('serverName: "a.example.com"');
    expect(y).toContain("certResolver: letsencrypt");
    expect(y.match(/entryPoints: \["https"\]/g)).toHaveLength(2); // one per host, duplicates folded
    expect(forwardFileYaml(["a.example.com"], "2001:db8::1")).toContain('url: "https://[2001:db8::1]"');
  });

  it("refuses a hostname or an address that could break out of the file", () => {
    expect(() => forwardFileYaml(["a.example.com`) || Host(`x"], IP)).toThrow(/hostname/);
    expect(() => forwardFileYaml(["a.example.com"], "1.2.3.4\nhttp:")).toThrow(/address/);
    expect(() => forwardFileYaml([], IP)).toThrow(/no hosts/);
  });

  it("groups the flipped hosts by the old server the hub reaches; an app with no known old server is named", () => {
    const e = (hostname: string, applicationId: string, state = "VERIFIED"): Entry => ({ hostname, applicationId, state, flippedAt: "2026-11-29T00:00:00.000Z" }) as Entry;
    const apps = [
      { appId: "a1", itemRef: "app:srvA:u1" },
      { appId: "a2", itemRef: "app:srvB:u2" },
      { appId: "a3", itemRef: "app:_:u3" },
    ] as never;
    const p = forwardPlan([e("one.example.com", "a1"), e("two.example.com", "a2"), e("three.example.com", "a3"), e("four.example.com", "a1", "BLOCKED")], apps, { srvA: "tugra-old-a" });
    expect([...p.byServer]).toEqual([["tugra-old-a", ["one.example.com"]]]);
    expect(p.unreachable.sort()).toEqual(["three.example.com", "two.example.com"]);
  });
});

/** The scripts run by bash against a stubbed docker that inspects a Coolify Traefik whose /traefik mount is a temp directory. */
describe("the forward scripts against a stubbed docker", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tugra-fwd-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  function box(o: { image?: string; args?: string; running?: boolean; absent?: boolean } = {}) {
    const base = join(root, `b${n++}`);
    const proxy = join(base, "proxy");
    mkdirSync(join(proxy, "dynamic"), { recursive: true });
    const bin = join(base, "bin");
    mkdirSync(bin);
    const docker = [
      "#!/bin/bash",
      o.absent ? "exit 1" : "",
      'f="$4"',
      'case "$f" in',
      `  *Mounts*) echo "${proxy}";;`,
      `  *Config.Image*) echo "${o.image ?? "traefik:v3.6"}";;`,
      `  *State.Running*) echo "${o.running === false ? "false" : "true"}";;`,
      `  *Config.Cmd*) echo '${o.args ?? COOLIFY_ARGS}';;`,
      "esac",
    ].join("\n");
    writeFileSync(join(bin, "docker"), docker);
    chmodSync(join(bin, "docker"), 0o755);
    const run = (script: string) => {
      const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } });
      return parseForwardOutput(r.status ?? -1, `${r.stdout}${r.stderr}`);
    };
    return { file: join(proxy, "dynamic", FORWARD_FILE), run };
  }

  it("writes the file Traefik loads, then removes it", () => {
    const b = box();
    expect(b.run(buildForwardInstallScript(["a.example.com"], IP))).toBe("installed");
    expect(readFileSync(b.file, "utf8")).toBe(forwardFileYaml(["a.example.com"], IP));
    expect(b.run(buildForwardRemoveScript())).toBe("removed");
    expect(existsSync(b.file)).toBe(false);
  });

  it("writes nothing to a proxy that is not Coolify's Traefik, is stopped, or is missing", () => {
    for (const [o, want] of [
      [{ image: "lucaslorentz/caddy-docker-proxy:2.8-alpine" }, "not-traefik"],
      [{ args: '["--entrypoints.web.address=:80"] null' }, "unsupported"],
      [{ running: false }, "proxy-stopped"],
      [{ absent: true }, "no-proxy"],
    ] as const) {
      const b = box(o);
      expect(b.run(buildForwardInstallScript(["a.example.com"], IP))).toBe(want);
      expect(existsSync(b.file)).toBe(false);
    }
  });
});

describe("OBSERVE and FINALIZE put the forward up and take it down (two-box)", () => {
  async function afterCutover(): Promise<Rig> {
    const rig = makeRig({ apps: [{ id: "a1", host: H(1) }, { id: "a2", host: H(2) }], zone: [zoneRec("r1", H(1)), zoneRec("r2", H(2))], options: { ttlPolicy: "skip-ack", sourceHostServers: { coolA: "tugra-old" } } });
    for (const a of rig.world.apps) a.itemRef = `app:coolA:${a.appId}`;
    await rig.driver.drive(rig.handlers.dns);
    await rig.driver.drive(rig.handlers.tls);
    rig.driver.setStep("VERIFY", { status: "PASSED" });
    rig.driver.approve("VERIFY", "d".repeat(64), { acceptDataRisk: true, expiresAt: null });
    expect((await rig.driver.drive(rig.handlers.cut, { between: () => rig.cutover.idle() })).status).toBe("PASSED");
    rig.driver.setStep("CUTOVER", { status: "PASSED" });
    return rig;
  }
  const fwdCalls = (spy: jest.SpyInstance) => spy.mock.calls.filter((c) => c[0] === "tugra-old").map((c) => ({ install: (c[1] as string).includes("TUGRA_FWD=installed"), ns: (c[3] as { hostNamespaces?: boolean })?.hostNamespaces }));

  it("the window writes the forward on the old server once; FINALIZE removes it", async () => {
    const rig = await afterCutover();
    const exec = jest.spyOn(rig.world, "exec").mockImplementation(async (serverId, script) => (serverId === "tugra-old" ? { exitCode: 0, output: script.includes("TUGRA_FWD=installed") ? "TUGRA_FWD=installed\n" : "TUGRA_FWD=removed\n" } : { exitCode: 0, output: "" }));
    await rig.driver.tick(rig.handlers.obs);
    expect(fwdCalls(exec)).toEqual([{ install: true, ns: true }]);
    const script = exec.mock.calls.find((c) => c[0] === "tugra-old")![1] as string;
    expect(script).toContain(Buffer.from(forwardFileYaml([H(1), H(2)], IP)).toString("base64"));
    expect(rig.driver.rec("OBSERVE").compensation!.forward).toEqual({ servers: ["tugra-old"] });
    expect(rig.driver.eventCodes()).toContain("observe.forward-installed");
    exec.mockClear();
    rig.driver.setStep("OBSERVE", { status: "PASSED" });
    expect((await rig.driver.drive(rig.handlers.fin)).status).toBe("PASSED");
    expect(fwdCalls(exec)).toEqual([{ install: false, ns: true }]);
    expect(rig.driver.eventCodes()).toContain("finalize.forward-removed");
  });

  it("a reverse of the window removes the forward, and fails while it cannot", async () => {
    const rig = await afterCutover();
    let removeOk = false;
    jest.spyOn(rig.world, "exec").mockImplementation(async (serverId, script) =>
      serverId === "tugra-old" ? { exitCode: script.includes("TUGRA_FWD=installed") || removeOk ? 0 : 1, output: script.includes("TUGRA_FWD=installed") ? "TUGRA_FWD=installed\n" : removeOk ? "TUGRA_FWD=removed\n" : "TUGRA_FWD=write-failed\n" } : { exitCode: 0, output: "" },
    );
    await rig.driver.tick(rig.handlers.obs);
    expect(await rig.driver.compensate(rig.handlers.obs, "reverse")).toMatchObject({ outcome: "failed", code: "observe.reverse-forward-failed" });
    removeOk = true;
    expect((await rig.driver.compensate(rig.handlers.obs, "reverse")).outcome).toBe("done");
  });

  it("names the hosts it cannot forward when the old server has no agent", async () => {
    const rig = await afterCutover();
    rig.driver.run.options = { ...rig.driver.run.options, sourceHostServers: undefined };
    await rig.driver.tick(rig.handlers.obs);
    expect(rig.driver.eventCodes()).toContain("observe.forward-no-agent");
    expect(rig.driver.rec("OBSERVE").compensation!.forward).toEqual({ servers: [] });
  });
});
