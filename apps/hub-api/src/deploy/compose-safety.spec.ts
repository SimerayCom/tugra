import { assertAllowedComposeKeys, assertSafeCompose, assertSafeEnvFiles, isUnderRoot } from "./compose-safety";
import { buildComposeUpScript } from "./compose-script";

const wrap = (svcBody: string) => `services:\n  app:\n    image: nginx\n${svcBody}\n`;

describe("assertSafeCompose", () => {
  it("accepts an ordinary, contained compose (block + common safe binds)", () => {
    for (const c of [
      'services:\n  app:\n    image: "nginx:latest"\n    ports:\n      - "20001:80"\n    volumes:\n      - "app-data:/var/www"\n    cap_add:\n      - CHOWN\n      - SETUID\nvolumes:\n  app-data:\n',
      wrap("    network_mode: none\n    environment:\n      - TZ=UTC"),
      wrap('    volumes:\n      - "conf:/etc/app"'), // NAMED volume mounted at /etc/app — source is a name, fine
      wrap('    volumes:\n      - "/etc/localtime:/etc/localtime:ro"\n      - "/etc/timezone:/etc/timezone:ro"'), // ubiquitous + safe
      wrap('    cap_add:\n      - NET_BIND_SERVICE'),
      wrap('    security_opt:\n      - "label:type:svirt_apache_t"'), // legit SELinux type assignment
    ]) {
      expect(() => assertSafeCompose(c)).not.toThrow();
    }
  });

  it("rejects a container_name on the reserved tugra-/tugra_ prefix (can't squat/impersonate a managed container)", () => {
    for (const name of ["tugra-patch", "tugra-proxy", "tugra_db_abc", "TUGRA-agent", "tugra_myapp"]) {
      expect(() => assertSafeCompose(wrap(`    container_name: ${name}`))).toThrow(/reserved/);
    }
    // an ordinary container_name is still fine
    expect(() => assertSafeCompose(wrap("    container_name: my-app"))).not.toThrow();
  });

  it("rejects a RELATIVE bind into the Tugra-managed compose dir (the dir itself, .env, mounts, compose files)", () => {
    for (const src of ["./:/host", ".:/host", "./.env:/x", "./mounts:/x", "./mounts/0:/x", "./docker-compose.yml:/x", "./docker-compose.tugra.yml:/x"]) {
      expect(() => assertSafeCompose(wrap(`    volumes:\n      - "${src}"`))).toThrow(/sensitive host path/);
    }
  });

  it("still accepts a named volume and a fresh relative subdir bind", () => {
    expect(() => assertSafeCompose(wrap('    volumes:\n      - "mydata:/var/lib/x"'))).not.toThrow();
    expect(() => assertSafeCompose(wrap('    volumes:\n      - "./data:/var/lib/x"'))).not.toThrow();
  });

  it("rejects every compose-go truthy spelling of privileged (yes/on/y/1/t), not just `true`", () => {
    for (const val of ["true", "yes", "on", "y", "1", "t", "YES", "On"]) {
      expect(() => assertSafeCompose(wrap(`    privileged: ${val}`))).toThrow(/privileged/);
    }
    // an explicitly-false / absent privileged is fine
    for (const val of ["false", "no", "off", "n", "0"]) {
      expect(() => assertSafeCompose(wrap(`    privileged: ${val}`))).not.toThrow();
    }
  });

  it("does not reject an anonymous volume at a sensitive-looking CONTAINER path (mysql/postgres data)", () => {
    for (const c of [
      wrap('    volumes:\n      - "/var/lib/mysql"'), // anonymous volume — no host bind
      wrap('    volumes:\n      - "/var/lib/postgresql/data"'),
      wrap('    volumes:\n      - "/root/.config"'),
    ]) {
      expect(() => assertSafeCompose(c)).not.toThrow();
    }
  });

  it("rejects privileged / host namespaces in BLOCK and FLOW style", () => {
    for (const bad of [
      wrap("    privileged: true"),
      wrap('    privileged: "true"'),
      wrap("    network_mode: host"),
      wrap('    network_mode: "host"'),
      wrap("    pid: host"),
      wrap("    ipc: host"),
      wrap("    userns_mode: host"),
      wrap("    cgroup_parent: /custom"),
      // FLOW mapping — the D6 ultracode bypass: mid-line keys defeat a line-based regex
      "services:\n  app: {image: alpine, privileged: true}\n",
      "services:\n  app: {image: alpine, network_mode: host}\n",
      "services:\n  app: {image: alpine, pid: host}\n",
    ]) {
      expect(() => assertSafeCompose(bad)).toThrow(/disallowed directive/);
    }
  });

  it("cap_add is an ALLOWLIST — any non-safe cap (incl. post-5.8 BPF/PERFMON/SYSLOG) is rejected", () => {
    for (const bad of [
      wrap("    cap_add:\n      - SYS_ADMIN"),
      wrap("    cap_add:\n      - NET_ADMIN"),
      wrap('    cap_add: ["SYS_PTRACE"]'), // flow sequence
      wrap("    cap_add:\n      - ALL"),
      wrap("    cap_add:\n      - CAP_SYS_ADMIN"), // CAP_ prefix
      wrap("    cap_add:\n      - BPF"), // Linux 5.8 split-out of SYS_ADMIN
      wrap("    cap_add:\n      - PERFMON"),
      wrap("    cap_add:\n      - SYSLOG"),
      // YAML anchor/alias — parsing resolves the alias, so the danger is caught post-parse
      "x-danger: &danger [SYS_ADMIN]\nservices:\n  app:\n    image: alpine\n    cap_add: *danger\n",
    ]) {
      expect(() => assertSafeCompose(bad)).toThrow(/cap_add/);
    }
    // safe / Docker-default caps ARE allowed
    expect(() => assertSafeCompose(wrap("    cap_add:\n      - NET_BIND_SERVICE\n      - CHOWN\n      - SYS_NICE"))).not.toThrow();
  });

  it("rejects host-file / cross-container structural keys (secrets/configs/build/extends/volumes_from, uts host)", () => {
    for (const bad of [
      "secrets:\n  s:\n    file: /etc/passwd\nservices:\n  app:\n    image: x\n    secrets:\n      - s\n",
      "configs:\n  c:\n    file: /root/.ssh/id_rsa\nservices:\n  app:\n    image: x\n    configs:\n      - c\n",
      wrap("    build:\n      context: ."),
      wrap('    extends:\n      file: /etc/other.yml\n      service: x'),
      wrap("    volumes_from:\n      - other"),
      wrap("    uts: host"),
    ]) {
      expect(() => assertSafeCompose(bad)).toThrow(/disallowed directive/);
    }
  });

  it("rejects the docker socket bind (short, long, and flow forms)", () => {
    for (const bad of [
      wrap('    volumes:\n      - "/var/run/docker.sock:/var/run/docker.sock"'),
      wrap("    volumes:\n      -\n        type: bind\n        source: /run/docker.sock\n        target: /sock"),
      'services:\n  app: {image: alpine, volumes: ["/var/run/docker.sock:/sock"]}\n', // flow
    ]) {
      expect(() => assertSafeCompose(bad)).toThrow(/docker socket/);
    }
  });

  it("rejects sensitive host-path binds in BLOCK, long, and FLOW-sequence forms", () => {
    for (const bad of [
      wrap('    volumes:\n      - "/etc:/host-etc"'),
      wrap('    volumes:\n      - "/:/host"'),
      wrap('    volumes:\n      - "/root/.ssh:/keys"'),
      wrap('    volumes:\n      - "/var/lib/docker:/vld"'),
      wrap("    volumes:\n      -\n        type: bind\n        source: /proc\n        target: /host-proc"),
      // FLOW sequence — the second D6 ultracode bypass
      'services:\n  app:\n    image: alpine\n    volumes: ["/:/host"]\n',
      'services:\n  app:\n    image: alpine\n    volumes: [{type: bind, source: /etc, target: /h}]\n',
      // env-interpolated source could smuggle a host path via envOverride at deploy
      wrap('    volumes:\n      - "${HOSTPATH}:/host"'),
    ]) {
      expect(() => assertSafeCompose(bad)).toThrow(/sensitive host path/);
    }
  });

  it("rejects a host-bound top-level named volume (driver_opts device)", () => {
    const bad = "services:\n  app:\n    image: alpine\n    volumes:\n      - etcvol:/host-etc\nvolumes:\n  etcvol:\n    driver: local\n    driver_opts:\n      type: none\n      o: bind\n      device: /etc\n";
    // any driver_opts on a tenant volume is refused (a volume driver option can bind any host path)
    expect(() => assertSafeCompose(bad)).toThrow(/driver_opts on volume "etcvol"/);
  });

  it("rejects devices + confinement-disabling security_opt (`:` AND `=` separators)", () => {
    for (const bad of [
      wrap("    devices:\n      - /dev/sda:/dev/sda"),
      wrap("    security_opt:\n      - seccomp:unconfined"),
      wrap("    security_opt:\n      - seccomp=unconfined"), // `=` separator — the missed HIGH finding
      wrap("    security_opt:\n      - apparmor:unconfined"),
      wrap("    security_opt:\n      - label:disable"),
    ]) {
      expect(() => assertSafeCompose(bad)).toThrow(/disallowed directive/);
    }
  });

  it("canonicalizes bind sources so `//etc`, `/./etc`, `/../etc` cannot smuggle a sensitive path", () => {
    for (const src of ["//etc", "///etc", "/./etc", "/../etc", "//root", "//sys", "//var/lib/docker", "/etc/../etc"]) {
      expect(() => assertSafeCompose(wrap(`    volumes:\n      - "${src}:/h"`))).toThrow(/sensitive host path/);
    }
    // a contained relative bind stays inside the compose dir → allowed; a `..` traversal is rejected
    expect(() => assertSafeCompose(wrap('    volumes:\n      - "./data:/data"'))).not.toThrow();
    expect(() => assertSafeCompose(wrap('    volumes:\n      - "../../../etc:/h"'))).toThrow(/sensitive host path/);
  });

  it("resolves YAML merge keys (<<) so a merged-in escape directive is not hidden from the check", () => {
    const bad = "x-evil: &evil\n  privileged: true\nservices:\n  app:\n    image: x\n    <<: *evil\n";
    expect(() => assertSafeCompose(bad)).toThrow(/privileged/);
    const badVol = "x-v: &v\n  volumes: [\"/etc:/h\"]\nservices:\n  app:\n    image: x\n    <<: *v\n";
    expect(() => assertSafeCompose(badVol)).toThrow(/sensitive host path/);
  });

  it("rejects a container/service namespace join (pid/ipc/network_mode), not just host", () => {
    expect(() => assertSafeCompose(wrap('    pid: "container:victim"'))).toThrow(/disallowed directive/);
    expect(() => assertSafeCompose(wrap('    network_mode: "container:other"'))).toThrow(/disallowed directive/);
    expect(() => assertSafeCompose(wrap('    ipc: "service:db"'))).toThrow(/disallowed directive/);
  });

  it("rejects the cgroup namespace join (`cgroup: host`, distinct from cgroup_parent)", () => {
    expect(() => assertSafeCompose(wrap("    cgroup: host"))).toThrow(/cgroup host/);
    expect(() => assertSafeCompose(wrap("    cgroup: private"))).not.toThrow(); // the safe value is fine
  });

  it("rejects device_cgroup_rules (raw host-device access even without `devices:`)", () => {
    expect(() => assertSafeCompose(wrap('    device_cgroup_rules:\n      - "b 8:0 rwm"'))).toThrow(/device_cgroup_rules/);
    expect(() => assertSafeCompose(wrap('    device_cgroup_rules: ["a *:* rwm"]'))).toThrow(/device_cgroup_rules/);
  });

  it("rejects security_opt systempaths=unconfined (un-masks host /proc paths)", () => {
    expect(() => assertSafeCompose(wrap("    security_opt:\n      - systempaths=unconfined"))).toThrow(/disallowed directive/);
    expect(() => assertSafeCompose(wrap("    security_opt:\n      - systempaths:unconfined"))).toThrow(/disallowed directive/);
  });

  it("rejects malformed YAML rather than passing it through", () => {
    expect(() => assertSafeCompose("services:\n  app:\n  - broken: : :")).toThrow();
  });
});

