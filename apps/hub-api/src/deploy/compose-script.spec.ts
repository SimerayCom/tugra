import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptedCheckName } from "./network-grant-script";
import {
  buildComposeDownScript,
  buildComposeRestartScript,
  buildComposeStartScript,
  buildComposeStopScript,
  buildComposeUpScript,
  buildContainersScript,
  buildLogsScript,
  composeProject,
  composeOverride,
  composeTugraLabels,
  composeVolumes,
  composeServiceNames,
  interpolateMountContent,
  parseContainers,
} from "./compose-script";
import { parse as parseYaml } from "yaml";
import type { AppSpec } from "./deploy-script";
import { composeEnv } from "./compose-env";

// A lifecycle command carries the hub's explicit dotenv (falling back to /dev/null for an app deployed before it was always written).
const ENVF_PRE = 'TUGRA_ENVF=/etc/tugra/compose/abc/.env; [ -f "$TUGRA_ENVF" ] || TUGRA_ENVF=/dev/null';
// what ends something, and the logs, reach the services of every profile; start and restart those of the published deploy
const reach = (sub: string): string => (/^(stop|logs|down|rm)\b/.test(sub) ? "--profile '*' " : '--env-file "$TUGRA_PROF" ');
const opCmd = (sub: string): string => `${composeEnv()}docker compose -p tugra_abc -f /etc/tugra/compose/abc/docker-compose.yml --env-file "$TUGRA_ENVF" ${reach(sub)}${sub}`;
const PROF_PRE = 'TUGRA_PROF=/etc/tugra/compose/abc/.profiles; [ -f "$TUGRA_PROF" ] || TUGRA_PROF=$TUGRA_ENVF';
// A file-driven lifecycle command runs ONLY against a validated artifact (marker = the file's sha256); otherwise it acts on the
// stack's Docker objects by their Compose labels. Both branches are in every lifecycle script.
const GATE = `if [ -f '/etc/tugra/compose/abc/.validated' ] && [ -f '/etc/tugra/compose/abc/docker-compose.yml' ] && [ "$(sha256sum '/etc/tugra/compose/abc/docker-compose.yml' 2>/dev/null | cut -d' ' -f1)" = "$(cat '/etc/tugra/compose/abc/.validated' 2>/dev/null)" ]; then`;
const LABELS = "docker ps -a --filter label=com.docker.compose.project.working_dir='/etc/tugra/compose/abc' --filter 'label=com.docker.compose.project=tugra_abc'";
const op = (sub: string): string => `${ENVF_PRE}\n${/^(start|restart)\b/.test(sub) ? `${PROF_PRE}\n` : ""}${GATE}\n  ${opCmd(sub)}`;

// The suite is about the OTHER override features: its apps use an owner who opted in to raw sockets (no NET_RAW drop is stamped, see net-raw.ts and net-raw.spec.ts for the default path).
const base: AppSpec = {
  id: "abc",
  source: "COMPOSE",
  allowPrivilegedDockerOptions: true,
  // the member states its own restart policy: the default-restart override (compose-restart.ts) is covered in its own suite
  composeFile: "services:\n  web:\n    image: nginx\n    restart: unless-stopped",
  env: {},
  hostPort: null,
  containerPort: null,
};

