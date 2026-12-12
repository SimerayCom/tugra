import { assertSafeCompose, evaluateComposePolicy } from "./compose-safety";
import { CRITICAL_RULES } from "./compose-policy-rules";

const DATA = "/etc/tugra/compose/abc";
const deploy = { project: "tugra_abc", dataRoot: DATA, allowHostBinds: false, hubNetworks: [] as string[] };
const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}\n`;
const rules = (compose: string, opts = deploy) => evaluateComposePolicy(compose, opts).map((v) => `${v.severity}:${v.rule}`);

describe("evaluateComposePolicy: every violation, classified (one engine for deploy, enforcement and the impact analysis)", () => {
  it("reports ALL violations of a compose, not just the first", () => {
    const v = evaluateComposePolicy(
      "services:\n  app:\n    image: x\n    privileged: true\n    network_mode: host\n    cap_add: [SYS_ADMIN]\n    volumes:\n      - /var/run/docker.sock:/s\n      - /data/media:/m\n",
      deploy,
    );
    const ids = v.map((x) => x.rule);
    for (const r of ["privileged", "host-namespace", "dangerous-cap", "docker-socket", "host-bind"]) expect(ids).toContain(r);
    expect(v.every((x) => x.fix.length > 10 && x.field.length > 0)).toBe(true);
  });

  it("a docker.sock bind is ONE finding (docker-socket), not also a host-bind: an exception that names it excuses exactly it", () => {
    const v = evaluateComposePolicy(svc('    volumes:\n      - "/var/run/docker.sock:/var/run/docker.sock"'), deploy).map((x) => x.rule);
    expect(v).toEqual(["docker-socket"]);
  });

  it("critical = host or cross-tenant access; the rest are warnings", () => {
    const cases: [string, string][] = [
      [svc("    volumes:\n      - /var/run/docker.sock:/s"), "critical:docker-socket"],
      [svc("    privileged: true"), "critical:privileged"],
      [svc("    pid: host"), "critical:host-namespace"],
      [svc("    network_mode: host"), "critical:host-namespace"],
      [svc("    cap_add:\n      - SYS_ADMIN"), "critical:dangerous-cap"],
      [svc("    devices:\n      - /dev/sda:/dev/sda"), "critical:host-device"],
      [svc('    volumes:\n      - "/data/media:/m"'), "critical:host-bind"],
      [svc("    volumes:\n      - /etc:/h"), "critical:host-bind"],
      [`${svc("    networks: [n]")}networks:\n  n:\n    external: true\n`, "critical:foreign-network"],
      [`${svc("    volumes: [v:/d]")}volumes:\n  v:\n    external: true\n`, "critical:foreign-volume"],
      [svc("    labels:\n      traefik.enable: 'true'"), "critical:reserved-label"],
      [svc("    network_mode: bridge"), "critical:foreign-network"],
      [svc("    security_opt:\n      - seccomp=unconfined"), "critical:security-opt"],
      [svc("    some_future_key: 1"), "warning:unknown-key"],
      [svc("    container_name: tugra-x"), "critical:reserved-name"], // a container NAME is what Docker DNS answers: never a warning
    ];
    for (const [c, expected] of cases) expect(rules(c)).toContain(expected);
    expect(rules(svc("    restart: always"))).toEqual([]);
    expect(CRITICAL_RULES).toEqual(expect.arrayContaining(["docker-socket", "privileged", "host-bind", "foreign-network", "image-tag"]));
  });

  it("a YAML that cannot be read is one (warning) violation, never a throw", () => {
    expect(evaluateComposePolicy("services: [", deploy)).toEqual([expect.objectContaining({ rule: "invalid-yaml", severity: "warning" })]);
  });

  it("the throwing entry point is unchanged: it stops at the first violation with the same message", () => {
    expect(() => assertSafeCompose(svc("    privileged: true\n    network_mode: host"))).toThrow(/disallowed directive: privileged/);
  });

  it("a collector left by a throwing call never leaks into the next one", () => {
    evaluateComposePolicy(svc("    privileged: true"), deploy);
    expect(() => assertSafeCompose(svc("    privileged: true"))).toThrow(/privileged/);
  });
});

describe("tenant isolation rules added with the policy engine", () => {
  const root = "/etc/tugra/compose-git/abc/src";
  const git = (body: string) => evaluateComposePolicy(`services:\n  app:\n${body}\n`, { gitCloneRoot: root, project: "tugra_abc" }).map((v) => `${v.severity}:${v.rule}`);

  it("a tenant build tag, or an image name on a service that builds, would overwrite another app's local tag", () => {
    expect(git(`    build:\n      context: ${root}\n      tags:\n        - library/nginx:latest`)).toContain("critical:image-tag");
    expect(git(`    image: myorg/shared-base:1\n    build:\n      context: ${root}`)).toContain("critical:image-tag");
    // an untagged build is named by compose per project (tugra_<appId>-<service>): app-scoped
    expect(git(`    build:\n      context: ${root}`)).toEqual([]);
    // a service that only PULLS an image is unaffected
    expect(git("    image: nginx:1")).toEqual([]);
  });

  it("no bind may sit inside another bind (a container could swap the inner directory for a symlink)", () => {
    const two = (a: string, b: string) => `services:\n  a:\n    image: x\n    volumes:\n      - "${a}:/a"\n  b:\n    image: x\n    volumes:\n      - "${b}:/b"\n`;
    expect(rules(two("./data", "./data/sub"))).toContain("critical:host-bind");
    expect(rules(two(`${DATA}/data`, "./data/sub/deeper"))).toContain("critical:host-bind");
    expect(() => assertSafeCompose(two("./data", "./data/sub"), deploy)).toThrow(/nested bind/);
    // siblings and the very same path twice are fine
    expect(rules(two("./data", "./other"))).toEqual([]);
    expect(rules(two("./data", "./data"))).toEqual([]);
    expect(rules(two("./data", "./database"))).toEqual([]); // a prefix of the NAME is not nesting
  });

  it("labels on a network or a volume cannot use the reserved namespaces", () => {
    const net = (l: string) => `services:\n  a:\n    image: x\nnetworks:\n  n:\n    labels:\n      ${l}\n`;
    expect(rules(net("tugra.net.grant: abc"))).toContain("critical:reserved-label");
    expect(rules(net("com.docker.compose.project: other"))).toContain("critical:reserved-label");
    const vol = "services:\n  a:\n    image: x\nvolumes:\n  v:\n    labels:\n      tugra.managed: 'true'\n";
    expect(rules(vol)).toContain("critical:reserved-label");
    expect(rules(net("com.example.team: web"))).toEqual([]);
  });
});
