import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAdoptConfigScript, convertedCompose, planAdoptConversion } from "./compose-adopt-convert";
import { RenderedComposeReader } from "./compose-render";
import type { ComposeAdopt } from "./compose-adopt";

/** What `docker compose config --no-interpolate` (v2.40) printed for a small project: an env_file, a literal value, ${VAR}s, a named volume, one
 *  with its own name, a bind mount and a network. Paths rewritten to /srv/myproj. */
const RESOLVED = [
  "name: myproj",
  "networks:",
  "  back:",
  "    name: myproj_back",
  "  default:",
  "    name: myproj_default",
  "services:",
  "  db:",
  "    image: postgres:16",
  "    networks:",
  "      default: null",
  "    volumes:",
  "      - source: pg",
  "        target: /var/lib/postgresql/data",
  "        type: volume",
  "        volume: {}",
  "  web:",
  "    env_file:",
  "      - path: /srv/myproj/web.env",
  "        required: true",
  "    environment:",
  "      LITERAL: plain-literal-value",
  "      PASS: ${DB_PASSWORD}",
  "    image: nginx:${TAG}",
  "    networks:",
  "      back: null",
  "    volumes:",
  "      - source: data",
  "        target: /data",
  "        type: volume",
  "        volume: {}",
  "      - bind:",
  "          create_host_path: true",
  "        read_only: true",
  "        source: /srv/myproj/html",
  "        target: /usr/share/nginx/html",
  "        type: bind",
  "volumes:",
  "  data:",
  "    name: myproj_data",
  "  pg:",
  "    name: custom-pg",
  "",
].join("\n");

const adopt: Pick<ComposeAdopt, "project" | "workingDir" | "files"> = {
  project: "myproj",
  workingDir: "/srv/myproj",
  files: [{ path: "/srv/myproj/docker-compose.yml", sha256: "a".repeat(64), bytes: 10 }],
};

describe("converting an adopted compose project: what its files resolve to", () => {
  const plan = planAdoptConversion(RESOLVED, "myproj");

  it("names the very same volumes and networks the project runs with (its own names where the file gives them)", () => {
    expect(plan.services).toEqual(["db", "web"]);
    expect(plan.volumes).toEqual([
      { key: "data", name: "myproj_data", external: false },
      { key: "pg", name: "custom-pg", external: false },
    ]);
    expect(plan.networks).toEqual([
      { key: "back", name: "myproj_back", external: false },
      { key: "default", name: "myproj_default", external: false },
    ]);
  });

  it("lists bind mounts, the variables the files refer to and the env files to carry; nothing blocks", () => {
    expect(plan.binds).toEqual([{ service: "web", source: "/srv/myproj/html", target: "/usr/share/nginx/html" }]);
    expect(plan.variables).toEqual(["DB_PASSWORD", "TAG"]);
    expect(plan.envFiles).toEqual([{ service: "web", path: "/srv/myproj/web.env" }]);
    expect(plan.blockers).toEqual([]);
  });

  it("the file it would store keeps every volume by its real name (recorded as kept), drops derived network names and the env file", () => {
    const { file, keptVolumes } = convertedCompose(RESOLVED, "myproj");
    expect(keptVolumes).toEqual(["custom-pg", "myproj_data"]);
    expect(file).toContain("name: myproj_data");
    expect(file).toContain("name: custom-pg");
    expect(file).not.toContain("myproj_back");
    expect(file).not.toContain("myproj_default");
    expect(file).not.toMatch(/^name:/m);
    expect(file).not.toContain("env_file"); // carried into the app's environment
    // the kept names pass the policy; what is left is the host bind outside the app's folder
    expect(plan.policy.map((p) => p.rule)).toEqual(["host-bind"]);
  });

  it("an env file outside the project's directories blocks the conversion (the read cannot reach it)", () => {
    const y = "services:\n  web:\n    image: x\n    env_file:\n      - path: /etc/secrets/web.env\n      - path: /srv/myproj/ok.env\n";
    expect(planAdoptConversion(y, "myproj", adopt).blockers).toEqual([{ code: "env_file_outside", service: "web" }]);
  });

  it("judges an app's own traefik labels as the deploy will: refused without the owner's grant, accepted with it", () => {
    const y = "services:\n  web:\n    image: nginx\n    labels:\n      traefik.http.routers.x.rule: Host(`a.example.com`)\n";
    const rules = (allowProxyLabels?: boolean) => planAdoptConversion(y, "myproj", undefined, { allowProxyLabels }).policy.map((v) => v.message).join("\n");
    expect(rules()).toMatch(/traefik\./);
    expect(rules(true)).not.toMatch(/traefik\./);
  });

  it("never reads a piece of a literal value as a variable ($$ is a literal dollar)", () => {
    const p = planAdoptConversion("services:\n  app:\n    image: x\n    environment:\n      PASS: pa$$w0rd123\n      URL: http://$${HOST}:1\n      REAL: ${NAME}\n", "x");
    expect(p.variables).toEqual(["NAME"]);
  });

  it("a service built from a directory on the host blocks the conversion; an external volume keeps its own name", () => {
    const p = planAdoptConversion("services:\n  app:\n    build:\n      context: /srv/x\n    volumes:\n      - {type: volume, source: shared, target: /s}\nvolumes:\n  shared:\n    external: true\n", "x");
    expect(p.blockers).toEqual([{ code: "build_context", service: "app" }]);
    expect(p.volumes).toEqual([{ key: "shared", name: "shared", external: true }]);
    expect(planAdoptConversion("services: {}\n", "x").blockers).toEqual([{ code: "no_services" }]);
  });
});

