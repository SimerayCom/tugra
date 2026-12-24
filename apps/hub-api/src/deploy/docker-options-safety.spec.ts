import { assertSafeDockerOptions, dockerOptionLabels, dockerOptionMounts, validateHostMounts } from "./docker-options-safety";

const ok = (s: string) => expect(() => assertSafeDockerOptions(s)).not.toThrow();
const bad = (s: string, re?: RegExp) => expect(() => assertSafeDockerOptions(s)).toThrow(re ?? /disallowed flag|unterminated/);

describe("validateHostMounts", () => {
  it("accepts a legitimate media mount (read-only by default)", () => {
    expect(validateHostMounts([{ hostPath: "/mnt/media", containerPath: "/media" }])).toEqual([
      { hostPath: "/mnt/media", containerPath: "/media", readOnly: true },
    ]);
  });
  it("keeps an explicit read-write mount", () => {
    expect(validateHostMounts([{ hostPath: "/data/x", containerPath: "/x", readOnly: false }])[0].readOnly).toBe(false);
  });
  it("rejects a sensitive host path", () => {
    for (const p of ["/etc", "/", "/var/lib/docker", "/root", "/home/user", "/proc"]) {
      expect(() => validateHostMounts([{ hostPath: p, containerPath: "/x" }])).toThrow(/protected system path|absolute/);
    }
  });
  it("rejects the docker socket", () => {
    expect(() => validateHostMounts([{ hostPath: "/var/run/docker.sock", containerPath: "/s" }])).toThrow(/docker socket|protected/);
  });
  it("rejects a path-traversal / non-absolute / colon'd path", () => {
    expect(() => validateHostMounts([{ hostPath: "/mnt/../etc", containerPath: "/x" }])).toThrow();
    expect(() => validateHostMounts([{ hostPath: "relative", containerPath: "/x" }])).toThrow(/absolute/);
    expect(() => validateHostMounts([{ hostPath: "/mnt/a:b", containerPath: "/x" }])).toThrow(/absolute/);
    expect(() => validateHostMounts([{ hostPath: "/mnt/media", containerPath: "rel" }])).toThrow(/absolute/);
  });
  it("caps the number of mounts and accepts an empty/null list", () => {
    expect(validateHostMounts(null)).toEqual([]);
    expect(validateHostMounts([])).toEqual([]);
    const many = Array.from({ length: 21 }, (_, i) => ({ hostPath: `/mnt/m${i}`, containerPath: `/m${i}` }));
    expect(() => validateHostMounts(many)).toThrow(/at most/);
  });
});