describe("compose-script", () => {
  it("names the compose project deterministically", () => {
    expect(composeProject({ id: "abc" })).toBe("tugra_abc");
  });

  it("writes the compose file and brings the stack up under a project", () => {
    const s = buildComposeUpScript(base);
    expect(s).toContain("mkdir -p /etc/tugra/compose/abc");
    expect(s).toContain("base64 -d > /etc/tugra/compose/abc/docker-compose.next.yml"); // written beside the active artifact, published only after the deploy succeeded
    expect(s).toContain("docker compose --progress plain -p tugra_abc -f /etc/tugra/compose/abc/docker-compose.next.yml --env-file /etc/tugra/compose/abc/.env up -d --pull never --remove-orphans");
    expect(s).toContain("docker compose -p tugra_abc -f /etc/tugra/compose/abc/docker-compose.next.yml --env-file /etc/tugra/compose/abc/.env ps");
    // the base64 decodes back to the compose YAML
    const m = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.next\.yml/);
    expect(m).toBeTruthy();
    // the agent is sent the hub-resolved EFFECTIVE model of the tenant compose (same content, nothing left to interpolate)
    expect(parseYaml(Buffer.from(m![1], "base64").toString())).toEqual(parseYaml(base.composeFile as string));
    // an explicit (empty here) env file is ALWAYS written and passed
    expect(s).toContain("--env-file /etc/tugra/compose/abc/.env");
  });

  it("force deploy (noCache) re-pulls images with --pull always", () => {
    const forced = buildComposeUpScript(base, true);
    // the pull is a step of its own: `up` runs the images whose labels were checked, and asks no registry again
    expect(forced).toContain('TUGRA_PULL="--pull always"');
    expect(forced).toContain('if [ -n "$TUGRA_PULL" ] || ! docker image inspect "$TUGRA_I"');
    for (const s of [forced, buildComposeUpScript(base, false)]) expect(s).toContain("up -d --pull never --remove-orphans");
    expect(buildComposeUpScript(base, false)).not.toContain("--pull always");
  });

  it("writes NO Traefik override when the app has no domain/web service (regression)", () => {
    const s = buildComposeUpScript(base);
    expect(s).not.toContain("docker-compose.tugra.yml");
    expect(s.replace("(traefik|(io\\.)?tugra)", "")).not.toContain("traefik"); // (the check of the images' labels names it)
  });

  it("layers a label-only override joining the web service to the proxy when magic-exposed", () => {
    const magic: AppSpec = {
      ...base,
      domain: "web-abc123.1-2-3-4.sslip.io",
      composeWebService: "web",
      containerPort: 3000,
      certType: "http",
    };
    const s = buildComposeUpScript(magic);
    // override file is written and layered with a second -f, before the user file's -f
    expect(s).toContain("base64 -d > /etc/tugra/compose/abc/docker-compose.tugra.yml");
    expect(s).toContain(
      "docker compose --progress plain -p tugra_abc -f /etc/tugra/compose/abc/docker-compose.next.yml -f /etc/tugra/compose/abc/docker-compose.tugra.yml --env-file /etc/tugra/compose/abc/.env up -d --pull never --remove-orphans",
    );
    // the override YAML targets the web service with the proxy network + Traefik labels
    const m = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.tugra\.yml/);
    expect(m).toBeTruthy();
    const yaml = Buffer.from(m![1], "base64").toString();
    expect(yaml).toContain("services:\n  web:");
    // keeps the default network (DB reach) AND joins the proxy
    expect(yaml).toContain("- default");
    expect(yaml).toContain("- tugra-proxy");
    expect(yaml).toContain("traefik.enable=true");
    expect(yaml).toContain("Host(`web-abc123.1-2-3-4.sslip.io`)");
    expect(yaml).toContain("loadbalancer.server.port=3000");
    expect(yaml).toContain("tugra-proxy:\n    external: true");
    // magic is plain HTTP (certType http) → no TLS/LE on the compose label set
    expect(yaml).not.toContain("certresolver");
  });

  it("materializes config mounts (interpolated) + a read-only bind override without a domain", () => {
    const spec: AppSpec = {
      ...base,
      env: { REDIS_PASSWORD: "s3cret" },
      configMounts: [
        { serviceName: "redis", target: "/usr/local/etc/redis/redis.conf", content: "requirepass ${REDIS_PASSWORD}\n", mode: "0644" },
      ],
    };
    const s = buildComposeUpScript(spec);
    expect(s).toContain("mkdir -p /etc/tugra/compose/abc/mounts");
    expect(s).toContain("chmod 0644 /etc/tugra/compose/abc/mounts/0");
    // the written file decodes to the INTERPOLATED content (secret resolved, not the ${KEY} placeholder)
    const m = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/mounts\/0/);
    expect(m).toBeTruthy();
    expect(Buffer.from(m![1], "base64").toString()).toBe("requirepass s3cret\n");
    // override written + layered even without a domain, targeting the mount's service with a :ro bind
    expect(s).toContain("base64 -d > /etc/tugra/compose/abc/docker-compose.tugra.yml");
    expect(s).toContain("-f /etc/tugra/compose/abc/docker-compose.tugra.yml");
    const o = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.tugra\.yml/);
    const yaml = Buffer.from(o![1], "base64").toString();
    expect(yaml).toContain("services:\n  redis:");
    expect(yaml).toContain('"/etc/tugra/compose/abc/mounts/0:/usr/local/etc/redis/redis.conf:ro"');
    expect(yaml).not.toContain("tugra-proxy"); // no proxy block without magic
  });

  it("combines proxy labels/networks and a config bind on the same web service (magic + mount)", () => {
    const spec: AppSpec = {
      ...base,
      domain: "web-x.1-2-3-4.sslip.io",
      composeWebService: "web",
      containerPort: 3000,
      certType: "http",
      configMounts: [{ serviceName: "web", target: "/etc/app.conf", content: "a=1\n" }],
    };
    const s = buildComposeUpScript(spec);
    const o = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.tugra\.yml/);
    const yaml = Buffer.from(o![1], "base64").toString();
    expect(yaml).toContain("services:\n  web:");
    expect(yaml).toContain("- tugra-proxy"); // networks
    expect(yaml).toContain("traefik.enable=true"); // labels
    expect(yaml).toContain('"/etc/tugra/compose/abc/mounts/0:/etc/app.conf:ro"'); // bind
    expect(yaml).toContain("tugra-proxy:\n    external: true"); // top-level networks (magic)
  });

  it("merges multiple mounts on one service into a SINGLE volumes: block (valid YAML)", () => {
    const spec: AppSpec = {
      ...base,
      configMounts: [
        { serviceName: "web", target: "/etc/a.conf", content: "a\n" },
        { serviceName: "web", target: "/etc/b.conf", content: "b\n" },
      ],
    };
    const s = buildComposeUpScript(spec);
    const o = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.tugra\.yml/);
    const yaml = Buffer.from(o![1], "base64").toString();
    // exactly one `volumes:` key under the service (duplicate mapping keys are invalid YAML)
    expect((yaml.match(/volumes:/g) ?? []).length).toBe(1);
    // the override parses (yaml throws on duplicate keys) and carries BOTH binds
    const doc = parseYaml(yaml) as { services: { web: { volumes: string[] } } };
    expect(doc.services.web.volumes).toEqual([
      "/etc/tugra/compose/abc/mounts/0:/etc/a.conf:ro",
      "/etc/tugra/compose/abc/mounts/1:/etc/b.conf:ro",
    ]);
  });

  it("writes no mounts dir/override when there are no config mounts (regression)", () => {
    expect(buildComposeUpScript(base)).not.toContain("/mounts");
    expect(buildComposeUpScript(base)).not.toContain("docker-compose.tugra.yml");
  });

  it("stamps a per-mount content fingerprint label (over the placeholder, not the resolved secret) so an edit recreates the service", () => {
    const overrideOf = (content: string): string => {
      const s = buildComposeUpScript({
        ...base,
        env: { REDIS_PASSWORD: "s3cret" },
        configMounts: [{ serviceName: "redis", target: "/etc/redis.conf", content, mode: "0600" }],
      });
      const o = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.tugra\.yml/);
      return Buffer.from(o![1], "base64").toString();
    };
    const y1 = overrideOf("requirepass ${REDIS_PASSWORD}\n");
    expect(y1).toMatch(/tugra\.config-mount\.0=[0-9a-f]{12}/);
    expect(y1).not.toContain("s3cret"); // fingerprint is of the placeholder content, never the resolved value
    const fp1 = y1.match(/tugra\.config-mount\.0=([0-9a-f]{12})/)![1];
    const fp2 = overrideOf("appendonly yes\n").match(/tugra\.config-mount\.0=([0-9a-f]{12})/)![1];
    expect(fp2).not.toBe(fp1); // editing content changes the fingerprint → compose sees a config change
  });

  it("writes a .env and passes --env-file when the app has env vars", () => {
    const s = buildComposeUpScript({ ...base, env: { FOO: "bar" } });
    expect(s).toContain("base64 -d > /etc/tugra/compose/abc/.env");
    expect(s).toContain("--env-file /etc/tugra/compose/abc/.env");
    expect(s).toContain("chmod 600 /etc/tugra/compose/abc/.env");
  });

  it("logs in to a private registry before up and out after (no raw token)", () => {
    const s = buildComposeUpScript({ ...base, registryAuth: { url: "reg.io", user: "u", token: "secret123" } });
    expect(s).toContain("--password-stdin");
    expect(s).toContain('docker --config "$sd" login');
    expect(s).toContain("logout");
    expect(s.indexOf("login")).toBeLessThan(s.indexOf("up -d"));
    expect(s).not.toContain("secret123");
  });

  it("no registry login when no auth is configured (regression)", () => {
    expect(buildComposeUpScript(base)).not.toContain("docker --config");
  });

  it("stop uses compose stop; down removes volumes + the dir", () => {
    expect(buildComposeStopScript(base)).toContain(op("stop"),
    );
    const down = buildComposeDownScript(base, { volumes: true });
    expect(down).toContain("down -v");
    expect(down).toContain("rm -rf /etc/tugra/compose/abc");
    // keep-volumes path: plain `down` with no -v, so named volumes (data) survive the delete.
    const downKeep = buildComposeDownScript(base, { volumes: false });
    expect(downKeep).toContain("down 2>/dev/null");
    expect(downKeep).not.toContain("down -v");
  });

  describe("down of a stack that kept volumes from before it was converted", () => {
    /** Runs the script's own-volume line in real bash against a docker stand-in that lists `vols` and records every `volume rm`. */
    const removed = (script: string, vols: string[]): string[] => {
      const line = script.split("\n").find((l) => l.startsWith("for TUGRA_V in "));
      if (!line) return [];
      const dir = mkdtempSync(join(tmpdir(), "kept-vol-"));
      try {
        const log = join(dir, "rm.log");
        writeFileSync(join(dir, "docker"), `#!/bin/sh\nif [ "$1 $2" = "volume ls" ]; then printf '%s\\n' ${vols.map((v) => `'${v}'`).join(" ")}; exit 0; fi\nif [ "$1 $2" = "volume rm" ]; then echo "$3" >> '${log}'; fi\n`, { mode: 0o755 });
        const r = spawnSync("bash", ["-c", line], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
        expect(r.status).toBe(0);
        return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("goes down without -v, then removes only the volumes the stack itself created, never a kept one", () => {
      const down = buildComposeDownScript(base, { volumes: true, keepVolumeNames: ["shop_data", "shop.media"] });
      expect(down).not.toContain("down -v");
      expect(down).toContain(`--filter label=com.docker.compose.project=${composeProject(base)}`);
      expect(removed(down, ["tugra_abc_cache", "shop_data", "shop.media", "tugra_abc_db"])).toEqual(["tugra_abc_cache", "tugra_abc_db"]);
    });

    it("its containers' anonymous volumes go with them (rm -v), in the compose path and in the label path", () => {
      const down = buildComposeDownScript(base, { volumes: true, keepVolumeNames: ["shop_data"] });
      expect(down).toMatch(/docker compose -p \S+ -f \S+ .*rm -s -f -v >\/dev\/null 2>&1; .*docker compose -p \S+ -f \S+ .*down 2>\/dev\/null \|\| true/);
      expect(down).toContain("docker rm -f -v $TUGRA_IDS");
      // the owner who keeps volumes keeps the anonymous ones too
      const keep = buildComposeDownScript(base, { volumes: false, keepVolumeNames: ["shop_data"] });
      expect(keep).not.toContain("rm -s -f -v");
      expect(keep).not.toContain("docker rm -f -v");
    });

    it("keeps every volume when the owner keeps volumes, and removes nothing when a kept name is not a plain volume name", () => {
      expect(removed(buildComposeDownScript(base, { volumes: false, keepVolumeNames: ["shop_data"] }), ["tugra_abc_cache"])).toEqual([]);
      const odd = buildComposeDownScript(base, { volumes: true, keepVolumeNames: ["shop data;rm"] });
      expect(odd).not.toContain("down -v");
      expect(removed(odd, ["tugra_abc_cache"])).toEqual([]);
    });
  });

  it("start/restart manage the whole compose stack", () => {
    expect(buildComposeStartScript(base)).toContain(op("start"),
    );
    expect(buildComposeRestartScript(base)).toContain(op("restart"),
    );
  });

  it("buildContainersScript: compose by project label, single by exact name", () => {
    expect(buildContainersScript(base)).toContain("--filter 'label=com.docker.compose.project=tugra_abc'");
    const img: AppSpec = { ...base, source: "IMAGE", composeFile: undefined };
    expect(buildContainersScript(img)).toContain("--filter name=^tugra_abc$");
  });

  it("parseContainers parses name\\tstate lines and drops blanks", () => {
    expect(parseContainers("tugra_abc-web-1\trunning\ntugra_abc-db-1\texited\n\n")).toEqual([
      { name: "tugra_abc-web-1", state: "running" },
      { name: "tugra_abc-db-1", state: "exited" },
    ]);
    expect(parseContainers("")).toEqual([]);
  });

  it("buildLogsScript: compose stack vs single container, with tail clamp", () => {
    expect(buildLogsScript(base, 50)).toContain(op("logs --no-color --tail 50 2>&1"),
    );
    const img: AppSpec = { ...base, source: "IMAGE", composeFile: undefined };
    expect(buildLogsScript(img, 50)).toBe("docker logs --tail 50 tugra_abc 2>&1");
    expect(buildLogsScript(img, 0)).toContain("--tail 1");
    expect(buildLogsScript(img, 99999)).toContain("--tail 2000");
  });
});

describe("per-service domains (compose)", () => {
  const overrideYaml = (s: string): string => {
    const m = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.tugra\.yml/);
    return m ? Buffer.from(m[1], "base64").toString() : "";
  };

  it("no rows (undefined/empty) → byte-identical to today (no override written)", () => {
    expect(buildComposeUpScript({ ...base, serviceDomains: [] })).toBe(buildComposeUpScript(base));
    expect(buildComposeUpScript({ ...base, serviceDomains: undefined })).toBe(buildComposeUpScript(base));
    expect(buildComposeUpScript(base)).not.toContain("docker-compose.tugra.yml");
  });

  it("one row routes its service over HTTPS on its port with an explicit Traefik service", () => {
    const s = buildComposeUpScript({ ...base, serviceDomains: [{ service: "api", hostname: "api.example.com", port: 4000 }] });
    const yaml = overrideYaml(s);
    const doc = parseYaml(yaml);
    expect(doc.services.api).toBeTruthy();
    expect(yaml).toContain("Host(`api.example.com`)");
    expect(yaml).toContain("loadbalancer.server.port=4000");
    expect(yaml).toContain("entrypoints=websecure");
    expect(yaml).toContain("certresolver=le");
    expect(yaml).toMatch(/routers\.[^.]+\.service=/); // explicit .service= (multi-service container)
    expect(yaml).toContain("- tugra-proxy"); // joined the proxy network
    expect(yaml).toContain("tugra-proxy:\n    external: true");
  });

  it("two rows on one service produce valid YAML (single labels/networks key) with distinct routers", () => {
    const s = buildComposeUpScript({ ...base, serviceDomains: [
      { service: "api", hostname: "a.example.com", port: 4000 },
      { service: "api", hostname: "b.example.com", port: 4000 },
    ] });
    const doc = parseYaml(overrideYaml(s)); // throws if duplicate mapping keys → asserts single labels/networks
    expect(doc.services.api).toBeTruthy();
    expect(overrideYaml(s)).toContain("Host(`a.example.com`)");
    expect(overrideYaml(s)).toContain("Host(`b.example.com`)");
    // Each row emits a main HTTPS router + its `-web` redirect twin → 2 rows = 4 distinct router names.
    const routers = new Set((overrideYaml(s).match(/routers\.([^.]+)\.rule=/g) ?? []));
    expect(routers.size).toBe(4);
  });

  it("a row ON the primary web service forces the primary router to name its service explicitly", () => {
    const s = buildComposeUpScript({ ...base, domain: "x.com", composeWebService: "web", certType: "http", serviceDomains: [{ service: "web", hostname: "api.x.com", port: 8080 }] });
    const yaml = overrideYaml(s);
    expect(yaml).toContain("routers.tugra_abc.service=tugra_abc"); // primary router now names its service explicitly
    expect(yaml).toContain("Host(`api.x.com`)"); // the per-service row is present too
  });
});

