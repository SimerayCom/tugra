import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildComposeGitRenderScript, parseRenderedCompose } from "./compose-git";
import { buildComposePreviewScript, classifyPreviewError, parsePreviewError } from "./compose-preview";
import { renderGuardSteps } from "./compose-render-guard";
import type { AppSpec } from "./deploy-script";

// REAL bash, a fake `git` (a clone copies a fixture checkout) and a fake `docker` (records how it was called and what
// environment it saw). The point: the compose files are scanned BEFORE `docker compose config` ever runs.

const app: AppSpec = { id: "abc", source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null };
const RENDERED = "name: tugra_abc\nservices:\n  web:\n    image: nginx\n";

let tmp: string;
let bin: string;
let fixture: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-guard-"));
  bin = join(tmp, "bin");
  fixture = join(tmp, "fixture");
  mkdirSync(bin);
  mkdirSync(fixture);
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // clone: the last argument is the destination; copy the fixture into it (symlinks stay symlinks)
  sh("git", `if [ "$1" = clone ]; then dest="\${@: -1}"; cp -R -P "${fixture}/." "$dest"; exit 0; fi\necho deadbeefdeadbeefdeadbeefdeadbeefdeadbeef`);
  sh("sha256sum", `exec shasum -a 256 "$@"`);
  sh(
    "docker",
    [
      `echo "$@" >> "${tmp}/docker.calls"`,
      `if [ "$1 $2 $3" = "compose config --help" ]; then echo "      --no-interpolate"; exit 0; fi`,
      `pwd > "${tmp}/docker.cwd"`,
      `env > "${tmp}/docker.env"`,
      `printf '%b' ${JSON.stringify(RENDERED)}`,
    ].join("\n"),
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, content: string) => {
  const p = join(fixture, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const dockerCalls = (): string => (existsSync(join(tmp, "docker.calls")) ? readFileSync(join(tmp, "docker.calls"), "utf8") : "");
const ranCompose = (): boolean => /compose .*config/.test(dockerCalls().replace(/compose config --help/g, ""));

function run(script: string, env: Record<string, string> = {}) {
  const s = script.replaceAll("/etc/tugra", join(tmp, "etc-tugra"));
  return spawnSync("/bin/bash", ["-c", s], { env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: tmp, TUGRA_AGENT_IMAGE: "agent:test", ...env }, encoding: "utf8" });
}
const render = (a: AppSpec = app, env: Record<string, string> = {}) => run(buildComposeGitRenderScript(a), env);
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

const GOOD = "services:\n  web:\n    image: nginx\n";

describe("git compose render: a normal repo still renders", () => {
  it("renders, from the checkout, with an explicit project directory and a scrubbed environment", () => {
    write("docker-compose.yml", `services:\n  web:\n    image: nginx\n    env_file:\n      - .env\n      - path: ./conf/app.env\n        required: false\n    labels:\n      # include: this is a comment, not a key\n      a: b\n`);
    write(".env", "A=1\n");
    write("conf/app.env", "B=2\n");
    const r = render(app, { TUGRA_AGENT_SECRET: "agent-token-123", TUGRA_TOKEN: "enroll-456" });
    expect(r.status).toBe(0);
    expect(parseRenderedCompose(r.stdout)?.compose).toBe(RENDERED.trimEnd()); // `$(...)` strips the trailing newline, as in production
    const clone = join(tmp, "etc-tugra/compose-git/abc/src");
    const calls = dockerCalls();
    // the render is a throwaway container: no network, no socket, read-only root, no capabilities, and ONLY the checkout and
    // the hub's dotenv mounted (read-only)
    const run = calls.split("\n").find((l) => l.startsWith("run ") && / compose /.test(l))!;
    expect(run).toBeDefined();
    for (const flag of ["--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--pull never"]) expect(run).toContain(flag);
    expect(run).not.toContain("docker.sock");
    const mounts = [...run.matchAll(/ -v (\S+)/g)].map((m) => m[1]);
    expect(mounts).toEqual([`${clone}:${clone}:ro`, `${join(tmp, "etc-tugra/compose-git/abc/.env")}:${join(tmp, "etc-tugra/compose-git/abc/.env")}:ro`]);
    expect(run).toContain(`--project-directory ${clone}`);
    expect(run).toContain(`-f ${clone}/docker-compose.yml`);
    expect(run).toContain("--env-file " + join(tmp, "etc-tugra/compose-git/abc/.env"));
    // the agent's own environment never reaches compose: no interpolation of host secrets
    const seen = readFileSync(join(tmp, "docker.env"), "utf8");
    expect(seen).not.toContain("agent-token-123");
    expect(seen).not.toContain("enroll-456");
    expect(seen).toContain("PATH=");
  });

  it("accepts a nested compose path, a relative extends file and relative env_file forms (string, flow list, map)", () => {
    write("deploy/stack.yaml", `services:\n  web:\n    extends:\n      file: ./base.yml\n      service: base\n    env_file: ./web.env\n  db:\n    image: pg\n    env_file: [db.env, "./db2.env"]\n`);
    write("deploy/base.yml", `services:\n  base:\n    image: x\n    env_file:\n      - base.env\n`);
    const r = render({ ...app, composePath: "deploy/stack.yaml" });
    expect(r.status).toBe(0);
    expect(out(r)).not.toContain("TUGRA_GUARD");
    expect(dockerCalls()).toContain("--project-directory " + join(tmp, "etc-tugra/compose-git/abc/src/deploy"));
  });
});

describe("git compose render: refused BEFORE docker compose config reads anything", () => {
  const refused = (compose: string, why: RegExp, extra: Record<string, string> = {}) => {
    write("docker-compose.yml", compose);
    for (const [k, v] of Object.entries(extra)) write(k, v);
    const r = render();
    expect(r.status).not.toBe(0);
    expect(out(r)).toMatch(why);
    expect(out(r)).not.toContain("TUGRA_COMPOSE_RENDERED_B64");
    expect(ranCompose()).toBe(false); // docker compose config was never run
  };

  it("a top-level include (block, flow, quoted, in an anchor)", () => {
    refused(`include:\n  - /root/.docker/config.json\nservices:\n  web:\n    image: x\n`, /TUGRA_GUARD: a top-level include/);
    refused(`include:\n  - path: ./a.yml\nservices: {}\n`, /top-level include/);
    refused(`{"include": ["/etc/x.yml"], "services": {}}\n`, /top-level include/);
    refused(`'include': [/etc/x.yml]\nservices: {}\n`, /top-level include/);
    refused(`x-i: &i\n  include: [/etc/x.yml]\n<<: *i\nservices: {}\n`, /top-level include/);
  });

  it("an absolute env_file in every spelling", () => {
    const bad = [
      `    env_file: /etc/tugra/.env`,
      `    env_file: "/etc/tugra/.env"`,
      `    env_file:\n      - /etc/tugra/.env`,
      `    env_file:\n    - ./ok.env\n    - /etc/tugra/.env`,
      `    env_file:\n      - path: /etc/tugra/.env\n        required: false`,
      `    env_file: [./ok.env, /etc/tugra/.env]`,
      `    env_file: ~/secrets.env`,
      `    env_file: \${HOME}/.env`,
      `    label_file: /etc/passwd`,
    ];
    for (const b of bad) refused(`services:\n  web:\n    image: x\n${b}\n`, /TUGRA_GUARD: (an absolute path|a path uses variable)/, { "ok.env": "A=1\n" });
    refused(`services: {web: {image: x, env_file: /etc/shadow}}\n`, /TUGRA_GUARD: an absolute path/);
  });

  it("a ../ traversal, even one that would still land inside the checkout", () => {
    refused(`services:\n  web:\n    image: x\n    env_file: ../../.env\n`, /TUGRA_GUARD: a path with \.\./);
    refused(`services:\n  web:\n    image: x\n    env_file:\n      - ./a/../b.env\n`, /a path with \.\./);
    refused(`services:\n  web:\n    image: x\n    extends:\n      file: ../other.yml\n      service: s\n`, /a path with \.\./);
  });

  it("an env_file or a compose file reached through a symlink out of the checkout", () => {
    write("docker-compose.yml", `services:\n  web:\n    image: x\n    env_file: ./link/passwd\n`);
    symlinkSync("/etc", join(fixture, "link"));
    const r = render();
    expect(r.status).not.toBe(0);
    expect(out(r)).toMatch(/symlink points outside the clone/);
    expect(ranCompose()).toBe(false);
  });

  it("an absolute path or include inside an extends file the compose reaches", () => {
    refused(`services:\n  web:\n    extends:\n      file: ./base.yml\n      service: base\n`, /absolute path/, {
      "base.yml": `services:\n  base:\n    image: x\n    env_file: /etc/tugra/.env\n`,
    });
    refused(`services:\n  web:\n    extends:\n      file: ./base.yml\n      service: base\n`, /top-level include/, {
      "base.yml": `include:\n  - /root/.docker/config.json\nservices:\n  base:\n    image: x\n`,
    });
    refused(`services:\n  web:\n    extends:\n      file: ./a.yml\n      service: a\n`, /absolute path/, {
      "a.yml": `services:\n  a:\n    extends:\n      file: b.yml\n      service: b\n`,
      "b.yml": `services:\n  b:\n    image: x\n    env_file: /etc/shadow\n`,
    });
  });

  it("YAML spellings a textual scan cannot follow (escaped key, alias key, complex key, tag)", () => {
    refused(`services:\n  web:\n    image: x\n    "env\\x5ffile": /etc/shadow\n`, /cannot verify/);
    refused(`x-k: &k env_file\nservices:\n  web:\n    image: x\n    *k : /etc/shadow\n`, /cannot verify/);
    refused(`services:\n  web:\n    image: x\n    ? env_file\n    : /etc/shadow\n`, /cannot verify/);
    refused(`services:\n  web:\n    image: x\n    env_file: !!str /etc/shadow\n`, /cannot verify/);
  });

  it("an alias used as the path value", () => {
    refused(`x-p: &p ./a.env\nservices:\n  web:\n    image: x\n    env_file: *p\n`, /YAML alias/);
  });
});

describe("render guard on its own (no symlink pre-guard): the realpath prefix check", () => {
  const guard = (rel: string) => {
    const [fn, call] = renderGuardSteps('"$1"', '"$2"');
    expect(call).toContain("tugra_render_guard");
    return spawnSync("/bin/bash", ["-c", `${fn}\ntugra_render_guard "$1" "$2"`, "bash", fixture, join(fixture, rel)], { encoding: "utf8" });
  };

  it("passes a plain file", () => {
    write("c.yml", GOOD);
    expect(guard("c.yml").status).toBe(0);
  });

  it("refuses an env_file whose relative path is a symlink to the outside", () => {
    write("c.yml", `services:\n  web:\n    image: x\n    env_file: ./leak.env\n`);
    symlinkSync("/etc/hosts", join(fixture, "leak.env"));
    const r = guard("c.yml");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/TUGRA_GUARD: a path resolves outside the repository/);
  });

  it("refuses a compose file that is itself a symlink out of the checkout", () => {
    symlinkSync("/etc/hosts", join(fixture, "evil.yml"));
    const r = guard("evil.yml");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/resolves outside the repository/);
  });

  it("refuses an extends file that is a symlink out of the checkout", () => {
    write("c.yml", `services:\n  web:\n    extends:\n      file: ./x.yml\n      service: s\n`);
    symlinkSync("/etc/hosts", join(fixture, "x.yml"));
    expect(guard("c.yml").status).toBe(1);
  });

  it("does not run any command embedded in a path token", () => {
    write("c.yml", `services:\n  web:\n    image: x\n    env_file: "$(touch ${tmp}/pwned)"\n`);
    expect(guard("c.yml").status).toBe(1);
    expect(existsSync(join(tmp, "pwned"))).toBe(false);
  });
});