describe("assertSafeDockerOptions", () => {
  it("allows legitimate, non-escaping flags", () => {
    ok("--cap-add=NET_BIND_SERVICE --dns 1.1.1.1"); // allowlisted cap
    ok("--cap-add SYS_NICE --memory=512m --cpus 1.5");
    ok("--label foo=bar --label app='my app'");
    ok("-v myvol:/data"); // named volume
    ok("--mount type=volume,source=myvol,target=/data");
    ok("-v /etc/localtime:/etc/localtime:ro"); // ubiquitous safe host file
    ok("");
    ok("   ");
  });

  it("rejects --privileged", () => bad("--privileged", /--privileged/));

  it("rejects host / container namespaces", () => {
    bad("--network host", /host\/container/);
    bad("--network=host");
    bad("--net container:other");
    bad("--pid=host");
    bad("--ipc host");
    bad("--uts=host");
    bad("--userns=host", /--userns host/);
    bad("--cgroupns host", /--cgroupns host/);
  });

  it("rejects host device passthrough + cgroup-parent", () => {
    bad("--device /dev/sda", /host device/);
    bad("--device-cgroup-rule 'a *:* rwm'", /host device/);
    bad("--cgroup-parent /x", /--cgroup-parent/);
  });

  it("rejects a docker.sock bind (host daemon takeover)", () => {
    bad("-v /var/run/docker.sock:/var/run/docker.sock", /docker socket/);
    bad("--mount type=bind,source=/run/docker.sock,target=/x", /docker socket/);
  });

  it("rejects sensitive host-path binds (host filesystem escape)", () => {
    bad("-v /:/host", /sensitive host path/);
    bad("-v /etc:/etc", /sensitive host path/);
    bad("--mount type=bind,src=/root,dst=/r", /sensitive host path/);
    bad("-v //etc/../etc:/x", /sensitive host path/); // path-normalization bypass attempt
  });

  it("rejects non-allowlisted capabilities incl ALL and SYS_ADMIN", () => {
    bad("--cap-add=ALL", /non-allowlisted/);
    bad("--cap-add SYS_ADMIN");
    bad("--cap-add=CAP_SYS_ADMIN");
  });

  it("rejects security-opt that disables confinement", () => {
    bad("--security-opt seccomp=unconfined", /confinement/);
    bad("--security-opt apparmor=unconfined");
    bad("--security-opt label:disable");
  });

  it("rejects a traefik.* label (cross-tenant ingress hijack)", () => {
    bad("--label traefik.http.routers.evil.rule=Host(`victim.com`)", /traefik/);
    bad("-l traefik.enable=true", /traefik/);
    bad("--label=traefik.http.routers.evil.service=evil", /traefik/);
    bad("--memory=256m --label TRAEFIK.enable=true", /traefik/); // case-insensitive
  });

  it("still allows non-traefik labels (monitoring / metadata)", () => {
    ok("--label foo=bar --label app='my app'");
    ok("-l com.example.team=blue");
    ok("--label traefikish=notreally"); // only the exact `traefik.` prefix is gated
  });

  it("rejects --label-file (bypass of the traefik.* check)", () => bad("--label-file /tmp/labels", /label-file/));

  it("rejects --name (managed container name)", () => {
    bad("--name evil", /--name/);
    bad("--name=tugra_victim", /--name/);
  });

  it("rejects --env-file (host file disclosure into env)", () => {
    bad("--env-file /root/tugra/.env", /env-file/);
    bad("--env-file=/etc/secrets", /env-file/);
  });

  it("fails closed on an unterminated quote", () => bad('--label "oops', /unterminated/));

  // Short-flag ATTACHED / BUNDLED value forms — pflag accepts `-vSRC:DST` and `-lKEY=VAL`, so these must be
  // classified as -v / -l, not slip past the switch as an unknown whole-token name (the historic bypass).
  it("blocks attached short-flag host binds (-v/:/host, -v=/:/host, docker.sock)", () => {
    bad("-v/:/host", /sensitive host path/);
    bad("-v=/:/host", /sensitive host path/);
    bad("-v/var/run/docker.sock:/var/run/docker.sock", /docker socket/);
    bad("-v/etc:/etc", /sensitive host path/);
  });
  it("blocks a traefik label in the attached short form (-ltraefik.x=…)", () => {
    bad("-ltraefik.http.routers.x.rule=Host(`victim.com`)", /traefik/);
    bad("-l=traefik.enable=true", /traefik/);
  });
  it("resolves a gated short flag hidden behind boolean shorts in a cluster (-itv/:/host)", () => {
    bad("-itv/:/host", /sensitive host path/);
  });
  it("fails closed on an unrecognized short flag in a cluster", () => {
    bad("-zv/:/host", /unrecognized short flag/);
    bad("-q /tmp", /unrecognized short flag/);
  });
  it("does not false-positive on legit attached non-gated shorts or all-boolean clusters", () => {
    ok("-emyvar=1"); // -e (env) attached value — not gated
    ok("-elower_case_value=1"); // value contains v/l letters but belongs to -e, not a volume
    ok("-dit"); // all-boolean cluster
    ok("-vmyvol:/data"); // attached named volume (no leading / → safe)
    ok("-lcom.example.k=v"); // attached non-traefik label
  });

  // --mount CSV parsing must not trust a spoofable `type=` field.
  it("blocks --mount binds regardless of type= casing / duplication / quoting", () => {
    bad("--mount Type=BIND,Source=/etc,target=/e", /sensitive host path/);
    bad("--mount type=volume,type=bind,source=/root,target=/r", /sensitive host path/);
    bad('--mount source="/root",target=/r', /sensitive host path/);
    bad("--mount type=bind,src=/var/run/docker.sock,target=/s", /docker socket/);
  });
  it("still allows a --mount of a named volume or a safe host path", () => {
    ok("--mount type=volume,source=myvol,target=/data");
    ok("--mount type=bind,source=/mnt/media,target=/media");
  });

  // --volumes-from borrows another container's mounts (incl. the agent's docker.sock) — a host escape.
  it("blocks --volumes-from in both attached and separate forms", () => {
    bad("--volumes-from other", /volumes-from/);
    bad("--volumes-from=tugra_agent", /volumes-from/);
  });
});