describe("composeServiceNames", () => {
  it("lists declared services; [] on empty or malformed", () => {
    expect(composeServiceNames("services:\n  web:\n    image: nginx\n  db:\n    image: postgres")).toEqual(["web", "db"]);
    expect(composeServiceNames(null)).toEqual([]);
    expect(composeServiceNames("::: not yaml :::")).toEqual([]);
    expect(composeServiceNames("version: '3'")).toEqual([]);
  });
});

describe("composeVolumes", () => {
  const WP = `services:
  wordpress:
    image: wordpress:6
    volumes:
      - wp_data:/var/www/html
  db:
    image: mariadb:11
    volumes:
      - db_data:/var/lib/mysql
volumes:
  wp_data:
  db_data:
`;

  it("parses WordPress named volumes with the tugra project docker name and mount points (browsable)", () => {
    const vols = composeVolumes({ id: "app1", composeFile: WP });
    const wp = vols.find((v) => v.key === "wp_data")!;
    expect(wp.dockerName).toBe("tugra_app1_wp_data");
    expect(wp.browsable).toBe(true);
    expect(wp.mounts).toEqual([{ service: "wordpress", path: "/var/www/html" }]);
    expect(vols.find((v) => v.key === "db_data")?.mounts).toEqual([{ service: "db", path: "/var/lib/mysql" }]);
  });

  it("marks external and custom-named volumes NOT browsable (never read an arbitrary host volume)", () => {
    const vols = composeVolumes({
      id: "app1",
      composeFile: "services:\n  x:\n    image: nginx\nvolumes:\n  ext:\n    external: true\n  named:\n    name: shared_vol\n",
    });
    expect(vols.find((v) => v.key === "ext")).toMatchObject({ dockerName: "ext", external: true, browsable: false });
    expect(vols.find((v) => v.key === "named")).toMatchObject({ dockerName: "shared_vol", browsable: false });
  });

  it("ignores bind mounts and returns [] for no compose file / invalid YAML", () => {
    const vols = composeVolumes({ id: "a", composeFile: "services:\n  x:\n    image: nginx\n    volumes:\n      - ./data:/x\n      - /host:/y\n" });
    expect(vols).toEqual([]);
    expect(composeVolumes({ id: "a", composeFile: null })).toEqual([]);
    expect(composeVolumes({ id: "a", composeFile: "::: not yaml :::" })).toEqual([]);
  });
});

