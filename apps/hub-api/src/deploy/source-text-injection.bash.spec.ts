/**
 * What an owner (or an import from another panel, which does not pass the request schemas) wrote as the build directory, the branch or the
 * compose path is text to the deploy script: it runs as root on the server, so none of it may ever be read as a command. Real bash, with
 * stubs for git and docker; the build root is moved into a temporary folder.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeGitRenderScript } from "./compose-git";
import { buildBuildOnlyScript, gitCloneSteps, gitRemoteHeadScript, isRemoteGitUrl, type AppSpec } from "./deploy-script";

const bashAvailable = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const d = bashAvailable ? describe : describe.skip;
const app = (over: Partial<AppSpec>): AppSpec => ({ id: "cmx1abc", source: "GIT", gitUrl: "https://github.com/acme/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null, ...over }) as AppSpec;

d("text from the source is never a command in the deploy script (real bash)", () => {
  let dir: string;
  const hit = () => existsSync(join(dir, "HIT"));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-inj-"));
    mkdirSync(join(dir, "bin"));
    // `git clone … <dir>` makes the checkout with the folder $SUB in it (a repository can hold a folder of any name); a checkout of a commit fails
    writeFileSync(join(dir, "bin", "git"), ["#!/bin/bash", 'for a in "$@"; do last=$a; [ "$a" = checkout ] && exit 1; [ "$a" = clone ] && c=1; done', '[ -n "$c" ] && mkdir -p "$last/$SUB"', "exit 0"].join("\n"));
    for (const b of ["docker", "nixpacks", "railpack", "pack", "jq"]) writeFileSync(join(dir, "bin", b), `#!/bin/bash\nprintf '%s\\n' "${b} $*" >> "$LOG"\nexit 0\n`);
    for (const b of ["git", "docker", "nixpacks", "railpack", "pack", "jq"]) chmodSync(join(dir, "bin", b), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (script: string, sub = "x") =>
    spawnSync("bash", ["-c", script.replaceAll("/etc/tugra", join(dir, "t"))], { cwd: dir, env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, SUB: sub, LOG: join(dir, "log") }, encoding: "utf8", timeout: 20_000 });

  it.each(["STATIC", "DOCKERFILE", "NIXPACKS", "RAILPACK", "HEROKU"] as const)("a build directory with shell text in its name is one folder name (%s)", (buildType) => {
    for (const sub of ["a;touch HIT;b", "a$(touch HIT)", "a`touch HIT`", "a'$(touch HIT)'"]) {
      run(buildBuildOnlyScript(app({ buildType, baseDirectory: sub }), "v1"), sub);
      expect([sub, hit()]).toEqual([sub, false]);
    }
  });

  it("a branch with shell text in its name is only printed when the pinned commit is not on it", () => {
    const r = run(gitCloneSteps(app({ gitBranch: "a$(touch HIT)`touch HIT`", gitCommit: "0123456789abcdef" }), "/etc/tugra/c").join("\n"));
    expect(r.stdout).toContain("TUGRA: pinned commit not found on branch 'a"); // the line that ran it
    expect(hit()).toBe(false);
  });

  it("a compose path with shell text in its name is only printed when the stack cannot be rendered", () => {
    const line = buildComposeGitRenderScript(app({ source: "COMPOSE", composePath: "a$(touch HIT).yml" })).split("\n").find((l) => l.includes("could not render"))!;
    const r = run(`TUGRA_RENDERED=\n${line}`);
    expect(r.stdout).toContain("docker compose could not render");
    expect(hit()).toBe(false);
  });

  // `git clone` runs as root: a local address would copy a repository that lies on the server, maybe another team's checkout
  it("an imported app with a local git address is not cloned", () => {
    for (const gitUrl of ["/etc/tugra/compose-git/other/src", "file:///etc/tugra/x"]) {
      const r = run(gitCloneSteps(app({ gitUrl }), "/etc/tugra/c").join("\n"));
      expect([r.status, r.stdout]).toEqual([1, expect.stringContaining("TUGRA: the git address must be a remote one")]);
      expect(existsSync(join(dir, "t", "c", "x"))).toBe(false);
    }
  });

  it("the branch head of a local address is not read either: no answer", () => {
    const n = "0123456789abcdef0123456789abcdef";
    expect(gitRemoteHeadScript(app({ gitUrl: "/etc/tugra/x" }), n)).toBe(`set -e\necho "TUGRA_HEAD=:${n}"`);
    expect(gitRemoteHeadScript(app({}), n)).toContain("git ls-remote");
  });

  it.each([
    ["https://github.com/acme/r.git", true], ["http://gitea.lan:3000/acme/r.git", true], ["git://example.com/r.git", true], ["ssh://git@example.com:22/r.git", true],
    ["git@github.com:acme/r.git", true], ["https://[::1]/r.git", true],
    ["/etc/x", false], [" /etc/x", false], ["FILE:///x", false], ["../x", false], ["ext::sh -c id", false], ["-u", false], ["git@/x", false],
    ["grp/proj", false], // what Coolify gives for a GitLab app (no host): it is imported as it is, and says so at its first deploy
  ])("%j is a remote address: %s", (url, want) => expect(isRemoteGitUrl(url)).toBe(want));

  it("plain names keep the script as it was", () => {
    expect(buildBuildOnlyScript(app({ buildType: "STATIC", baseDirectory: "apps/web" }), "v1")).toContain("rm -f /etc/tugra/builds/cmx1abc/apps/web/Dockerfile.tugra /etc/tugra/builds/cmx1abc/apps/web/tugra-nginx.conf");
    expect(gitCloneSteps(app({ gitBranch: "feat/x-1", gitCommit: "0123456789abcdef" }), "/d").join("\n")).toContain("pinned commit not found on branch 'feat/x-1'\"");
  });
});