describe("assertSafeDockerOptions — owner privileged override", () => {
  const allow = (s: string) => expect(() => assertSafeDockerOptions(s, { allowPrivileged: true })).not.toThrow();
  const stillBad = (s: string, re?: RegExp) =>
    expect(() => assertSafeDockerOptions(s, { allowPrivileged: true })).toThrow(re ?? /disallowed flag|unterminated/);

  it("allows the whole host-escape class when the owner opted in", () => {
    allow("--privileged");
    allow("--cap-add SYS_ADMIN --device=/dev/fuse --security-opt apparmor:unconfined"); // the Coolify FUSE example
    allow("--device /dev/kvm");
    allow("--network host");
    allow("--pid host");
    allow("-v /var/run/docker.sock:/var/run/docker.sock");
    allow("-v /:/host");
    allow("-v/:/host"); // attached short form resolves to -v and is permitted under the override
    allow("-itv/:/host"); // bundled behind boolean shorts
    allow("--mount type=bind,source=/etc,target=/etc");
    allow("--volumes-from other"); // borrowing mounts is the owner's call once opted in
  });

  it("STILL blocks the Tugra-integrity class even WITH the override", () => {
    stillBad("--label traefik.http.routers.x.rule=Host(`victim.com`)", /traefik/);
    stillBad("-ltraefik.http.routers.x.rule=Host(`victim.com`)", /traefik/); // attached short form
    stillBad("--label-file /tmp/labels", /label-file/);
    stillBad("--name squatted", /name/);
    stillBad("--env-file /root/tugra/.env", /env-file/);
  });

  it("the default (no opts) stays byte-identical — still blocks the host-escape class", () => {
    bad("--privileged");
    bad("--cap-add SYS_ADMIN");
    bad("-v /var/run/docker.sock:/x");
  });

  it("still fails closed on an unterminated quote even with the override", () => stillBad('--privileged "oops', /unterminated/));
});

describe("reserved label namespaces (D5)", () => {
  it("rejects tugra.* and com.docker.compose|swarm|stack.* labels in every flag form", () => {
    bad("--label tugra.role=gpu-probe", /reserved tugra\.\* namespace/);
    bad("--label=Tugra.X=1", /reserved tugra\.\*/);
    bad("-ltugra.x=1", /reserved tugra\.\*/);
    bad("-l com.docker.compose.project=x", /reserved com\.docker\.compose\.\*/);
    bad("--label com.docker.swarm.service.name=x", /reserved com\.docker\.swarm\.\*/);
    bad("--label com.docker.stack.namespace=x", /reserved com\.docker\.stack\.\*/);
  });
  it("applies even with allowPrivileged and never echoes the value", () => {
    expect(() => assertSafeDockerOptions("--label tugra.role=SECRETVAL", { allowPrivileged: true })).toThrow(/reserved tugra\.\*/);
    try {
      assertSafeDockerOptions("--label tugra.role=SECRETVAL");
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("SECRETVAL");
    }
  });
  it("keeps the traefik message byte-identical", () => {
    bad("--label traefik.enable=true", /--label in the traefik\.\* namespace \(would hijack shared ingress routing\)/);
  });
  it("still allows near-miss and unrelated labels", () => {
    ok("--label traefikish=notreally");
    ok("-lcom.example.k=v");
    ok("--label com.docker.extension.x=1");
    ok("--label org.opencontainers.image.title=x");
  });
  it("the refactored walker still fails closed on an unknown short flag", () => {
    bad("-z foo", /unrecognized short flag/);
    expect(() => dockerOptionLabels("-z foo")).toThrow(/unrecognized short flag/);
  });
});