describe("interpolateMountContent", () => {
  const env = { REDIS_PASSWORD: "s3cret", PORT: "80" };

  it("substitutes known env keys and leaves $uri / ${UNKNOWN} / literal $$ untouched", () => {
    expect(interpolateMountContent("requirepass ${REDIS_PASSWORD}\nport ${PORT}\n", env)).toBe(
      "requirepass s3cret\nport 80\n",
    );
    expect(interpolateMountContent("a $uri b", env)).toBe("a $uri b"); // no braces → untouched
    expect(interpolateMountContent("x ${UNKNOWN} y", env)).toBe("x ${UNKNOWN} y"); // not in env → untouched
    expect(interpolateMountContent("cost $$5", env)).toBe("cost $$5"); // literal $$
  });

  it("does not substitute a partial key match", () => {
    expect(interpolateMountContent("${PASS}", { PASSWORD: "x" })).toBe("${PASS}"); // PASS ≠ PASSWORD
  });
});

describe("lifecycle ops target the right compose file (pasted vs git)", () => {
  const pasted: AppSpec = { ...base };
  const git: AppSpec = { ...base, composeFile: null, composePath: "deploy/stack.yaml", gitUrl: "https://github.com/u/r.git", gitBranch: "main" };

  it("a pasted-compose app uses the stored compose dir", () => {
    expect(buildComposeStopScript(pasted)).toContain(`-f /etc/tugra/compose/abc/docker-compose.yml --env-file "$TUGRA_ENVF" --profile '*' stop`);
    expect(buildLogsScript(pasted)).toContain("-f /etc/tugra/compose/abc/docker-compose.yml --env-file");
    expect(buildComposeDownScript(pasted)).toContain("rm -rf /etc/tugra/compose/abc");
  });

  it("a git-compose app targets the clone path + removes the git working dir on down", () => {
    expect(buildComposeStopScript(git)).toContain(`-f /etc/tugra/compose-git/abc/rendered.yml --env-file "$TUGRA_ENVF" --profile '*' stop`);
    expect(buildComposeStartScript(git)).toContain(`-f /etc/tugra/compose-git/abc/rendered.yml --env-file "$TUGRA_ENVF" --profile '*' start`);
    expect(buildComposeRestartScript(git)).toContain(`-f /etc/tugra/compose-git/abc/rendered.yml --env-file "$TUGRA_ENVF" --profile '*' restart`);
    expect(buildLogsScript(git)).toContain(`-f /etc/tugra/compose-git/abc/rendered.yml --env-file "$TUGRA_ENVF" --profile '*' logs`);
    expect(buildComposeDownScript(git)).toContain(`-f /etc/tugra/compose-git/abc/rendered.yml --env-file "$TUGRA_ENVF" --profile '*' down`);
    expect(buildComposeDownScript(git)).toContain("rm -rf /etc/tugra/compose-git/abc");
    // containers are still listed by project label (no compose file needed), unchanged for both
    expect(buildContainersScript(git)).toContain("label=com.docker.compose.project=tugra_abc");
    // a git stack runs and is managed from the hub-validated render in the agent-owned dir, falling back to the source file
    // only for a stack deployed before that existed
    // ...and ONLY while the stored render still hashes to the marker the last validated deploy wrote; a stack without one
    // (deployed before this existed) is acted on by its Compose labels, never by reading the repository's own file
    const stop = buildComposeStopScript(git);
    expect(stop).toContain("[ -f '/etc/tugra/compose-git/abc/.validated' ] && [ -f '/etc/tugra/compose-git/abc/rendered.yml' ]");
    expect(stop).toContain("docker ps -a --filter 'label=com.docker.compose.project=tugra_abc'");
    expect(stop).not.toContain("src/deploy/stack.yaml");
  });
});

