import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROXY_FIXED_IP, PROXY_NET_GATEWAY, PROXY_NET_IP_RANGE, PROXY_NET_SUBNET, asksFixedAddress, buildProxyNetworkMigrateScript, proxyIpArgLines, proxyNetworkEnsureLines } from "./proxy-network";
import { buildProxySetupScript, PROXY_NAME } from "./deploy-script";
import { buildTunnelSetupScript } from "./tunnel-script";

// REAL bash + a fake docker that keeps the network state in files: NET=absent|old|fixed, CLASH=1 makes the fixed subnet unavailable.
let tmp: string;
let bin: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-pnet-"));
  bin = join(tmp, "bin");
  mkdirSync(bin);
  const sh = (n: string, b: string) => {
    writeFileSync(join(bin, n), `#!/bin/bash\n${b}\n`);
    chmodSync(join(bin, n), 0o755);
  };
  sh(
    "docker",
    [
      `S="${tmp}/state"; echo "$@" >> "${tmp}/calls"`,
      `net() { cat "$S/net" 2>/dev/null || echo absent; }`,
      `case "$1 $2" in`,
      `  "network inspect")`,
      `    [ "$(net)" = absent ] && exit 1`,
      `    case "$*" in *Labels*) [ "$(net)" = fixed ] && echo fixed-v1 || echo "";; *Driver*) echo "\${DRIVER:-bridge}";; *Containers*) echo "tugra-proxy tugra_app1 tugra-cfd ";; esac; exit 0;;`,
      `  "network create")`,
      `    name="\${@: -1}"`,
      `    if [ "$name" = tugra-proxy-next ]; then [ "\${CLASH:-0}" = 1 ] && exit 1; exit 0; fi`,
      `    [ "$(net)" != absent ] && { echo "already exists" >&2; exit 1; }`,
      `    case "$*" in *--subnet*) [ "\${CLASH:-0}" = 1 ] && exit 1; echo fixed > "$S/net";; *) echo old > "$S/net";; esac; exit 0;;`,
      `  "network rm") [ "$3" = tugra-proxy ] && echo absent > "$S/net"; exit 0;;`,
      `  "inspect -f") case "$*" in *tugra_app1*) echo "tugra_app1 web ";; *) echo "";; esac; exit 0;;`,
      `esac`,
      `exit 0`,
    ].join("\n"),
  );
  mkdirSync(join(tmp, "state"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const setNet = (v: "absent" | "old" | "fixed") => writeFileSync(join(tmp, "state", "net"), v);
const net = () => readFileSync(join(tmp, "state", "net"), "utf8").trim();
const run = (script: string, env: Record<string, string> = {}) => spawnSync("/bin/bash", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, ...env }, encoding: "utf8" });
const calls = () => (existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8") : "");

describe("proxy network addresses", () => {
  const num = (ip: string): number => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
  const range = (cidr: string): [number, number] => {
    const [ip, bits] = cidr.split("/");
    return [num(ip), num(ip) + 2 ** (32 - Number(bits)) - 1];
  };

  it("Docker can never hand out the proxy's or the gateway's address, and there is room for about a thousand containers", () => {
    const [from, to] = range(PROXY_NET_SUBNET);
    const [first, last] = range(PROXY_NET_IP_RANGE);
    expect(first).toBeGreaterThan(from);
    expect(last).toBeLessThanOrEqual(to);
    for (const ip of [PROXY_FIXED_IP, PROXY_NET_GATEWAY]) {
      expect(num(ip)).toBeGreaterThan(from);
      expect(num(ip)).toBeLessThan(first);
    }
    expect(PROXY_FIXED_IP).not.toBe(PROXY_NET_GATEWAY);
    expect(last - first + 1).toBeGreaterThanOrEqual(1000);
  });
});

describe("proxy network: created fixed when missing, never touched when present", () => {
  const ensure = proxyNetworkEnsureLines().join("\n");

  it("creates a missing network on the fixed subnet with the label", () => {
    setNet("absent");
    expect(run(ensure).status).toBe(0);
    expect(net()).toBe("fixed");
    expect(calls()).toContain(`network create --subnet ${PROXY_NET_SUBNET} --gateway 10.231.0.1 --ip-range 10.231.4.0/22 --label io.tugra.proxy-net=fixed-v1 tugra-proxy`);
  });

  it("falls back to the old way when the fixed subnet is taken on the box", () => {
    setNet("absent");
    expect(run(ensure, { CLASH: "1" }).status).toBe(0);
    expect(net()).toBe("old");
  });

  it.each(["old", "fixed"] as const)("leaves an existing %s network alone (no create, no remove)", (v) => {
    setNet(v);
    expect(run(ensure).status).toBe(0);
    expect(net()).toBe(v);
    expect(calls()).not.toMatch(/network (create|rm)/);
  });

  it("gives the proxy its fixed address only on the fixed network (Docker refuses --ip on an old one)", () => {
    const script = [...proxyIpArgLines(), `echo "ARG=[$TUGRA_PROXY_IP_ARG]"`].join("\n");
    setNet("fixed");
    expect(run(script).stdout).toContain(`ARG=[--ip ${PROXY_FIXED_IP}]`);
    setNet("old");
    expect(run(script).stdout).toContain("ARG=[]");
  });

  it("is what the proxy and the tunnel setups use, and the proxy runs with the address argument", () => {
    const p = buildProxySetupScript({ acmeEmail: "me@x.com" });
    expect(p).toContain(proxyNetworkEnsureLines().join("\n"));
    expect(p).not.toContain("docker network create tugra-proxy 2>/dev/null || true");
    expect(p).toContain("--network tugra-proxy $TUGRA_PROXY_IP_ARG");
    expect(p.indexOf("TUGRA_PROXY_IP_ARG=\"\"")).toBeLessThan(p.indexOf("docker run -d --name tugra-proxy"));
    expect(buildTunnelSetupScript({ token: "t" })).toContain(proxyNetworkEnsureLines().join("\n"));
  });
});

describe("proxy network migrate (operator-started)", () => {
  const script = buildProxyNetworkMigrateScript(PROXY_NAME);

  it("does nothing on a network that is already fixed", () => {
    setNet("fixed");
    const r = run(script);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("TUGRA_PROXYNET=already");
    expect(calls()).not.toMatch(/network (create|rm|disconnect)/);
  });

  it("refuses a swarm overlay and a taken subnet before detaching anything", () => {
    setNet("old");
    const o = run(script, { DRIVER: "overlay" });
    expect(o.stdout).toContain("TUGRA_PROXYNET=not-bridge");
    expect(o.status).not.toBe(0);
    const c = run(script, { CLASH: "1" });
    expect(c.stdout).toContain("TUGRA_PROXYNET=subnet-unavailable");
    expect(c.status).not.toBe(0);
    expect(calls()).not.toMatch(/network disconnect/);
    expect(net()).toBe("old");
  });

  it("moves an old network onto the fixed subnet: proxy first at its address, then the others with their aliases", () => {
    setNet("old");
    const r = run(script);
    expect(r.stdout).toContain("TUGRA_PROXYNET=done");
    expect(r.status).toBe(0);
    expect(net()).toBe("fixed");
    const c = calls();
    for (const m of ["tugra-proxy", "tugra_app1", "tugra-cfd"]) expect(c).toContain(`network disconnect -f tugra-proxy ${m}`);
    const proxyAt = c.indexOf(`network connect --ip ${PROXY_FIXED_IP} tugra-proxy tugra-proxy`);
    const appAt = c.indexOf("network connect --alias tugra_app1 --alias web tugra-proxy tugra_app1");
    expect(proxyAt).toBeGreaterThan(-1);
    expect(appAt).toBeGreaterThan(proxyAt);
    expect(c.indexOf("network disconnect")).toBeLessThan(c.indexOf("network rm tugra-proxy\n"));
  });
});

describe("a tenant cannot ask for a fixed address", () => {
  it("finds --ip, --ip6 and --link-local-ip in either form", () => {
    expect(asksFixedAddress(["--ip", "10.231.0.2"])).toBe("--ip");
    expect(asksFixedAddress(["--ip=10.231.0.2"])).toBe("--ip");
    expect(asksFixedAddress(["--ip6=fd00::2"])).toBe("--ip6");
    expect(asksFixedAddress(["--link-local-ip", "169.254.1.1"])).toBe("--link-local-ip");
    expect(asksFixedAddress(["--ipc=private", "--init", "-e", "IP=1"])).toBeNull();
  });
});