describe("dockerOptionLabels", () => {
  it("collects every label flag form", () => {
    expect(dockerOptionLabels("--label a=1 --label=b=2 -l c=3 -ld=4 -l=e=5 --memory=256m")).toEqual([
      { key: "a", value: "1" },
      { key: "b", value: "2" },
      { key: "c", value: "3" },
      { key: "d", value: "4" },
      { key: "e", value: "5" },
    ]);
  });
  it("splits at the first = and handles quotes and a missing =", () => {
    expect(dockerOptionLabels('--label "x=a b=c" --label flag')).toEqual([
      { key: "x", value: "a b=c" },
      { key: "flag", value: "" },
    ]);
  });
  it("returns [] for empty and throws on an unterminated quote", () => {
    expect(dockerOptionLabels(null)).toEqual([]);
    expect(dockerOptionLabels("  ")).toEqual([]);
    expect(() => dockerOptionLabels('--label "x=')).toThrow(/unterminated/);
  });
});

describe("--name in Docker options", () => {
  it("is refused with its real reason in every form Docker accepts", () => {
    for (const raw of ["--name foo", "--name=foo", "--name 'my app'", "-d --name foo"]) {
      expect(() => assertSafeDockerOptions(raw)).toThrow("--name (the container name is managed by Tugra)");
    }
  });
});

describe("assertSafeDockerOptions — owner-approved proxy labels", () => {
  const route = "--label 'traefik.http.routers.custom.rule=Host(`app.example.com`)' --label traefik.http.routers.custom.middlewares=auth@file";
  it("a traefik.* label is refused unless the instance owner allowed proxy labels for the app; privileged alone does not allow it", () => {
    expect(() => assertSafeDockerOptions(route)).toThrow(/traefik/);
    expect(() => assertSafeDockerOptions(route, { allowPrivileged: true })).toThrow(/traefik/);
    expect(() => assertSafeDockerOptions(route, { allowProxyLabels: true })).not.toThrow();
  });
  it("the other reserved namespaces and the label file stay refused with proxy labels allowed", () => {
    for (const bad of ["--label tugra.role=gpu-probe", "--label com.docker.compose.project=x", "--label com.docker.swarm.service.name=x", "--label-file /etc/x", "--name other"]) {
      expect(() => assertSafeDockerOptions(bad, { allowProxyLabels: true })).toThrow();
    }
  });
  it("allowing proxy labels relaxes nothing of the privileged class", () => {
    expect(() => assertSafeDockerOptions("--privileged", { allowProxyLabels: true })).toThrow();
    expect(() => assertSafeDockerOptions("-v /:/host", { allowProxyLabels: true })).toThrow();
  });
});

