/**
 * The option reader against a REAL Docker: for every spelling, what Docker registers (`docker create` records the aliases and the network
 * mode of the container it would run) must be what docker-run-names.ts says, and what the options gate refuses must be exactly what lets a
 * container answer as `tugra-proxy`. Tugra's own option text goes through dockerOptionsArgs (each word single-quoted), as in a real deploy.
 * Skipped when there is no docker daemon or the image is not already on the machine (never pulled by a test).
 */
import { spawnSync } from "node:child_process";
import { dockerOptionsArgs } from "./deploy-script";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { parseNetworkOpt } from "./docker-run-names";

const IMAGE = "alpine:latest";
const sh = (script: string) => spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", timeout: 120_000 });
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 120_000 });
const have = docker("image", "inspect", IMAGE).status === 0;
const d = have ? describe : describe.skip;

d("--network and the name flags, read by Docker (real Docker)", () => {
  const net = `tugra-it-names-${Math.random().toString(36).slice(2, 8)}`;
  const made: string[] = [];
  beforeAll(() => {
    expect(docker("network", "create", net).status).toBe(0);
  });
  afterAll(() => {
    for (const c of made) docker("rm", "-f", c);
    docker("network", "rm", net);
  });

  /** `docker create` with Tugra's rendering of `options`; the inspected container, or null when Docker refuses it. */
  const create = (options: string, i: number) => {
    const name = `${net}-${i}`;
    const r = sh(`docker create --name ${name} ${dockerOptionsArgs(options)} ${IMAGE} true`);
    if (r.status !== 0) return null;
    made.push(name);
    const insp = JSON.parse(docker("inspect", name).stdout)[0];
    return { mode: insp.HostConfig.NetworkMode as string, aliases: (insp.NetworkSettings.Networks?.[net]?.Aliases ?? []) as string[], hostname: insp.Config.Hostname as string };
  };

  // each value has the test network where Docker needs a network name
  const N = net;
  const values = [
    `name=${N}`,
    `name=${N},alias=a`,
    `name=${N},"alias=b"`,
    `"alias=c",name=${N}`,
    `"name=${N}","alias=d"`,
    `NAME=${N},ALIAS=Up`,
    `name=${N},alias=e,alias=f`,
    `name=${N},driver-opt=com.example.k=v,"alias=g"`,
    `name=${N} , alias=h `,
    `name=${N},"alias=Tugra-Proxy"`,
    `"alias=tugra-proxy",name=${N}`,
  ];

  it("the reader and Docker register the same aliases and the same network, for every spelling", () => {
    values.forEach((v, i) => {
      const got = create(`--network '${v}'`, i);
      expect(got).not.toBeNull();
      const want = parseNetworkOpt(v);
      expect(got!.mode).toBe(want.target);
      expect(got!.aliases).toEqual(want.aliases);
    });
  }, 120_000);

  it("a value Docker refuses is a value the reader refuses (and the other way round)", () => {
    const bad = [`name=${N},"alias=a`, `name=${N},al"ias=a`, `name=${N},alias`, `alias=a`];
    bad.forEach((v, i) => {
      expect(create(`--network '${v}'`, 100 + i)).toBeNull();
      expect(() => parseNetworkOpt(v)).toThrow();
    });
  }, 120_000);

  it("`name=host` is the host network for Docker, and the gate judges it as such", () => {
    expect(create("--network name=host", 200)!.mode).toBe("host");
    expect(() => assertSafeDockerOptions("--network name=host")).toThrow(/host\/container/);
  });

  it("every spelling that lets a container answer as tugra-proxy is refused by the gate (and Docker really registers the name)", () => {
    const impostors = [
      `--network 'name=${N},"alias=tugra-proxy"'`,
      `--network '"alias=tugra-proxy",name=${N}'`,
      `--network 'name=${N},ALIAS=Tugra-Proxy'`,
      `--net 'name=${N}, alias=tugra-proxy'`,
      `--network-alias tugra-proxy --network ${N}`,
      `--hostname tugra-proxy --network ${N}`,
      `-h tugra-proxy --network ${N}`,
    ];
    impostors.forEach((o, i) => {
      const got = create(o, 300 + i);
      expect(got).not.toBeNull(); // Docker takes it: the name would be answered
      const answers = got!.aliases.includes("tugra-proxy") || got!.hostname === "tugra-proxy";
      expect(answers).toBe(true);
      expect(() => assertSafeDockerOptions(o)).toThrow(/reserved name/);
      expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).toThrow(/reserved name/);
    });
  }, 180_000);

  it("a container started with the legitimate spellings answers to its alias and never to tugra-proxy", () => {
    const peer = `${net}-peer`;
    expect(docker("run", "-d", "--name", peer, "--network", net, IMAGE, "sleep", "60").status).toBe(0);
    made.push(peer);
    const ok = `${net}-ok`;
    expect(sh(`docker run -d --name ${ok} ${dockerOptionsArgs(`--network 'name=${net},"alias=api"'`)} ${IMAGE} sleep 60`).status).toBe(0);
    made.push(ok);
    expect(docker("exec", peer, "getent", "hosts", "api").status).toBe(0);
    expect(docker("exec", peer, "getent", "hosts", "tugra-proxy").status).not.toBe(0);
  }, 120_000);
});
