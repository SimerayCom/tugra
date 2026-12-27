/**
 * COMPOSE_PROFILES of a compose app on a REAL Docker daemon: the very scripts Tugra generates for deploy, stop, start and down, with their folder
 * moved from /etc/tugra to a temp one. A pasted stack and a repository's (rendered in the agent's image, `git` is a stand-in that copies a folder).
 * Skipped when there is no docker daemon, no `docker compose`, or the image is not already on the machine (never pulled by a test).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeGitRenderScript, buildComposeGitUpScript, parseRenderedCompose } from "./compose-git";
import { buildComposeDownScript, buildComposeStartScript, buildComposeStopScript, buildComposeUpScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

const IMAGE = "docker:29-cli";
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 60_000 });
const have = docker("image", "inspect", IMAGE).status === 0 && docker("compose", "version").status === 0;
const d = have ? describe : describe.skip;

const service = (name: string, more = "") =>
  `  ${name}:\n    image: ${IMAGE}\n    pull_policy: never\n    entrypoint: ["sleep", "3600"]\n    stop_grace_period: 1s\n${more}`;
const STACK = `services:\n${service("web")}${service("mail", "    profiles: [mail]\n    volumes: [box:/box]\n")}${service("tools", "    profiles: [tools]\n")}volumes:\n  box: {}\n`;

d("COMPOSE_PROFILES (real Docker)", () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const pasted = `itpr${tag}`;
  const repo = `itpg${tag}`;
  let work = "";

  const run = (script: string) => {
    const r = spawnSync("/bin/sh", ["-c", script.replaceAll("/etc/tugra", work)], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TUGRA_AGENT_IMAGE: IMAGE },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const ok = (script: string) => {
    const r = run(script);
    if (r.code !== 0) throw new Error(`${r.out}\n(exit ${r.code ?? "none: stopped after 120 s"})`);
    return r.out;
  };
  /** service → state, of the app's containers */
  const services = (id: string): Record<string, string> =>
    Object.fromEntries(
      docker("ps", "-a", "--filter", `label=com.docker.compose.project=tugra_${id}`, "--format", '{{.Label "com.docker.compose.service"}} {{.State}}')
        .stdout.trim().split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]),
    );
  const spec = (id: string, profiles: string | null, over: Partial<AppSpec> = {}): AppSpec =>
    ({ id, source: "COMPOSE", composeFile: STACK, env: profiles === null ? {} : { COMPOSE_PROFILES: profiles }, hostPort: null, containerPort: null, ...over }) as AppSpec;
  const git = (profiles: string | null) => spec(repo, profiles, { composeFile: null, gitUrl: "https://example.com/stack.git", gitBranch: "main", composePath: "stack.yml" } as Partial<AppSpec>);
  const deployGit = (profiles: string | null) => {
    const script = buildComposeGitRenderScript(git(profiles));
    const r = run(script);
    // the script keeps the errors of the render to itself: run it once more with them, so a failure here says why
    if (r.code !== 0) throw new Error(`${r.out}\n${run(script.replaceAll(" config 2>/dev/null", " config")).out}`);
    const rendered = parseRenderedCompose(r.out)!;
    ok(buildComposeGitUpScript(git(profiles), rendered.sha, false, null, rendered.compose));
    return rendered.compose;
  };

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "tugra-pr-"));
    mkdirSync(join(work, "bin"));
    mkdirSync(join(work, "stack"));
    writeFileSync(join(work, "stack", "stack.yml"), STACK);
    writeFileSync(join(work, "bin", "git"), `#!/bin/sh\n[ "$1" = clone ] || exit 0\nfor dest; do :; done\ncp -R '${join(work, "stack")}/.' "$dest"\n`);
    chmodSync(join(work, "bin", "git"), 0o755);
    // The stack is rendered in a container without any capability, from this folder. A daemon on another machine, or one that maps root to another
    // user, cannot read it: say that instead of failing later without a reason.
    chmodSync(work, 0o755);
    writeFileSync(join(work, "readable"), "yes", { mode: 0o600 });
    const seen = docker("run", "--rm", "--pull", "never", "--network", "none", "--cap-drop", "ALL", "-v", `${work}:${work}:ro`, "--entrypoint", "cat", IMAGE, join(work, "readable"));
    if (seen.stdout !== "yes") throw new Error(`the Docker daemon cannot read this test's folder ${work} (set TMPDIR to one it can): ${seen.stderr}`);
  });
  afterAll(() => {
    for (const id of [pasted, repo]) {
      const ids = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=tugra_${id}`).stdout.split("\n").filter(Boolean);
      if (ids.length) docker("rm", "-f", ...ids);
      docker("volume", "rm", "-f", `tugra_${id}_box`);
      docker("network", "rm", `tugra_${id}_default`);
    }
    if (work) rmSync(work, { recursive: true, force: true });
  }, 60_000);

  it("a pasted stack: without the variable only the plain service runs", () => {
    ok(buildComposeUpScript(spec(pasted, null)));
    expect(services(pasted)).toEqual({ web: "running" });
  }, 120_000);

  it("a pasted stack: the services of the named profile run, stop reaches them and start brings them back", () => {
    ok(buildComposeUpScript(spec(pasted, "mail")));
    expect(services(pasted)).toEqual({ web: "running", mail: "running" });
    ok(buildComposeStopScript(spec(pasted, "mail")));
    expect(services(pasted)).toEqual({ web: "exited", mail: "exited" });
    ok(buildComposeStartScript(spec(pasted, "mail")));
    expect(services(pasted)).toEqual({ web: "running", mail: "running" });
  }, 180_000);

  it("a pasted stack: a variable changed after the deploy does not hide a running service from stop", () => {
    ok(buildComposeStopScript(spec(pasted, null)));
    expect(services(pasted)).toEqual({ web: "exited", mail: "exited" });
  }, 120_000);

  it("a pasted stack: a profile taken off goes with the next deploy, its volume stays, and another one comes on", () => {
    ok(buildComposeUpScript(spec(pasted, "mail,tools")));
    expect(services(pasted)).toEqual({ web: "running", mail: "running", tools: "running" });
    ok(buildComposeUpScript(spec(pasted, "tools")));
    expect(services(pasted)).toEqual({ web: "running", tools: "running" });
    expect(docker("volume", "inspect", `tugra_${pasted}_box`).status).toBe(0);
  }, 180_000);

  it("a pasted stack: after a deploy that failed, start brings back the services of the one before it", () => {
    ok(buildComposeStopScript(spec(pasted, "tools")));
    // the new variable is already in the env file when the image that does not exist stops the deploy
    const broken = run(buildComposeUpScript(spec(pasted, "mail", { composeFile: STACK.replace("mail:\n    image: docker:29-cli", "mail:\n    image: tugra-no-such-image:1") })));
    expect(broken.code).not.toBe(0);
    expect(services(pasted).tools).toBeDefined();
    ok(buildComposeStartScript(spec(pasted, "mail")));
    expect(services(pasted)).toEqual({ web: "running", tools: "running" });
  }, 180_000);

  it("a pasted stack: a deploy that fails at the start of its services leaves the ones of the deploy before it running", () => {
    ok(buildComposeUpScript(spec(pasted, "tools")));
    const id = () => docker("ps", "-aq", "--no-trunc", "--filter", `label=com.docker.compose.project=tugra_${pasted}`, "--filter", "label=com.docker.compose.service=tools", "--filter", `name=tugra_${pasted}-tools-1$`).stdout.trim();
    const before = id();
    expect(before).not.toBe("");
    const broken = run(buildComposeUpScript(spec(pasted, "mail", { composeFile: STACK.replace('mail:\n    image: docker:29-cli\n    pull_policy: never\n    entrypoint: ["sleep", "3600"]', 'mail:\n    image: docker:29-cli\n    pull_policy: never\n    entrypoint: ["/no-such-program"]') })));
    expect(broken.code).not.toBe(0);
    expect(services(pasted)).toMatchObject({ web: "running", tools: "running" });
    expect(id()).toBe(before); // the same container, under its own name
  }, 180_000);

  it("a pasted stack: one variant takes the place of another that has the same container name", () => {
    const named = { composeFile: STACK.replace("profiles: [mail]", `container_name: same-${tag}\n    profiles: [mail]`).replace("profiles: [tools]", `container_name: same-${tag}\n    profiles: [tools]`) };
    ok(buildComposeUpScript(spec(pasted, "mail", named)));
    expect(services(pasted)).toEqual({ web: "running", mail: "running" });
    ok(buildComposeUpScript(spec(pasted, "tools", named)));
    expect(services(pasted)).toEqual({ web: "running", tools: "running" });
  }, 180_000);

  it("a pasted stack: down removes every service and, when asked, the volumes", () => {
    ok(buildComposeUpScript(spec(pasted, "*")));
    expect(Object.keys(services(pasted)).sort()).toEqual(["mail", "tools", "web"]);
    ok(buildComposeDownScript(spec(pasted, null), { volumes: true }));
    expect(services(pasted)).toEqual({});
    expect(docker("volume", "inspect", `tugra_${pasted}_box`).status).not.toBe(0);
  }, 180_000);

  it("a repository's stack: what the hub is given to check has the services of the profile, and that is what runs", () => {
    expect(deployGit(null)).not.toContain("  mail:");
    expect(services(repo)).toEqual({ web: "running" });
    expect(deployGit("mail")).toContain("  mail:");
    expect(services(repo)).toEqual({ web: "running", mail: "running" });
    ok(buildComposeStopScript(git("mail")));
    expect(services(repo)).toEqual({ web: "exited", mail: "exited" });
    deployGit(null);
    expect(services(repo)).toEqual({ web: "running" });
  }, 240_000);
});