describe("compose-script — per-variable env flags", () => {
  const envOf = (s: string) => {
    const m = s.match(/printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > \/etc\/tugra\/compose\/abc\/\.env/);
    return m ? Buffer.from(m[1], "base64").toString() : null;
  };
  const flagged: AppSpec = {
    ...base,
    env: { PLAIN: "p", PW: "pa$$word${X}", PEM_KEY: "l1\nl2\n" },
    envMeta: { PW: { literal: true }, PEM_KEY: { multiline: true } },
  };

  it("flag-free output is unchanged (empty meta == no meta)", () => {
    const e: AppSpec = { ...base, env: { A: "1" } };
    expect(buildComposeUpScript({ ...e, envMeta: {} })).toBe(buildComposeUpScript(e));
    expect(buildComposeUpScript(e)).not.toContain("TUGRA_ML");
  });

  it("literal and multiline keys are absent from the .env body and travel by prefix on the one compose up", () => {
    const s = buildComposeUpScript(flagged);
    expect(envOf(s)).toBe("PLAIN=p");
    expect(s).toContain("--env-file /etc/tugra/compose/abc/.env");
    const ml = composeEnv('env PEM_KEY="$TUGRA_ML_0" PW="$TUGRA_ML_1" ');
    expect(s).toContain(ml + "docker compose --progress plain");
    const ups = s.match(/docker compose --progress/g) ?? [];
    expect(s.split(ml + "docker compose --progress").length - 1).toBe(ups.length);
    expect(s).not.toContain("pa$$word");
    expect(s).not.toMatch(/export /);
  });

  it("when every variable is literal/multiline the .env is still written (empty) and still passed with --env-file", () => {
    const s = buildComposeUpScript({ ...flagged, env: { PW: "x$y" }, envMeta: { PW: { literal: true } } });
    expect(envOf(s)).toBe("");
    expect(s).toContain("--env-file /etc/tugra/compose/abc/.env");
    expect(s).toContain(composeEnv('env PW="$TUGRA_ML_0" ') + "docker compose");
  });

  it("a reserved name cannot be literal/multiline on compose", () => {
    expect(() => buildComposeUpScript({ ...base, env: { DOCKER_HOST: "x" }, envMeta: { DOCKER_HOST: { literal: true } } })).toThrow(/cannot be a multiline or literal/);
  });

  it("EVERY compose lifecycle script (stop, start, restart, logs, down) and the trailing ps carry the same prefix and decode prelude", () => {
    const prefix = 'env PEM_KEY="$TUGRA_ML_0" PW="$TUGRA_ML_1" ';
    const git: AppSpec = { ...base, composePath: "deploy/stack.yaml", gitUrl: "https://github.com/u/r.git", gitBranch: "main" };
    for (const app of [flagged, { ...flagged, composePath: git.composePath, gitUrl: git.gitUrl, gitBranch: git.gitBranch }]) {
      const scripts: Record<string, string> = {
        stop: buildComposeStopScript(app),
        start: buildComposeStartScript(app),
        restart: buildComposeRestartScript(app),
        logs: buildLogsScript(app, 50),
        down: buildComposeDownScript(app, { volumes: true }),
      };
      for (const [name, script] of Object.entries(scripts)) {
        const composeLines = script.split("\n").filter((l) => l.includes("docker compose")).map((l) => l.replace(/^ {2}/, ""));
        expect(composeLines.length).toBeGreaterThan(0);
        for (const l of composeLines.filter((x) => /docker compose -p/.test(x))) expect(l.startsWith(composeEnv(prefix))).toBe(true);
        expect(script).toContain("TUGRA_ML_0=$(printf %s ");
        expect(script).not.toContain("RAWSECRET");
        expect(`${name}:${script.includes("pa$$word")}`).toBe(`${name}:false`);
      }
    }
    // the up script: up AND ps are prefixed
    const up = buildComposeUpScript(flagged);
    const composeCmds = up.split("\n").filter((l) => /docker compose .* (up|ps)\b/.test(l) && !l.startsWith("echo"));
    expect(composeCmds).toHaveLength(2);
    for (const l of composeCmds) expect(l.startsWith(composeEnv(prefix))).toBe(true);
  });

  it("lifecycle scripts are byte-identical for an app without flags (and for flags that ride no shell)", () => {
    const plain: AppSpec = { ...base, env: { A: "1" } };
    expect(buildComposeStopScript(plain)).toContain(op("stop"));
    expect(buildComposeStopScript({ ...plain, envMeta: {} })).toBe(buildComposeStopScript(plain));
    expect(buildComposeRestartScript({ ...plain, envMeta: { A: { buildTime: true } } })).toBe(buildComposeRestartScript(plain));
    expect(buildLogsScript(plain, 50)).toContain(op("logs --no-color --tail 50 2>&1"));
    expect(buildComposeDownScript(plain)).not.toContain("TUGRA_ML");
    expect(buildComposeUpScript(plain)).toContain("-f /etc/tugra/compose/abc/docker-compose.next.yml --env-file /etc/tugra/compose/abc/.env ps");
    expect(buildComposeUpScript(plain)).not.toContain("TUGRA_ML");
  });

  it("a lifecycle script never throws for an env that cannot be planned (stop / down must not depend on it)", () => {
    const broken: AppSpec = { ...base, env: { DOCKER_HOST: "x" }, envMeta: { DOCKER_HOST: { literal: true } } };
    expect(buildComposeStopScript(broken)).toContain(op("stop"));
    expect(buildComposeDownScript(broken)).toContain("down");
  });

  it("the .env is ALWAYS rewritten (never removed, never left to Compose to discover) and never carries COMPOSE_* / DOCKER_* keys", () => {
    const allShell = buildComposeUpScript({ ...flagged, env: { PW: "x$y" }, envMeta: { PW: { literal: true } } });
    expect(allShell).not.toContain("rm -f");
    expect(allShell.indexOf("base64 -d > /etc/tugra/compose/abc/.env")).toBeLessThan(allShell.indexOf("docker compose --progress"));
    expect(envOf(buildComposeUpScript({ ...base, env: {} }))).toBe("");
    expect(envOf(buildComposeUpScript({ ...base, env: { A: "1", COMPOSE_ENV_FILES: "/etc/shadow", DOCKER_HOST: "tcp://x", docker_config: "/x", COMPOSE_PROJECT_NAME: "x", MY_COMPOSE_X: "ok" } }))).toBe("A=1\nMY_COMPOSE_X=ok");
  });

  it("config mounts still interpolate ${KEY} from the FULL env", () => {
    const s = buildComposeUpScript({ ...flagged, configMounts: [{ containerPath: "/c", content: "pw=${PW}", mode: "0444" } as never] });
    expect(s).toContain(Buffer.from("pw=pa$$word${X}").toString("base64"));
  });
});