describe("converting an adopted compose project: the read on the host", () => {
  const script = buildAdoptConfigScript(adopt);

  it("runs sealed: the agent's own image, no network, no docker socket, the project read-only, values never interpolated", () => {
    expect(script).toContain('IMG="$TUGRA_AGENT_IMAGE"');
    expect(script).toContain("--network none");
    expect(script).not.toContain("docker.sock");
    expect(script).toContain("-v '/srv/myproj:/srv/myproj:ro'");
    expect(script).toContain("--cap-drop ALL --cap-add DAC_READ_SEARCH");
    expect(script).toContain("config --no-interpolate");
    expect(script).toContain("-p 'myproj' -f '/srv/myproj/docker-compose.yml'");
  });

  const run = (answer: string, exit = 0): { out: string; code: number } => {
    const dir = mkdtempSync(join(tmpdir(), "adopt-cfg-"));
    writeFileSync(join(dir, "answer"), answer);
    // a docker that answers the helper run with the resolved file (or a compose error)
    writeFileSync(join(dir, "docker"), `#!/bin/sh\ncat "${dir}/answer"\n[ ${exit} -eq 0 ] || echo "boom: bad file" >&2\nexit ${exit}\n`);
    chmodSync(join(dir, "docker"), 0o755);
    try {
      return { out: execFileSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin:/usr/sbin:/sbin`, TUGRA_AGENT_IMAGE: "tugra/agent:test" }, encoding: "utf8" }), code: 0 };
    } catch (e) {
      return { out: String((e as { stdout?: string }).stdout ?? ""), code: (e as { status?: number }).status ?? 1 };
    }
  };

  it("hands the resolved file to the hub whole (its size and digest checked)", () => {
    const { out, code } = run(RESOLVED);
    expect(code).toBe(0);
    const read = new RenderedComposeReader().read(out);
    expect(read.problem).toBeUndefined();
    expect(planAdoptConversion((read as { compose: string }).compose, "myproj").volumes).toHaveLength(2);
  });

  it("a file compose cannot read ends with the error marker, and no payload", () => {
    const { out, code } = run("", 1);
    expect(code).toBe(1);
    expect(out).toContain("TUGRA_PREVIEW_ERR_B64=");
    expect(out).not.toContain("TUGRA_COMPOSE_RENDERED_B64=");
  });

  it("refuses to run without the agent's own image", () => {
    expect(() => execFileSync("bash", ["-c", script], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", stdio: "pipe" })).toThrow();
  });
});