describe("isUnderRoot", () => {
  const root = "/etc/tugra/compose-git/app1/src";
  it("accepts the root itself and paths inside it", () => {
    for (const p of [root, `${root}/`, `${root}/app`, `${root}/a/b/c`, `${root}//app`, `${root}/./app`]) {
      expect(isUnderRoot(p, root)).toBe(true);
    }
  });
  it("rejects escapes, siblings, parents and non-absolute inputs", () => {
    for (const p of ["/etc", "/etc/tugra/compose-git/app1/.env", "/etc/tugra/compose-git/app2/src/x", `${root}/../../x`, "./app", "mydata", "${VAR}/x", ""]) {
      expect(isUnderRoot(p, root)).toBe(false);
    }
    // a prefix that is not a path boundary must not match (srcx is not under src)
    expect(isUnderRoot("/etc/tugra/compose-git/app1/srcx", root)).toBe(false);
  });
});

describe("assertSafeCompose — git mode (gitCloneRoot)", () => {
  const root = "/etc/tugra/compose-git/app1/src";
  const git = (c: string) => () => assertSafeCompose(c, { gitCloneRoot: root });

  it("allows a build whose context stays inside the clone (rendered absolute form + short form)", () => {
    expect(git(`services:\n  app:\n    build:\n      context: ${root}/app\n      dockerfile: Dockerfile\n`)).not.toThrow();
    expect(git(`services:\n  app:\n    build: ${root}\n`)).not.toThrow();
    expect(git(`services:\n  app:\n    build:\n      context: ${root}\n      args:\n        FOO: bar\n`)).not.toThrow();
  });

  it("rejects a build context outside the clone", () => {
    expect(git(`services:\n  app:\n    build:\n      context: /etc\n`)).toThrow(/build context outside/);
    expect(git(`services:\n  app:\n    build: /srv/other\n`)).toThrow(/build context outside/);
    expect(git(`services:\n  app:\n    build:\n      context: ${root}/../../elsewhere\n`)).toThrow(/build context outside/);
  });

  it("rejects the host-reaching build features (secrets, ssh, additional_contexts, network host)", () => {
    expect(git(`services:\n  app:\n    build:\n      context: ${root}\n      secrets:\n        - host_secret\n`)).toThrow(/build\.secrets/);
    expect(git(`services:\n  app:\n    build:\n      context: ${root}\n      ssh:\n        - default\n`)).toThrow(/build\.ssh/);
    expect(git(`services:\n  app:\n    build:\n      context: ${root}\n      additional_contexts:\n        - foo=/etc\n`)).toThrow(/build\.additional_contexts/);
    expect(git(`services:\n  app:\n    build:\n      context: ${root}\n      network: host\n`)).toThrow(/build\.network host/);
    // a non-host build network name is fine
    expect(git(`services:\n  app:\n    build:\n      context: ${root}\n      network: none\n`)).not.toThrow();
  });

  it("forbids build in the DEFAULT (pasted override) mode, unchanged", () => {
    expect(() => assertSafeCompose(`services:\n  app:\n    build: .\n`)).toThrow(/disallowed directive: build/);
  });

  it("allows a READ-ONLY bind whose source is inside the clone, refuses a writable one, and allows named volumes", () => {
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "${root}/data:/data:ro"\n`)).not.toThrow();
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - type: bind\n        source: ${root}/conf\n        target: /conf\n        read_only: true\n`)).not.toThrow();
    // the checkout is what gets built and what the validated render points at: a workload may not rewrite it
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "${root}/data:/data"\n`)).toThrow(/writable bind of the checkout/);
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - type: bind\n        source: ${root}/conf\n        target: /conf\n`)).toThrow(/writable bind of the checkout/);
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "mydata:/var/lib/x"\n`)).not.toThrow();
  });

  it("rejects a bind that reaches outside the clone, an unresolved relative/\\${VAR} source, and the docker socket", () => {
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "/etc:/host"\n`)).toThrow(/outside the build directory/);
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "${root}/../../etc:/host"\n`)).toThrow(/outside the build directory/);
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "./data:/data"\n`)).toThrow(/outside the build directory/); // unresolved relative in rendered output
    expect(git(`services:\n  app:\n    image: x\n    volumes:\n      - "/var/run/docker.sock:/var/run/docker.sock"\n`)).toThrow(/docker socket/);
  });

  it("STILL rejects every service-level host escape in git mode (privileged, namespaces, devices, caps, security_opt)", () => {
    expect(git(wrap("    privileged: true"))).toThrow(/privileged/);
    expect(git(wrap("    network_mode: host"))).toThrow(/network_mode/);
    expect(git(wrap("    pid: host"))).toThrow(/pid/);
    expect(git(wrap('    devices:\n      - "/dev/sda:/dev/sda"'))).toThrow(/devices/);
    expect(git(wrap("    cap_add:\n      - SYS_ADMIN"))).toThrow(/cap_add/);
    expect(git(wrap("    security_opt:\n      - seccomp=unconfined"))).toThrow(/security_opt/);
    expect(git(wrap("    container_name: tugra-proxy"))).toThrow(/reserved/);
  });

  it("refuses a top-level volume driver_opts device in git mode, inside the clone or not (volume driver options bind any host path)", () => {
    const vol = (dev: string) =>
      `services:\n  app:\n    image: x\nvolumes:\n  d:\n    driver: local\n    driver_opts:\n      type: none\n      o: bind\n      device: ${dev}\n`;
    expect(git(vol(`${root}/data`))).toThrow(/driver_opts on volume/);
    expect(git(vol("/etc"))).toThrow(/driver_opts on volume/);
  });

  it("still rejects top-level secrets/configs in git mode", () => {
    expect(git(`services:\n  app:\n    image: x\nsecrets:\n  s:\n    file: /etc/host-secret\n`)).toThrow(/top-level secrets/);
    expect(git(`services:\n  app:\n    image: x\nconfigs:\n  c:\n    file: /etc/host-config\n`)).toThrow(/top-level configs/);
  });
});