describe("composeTugraLabels (D5)", () => {
  const app: AppSpec = {
    ...base,
    composeWebService: "web",
    domain: "a.example.com",
    containerPort: 8080,
    basicAuthUsers: [{ user: "u", hash: "$2b$x$y" }],
    serviceDomains: [{ service: "api", hostname: "y.example.com", port: 82 }],
    configMounts: [{ serviceName: "api", target: "/c.conf", content: "hi" }],
  };

  it("groups traefik routing and config-mount fingerprints per service", () => {
    const m = composeTugraLabels(app, { dollarEscape: true });
    expect([...m.keys()]).toEqual(["web", "api"]);
    expect(m.get("web")!.every((l) => l.purpose === "traefik_routing" || l.purpose === "proxy_network_pin")).toBe(true);
    expect(m.get("web")!.some((l) => l.key === "traefik.enable" && l.value === "true")).toBe(true);
    const api = m.get("api")!;
    expect(api.filter((l) => l.purpose === "config_mount_fp").map((l) => l.key)).toEqual(["tugra.config-mount.0"]);
    expect(api.some((l) => l.purpose === "traefik_routing")).toBe(true);
  });

  it("pins Traefik to tugra-proxy once on every routed service (web + per-service-domain), never on an unrouted one", () => {
    const m = composeTugraLabels(app, { dollarEscape: true });
    for (const svc of ["web", "api"]) {
      expect(m.get(svc)!.filter((l) => l.line === "traefik.docker.network=tugra-proxy")).toHaveLength(1);
      expect(m.get(svc)!.find((l) => l.key === "traefik.docker.network")!.purpose).toBe("proxy_network_pin");
    }
    // a service that is both the web service and a per-service-domain target is still pinned once
    const both = composeTugraLabels({ ...app, serviceDomains: [{ service: "web", hostname: "z.example.com", port: 81 }] }, { dollarEscape: true });
    expect(both.get("web")!.filter((l) => l.key === "traefik.docker.network")).toHaveLength(1);
    // a mount-only service (no routing) gets no pin
    const mountOnly = composeTugraLabels({ ...app, configMounts: [{ serviceName: "worker", target: "/c", content: "x" }] }, { dollarEscape: true });
    expect(mountOnly.get("worker")!.some((l) => l.key === "traefik.docker.network")).toBe(false);
    const yaml = parseYaml(composeOverride(app)) as { services: Record<string, { labels: string[] }> };
    expect(yaml.services.web.labels).toContain("traefik.docker.network=tugra-proxy");
    expect(yaml.services.api.labels).toContain("traefik.docker.network=tugra-proxy");
  });

  it("renders the override from exactly these lines (escaped), one labels block per service", () => {
    const yaml = composeOverride(app);
    const parsed = parseYaml(yaml) as { services: Record<string, { labels: string[] }> };
    for (const [svc, entries] of composeTugraLabels(app, { dollarEscape: true })) {
      expect(parsed.services[svc].labels).toEqual(entries.map((e) => e.line));
    }
  });

  it("dollarEscape:false returns the un-doubled basic-auth hash, true doubles it", () => {
    const find = (m: ReturnType<typeof composeTugraLabels>) => m.get("web")!.find((l) => l.key.endsWith("basicauth.users"))!.value;
    expect(find(composeTugraLabels(app, { dollarEscape: true }))).toBe("u:$$2b$$x$$y");
    expect(find(composeTugraLabels(app, { dollarEscape: false }))).toBe("u:$2b$x$y");
  });

  it("is empty without a domain, mounts, or rows", () => {
    expect(composeTugraLabels(base, { dollarEscape: false }).size).toBe(0);
  });
});


