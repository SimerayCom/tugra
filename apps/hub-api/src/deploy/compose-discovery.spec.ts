import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildComposeGitRenderScript, buildComposeGitUpScript, parseRenderedCompose } from "./compose-git";
import { buildComposePreviewScript, classifyPreviewError, parsePreviewError } from "./compose-preview";
import type { AppSpec } from "./deploy-script";

// REAL sh / bash, a REAL git repository as the remote (a clone goes through the real git) and a fake `docker` that records which
// file it was asked for and "renders" that file's content.

const app: AppSpec = { id: "abc", source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null };
const NAMES = ["docker-compose.yml", "compose.yaml", "compose.yml", "docker-compose.yaml"];
const realGit = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

let tmp: string;
let bin: string;
let repo: string;

// the fake programs are written once (macOS checks every new executable on its first run); each test gets its own repository
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "tugra-discovery-bin-"));
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // the script's https remote is the temp repository; everything else is the real git
  sh("git", `args=()\nfor a in "$@"; do if [ "$a" = "${app.gitUrl}" ]; then args+=("file://$FIXTURE_REPO"); else args+=("$a"); fi; done\nexec ${realGit} "\${args[@]}"`);
  sh("sha256sum", `exec shasum -a 256 "$@"`);
  sh(
    "docker",
    [
      `if [ "$1 $2 $3" = "compose config --help" ]; then echo "      --no-interpolate"; exit 0; fi`,
      `echo "$@" >> "$(dirname "$0")/docker.calls"`,
      `f=; prev=; for a in "$@"; do [ "$prev" = -f ] && [ -z "$f" ] && f=$a; prev=$a; done`,
      `case "$*" in *" config"*) cat "$f" ;; esac`,
    ].join("\n"),
  );
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-discovery-"));
  rmSync(join(bin, "docker.calls"), { force: true });
  repo = join(tmp, "repo");
  mkdirSync(repo);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const yaml = (name: string) => `services:\n  web:\n    image: from-${name.replaceAll("/", "-")}\n`;