describe("assertSafeCompose — reserved labels and Tugra networks (D5b)", () => {
  const labelErr = /reserved .*namespace/;
  it("rejects traefik.* / tugra.* / com.docker.compose.* labels in map form", () => {
    expect(() => assertSafeCompose(wrap("    labels:\n      traefik.enable: \"true\""))).toThrow(labelErr);
    expect(() => assertSafeCompose(wrap("    labels:\n      Tugra.role: gpu-probe"))).toThrow(/"Tugra\.role"/);
    expect(() => assertSafeCompose(wrap("    labels:\n      com.docker.compose.project: x"))).toThrow(labelErr);
    expect(() => assertSafeCompose(wrap("    labels:\n      com.docker.swarm.service.name: x"))).toThrow(labelErr);
  });
  it("rejects them in list form, a no-= list entry, flow style and deploy.labels", () => {
    expect(() => assertSafeCompose(wrap('    labels:\n      - "traefik.http.routers.x.rule=Host(`v.com`)"'))).toThrow(labelErr);
    expect(() => assertSafeCompose(wrap("    labels:\n      - tugra.role"))).toThrow(labelErr);
    expect(() => assertSafeCompose(wrap("    labels: {traefik.enable: 'true'}"))).toThrow(labelErr);
    expect(() => assertSafeCompose(wrap("    deploy:\n      labels:\n        - traefik.enable=true"))).toThrow(labelErr);
  });
  it("rejects a reserved label smuggled through a YAML merge key / anchor", () => {
    const c = "x-l: &l\n  labels:\n    traefik.enable: \"true\"\nservices:\n  app:\n    image: nginx\n    <<: *l\n";
    expect(() => assertSafeCompose(c)).toThrow(labelErr);
  });
  it("allows ordinary labels", () => {
    expect(() => assertSafeCompose(wrap("    labels:\n      com.example.team: core\n      org.opencontainers.image.title: x"))).not.toThrow();
    expect(() => assertSafeCompose(wrap('    labels:\n      - "com.example.a=1"\n      - traefikish=ok'))).not.toThrow();
  });
  it("rejects attaching to a tugra-* external network (by key, by name, old external.name form)", () => {
    const net = (body: string) => `services:\n  app:\n    image: nginx\nnetworks:\n${body}\n`;
    expect(() => assertSafeCompose(net("  tugra-proxy:\n    external: true"))).toThrow(/Tugra-managed network/);
    expect(() => assertSafeCompose(net("  proxy:\n    external: true\n    name: tugra-proxy"))).toThrow(/Tugra-managed network \(tugra-proxy\)/);
    expect(() => assertSafeCompose(net("  proxy:\n    external:\n      name: tugra_net"))).toThrow(/Tugra-managed network/);
    expect(() => assertSafeCompose(net("  p:\n    name: tugra-proxy"))).toThrow(/Tugra-managed network/);
    // a granted hub network is not a reserved one, but the tugra-* names never are grantable
    expect(() => assertSafeCompose(net("  tugra-proxy:\n    external: true"), { hubNetworks: ["tugra-proxy"] })).toThrow(/Tugra-managed network/);
  });
  it("allows only the external networks the hub granted this app, and ordinary project-scoped ones", () => {
    const net = (body: string) => `services:\n  app:\n    image: nginx\nnetworks:\n${body}\n`;
    expect(() => assertSafeCompose(net("  shared:\n    external: true"))).toThrow(/only networks granted to this app/);
    expect(() => assertSafeCompose(net("  shared:\n    external: true"), { hubNetworks: ["other"] })).toThrow(/only networks granted/);
    expect(() => assertSafeCompose(net("  shared:\n    external: true"), { hubNetworks: ["shared"] })).not.toThrow();
    expect(() => assertSafeCompose(net("  link:\n    external: true\n    name: svc-db"), { hubNetworks: ["svc-db"] })).not.toThrow();
    expect(() => assertSafeCompose(net("  link:\n    external: true\n    name: svc-db"), { hubNetworks: ["shared"] })).toThrow(/only networks granted/);
    expect(() => assertSafeCompose(net("  backend:\n    driver: bridge"))).not.toThrow();
    expect(() => assertSafeCompose(net("  tugra-internal:\n    driver: bridge"))).not.toThrow(); // project-scoped, not a Tugra network
    // driver settings / an explicit engine name on an owned network are refused
    expect(() => assertSafeCompose(net("  b:\n    driver: macvlan"))).toThrow(/driver "macvlan"/);
    expect(() => assertSafeCompose(net("  b:\n    driver_opts:\n      parent: eth0"))).toThrow(/driver_opts/);
    expect(() => assertSafeCompose(net("  b:\n    name: somebody-elses"))).toThrow(/explicit name/);
  });
  it("applies on the git-render path too, without tripping a project-prefixed rendered network", () => {
    const g = (c: string) => () => assertSafeCompose(c, { gitCloneRoot: "/etc/tugra/compose-git/abc/src" });
    expect(g('services:\n  app:\n    image: nginx\n    labels:\n      traefik.enable: "true"\n')).toThrow(labelErr);
    const gp = (c: string) => () => assertSafeCompose(c, { gitCloneRoot: "/etc/tugra/compose-git/abc/src", project: "tugra_abc" });
    expect(gp("services:\n  app:\n    image: nginx\nnetworks:\n  default:\n    name: tugra_abc_default\nvolumes:\n  data:\n    name: tugra_abc_data\n")).not.toThrow();
    // the rendered name must be THIS app's own <project>_<key>
    expect(gp("services:\n  app:\n    image: nginx\nnetworks:\n  default:\n    name: tugra_zzz_default\n")).toThrow(/explicit name|Tugra-managed/);
    expect(gp("services:\n  app:\n    image: nginx\nvolumes:\n  data:\n    name: tugra-agent-state\n")).toThrow(/Tugra-managed volume|explicit name/);
    expect(gp("services:\n  app:\n    image: nginx\nvolumes:\n  data:\n    external: true\n    name: tugra_abc_data\n")).toThrow(/external volume/);
    expect(g("services:\n  app:\n    image: nginx\nnetworks:\n  p:\n    name: tugra-proxy\n    external: true\n")).toThrow(/Tugra-managed network/);
  });
});

