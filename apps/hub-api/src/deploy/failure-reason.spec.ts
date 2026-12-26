import { execFileSync } from "node:child_process";
import { FAILURE_REASONS, parseFailureInfo, type FailureEvidence, type FailureInfo, type FailureReason } from "./build-cap";
import { classifyFailure, explainedCause, failureOfError, lastStepOf, mergeFailure, stepMark, type DeployStep } from "./failure-reason";
import { diagnoseFunction } from "./health-diagnosis";
import { buildRecreateDeployScript, buildRollingDeployScript, buildRunScript, type AppSpec } from "./deploy-script";

const NONCE = "0123456789abcdef0123456789abcdef";
const OTHER = "f".repeat(32);
const at = (step: DeployStep, ...lines: string[]): FailureInfo => classifyFailure({ step, lines });
const proven = (reason: FailureReason): FailureInfo => ({ reason, evidence: null });
const hint = (evidence: FailureEvidence): FailureInfo => ({ reason: null, evidence });
const nothing: FailureInfo = { reason: null, evidence: null };

describe("why a deploy failed, from the step it stopped in", () => {
  it("the list is closed: ten reasons", () => {
    expect(FAILURE_REASONS).toHaveLength(10);
  });

  it.each<[string, DeployStep, string, FailureInfo]>([
    ["branch", "source", "fatal: Remote branch nope not found in upstream origin", proven("source_not_found")],
    ["repository", "source", "fatal: repository 'https://git.example.com/a/b.git/' not found", proven("source_not_found")],
    ["login of the repository", "source", "fatal: Authentication failed for 'https://git.example.com/a/b.git/'", proven("source_not_found")],
    ["deploy key", "source", "git@git.example.com: Permission denied (publickey).", proven("source_not_found")],
    ["commit", "source", "TUGRA: pinned commit not found on branch 'main'", proven("source_not_found")],
    ["folder", "source", "TUGRA: base directory not found in the repository", proven("source_not_found")],
    ["Dockerfile", "source", "TUGRA: Dockerfile not found", proven("source_not_found")],
    ["an address that does not answer is only a hint", "source", "fatal: unable to access 'https://git.example.com/a/b.git/': Could not resolve host: git.example.com", hint("source_not_found")],
    ["disk before the build", "source", "TUGRA: not enough disk space to build: needs ~5.0 GB, 3.0 GB free after cleanup. Free some space on the server and deploy again.", proven("disk_full")],
    ["disk while cloning", "source", "fatal: write error: No space left on device", proven("disk_full")],
    ["a login that ghcr.io refuses", "pull", "Error response from daemon: Get \"https://ghcr.io/v2/\": denied: denied", proven("registry_login")],
    ["wrong registry login", "pull", "Error response from daemon: Get \"https://reg.example.com/v2/\": unauthorized: incorrect username or password", proven("registry_login")],
    ["no registry login", "pull", "Error response from daemon: Head \"https://reg.example.com/v2/a/manifests/1\": no basic auth credentials", proven("registry_login")],
    ["Docker Hub does not say which of the two it is", "pull", "Error response from daemon: pull access denied for acme/app, repository does not exist or may require 'docker login': denied: requested access to the resource is denied", hint("registry_login")],
    ["image tag", "pull", "Error response from daemon: manifest for nginx:nope not found: manifest unknown: manifest unknown", proven("source_not_found")],
    ["push refused", "push", "denied: requested access to the resource is denied", proven("registry_login")],
    ["port taken", "start", "docker: Error response from daemon: driver failed programming external connectivity on endpoint tugra_a: Bind for 0.0.0.0:8080 failed: port is already allocated.", proven("port_problem")],
    ["compose variable", "pull", "error while interpolating services.web.image: required variable TAG is missing a value: set it", proven("missing_env")],
    ["compose service that is not healthy", "start", "dependency failed to start: container tugra_a-db-1 is unhealthy", proven("health_check")],
    ["compose service that ended", "start", "dependency failed to start: container tugra_a-db-1 exited (1)", proven("app_exited")],
    ["a command that is not in the image", "start", "docker: Error response from daemon: failed to create task for container: OCI runtime create failed: runc create failed: exec: \"node\": executable file not found in $PATH", proven("app_exited")],
    ["swarm: a task that ends", "health", "task | Failed 3 seconds ago: \"task: non-zero exit (1)\"", proven("app_exited")],
    ["swarm: a task that is not healthy", "health", "task | Failed 3 seconds ago: \"task: non-zero exit (137): dockerexec: unhealthy container\"", proven("health_check")],
    ["a folder mounted over a file: the app never ran, so it did not stop", "start", 'docker: Error response from daemon: failed to create task for container: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error mounting "/srv/nginx.conf" to rootfs at "/etc/nginx/nginx.conf": not a directory', nothing],
    ["a Dockerfile that is there and refused", "source", "TUGRA: the Dockerfile is a symlink - refusing to read it", nothing],
    ["a build tool that could not be downloaded is not the app's build", "source", "TUGRA: nixpacks could not be installed on this server", nothing],
  ])("%s", (_name, step, line, want) => {
    expect(at(step, "some line before", line, "")).toEqual(want);
  });

  describe("a build", () => {
    const verdict = 'ERROR: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1';
    it("that failed is a failed build, whatever its commands printed", () => {
      expect(at("build", "#9 12.1 Failed to compile.", verdict)).toEqual(proven("build_failed"));
      expect(at("build", "something no rule knows")).toEqual(proven("build_failed"));
    });
    it("BuildKit's own verdict names a missing file, a missing image, a full disk and a refused login", () => {
      expect(at("build", 'ERROR: failed to solve: failed to compute cache key: failed to calculate checksum of ref x::y: "/package.json": not found')).toEqual(proven("source_not_found"));
      expect(at("build", "ERROR: failed to solve: node:99-nope: failed to resolve source metadata for docker.io/library/node:99-nope: docker.io/library/node:99-nope: not found")).toEqual(proven("source_not_found"));
      expect(at("build", "failed to solve: node:99-nope: docker.io/library/node:99-nope: not found")).toEqual(proven("source_not_found"));
      expect(at("build", "ERROR: failed to solve: failed to copy files: write /var/lib/x: no space left on device")).toEqual(proven("disk_full"));
      expect(at("build", "ERROR: failed to solve: reg.example.com/base:1: failed to authorize: 401 Unauthorized: authorization failed")).toEqual(proven("registry_login"));
    });
    it("what a build command prints is evidence at most, never the cause", () => {
      expect(at("build", "#9 3.2 npm error code ENOSPC", verdict)).toEqual({ reason: "build_failed", evidence: "disk_full" });
      expect(at("build", "#9 3.2 Error: Missing required environment variable: DATABASE_URL", verdict)).toEqual({ reason: "build_failed", evidence: "missing_env" });
      expect(at("build", "#9 3.2 ERROR: failed to solve: x: not found", verdict)).toEqual(proven("build_failed"));
    });
    it("the words of the failed command, which BuildKit's verdict quotes, are not the verdict's own", () => {
      for (const said of ["unauthorized: set NPM_TOKEN", "no space left on device", "manifest unknown", "toomanyrequests"])
        expect(at("build", `ERROR: failed to solve: process "/bin/sh -c test -n \\"$T\\" || { echo \\"${said}\\"; exit 1; }" did not complete successfully: exit code: 1`)).toEqual(proven("build_failed"));
    });
  });

  it("the app's own lines are evidence only, and only where they are the app's", () => {
    expect(at("health", "app | Error: DATABASE_URL is not set")).toEqual(hint("missing_env"));
    expect(at("health", "app | Error: listen EADDRINUSE: address already in use :::3000")).toEqual(hint("port_problem"));
    expect(at("hook", "Environment variable not found: DATABASE_URL.")).toEqual(hint("missing_env"));
    expect(at("health", "app | invalid request from 10.0.0.1")).toEqual(nothing);
    expect(at("health", "app | Migrations are not required in the test environment")).toEqual(nothing);
    expect(at("health", "app | Error: missing DATABASE_URL in the environment")).toEqual(hint("missing_env"));
  });

  it("a folder git may not write on the server is not the repository's fault", () => {
    expect(at("source", "fatal: could not create work tree dir '/etc/tugra/builds/x': Permission denied")).toEqual(nothing);
  });

  it("an output nothing here knows has no cause", () => {
    for (const step of ["source", "pull", "push", "start", "health", "hook"] as const) expect(at(step, "something odd happened")).toEqual(nothing);
    expect(classifyFailure({ step: null, lines: ["port is already allocated"] })).toEqual(nothing);
  });

  it("only the deploy's own markers move the step", () => {
    const out = [`TUGRA_STEP=build:${NONCE}`, "#5 0.1 x", `TUGRA_STEP=pull:${OTHER}`, "TUGRA_STEP=pull", `TUGRA_STEP=nope:${NONCE}`, "manifest unknown"].join("\n");
    expect(lastStepOf(out, NONCE)).toMatchObject({ step: "build", cut: false });
    expect(lastStepOf(out, null)).toMatchObject({ step: null });
    expect(lastStepOf(`TUGRA_STEP=build:${NONCE}\nx\n…(truncated)`, NONCE).cut).toBe(true);
    expect(stepMark(undefined, "build")).toEqual([]);
    expect(stepMark("$(id)", "build")).toEqual([]);
  });

  it("a signed reason wins; evidence stays only next to a reason that does not say why", () => {
    expect(mergeFailure({ reason: "app_exited", evidence: null }, { reason: null, evidence: "missing_env" })).toEqual({ reason: "app_exited", evidence: "missing_env" });
    expect(mergeFailure({ reason: "build_oom", evidence: null }, { reason: "build_failed", evidence: "missing_env" })).toEqual(proven("build_oom"));
    expect(mergeFailure({ reason: null, evidence: "oom_kill" }, { reason: "build_failed", evidence: null })).toEqual({ reason: "build_failed", evidence: "oom_kill" });
    expect(mergeFailure({ reason: "port_problem", evidence: null }, { reason: null, evidence: "missing_env" })).toEqual(proven("port_problem"));
  });

  it("the code the panel explains, and whether it is certain", () => {
    expect(explainedCause("build_oom", null)).toEqual({ code: "build_oom", certain: true });
    expect(explainedCause(null, "oom_kill")).toEqual({ code: "build_oom", certain: false });
    expect(explainedCause("app_exited", "missing_env")).toEqual({ code: "missing_env", certain: false });
    expect(explainedCause("app_exited", null)).toEqual({ code: "app_exited", certain: true });
    expect(explainedCause(null, null)).toEqual({ code: null, certain: false });
    expect(explainedCause("a_code_of_a_newer_hub", null)).toEqual({ code: null, certain: false });
  });

  it("a compose variable the hub itself found missing", () => {
    expect(failureOfError(new Error("compose variable interpolation failed: required variable TAG is not set"))).toEqual(proven("missing_env"));
    expect(failureOfError(new Error("anything else"))).toEqual(nothing);
  });
});