describe("compose preview: same pre-check, reason surfaced through the error marker", () => {
  it("a git preview of a repo with include / an absolute env_file is refused before config runs", () => {
    for (const compose of [`include:\n  - /root/.docker/config.json\nservices: {}\n`, `services:\n  web:\n    image: x\n    env_file: /etc/tugra/.env\n`]) {
      write("docker-compose.yml", compose);
      const r = run(buildComposePreviewScript(app));
      expect(r.status).toBe(1);
      expect(dockerCalls().replace(/compose config --help/g, "")).not.toMatch(/compose.*config/);
      const why = parsePreviewError(r.stdout + r.stderr);
      expect(why).toMatch(/TUGRA_GUARD:/);
      expect(classifyPreviewError(why!)).toMatch(/^the compose was refused before rendering: /);
      rmSync(dockerCalls() ? join(tmp, "docker.calls") : join(tmp, "none"), { force: true });
    }
  });

  it("a git preview of a normal repo still renders; a stored (pasted) preview too", () => {
    write("docker-compose.yml", GOOD);
    const r = run(buildComposePreviewScript(app));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("TUGRA_COMPOSE_RENDERED_B64=");
    const pasted = run(buildComposePreviewScript({ ...app, composePath: null, gitUrl: null, composeFile: GOOD }));
    expect(pasted.status).toBe(0);
    const bad = run(buildComposePreviewScript({ ...app, composePath: null, gitUrl: null, composeFile: `include:\n  - /etc/x.yml\nservices: {}\n` }));
    expect(bad.status).toBe(1);
  });
});