describe("assertSafeCompose — interpolation bypass of the reserved gates (pasted compose)", () => {
  const wrapSvc = (body: string) => `services:\n  app:\n    image: nginx\n${body}\n`;
  it("rejects interpolation in a label KEY but keeps ${VAR} label VALUES", () => {
    expect(() => assertSafeCompose(wrapSvc('    labels:\n      - "${P:-traefik.}http.routers.x.rule=Host(`a.b`)"'))).toThrow(/label key/);
    expect(() => assertSafeCompose(wrapSvc('    labels:\n      - "$${P}x=1"'))).toThrow(/label key/);
    expect(() => assertSafeCompose(wrapSvc('    labels:\n      "${P:-traefik.}x": "1"'))).toThrow(/label key/);
    expect(() => assertSafeCompose(wrapSvc('    deploy:\n      labels:\n        - "${P:-traefik.}x=1"'))).toThrow(/label key/);
    expect(() => assertSafeCompose(wrapSvc('    labels:\n      - "com.example.token=${TOKEN}"'))).not.toThrow();
    expect(() => assertSafeCompose(wrapSvc('    labels:\n      com.example.v: "${V:-x}"'))).not.toThrow();
  });
  it("rejects an interpolated container_name", () => {
    expect(() => assertSafeCompose(wrapSvc('    container_name: "${N:-tugra-hub}"'))).toThrow(/interpolation/);
    expect(() => assertSafeCompose(wrapSvc("    container_name: mydb"))).not.toThrow();
  });
  it("rejects an interpolated top-level network name / external.name", () => {
    const net = (body: string) => `services:\n  app:\n    image: nginx\nnetworks:\n${body}\n`;
    expect(() => assertSafeCompose(net('  x:\n    external: true\n    name: "${N:-tugra-proxy}"'))).toThrow(/interpolation/);
    expect(() => assertSafeCompose(net('  x:\n    external:\n      name: "${N:-tugra-proxy}"'))).toThrow(/interpolation/);
    expect(() => assertSafeCompose(net('  x:\n    name: "${N:-tugra-proxy}"'))).toThrow(/interpolation/);
  });
  it("does not apply the interpolation rejection to a rendered git stack", () => {
    const g = (c: string) => () => assertSafeCompose(c, { gitCloneRoot: "/etc/tugra/compose-git/abc/src" });
    expect(g(wrapSvc('    labels:\n      - "${P:-x}.k=1"'))).not.toThrow();
  });
  it("gates service env_file / label_file of a pasted compose", () => {
    expect(() => assertSafeCompose(wrapSvc("    env_file: /etc/shadow"))).toThrow(/env_file/);
    expect(() => assertSafeCompose(wrapSvc("    env_file:\n      - ../x.env"))).toThrow(/env_file/);
    expect(() => assertSafeCompose(wrapSvc("    env_file:\n      - path: /root/.env"))).toThrow(/env_file/);
    expect(() => assertSafeCompose(wrapSvc('    env_file: "${F}"'))).toThrow(/env_file/);
    expect(() => assertSafeCompose(wrapSvc("    label_file: ./l"))).toThrow(/label_file/);
    expect(() => assertSafeCompose(wrapSvc("    env_file: .env"))).not.toThrow();
    expect(() => assertSafeCompose(wrapSvc("    env_file:\n      - ./app.env"))).not.toThrow();
  });
});