describe("the scripts", () => {
  const spec = { id: "app1", source: "GIT", buildType: "DOCKERFILE", gitUrl: "https://git.example.com/a/b", gitBranch: "main", domain: "a.example.com", containerPort: 3000, env: {} } as unknown as AppSpec;
  const gate = { retries: 2, intervalSec: 1, startPeriodSec: 0 };
  const probe = { kind: "httpExternal", port: 3000, path: "/" } as const;
  const build = (s: AppSpec) => [buildRunScript(s, "v1"), buildRollingDeployScript(s, "v1", { ...gate, probe }), buildRecreateDeployScript(s, "v1", { ...gate, probe })];

  it("name their steps in order with a nonce, and are what they were without one", () => {
    for (const s of build({ ...spec, markNonce: NONCE })) {
      const steps = [...s.matchAll(/TUGRA_STEP=([a-z]+):/g)].map((m) => m[1]);
      expect(steps.slice(0, 3)).toEqual(["source", "build", "start"]);
    }
    for (const s of build(spec)) {
      expect(s).not.toContain("TUGRA_STEP");
      expect(s).not.toContain("tugra_diag");
      expect(s).not.toContain("TUGRA_FAILURE");
    }
  });

  it("install a build tool before the build begins, and stop there when it could not be installed", () => {
    for (const [buildType, tool] of [["NIXPACKS", "nixpacks"], ["RAILPACK", "railpack"], ["HEROKU", "pack"]] as const) {
      const s = buildRunScript({ ...spec, buildType, markNonce: NONCE } as AppSpec, "v1");
      expect(s.indexOf(`TUGRA: ${tool} could not be installed`)).toBeGreaterThan(0);
      expect(s.indexOf(`TUGRA: ${tool} could not be installed`)).toBeLessThan(s.indexOf("TUGRA_STEP=build"));
    }
  });

  it("a long line of the app's log is cut at a space, so never in the middle of a secret", () => {
    const cut = /awk 'length[^']+'/.exec(diagnoseFunction(NONCE, { port: null, probeImage: "x" }).join("\n"))![0];
    const out = execFileSync("bash", ["-c", cut], { input: `${"a ".repeat(195)}postgres://u:${"s".repeat(60)}@db/x\nshort\n${"z".repeat(500)}\n`, encoding: "utf8" });
    const lines = out.split("\n");
    expect(lines[0]).not.toContain("postgres");
    expect(lines[0].endsWith("a …")).toBe(true);
    expect(lines.slice(1)).toEqual(["short", " …", ""]);
  });

  it("look at a container that failed its check before removing it", () => {
    const [, rolling, recreate] = build({ ...spec, markNonce: NONCE });
    expect(rolling.indexOf("tugra_diag tugra_app1__rollout")).toBeGreaterThan(0);
    expect(rolling.indexOf("tugra_diag tugra_app1__rollout")).toBeLessThan(rolling.lastIndexOf("docker rm -f tugra_app1__rollout"));
    expect(recreate.indexOf("tugra_diag tugra_app1 ")).toBeLessThan(recreate.lastIndexOf("docker rm -f tugra_app1 "));
  });

  it("the diagnosis signs its reasons with the deploy's nonce only", () => {
    const text = diagnoseFunction(NONCE, { port: 3000, probeImage: "curl:1" }).join("\n");
    expect(text).toContain(`TUGRA_EVIDENCE=port_problem:${NONCE}`);
    for (const m of text.matchAll(/TUGRA_FAILURE=([a-z_]+):([0-9a-f]+)/g)) {
      expect(m[2]).toBe(NONCE);
      expect(parseFailureInfo(`TUGRA_FAILURE=${m[1]}:${m[2]}`, NONCE).reason).toBe(m[1]);
    }
    expect(diagnoseFunction(null, { port: 3000, probeImage: "curl:1" })).toEqual([]);
  });
});