describe("compose shared networks (hub-owned extra attachments)", () => {
  const base = { id: "app1", name: "svc", allowPrivilegedDockerOptions: true, composeFile: "services:\n  meilisearch:\n    image: a:1\n    restart: unless-stopped\n  web:\n    image: b:1\n    restart: unless-stopped\n", env: {} } as unknown as Parameters<typeof composeOverride>[0];
  const nets = [{ network: "svc-search", service: "meilisearch", aliases: ["meilisearch", "search"] }];

  it("without rows the override and the up script are exactly as before", () => {
    expect(composeOverride({ ...base })).toBe("services:\n");
    const up = buildComposeUpScript({ ...base });
    expect(up).not.toContain("docker network create");
    expect(up).not.toContain("docker-compose.tugra.yml");
  });

  it("attaches the service to the network under its aliases, keeps default, declares it external", () => {
    const yaml = composeOverride({ ...base, composeNetworks: nets });
    const doc = parseYaml(yaml) as { services: Record<string, { networks: Record<string, unknown> }>; networks: Record<string, unknown> };
    expect(doc.services.meilisearch.networks).toEqual({ default: {}, "svc-search": { aliases: ["meilisearch", "search"] } });
    expect(doc.networks).toEqual({ "svc-search": { external: true } });
  });

  it("without aliases the list form is kept; a routed service joins the proxy too", () => {
    const yaml = composeOverride({ ...base, composeNetworks: [{ network: "svc-search", service: "meilisearch", aliases: [] }], serviceDomains: [{ service: "meilisearch", hostname: "s.example.test", port: 7700 }] });
    const doc = parseYaml(yaml) as { services: Record<string, { networks: unknown }>; networks: Record<string, unknown> };
    expect(doc.services.meilisearch.networks).toEqual(["default", "tugra-proxy", "svc-search"]);
    expect(Object.keys(doc.networks).sort()).toEqual(["svc-search", "tugra-proxy"]);
  });

  it("an adopted (Coolify-made) network is checked again right before `up`", () => {
    const members = { apps: [], composeApps: ["cmx5w3hso2x7jry01y1lfucs8"], dbs: [] };
    const adopted = { record: "takeover tk1 item service:x:t4kkwgcwwc840g0ocskgo00c" };
    const up = buildComposeUpScript({ ...base, composeNetworks: nets.map((n) => ({ ...n, grant: { id: "g1", legacy: true, members, adopted } })) });
    const fn = adoptedCheckName("svc-search");
    expect(up).toContain(`${fn}() {`);
    const upAt = up.indexOf("up -d");
    expect(up.lastIndexOf(`${fn} ||`, upAt)).toBeGreaterThan(up.indexOf(`${fn}() {`));
  });
  it("the up script creates the labelled network before up, writes the override and uses it", () => {
    const up = buildComposeUpScript({ ...base, composeNetworks: nets.map((n) => ({ ...n, grant: { id: "g1", legacy: false } })) });
    expect(up).toContain("docker network create --label tugra.managed=true --label tugra.net.grant=g1 'svc-search'");
    // no grant: the deploy stops instead of attaching by name
    expect(buildComposeUpScript({ ...base, composeNetworks: nets })).toContain("has no network grant for this project, so it was not attached");
    expect(up.indexOf("docker network create")).toBeLessThan(up.indexOf("docker compose"));
    expect(up).toContain("docker-compose.tugra.yml");
    expect(up).toMatch(/-f \/etc\/tugra\/compose\/app1\/docker-compose\.tugra\.yml /);
  });
});

describe("compose deploy: volumes a converted stack keeps", () => {
  const withNamed = { ...base, composeFile: "services:\n  web:\n    image: nginx\n    restart: unless-stopped\n    volumes:\n      - data:/data\nvolumes:\n  data:\n    name: shop_data\n" };

  it("deploys a file that names a volume the app keeps, and refuses the same file for an app that keeps nothing", () => {
    expect(buildComposeUpScript({ ...withNamed, composeKeptVolumes: ["shop_data"] })).toContain("docker compose");
    expect(() => buildComposeUpScript(withNamed)).toThrow(/explicit name/);
  });
});