describe("assertSafeDockerOptions: the ways around the mount, socket and network rules", () => {
  const refused = (raw: string, why: RegExp) => expect(() => assertSafeDockerOptions(raw, { appId: "app1" })).toThrow(why);
  const accepted = (raw: string) => expect(() => assertSafeDockerOptions(raw, { appId: "app1" })).not.toThrow();

  it("a --mount volume cannot carry driver options (type=none,o=bind binds any host path)", () => {
    refused("--mount type=volume,dst=/host,volume-opt=type=none,volume-opt=o=bind,volume-opt=device=/", /volume-opt/);
    refused("--mount 'type=volume,src=v,dst=/host,\"volume-opt=o=bind\"'", /volume-opt/);
    refused("--mount type=volume,src=v,dst=/x,Volume-Opt=device=/etc", /volume-opt/);
    refused("--mount type=volume,src=v,dst=/x,volume-driver=nfs", /volume-driver/);
    accepted("--mount type=volume,src=v,dst=/x,volume-driver=local,volume-nocopy,readonly");
  });

  it("a --mount is read as the CSV record Docker reads: a quoted field is still a source", () => {
    refused("--mount 'type=bind,\"source=/\",dst=/host'", /sensitive host path/);
    refused("--mount 'type=bind,\"src=/var/run/docker.sock\",dst=/s'", /docker socket/);
    refused("--mount 'type=bind,\"source=/etc/a,b\",dst=/host'", /sensitive host path/);
    refused("--mount 'type=bind,source=\"/mnt/x\",dst=/host'", /not one Docker accepts/);
    refused("--mount type=bind,sourcé=/etc,dst=/x", /not one Docker accepts/);
    refused("--mount type=bind,origin=/mnt/x,dst=/x", /not one Docker accepts/);
    accepted("--mount 'type=bind,\"source=/mnt/a,b\",dst=/x'");
    accepted("--mount type=tmpfs,destination=/tmp/x,tmpfs-size=64m,tmpfs-mode=1777");
  });

  it("a named volume of Tugra or of another app is refused, the app's own is accepted", () => {
    for (const v of ["tugra-agent-data", "tugra_tugra_pg", "tugra_tugra-agent-data", "tugra_appv_app2_data", "tugra_dbv_db1", "TUGRA_dbv_db1", "tugra_appv_app1", "tugra_appv_app10_data"]) {
      refused(`-v ${v}:/x`, /belongs to Tugra or to another app/);
      refused(`--volume=${v}:/x:ro`, /belongs to Tugra or to another app/);
      refused(`--mount type=volume,source=${v},target=/x`, /belongs to Tugra or to another app/);
    }
    accepted("-v tugra_appv_app1_data:/x");
    accepted("--mount type=volume,src=tugra_appv_app1_data,dst=/x");
    accepted("-v shared-cache:/cache -v /mnt/media:/media:ro -v /anonymous");
    // without the app's id nothing under the reserved prefix can be the app's own
    expect(() => assertSafeDockerOptions("-v tugra_appv_app1_data:/x")).toThrow(/belongs to Tugra or to another app/);
  });

  it("a source is an absolute host path or a plain volume name: Docker resolves a relative one from the agent's own directory, which is /", () => {
    for (const src of ["./var/run", "./run", "./etc", "./root", "./var/lib/docker/volumes", "./data", ".hidden", "~/x", "data/sub", "vol$x"]) {
      refused(`-v ${src}:/h`, /absolute host path|sensitive host path/);
      refused(`-itv${src}:/h`, /absolute host path|sensitive host path/);
      refused(`--mount type=bind,source=${src},target=/h`, /absolute host path|sensitive host path/);
    }
    refused("--mount type=image,type=bind,src=./etc,dst=/h", /absolute host path/);
    accepted("--mount type=image,source=registry.example.com/team/assets:1.2,target=/assets");
    for (const img of ["tugra_app2:v1", "docker.io/library/tugra_app2:v1", "localhost/tugra_app2:v1", "sha256:0123456789ab"]) {
      refused(`--mount type=image,source=${img},target=/x`, /private image/);
    }
    accepted("--mount type=image,source=tugra_app1:v1,target=/x");
  });

  it("a flag left without its value is refused: Docker would give it what Tugra writes next, down to the app's own image", () => {
    for (const raw of ["-e", "--label", "-p 80:80 --entrypoint", "--network mynet -e", "-ite", "--init --memory", "--"]) refused(raw, /has no value/);
    accepted("--init");
    accepted("-it");
    accepted("--entrypoint=");
  });

  it("a word that belongs to no flag is refused: Docker would run it as the image, in place of the app's own", () => {
    for (const raw of ["alpine", "tugra_app2:v1", "--init tugra_app2:v1", "-d alpine sh", "-it alpine", "--read-only=true alpine", "--memory 512m alpine", "-e A=1 alpine", "-eA=1 alpine", "--entrypoint sh alpine", "-- alpine", "--env --foo alpine"]) {
      refused(raw, /belongs to no flag/);
    }
    accepted("--memory 512m --cpus 1.5 -e A=1 -eB=2 -u 1000:1000 --init --read-only --rm=false -itd --log-opt max-size=10m --entrypoint sh --ulimit nofile=1024 --tmpfs /tmp --stop-timeout 30 --gpus all");
  });

  it("the flags that hand over the Docker API, write a host file or replace the confinement are refused", () => {
    refused("--use-api-socket", /--use-api-socket/);
    refused("--use-api-socket=true", /--use-api-socket/);
    refused("--cidfile /mnt/x", /--cidfile/);
    refused("--cidfile=/etc/cron.d/x", /--cidfile/);
    refused("--volume-driver rclone -v a:/b", /--volume-driver/);
    refused("--security-opt seccomp=/mnt/allow-all.json", /security-opt/);
    refused("--security-opt seccomp:/mnt/allow-all.json", /security-opt/);
    refused("--security-opt label=type:spc_t", /security-opt/);
    refused("--security-opt writable-cgroups=true", /security-opt/);
    accepted("--volume-driver local");
    accepted("--security-opt no-new-privileges --security-opt no-new-privileges:true --security-opt seccomp=builtin --security-opt apparmor=docker-default --security-opt label=level:s0:c1,c2");
  });

  it("a Tugra-managed network cannot be joined by name, the ones an app reaches through its own settings can", () => {
    for (const n of ["tugra_default", "tugra-panel", "tugra_app2_default", "TUGRA_default", "tugra-swarm"]) {
      refused(`--network ${n}`, /Tugra-managed network/);
      refused(`--net=name=${n},alias=web`, /Tugra-managed network/);
    }
    for (const n of ["tugra-apps", "tugra-net", "tugra-proxy", "mynet", "bridge", "none"]) accepted(`--network ${n}`);
  });

  it("the instance owner's opt-in still covers the whole host-level class", () => {
    for (const raw of ["--use-api-socket", "--cidfile=/run/x", "-v tugra-agent-data:/x", "--network tugra_default", "--security-opt seccomp=/x.json", "--mount type=volume,dst=/h,volume-opt=type=none,volume-opt=o=bind,volume-opt=device=/", "--volume-driver nfs", "alpine"]) {
      expect(() => assertSafeDockerOptions(raw, { allowPrivileged: true })).not.toThrow();
    }
  });

  it.each(["\n", "\r\n", "\r"])("a --mount or --network value with a line break (%j) is refused: Docker reads its first line only", (nl) => {
    for (const o of [`--mount "type=bind,src=/,dst=/h${nl}q,type=image"`, `--mount "type=bind,src=/mnt/x,dst=/x${nl}q,readonly"`, `--network "name=tugra-net${nl}q,alias=x"`]) {
      expect(() => assertSafeDockerOptions(o)).toThrow();
    }
  });
});