describe("assertSafeEnvFiles (preview of a stored compose)", () => {
  it("refuses a sensitive env_file and passes a relative one or a broken YAML", () => {
    expect(() => assertSafeEnvFiles(wrap("    env_file: /etc/shadow"))).toThrow(/env_file/);
    expect(() => assertSafeEnvFiles(wrap("    env_file: ./app.env"))).not.toThrow();
    expect(() => assertSafeEnvFiles("services: [")).not.toThrow();
  });
});

describe("bundled templates vs the reserved-label / Tugra-network rules", () => {
  it("no bundled template trips the new rules", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { TEMPLATES } = require("../templates/catalog") as typeof import("../templates/catalog");
    const tripped: string[] = [];
    for (const [slug, t] of Object.entries(TEMPLATES)) {
      try {
        assertSafeCompose(t.composeFile);
      } catch (e) {
        if (/reserved .*namespace|Tugra-managed network|interpolation|env_file|label_file/.test(String((e as Error).message))) tripped.push(slug);
      }
    }
    expect(tripped).toEqual([]);
  });
});

describe("service-key ALLOWLIST (new compose-spec keys cannot slip past a blocklist)", () => {
  it("rejects use_api_socket in every truthy spelling (Compose >= 2.35 mounts the Docker API socket)", () => {
    for (const val of ["true", "yes", "1", "on", "y", "YES", '"true"', "${API_SOCKET:-true}"]) {
      expect(() => assertSafeCompose(wrap(`    use_api_socket: ${val}`))).toThrow(/use_api_socket/);
    }
    // flow style and a merged-in anchor are caught post-parse too
    expect(() => assertSafeCompose("services:\n  app: {image: x, use_api_socket: true}\n")).toThrow(/use_api_socket/);
    expect(() => assertSafeCompose("x-base: &b\n  use_api_socket: true\nservices:\n  app:\n    <<: *b\n    image: x\n")).toThrow(/use_api_socket/);
    // an unambiguous false is inert
    for (const val of ["false", "no", "off", "0"]) {
      expect(() => assertSafeCompose(wrap(`    use_api_socket: ${val}`))).not.toThrow();
    }
  });

  it("rejects a service `provider` (runs an external plugin on the host)", () => {
    expect(() => assertSafeCompose(wrap("    provider:\n      type: awesomecloud\n      options:\n        type: mysql"))).toThrow(/provider/);
    expect(() => assertSafeCompose("services:\n  db:\n    provider: {type: x}\n")).toThrow(/provider/);
  });

  it("rejects top-level `include` (other compose files that never pass this gate) and `models`", () => {
    expect(() => assertSafeCompose("include:\n  - /etc/other/compose.yaml\nservices:\n  app:\n    image: x\n")).toThrow(/include/);
    expect(() => assertSafeCompose("include:\n  - path: ./a.yml\n    env_file: /etc/shadow\nservices:\n  app:\n    image: x\n")).toThrow(/include/);
    expect(() => assertSafeCompose("models:\n  llm:\n    model: ai/smollm2\nservices:\n  app:\n    image: x\n")).toThrow(/models/);
    expect(() => assertSafeCompose(wrap("    models:\n      - llm"))).toThrow(/models/);
  });

  it("rejects an unknown top-level key and an unknown service key, naming the key", () => {
    expect(() => assertSafeCompose("brand_new_top: 1\nservices:\n  app:\n    image: x\n")).toThrow(/unknown top-level key "brand_new_top"/);
    expect(() => assertSafeCompose(wrap("    some_future_key: whatever"))).toThrow(/unknown service key "some_future_key"/);
    expect(() => assertSafeCompose(wrap("    Privileged: true"))).toThrow(/unknown service key "Privileged"/);
    expect(() => assertSafeCompose(wrap("    volume_driver: x"))).toThrow(/unknown service key/);
    expect(() => assertSafeCompose(wrap("    credential_spec:\n      file: x.json"))).toThrow(/credential_spec/);
  });

  it("applies the same key gate to a rendered git stack (use_api_socket, provider, include, unknown)", () => {
    const root = "/etc/tugra/compose-git/app1/src";
    const git = (c: string) => () => assertSafeCompose(c, { gitCloneRoot: root });
    expect(git(wrap("    use_api_socket: true"))).toThrow(/use_api_socket/);
    expect(git(wrap("    provider:\n      type: x"))).toThrow(/provider/);
    expect(git("include:\n  - x.yml\nservices:\n  app:\n    image: x\n")).toThrow(/include/);
    expect(git(wrap("    future_key: 1"))).toThrow(/unknown service key/);
    expect(git("name: p\nservices:\n  app:\n    image: x\n")).not.toThrow();
  });

  it("lifecycle hooks (post_start / pre_stop): rejects privileged and root, allows an ordinary hook", () => {
    const hook = (key: string, body: string) => wrap(`    ${key}:\n      - command: ./warm.sh\n${body}`);
    for (const key of ["post_start", "pre_stop"]) {
      for (const p of ["true", "yes", "1"]) {
        expect(() => assertSafeCompose(hook(key, `        privileged: ${p}`))).toThrow(/hook with privileged/);
      }
      for (const u of ["root", "0", '"0:0"', "root:root", "ROOT"]) {
        expect(() => assertSafeCompose(hook(key, `        user: ${u}`))).toThrow(/hook running as root/);
      }
      expect(() => assertSafeCompose(hook(key, '        user: "${HOOK_USER}"'))).toThrow(/interpolation/);
      expect(() => assertSafeCompose(hook(key, "        mystery: 1"))).toThrow(/hook key "mystery"/);
      // an ordinary hook (no privilege, not root) is fine
      expect(() => assertSafeCompose(hook(key, "        user: app\n        working_dir: /srv\n        environment:\n          A: b"))).not.toThrow();
      expect(() => assertSafeCompose(hook(key, "        privileged: false"))).not.toThrow();
    }
    expect(() => assertSafeCompose(wrap("    post_start: ./not-a-list.sh"))).toThrow(/post_start/);
  });

  it("accepts the common legitimate keys", () => {
    for (const body of [
      '    healthcheck:\n      test: ["CMD", "curl", "-f", "http://localhost"]\n      interval: 30s\n      timeout: 5s\n      retries: 3\n      start_period: 10s',
      "    deploy:\n      replicas: 2\n      resources:\n        limits:\n          cpus: '0.5'\n          memory: 256M\n        reservations:\n          memory: 128M\n      restart_policy:\n        condition: on-failure",
      "    logging:\n      driver: json-file\n      options:\n        max-size: 10m\n        max-file: '3'",
      "    ulimits:\n      nofile:\n        soft: 20000\n        hard: 40000\n      nproc: 65535",
      "    tmpfs:\n      - /run\n      - /tmp:size=64m",
      "    labels:\n      app.team: web\n      com.example.tier: backend",
      "    depends_on:\n      db:\n        condition: service_healthy\n        restart: true\n      cache:\n        condition: service_started",
      "    profiles:\n      - debug",
      "    init: true",
      "    stop_grace_period: 1m30s\n    stop_signal: SIGINT",
      "    read_only: true\n    user: '1000:1000'\n    working_dir: /srv\n    entrypoint: ['/bin/sh']\n    command: ['-c', 'sleep 1']",
      "    sysctls:\n      net.core.somaxconn: 1024\n    shm_size: 256m\n    pids_limit: 200\n    mem_limit: 512m\n    cpus: 1.5",
      "    gpus: all\n    runtime: nvidia\n    pull_policy: always\n    platform: linux/amd64",
      "    x-custom: anything\n    annotations:\n      a: b\n    attach: false",
      "    post_start:\n      - command: ./warm.sh\n    pre_stop:\n      - command: ./drain.sh\n        user: app",
      "    develop:\n      watch:\n        - action: sync\n          path: ./src\n          target: /app/src",
      "    extra_hosts:\n      - 'somehost:10.0.0.5'\n    dns:\n      - 1.1.1.1\n    hostname: web\n    expose:\n      - '3000'",
    ]) {
      expect(() => assertSafeCompose(wrap(body))).not.toThrow();
    }
    // top level: version, name, networks, volumes, x-* extension fields
    expect(() =>
      assertSafeCompose("version: '3.8'\nname: demo\nx-common: &c\n  restart: always\nservices:\n  app:\n    <<: *c\n    image: x\nnetworks:\n  n: {}\nvolumes:\n  v: {}\n"),
    ).not.toThrow();
  });

  it("develop.watch cannot exec or read a sensitive host path", () => {
    expect(() => assertSafeCompose(wrap("    develop:\n      watch:\n        - action: sync+exec\n          path: ./a\n          target: /a\n          exec:\n            command: id"))).toThrow(/develop\.watch exec/);
    expect(() => assertSafeCompose(wrap("    develop:\n      watch:\n        - action: sync\n          path: /etc\n          target: /a"))).toThrow(/develop\.watch path/);
  });

  it("rejects attaching to the host network through a top-level network (same as network_mode: host)", () => {
    expect(() => assertSafeCompose("services:\n  app:\n    image: x\n    networks: [h]\nnetworks:\n  h:\n    external: true\n    name: host\n")).toThrow(/host network/);
    expect(() => assertSafeCompose("services:\n  app:\n    image: x\n    networks: [host]\nnetworks:\n  host:\n    external: true\n")).toThrow(/host network/);
    expect(() => assertSafeCompose("services:\n  app:\n    image: x\nnetworks:\n  h:\n    name: HOST\n", { gitCloneRoot: "/etc/tugra/compose-git/a/src" })).toThrow(/host network/);
  });

  it("git mode: build keys are an allowlist; privileged / entitlements / local cache are refused", () => {
    const root = "/etc/tugra/compose-git/app1/src";
    const git = (b: string) => () => assertSafeCompose(`services:\n  app:\n    build:\n      context: ${root}\n${b}`, { gitCloneRoot: root });
    expect(git("      privileged: true")).toThrow(/build\.privileged/);
    expect(git("      entitlements:\n        - security.insecure")).toThrow(/build\.entitlements/);
    expect(git("      cache_to:\n        - type=local,dest=/etc/tugra")).toThrow(/build\.cache_to of type local/);
    expect(git("      cache_from:\n        - type=local,src=/etc")).toThrow(/build\.cache_from of type local/);
    expect(git("      brand_new: 1")).toThrow(/unknown build key "brand_new"/);
    expect(git("      args:\n        A: b\n      target: prod\n      dockerfile: Dockerfile\n      platforms: [linux/amd64]\n      cache_from:\n        - type=registry,ref=ghcr.io/o/r:cache\n      privileged: false")).not.toThrow();
  });
});

