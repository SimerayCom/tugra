import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunScript, type AppSpec } from "./deploy-script";
import { buildComposeUpScript } from "./compose-script";
import { composeSubnets, ipv4Range, subnetProblem, subnetRouteSteps } from "./compose-subnets";
import { evaluateComposePolicy } from "./compose-safety";

let d: string;
beforeEach(() => (d = mkdtempSync(join(tmpdir(), "net-"))));
afterEach(() => rmSync(d, { recursive: true, force: true }));
/** Runs the lines with a docker that answers `network inspect` and `run` with the given text. */
function run(lines: string[], o: { inspect?: string; routes?: string }): { status: number | null; out: string } {
  if (o.inspect !== undefined) writeFileSync(join(d, "inspect"), o.inspect);
  if (o.routes !== undefined) writeFileSync(join(d, "routes"), o.routes);
  writeFileSync(join(d, "docker"), `#!/bin/bash\ncase "$1" in network) cat ${d}/inspect;; run) echo "$@" >> ${d}/log; cat ${d}/routes;; esac 2>/dev/null\n`);
  chmodSync(join(d, "docker"), 0o755);
  const r = spawnSync("bash", ["-c", ["set -e", ...lines, "echo WENT-ON"].join("\n")], { encoding: "utf8", env: { PATH: `${d}:${process.env.PATH}`, TUGRA_AGENT_IMAGE: "agent:1" } });
  return { status: r.status, out: r.stdout + r.stderr };
}

describe("a network named in the Docker options", () => {
  const app = (dockerOptions: string, extra: object = {}) => ({ id: "abc", name: "a", source: "IMAGE", image: "nginx", env: {}, dockerOptions, ...extra }) as unknown as AppSpec;
  const steps = (dockerOptions: string, extra: object = {}) =>
    buildRunScript(app(dockerOptions, extra), "v1").split("\n").filter((l) => l.startsWith("TUGRA_RN=") || l.startsWith('case "$TUGRA_RN"'));

  it.each(["tugra_default tugra", "tugra-panel ", "tugra_clxother_default tugra_clxother", "renamed tugra"])("is refused when Docker resolves it to %s", (inspect) => {
    for (const opt of ["--network 3f2a91", "--net=3f2a91", "--network name=3f2a91,alias=x"]) {
      const r = run(steps(opt), { inspect });
      expect([r.status, r.out]).toEqual([1, expect.stringContaining("is a Tugra-managed network")]);
      expect(r.out).not.toContain("WENT-ON");
    }
  });
  it.each(["backend ", "backend shop", "tugra-apps ", "tugra-net ", "tugra-proxy tugra"])("is joined when it is %s", (inspect) => {
    expect(run(steps("--network backend"), { inspect }).out).toBe("WENT-ON\n");
  });
  it("stops before the running version is touched when the network is not there", () => {
    const s = buildRunScript(app("--network gone"), "v1");
    expect(run(steps("--network gone"), {}).out).toContain("does not exist on this server");
    expect(s.indexOf("TUGRA_RN=")).toBeLessThan(s.indexOf("docker rm -f tugra_abc"));
  });
  it("a mode, an app without the option and an app the owner opted in are not asked about", () => {
    for (const opt of ["--network none", "--network bridge", "--memory 1g", ""]) expect(steps(opt)).toEqual([]);
    expect(steps("--network 3f2a91", { allowPrivilegedDockerOptions: true })).toEqual([]);
  });
});

describe("address ranges in a compose file", () => {
  const yaml = (subnet: string) => `services:\n  web:\n    image: nginx\n    networks: [back]\nnetworks:\n  back:\n    ipam:\n      config:\n        - subnet: ${subnet}\n`;
  it("only private ranges are accepted", () => {
    for (const ok of ["10.9.0.0/24", "172.30.0.0/16", "192.168.50.0/24", "fd00:1::/64"]) expect([ok, subnetProblem(ok)]).toEqual([ok, null]);
    for (const no of ["1.1.1.0/24", "0.0.0.0/0", "172.0.0.0/8", "169.254.169.0/24", "100.64.0.0/10", "2606:4700::/64", "::/0", "f::/8", "10.0.0/24", "010.0.0.0/24", "x", 5, null]) expect([no, typeof subnetProblem(no)]).toEqual([no, "string"]);
    expect(evaluateComposePolicy(yaml("10.9.0.0/24"))).toEqual([]);
    expect(evaluateComposePolicy(yaml("1.1.1.0/24"))).toEqual([expect.objectContaining({ rule: "network-address", severity: "critical" })]);
    expect(evaluateComposePolicy(yaml('"${NET}"'))).toEqual([]);
    expect(evaluateComposePolicy(yaml('"${NET}"'), { dataRoot: "/x" })).toHaveLength(1);
  });
  it("reads ranges as the kernel would", () => {
    expect(ipv4Range("10.1.2.3/24")).toEqual(ipv4Range("10.1.2.0/24"));
    expect(composeSubnets(yaml("10.9.0.0/24"))).toEqual([["back", "10.9.0.0/24"]]);
  });

  // Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
  const route = (i: string, dest: string, gw: string, mask: string) => [i, dest, gw, "0003", "0", "0", "0", mask, "0", "0", "0"].join("\t");
  const routes = ["Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT", route("eth0", "00000000", "0101100A", "00000000"), route("tun0", "00000000", "0108000A", "00000080"), route("tun0", "00000080", "0108000A", "00000080"), route("eth1", "0000A8C0", "00000000", "00FFFFFF"), route("docker0", "000011AC", "00000000", "0000FFFF"), route("br-0123456789ab", "00001EAC", "00000000", "0000FFFF"), route("br-lan", "0000640A", "00000000", "0000FFFF")].join("\n");
  it.each([["192.168.0.128/25", "eth1"], ["192.168.0.0/16", "eth1"], ["10.16.1.0/30", "eth0"], ["10.100.7.0/24", "br-lan"], ["10.0.0.0/8", "eth0"], ["10.0.8.0/24", "tun0"]])("%s meets a route of the server (%s)", (range, i) => {
    const r = run(subnetRouteSteps("p", yaml(range)), { inspect: "", routes });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`is already in use by this server (interface ${i})`);
  });
  it.each(["192.168.1.0/24", "10.16.2.0/24", "172.17.0.0/16", "172.30.0.0/24"])("%s is free, or Docker's own to compare", (range) => {
    expect(run(subnetRouteSteps("p", yaml(range)), { inspect: "", routes }).out).toBe("WENT-ON\n");
  });
  it("a network that has the range already is kept; routes that cannot be read stop the deploy", () => {
    expect(run(subnetRouteSteps("p", yaml("192.168.0.0/24")), { inspect: "192.168.0.0/24 ", routes }).out).toBe("WENT-ON\n");
    const r = run(subnetRouteSteps("p", yaml("10.9.0.0/24")), { inspect: "", routes: "" });
    expect([r.status, r.out]).toEqual([1, expect.stringContaining("could not read the routes")]);
  });
  it("is asked before anything of the stack starts, and only when a range is set", () => {
    const up = (f: string) => buildComposeUpScript({ id: "abc", source: "COMPOSE", composeFile: f, env: {}, hostPort: null, containerPort: null } as unknown as AppSpec);
    const s = up(yaml("10.9.0.0/24"));
    expect(s.indexOf("tugra_range_free 'tugra_abc_back'")).toBeGreaterThan(0);
    expect(s.indexOf("tugra_range_free 'tugra_abc_back'")).toBeLessThan(s.indexOf(" up -d"));
    expect(up("services:\n  web:\n    image: nginx\n")).not.toContain("tugra_range_free");
  });
});
