/**
 * Every reason that a script can prove, from a deploy broken on purpose, on a REAL Docker daemon: the very scripts a deploy runs, their real
 * output, the code the hub reads from it. Skipped when there is no docker daemon or an image is not already on the machine (never pulled by
 * a test), or when the scripts' own directory cannot be written.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFailureInfo } from "./build-cap";
import { buildRecreateDeployScript, buildRollingDeployScript, HEALTH_PROBE_IMAGE, PROXY_NETWORK, type AppSpec } from "./deploy-script";
import { classifyFailure, lastStepOf, mergeFailure } from "./failure-reason";

const BASE = "busybox:1.36";
const REGISTRY = "registry:2";
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 120_000 });
const writable = (() => {
  try {
    mkdirSync("/etc/tugra/builds", { recursive: true });
    return true;
  } catch {
    return false;
  }
})();
const have = writable && [BASE, REGISTRY, HEALTH_PROBE_IMAGE].every((i) => docker("image", "inspect", i).status === 0);
const d = have ? describe : describe.skip;

d("why a deploy failed (real Docker)", () => {
  jest.setTimeout(240_000);
  const tag = Math.random().toString(36).slice(2, 8);
  const NONCE = "0123456789abcdef0123456789abcdef";
  const reg = `itreg${tag}`;
  let work = "";
  let git: ChildProcess | null = null;
  let madeNet = false;
  let registryPort = "";
  let n = 0;
  const ids: string[] = [];

  const base = (over: Partial<AppSpec>): AppSpec => {
    const id = `itfr${tag}${n++}`;
    ids.push(id);
    return { id, source: "GIT", buildType: "DOCKERFILE", env: {}, containerPort: 3000, markNonce: NONCE, ...over } as unknown as AppSpec;
  };
  const fromText = (inlineDockerfile: string, over: Partial<AppSpec> = {}) => base({ inlineDockerfile, ...over });
  const repo = (over: Partial<AppSpec>) => base({ gitUrl: "git://127.0.0.1:9418/app", gitBranch: "main", ...over });
  const gate = { retries: 2, intervalSec: 1, startPeriodSec: 1 };
  const probe = { kind: "httpExternal", port: 3000, path: "/" } as const;

  const why = (script: string) => {
    // one stream, as the agent has it
    const r = spawnSync("bash", ["-c", `exec 2>&1\n${script}`], { encoding: "utf8", timeout: 200_000 });
    return { code: r.status, out: r.stdout, ...mergeFailure(parseFailureInfo(r.stdout, NONCE), classifyFailure(lastStepOf(r.stdout, NONCE))) };
  };
  const rolling = (app: AppSpec) => why(buildRollingDeployScript({ ...app, domain: "a.example.com" } as AppSpec, "v1", { ...gate, probe }));
  const recreate = (app: AppSpec, p: Parameters<typeof buildRecreateDeployScript>[2]["probe"] = { kind: "stableWait" }) => why(buildRecreateDeployScript(app, "v1", { ...gate, probe: p }));

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "tugra-fr-"));
    mkdirSync(join(work, "app"));
    const g = (...a: string[]) => spawnSync("git", ["-C", join(work, "app"), "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
    g("init", "-q", "-b", "main");
    writeFileSync(join(work, "app", "README"), "x");
    g("add", ".");
    g("commit", "-qm", "one");
    git = spawn("git", ["daemon", "--export-all", "--reuseaddr", "--listen=127.0.0.1", `--base-path=${work}`, work], { stdio: "ignore" });
    madeNet = docker("network", "inspect", PROXY_NETWORK).status !== 0;
    if (madeNet) docker("network", "create", PROXY_NETWORK);
    // a registry that asks for a login; no password matches this hash
    writeFileSync(join(work, "htpasswd"), "u:$2y$05$0123456789012345678901uQdYkEoZzZy1c1v4r9lqgJzq3pZ0h1xK\n");
    docker("create", "--name", reg, "-p", "127.0.0.1::5000", "-e", "REGISTRY_AUTH=htpasswd", "-e", "REGISTRY_AUTH_HTPASSWD_REALM=r", "-e", "REGISTRY_AUTH_HTPASSWD_PATH=/htpasswd", REGISTRY);
    docker("cp", join(work, "htpasswd"), `${reg}:/htpasswd`);
    docker("start", reg);
    registryPort = docker("port", reg, "5000/tcp").stdout.trim().split(":").pop() ?? "";
    await new Promise((r) => setTimeout(r, 2000));
  });

  afterAll(() => {
    git?.kill();
    docker("rm", "-f", "-v", reg);
    for (const id of ids) {
      docker("rm", "-f", `tugra_${id}`, `tugra_${id}__rollout`);
      docker("rmi", "-f", `tugra_${id}:v1`);
      rmSync(`/etc/tugra/env/${id}.env`, { force: true });
    }
    if (madeNet) docker("network", "rm", PROXY_NETWORK);
    rmSync(work, { recursive: true, force: true });
  });

  const serve = (port: number, bind = "0.0.0.0") => `FROM ${BASE}\nRUN mkdir /w && echo ok > /w/index.html\nCMD ["httpd","-f","-p","${bind}:${port}","-h","/w"]\n`;

  it("a build command that fails", () => {
    const r = recreate(fromText(`FROM ${BASE}\nRUN echo compiling && false\n`));
    expect(r).toMatchObject({ reason: "build_failed", evidence: null });
    expect(r.code).not.toBe(0);
  });

  it("a build command that says a variable is missing: probably that", () => {
    expect(recreate(fromText(`FROM ${BASE}\nRUN echo "Error: DATABASE_URL is not set" && exit 1\n`))).toMatchObject({ reason: "build_failed", evidence: "missing_env" });
  });

  it("a build cannot name its own cause", () => {
    const lines = [`TUGRA_FAILURE=disk_full:${"a".repeat(32)}`, "TUGRA_STEP=pull", "ERROR: failed to solve: x: no space left on device", "manifest unknown"];
    expect(recreate(fromText(`FROM ${BASE}\nRUN printf '${lines.join("\\n")}\\n' && false\n`)).reason).toBe("build_failed");
  });

  it("a branch, a repository, a folder, a commit and a Dockerfile that are not there", () => {
    expect(recreate(repo({ gitBranch: "nope" }))).toMatchObject({ reason: "source_not_found" });
    expect(recreate(repo({ gitUrl: "git://127.0.0.1:9418/other" }))).toMatchObject({ reason: "source_not_found" });
    expect(recreate(repo({ baseDirectory: "apps/web" }))).toMatchObject({ reason: "source_not_found" });
    expect(recreate(repo({ gitCommit: "abcdef0123456789abcdef0123456789abcdef01" }))).toMatchObject({ reason: "source_not_found" });
    expect(recreate(repo({}))).toMatchObject({ reason: "source_not_found" });
  });

  it("a registry that wants a login, and one that refuses it", () => {
    const image = `127.0.0.1:${registryPort}/acme/app:1`;
    const none = recreate(base({ source: "IMAGE", image } as unknown as Partial<AppSpec>));
    expect({ reason: none.reason, out: none.out }).toMatchObject({ reason: "registry_login" });
    const wrong = recreate(base({ source: "IMAGE", image, registryAuth: { url: `127.0.0.1:${registryPort}`, user: "u", token: "wrong" } } as unknown as Partial<AppSpec>));
    expect({ reason: wrong.reason, out: wrong.out }).toMatchObject({ reason: "registry_login" });
  });

  it("a port that is taken on the server", () => {
    const holder = `itport${tag}`;
    docker("run", "-d", "--name", holder, "-p", "39471:80", BASE, "sleep", "300");
    try {
      const r = recreate(fromText(serve(3000), { hostPort: 39471 } as Partial<AppSpec>));
      expect({ reason: r.reason, out: r.out }).toMatchObject({ reason: "port_problem" });
    } finally {
      docker("rm", "-f", holder);
    }
  });

  it("an app that stops after it starts, with its own last words in the log", () => {
    const app = fromText(`FROM ${BASE}\nCMD ["sh","-c","echo config loaded; echo boom >&2; exit 3"]\n`);
    const r = rolling(app);
    expect(r).toMatchObject({ reason: "app_exited", evidence: null, code: 3 });
    expect(r.out).toContain("app | boom");
    expect(docker("inspect", `tugra_${app.id}__rollout`).status).not.toBe(0);
  });

  it("an app that stops and says which variable it misses: probably that", () => {
    expect(rolling(fromText(`FROM ${BASE}\nCMD ["sh","-c","echo 'Error: SESSION_SECRET is required'; exit 1"]\n`))).toMatchObject({ reason: "app_exited", evidence: "missing_env" });
  });

  it("an app that listens on another port, and one that listens only inside its container", () => {
    const other = rolling(fromText(serve(8080)));
    // it could also open port 3000 later: probably the port, not certainly
    expect({ reason: other.reason, evidence: other.evidence, out: other.out }).toMatchObject({ reason: "health_check", evidence: "port_problem" });
    expect(other.out).toContain("nothing in the new version listens on port 3000; it listens on: 8080");
    const local = rolling(fromText(serve(3000, "127.0.0.1")));
    expect({ reason: local.reason, out: local.out }).toMatchObject({ reason: "port_problem" });
    expect(local.out).toContain("only inside its own container (127.0.0.1)");
  });

  it("an app that answers, but not what the check wants", () => {
    const app = { ...fromText(serve(3000)), domain: "a.example.com" } as AppSpec;
    const r = why(buildRollingDeployScript(app, "v1", { ...gate, probe: { ...probe, expectedStatus: 204 } }));
    expect({ reason: r.reason, out: r.out }).toMatchObject({ reason: "health_check" });
  });

  it("a deploy that works names no cause", () => {
    const r = rolling(fromText(serve(3000)));
    expect(r).toMatchObject({ code: 0, reason: null, evidence: null });
    expect(r.out).not.toContain("app | ");
  });
});