describe("assertAllowedComposeKeys (the deploy-time key gate)", () => {
  it("rejects the new escape keys but leaves VALUE checks to write time (a template may mount docker.sock / be privileged)", () => {
    expect(() => assertAllowedComposeKeys(wrap("    use_api_socket: true"))).toThrow(/use_api_socket/);
    expect(() => assertAllowedComposeKeys(wrap("    provider:\n      type: x"))).toThrow(/provider/);
    expect(() => assertAllowedComposeKeys("include:\n  - a.yml\nservices:\n  app:\n    image: x\n")).toThrow(/include/);
    expect(() => assertAllowedComposeKeys(wrap("    future_key: 1"))).toThrow(/unknown service key/);
    expect(() => assertAllowedComposeKeys(wrap("    privileged: true\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock"))).not.toThrow();
  });

  it("fails closed on YAML it cannot read", () => {
    expect(() => assertAllowedComposeKeys("services: [")).toThrow(/not valid YAML/);
    expect(() => assertAllowedComposeKeys("- a\n- b\n")).toThrow(/compose mapping/);
  });

  it("buildComposeUpScript refuses a STORED compose that now carries a rejected key (existing apps fail the next deploy, closed)", () => {
    const app = (composeFile: string) => ({ id: "abc", source: "COMPOSE" as const, composeFile, env: {}, hostPort: null, containerPort: null });
    expect(() => buildComposeUpScript(app(wrap("    use_api_socket: true")))).toThrow(/use_api_socket/);
    expect(() => buildComposeUpScript(app("include:\n  - x.yml\nservices:\n  app:\n    image: x\n"))).toThrow(/include/);
    expect(() => buildComposeUpScript(app(wrap("    restart: always")))).not.toThrow();
  });
});