describe("dockerOptionMounts", () => {
  const read = (raw: string | null) => {
    const m = dockerOptionMounts(raw);
    return [m.volumes, m.hostPaths, m.unreadable];
  };
  it("reads every form of a named volume and of a server folder", () => {
    expect(read("-v a:/a --volume=b:/b:ro -vc:/c -itv d:/d --mount type=volume,source=e,target=/e --mount 'Type=volume,\"src=f\",dst=/f'")).toEqual([["a", "b", "c", "d", "e", "f"], [], false]);
    expect(read("-v /srv/x:/x --mount type=bind,src=/srv/y,dst=/y -v ./z:/z")).toEqual([[], ["/srv/x", "/srv/y", "./z"], false]);
  });
  it("leaves out what holds nothing to keep: a new volume of the container, memory, other flags", () => {
    expect(read("-v /cache --mount type=volume,dst=/new --mount type=tmpfs,dst=/t --mount type=image,source=nginx:1.27,target=/i --tmpfs /run --label a=b:c -e X=y:/z")).toEqual([[], [], false]);
    expect(read(null)).toEqual([[], [], false]);
  });
  it("says so when it cannot read them, and never throws", () => {
    for (const raw of ["-v 'a:/a", "--volumes-from other", "-v a:/a -Z b:/b", '--mount src="a,dst=/a']) expect(dockerOptionMounts(raw).unreadable).toBe(true);
  });
});