function commit(files: string[], links: Record<string, string> = {}): void {
  for (const f of files) {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    writeFileSync(join(repo, f), yaml(f));
  }
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(repo, name));
  writeFileSync(join(repo, "README"), "x\n");
  const git = (...a: string[]) => {
    const r = spawnSync(realGit, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "x");
}
function run(script: string, shell = "/bin/sh") {
  const s = script.replaceAll("/etc/tugra", join(tmp, "etc-tugra"));
  const r = spawnSync(shell, ["-c", s], { env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: bin, FIXTURE_REPO: repo, TUGRA_AGENT_IMAGE: "agent:test" }, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
}
const calls = () => (existsSync(join(bin, "docker.calls")) ? readFileSync(join(bin, "docker.calls"), "utf8") : "");
const rendered = (stdout: string) => parseRenderedCompose(stdout)?.compose;
const marker = (stdout: string) => /^TUGRA_COMPOSE_FILE=(.*)$/m.exec(stdout)?.[1];

describe.each(["/bin/sh", "/bin/bash"])("automatic compose file, render script under %s", (shell) => {
  it.each(NAMES)("deploys a repository that only has %s", (name) => {
    commit([name]);
    const r = run(buildComposeGitRenderScript(app), shell);
    expect(r.status).toBe(0);
    expect(rendered(r.stdout)).toBe(yaml(name).trimEnd());
    expect(marker(r.stdout)).toBe(name);
  });

  it("takes docker-compose.yml over every other name, and says what else is there", () => {
    commit(NAMES);
    const r = run(buildComposeGitRenderScript(app), shell);
    expect(rendered(r.stdout)).toBe(yaml("docker-compose.yml").trimEnd());
    expect(marker(r.stdout)).toBe(NAMES.join(","));
  });

  it("follows Docker's order among the other names, ignoring override files", () => {
    commit(["docker-compose.yaml", "compose.yml", "compose.yaml", "compose.override.yaml"]);
    const r = run(buildComposeGitRenderScript(app), shell);
    expect(rendered(r.stdout)).toBe(yaml("compose.yaml").trimEnd());
    expect(marker(r.stdout)).toBe("compose.yaml,compose.yml,docker-compose.yaml");
    expect(calls()).not.toContain("override");
  });

  it("fails naming the directory and every name tried when there is none", () => {
    commit(["deploy/compose.yaml", "compose.override.yaml"]);
    const r = run(buildComposeGitRenderScript(app), shell);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("TUGRA: no compose file found in the repository root (tried docker-compose.yml, compose.yaml, compose.yml, docker-compose.yaml)");
    expect(calls()).toBe("");
  });
});

describe("automatic compose file: what stays exact and what stays guarded", () => {
  it("a path the user set is used as given and still fails when it is missing", () => {
    commit(["compose.yaml"]);
    for (const composePath of ["./docker-compose.yml", "stack.yml", "deploy/docker-compose.yml"]) {
      const r = run(buildComposeGitRenderScript({ ...app, composePath }));
      expect(r.status).not.toBe(0);
      expect(rendered(r.stdout)).toBeUndefined();
      expect(r.stdout).not.toContain("TUGRA_COMPOSE_FILE=");
      expect(calls()).not.toContain("compose.yaml");
    }
  });

  it("a base directory does not move the search: a compose app's path is relative to the repository root", () => {
    commit(["compose.yaml", "sub/docker-compose.yml"]);
    const r = run(buildComposeGitRenderScript({ ...app, baseDirectory: "sub" }));
    expect(rendered(r.stdout)).toBe(yaml("compose.yaml").trimEnd());
  });

  it("refuses a found file that is a symlink out of the checkout", () => {
    commit([], { "compose.yaml": "/etc/hosts" });
    const r = run(buildComposeGitRenderScript(app));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("symlink points outside the clone");
    expect(calls()).toBe("");
  });

  it("runs the pre-render scan on the found file, not on the default name", () => {
    mkdirSync(join(repo, "x"));
    writeFileSync(join(repo, "compose.yaml"), "include:\n  - /root/.docker/config.json\n");
    commit([]);
    const r = run(buildComposeGitRenderScript(app));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("TUGRA_GUARD: a top-level include is not allowed");
    expect(calls()).toBe("");
  });

  it("the up script deploys the file the render found, even if a preferred name has appeared since", () => {
    commit(["compose.yaml"]);
    const content = yaml("compose.yaml").trimEnd();
    const sha = createHash("sha256").update(content, "utf8").digest("hex");
    writeFileSync(join(repo, "docker-compose.yml"), yaml("docker-compose.yml"));
    commit([]);
    const script = buildComposeGitUpScript(app, sha, false, null, content, { file: "compose.yaml", others: [] });
    expect(script).not.toContain("TUGRA_CF");
    const r = run(script);
    expect(r.status).toBe(0);
    expect(r.out).toContain("TUGRA: compose file compose.yaml (found automatically)");
    expect(calls()).toContain("/src/compose.yaml --env-file");
    expect(calls()).not.toContain("/src/docker-compose.yml");
  });

  it("the up script of a found docker-compose.yml differs from an explicit one only by the log line", () => {
    const sha = "a".repeat(64);
    const found = buildComposeGitUpScript(app, sha, false, null, null, { file: "docker-compose.yml", others: ["compose.yaml"] });
    const plain = buildComposeGitUpScript(app, sha);
    expect(found.split("\n").filter((l) => !l.startsWith("echo 'TUGRA: compose file")).join("\n")).toBe(plain);
    expect(found).toContain("not used: compose.yaml");
  });

  it("the preview renders the found file", () => {
    commit(["compose.yml"]);
    const r = run(buildComposePreviewScript(app));
    expect(r.status).toBe(0);
    expect(rendered(r.stdout)).toBe(yaml("compose.yml").trimEnd());
    expect(marker(r.stdout)).toBe("compose.yml");
  });

  it("the preview says which names it tried when there is none", () => {
    commit([]);
    const r = run(buildComposePreviewScript(app));
    expect(r.status).not.toBe(0);
    expect(classifyPreviewError(parsePreviewError(r.stdout)!)).toContain("tried docker-compose.yml, compose.yaml, compose.yml, docker-compose.yaml");
  });
});