describe("assertSafeCompose: no tenant-picked address on the proxy network", () => {
  const svc = (nets: string) => `services:\n  web:\n    image: nginx\n    networks:\n${nets}\n`;
  it.each(["ipv4_address: 10.231.0.2", "ipv6_address: fd00::2", "link_local_ips: [169.254.1.1]"])("refuses %s on tugra-proxy", (line) => {
    expect(() => assertSafeCompose(svc(`      tugra-proxy:\n        ${line}`))).toThrow(/Tugra-managed network "tugra-proxy"/);
  });
  it("still lets a service pick its address on its own network, and join tugra-proxy without one", () => {
    expect(() => assertSafeCompose(`services:\n  web:\n    image: nginx\n    networks:\n      back:\n        ipv4_address: 172.30.0.5\nnetworks:\n  back:\n    ipam:\n      config:\n        - subnet: 172.30.0.0/24\n`)).not.toThrow();
    expect(() => assertSafeCompose(svc("      tugra-proxy: {}"))).not.toThrow(/Tugra-managed network/);
  });
});

describe("volumes a converted stack keeps (keptVolumeNames)", () => {
  const vol = (entry: string) => `services:\n  app:\n    image: nginx\n    volumes:\n      - data:/data\nvolumes:\n  data:\n${entry}`;

  it("accepts exactly a recorded name on a plain local volume, and nothing else changes for any other app", () => {
    expect(() => assertSafeCompose(vol("    name: shop_data\n"), { keptVolumeNames: ["shop_data"] })).not.toThrow();
    expect(() => assertSafeCompose(vol("    name: shop_data\n"))).toThrow(/explicit name/);
    expect(() => assertSafeCompose(vol("    name: shop_datax\n"), { keptVolumeNames: ["shop_data"] })).toThrow(/explicit name/);
  });

  it("never with a driver, driver options or as an external volume, never a reserved Tugra name, and never a network", () => {
    expect(() => assertSafeCompose(vol("    name: shop_data\n    driver_opts:\n      type: none\n      device: /etc\n      o: bind\n"), { keptVolumeNames: ["shop_data"] })).toThrow(/driver_opts|explicit name/);
    expect(() => assertSafeCompose(vol("    name: shop_data\n    driver: rexray\n"), { keptVolumeNames: ["shop_data"] })).toThrow(/driver|explicit name/);
    expect(() => assertSafeCompose(vol("    name: shop_data\n    external: true\n"), { keptVolumeNames: ["shop_data"] })).toThrow(/external/);
    expect(() => assertSafeCompose(vol("    name: tugra-agent-state\n"), { keptVolumeNames: ["tugra-agent-state"] })).toThrow(/Tugra-managed volume/);
    expect(() => assertSafeCompose("services:\n  app:\n    image: nginx\nnetworks:\n  back:\n    name: shop_back\n", { keptVolumeNames: ["shop_back"] })).toThrow(/explicit name/);
  });
});

describe("assertSafeCompose — owner-approved proxy labels", () => {
  const withLabels = (labels: string) => `services:\n  web:\n    image: nginx:1\n    labels:\n${labels}`;
  const route = withLabels('      traefik.http.routers.custom.rule: "Host(`app.example.com`)"\n      traefik.http.services.custom.loadbalancer.server.port: "80"\n');
  it("traefik.* service labels (and deploy.labels) are refused unless the owner allowed proxy labels for the app", () => {
    expect(() => assertSafeCompose(route)).toThrow(/traefik/);
    expect(() => assertSafeCompose(route, { allowHostBinds: true })).toThrow(/traefik/);
    expect(() => assertSafeCompose(route, { allowProxyLabels: true })).not.toThrow();
    const deployLabels = "services:\n  web:\n    image: nginx:1\n    deploy:\n      labels:\n        traefik.enable: \"true\"\n";
    expect(() => assertSafeCompose(deployLabels)).toThrow(/traefik/);
    expect(() => assertSafeCompose(deployLabels, { allowProxyLabels: true })).not.toThrow();
  });
  it("the other reserved namespaces stay refused, and a network or volume never carries a traefik.* label", () => {
    for (const k of ["tugra.role", "com.docker.compose.project", "com.docker.stack.namespace"]) {
      expect(() => assertSafeCompose(withLabels(`      ${k}: x\n`), { allowProxyLabels: true })).toThrow(/reserved/);
    }
    const net = "services:\n  web:\n    image: nginx:1\nnetworks:\n  n:\n    labels:\n      traefik.enable: \"true\"\n";
    expect(() => assertSafeCompose(net, { allowProxyLabels: true })).toThrow(/reserved/);
  });
  it("an interpolated label key is still refused with proxy labels allowed", () => {
    expect(() => assertSafeCompose(withLabels('      "${P:-traefik.}x": "1"\n'), { allowProxyLabels: true })).toThrow(/interpolation/);
  });
});
