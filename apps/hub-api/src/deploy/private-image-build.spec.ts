/** Private images of other projects in a build. The generated shell is EXECUTED (bash reading the script on stdin, like the agent runs it) against a fake `docker`. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPolicyEnv, buildPolicyWriteSteps, buildSourcePolicy, privateImageBuild } from "./build-isolation";
import { buildBuildOnlyScript, registryLoginPrelude, type AppSpec } from "./deploy-script";
import { composeImagesSteps } from "./image-label-guard";

const REPOS = ["ghcr.io/acme/api", "acme/web"];
const ids = (text: string, action: string) => (JSON.parse(text) as { rules: { action: string; selector: { identifier: string } }[] }).rules.filter((r) => r.action === action).map((r) => r.selector.identifier);

describe("the source policy", () => {
  it("refuses the listed repositories by every tag and digest, with Docker Hub's name written out", () => {
    const deny = ids(buildSourcePolicy("a1", REPOS), "DENY");
    for (const n of ["ghcr.io/acme/api:*", "ghcr.io/acme/api@*", "docker.io/acme/web:*", "docker.io/acme/web@*"]) expect(deny).toContain(`docker-image://${n}`);
    expect(buildSourcePolicy("a1", [])).toBe(buildSourcePolicy("a1"));
  });
});

// Fake docker: `build` needs the images in USES, one after the other, each only when the last rule of the policy that names it allows it. `pull` needs the login of
// `docker login`, and serves what SERVES lists.
const FAKE = `#!/bin/bash
echo "$* sd=\${sd:-} cfg=\${DOCKER_CONFIG:-}" >> "$LOG"
case "$*" in
  *login*) cat >/dev/null; echo ok > "$DOCKER_CONFIG/in"; echo '{"auths":{"ghcr.io":{"auth":"dTp0OnY/"}}}' > "$DOCKER_CONFIG/config.json"; exit 0;;
  pull*@*) exit 0;; # already in the server's store: the registry is not asked
  pull*) ref="\${@: -1}"; case " $SERVES " in *" $ref "*) [ -e "\${DOCKER_CONFIG:-/none}/in" ] && exit 0;; esac; echo unauthorized >&2; exit 1;;
  build*)
    [ -n "$FAILS" ] && { echo "$FAILS" >&2; exit 7; }
    for u in $USES; do grep -q "ALLOW[^}]*docker-image://$u\\"" "$EXPERIMENTAL_BUILDKIT_SOURCE_POLICY" || { echo "ERROR: could not resolve image due to policy: source \\"docker-image://$u\\" denied by policy" >&2; exit 1; }; done
    python3 -c 'import json,os; json.load(open(os.environ["EXPERIMENTAL_BUILDKIT_SOURCE_POLICY"]))' || exit 9
    echo built; exit 0;;
esac
exit 0
`;

// Fake engine API: what SERVES lists, for the login u:t of ghcr.io / none on Docker Hub.
const CURL = `#!/bin/bash
read -r _ auth; url="\${@: -1}"; ref="\${url#http://docker/distribution/}"; ref="\${ref%/json}"
echo "curl $ref $(printf %s "$auth" | tr '_-' '/+' | base64 -d)" >> "$LOG"
case " $SERVES " in *" $ref "*) exit 0;; esac
exit 22
`;

describe("a build that uses such an image (real bash + fake docker)", () => {
  let dir: string;
  let policy: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-pbuild-"));
    policy = join(dir, "p.json");
    writeFileSync(join(dir, "docker"), FAKE);
    writeFileSync(join(dir, "curl"), CURL);
    for (const f of ["docker", "curl"]) chmodSync(join(dir, f), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (env: Record<string, string>, o: { login?: boolean; repos?: string[]; tail?: string } = {}) => {
    const repos = o.repos ?? REPOS;
    const auth = { url: "ghcr.io", user: "u", token: "t" };
    const script = [
      "set -e",
      "export sd=build-secrets",
      ...buildPolicyWriteSteps("a1", policy, repos),
      `export ${buildPolicyEnv(policy)}DOCKER_BUILDKIT=1`,
      privateImageBuild("docker build -t x .", { appId: "a1", policy, foreignRepos: repos, login: o.login ? registryLoginPrelude(auth) : [] }) + (o.tail ?? ""),
      'echo "after sd=$sd cfg=${DOCKER_CONFIG:-}"',
    ].join("\n").replaceAll("/etc/tugra/builds", dir);
    writeFileSync(join(dir, "log"), "");
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, LOG: join(dir, "log"), USES: "", FAILS: "", SERVES: "", ...env } });
    expect(existsSync(`${policy}.log`)).toBe(false);
    const calls = (c: string) => readFileSync(join(dir, "log"), "utf8").split("\n").filter((l) => l.startsWith(c));
    return { status: r.status, out: `${r.stdout}${r.stderr}`, builds: calls("build"), pulls: calls("pull"), asked: calls("curl") };
  };

  const API = "ghcr.io/acme/api:1";
  const WEB = `docker.io/acme/web@sha256:${"a".repeat(64)}`;

  it("one that does not use it runs once, as before", () => {
    const r = run({}, { login: true });
    expect([r.status, r.builds.length, r.pulls.length]).toEqual([0, 1, 0]);
  });
  it("stops when the registry does not serve it to this app, with or without a login, and says so", () => {
    for (const login of [false, true]) {
      const r = run({ USES: API, SERVES: login ? "" : API }, { login });
      expect([r.status, r.builds.length, r.pulls.length]).toEqual([1, 1, 1]);
      expect(r.out).toContain(`the image "${API}" could not be downloaded with the registry login of this app`);
      expect(r.out).not.toContain("after");
    }
  });
  it("builds with each image the registry served, by its exact name only", () => {
    const r = run({ USES: `${API} ${WEB}`, SERVES: `${API} ${WEB}` }, { login: true });
    expect([r.status, r.builds.length, r.pulls.length]).toEqual([0, 3, 2]);
    expect(r.pulls[0]).toMatch(/cfg=.+/);
    expect(r.builds[2]).toContain("sd=build-secrets cfg="); // the build keeps its own secrets folder, and does not get the login
    expect(r.builds[2]).toMatch(/cfg=$/);
    expect(r.out).toContain("after sd=build-secrets cfg=\n");
    const p = readFileSync(policy, "utf8");
    expect(ids(p, "DENY")).toEqual(ids(buildSourcePolicy("a1", REPOS), "DENY"));
    expect(ids(p, "ALLOW").slice(-4)).toEqual([API, `${API}@*`, WEB, `${WEB}@*`].map((x) => `docker-image://${x}`));
  });
  it("asks the registry about a digest: a pull of one that is on the server proves nothing", () => {
    for (const ref of [`ghcr.io/acme/api@sha256:${"b".repeat(64)}`, `ghcr.io/acme/api:1@sha256:${"b".repeat(64)}`]) {
      const no = run({ USES: ref }, { login: true });
      expect([no.status, no.builds.length, no.pulls.length]).toEqual([1, 1, 0]);
      expect(no.out).toContain("could not be downloaded with the registry login of this app");
      const yes = run({ USES: ref, SERVES: ref }, { login: true });
      expect([yes.status, yes.builds.length, yes.pulls.length]).toEqual([0, 2, 1]);
      expect(yes.asked).toEqual([`curl ${ref} {"username":"u","password":"t:v?","serveraddress":"ghcr.io"}`]);
    }
    expect(run({ USES: WEB, SERVES: WEB }).asked).toEqual([`curl ${WEB} {}`]);
  });
  it("another failure is not tried again and keeps its exit code, also for the caller's own handler", () => {
    const r = run({ FAILS: "boom" });
    expect([r.status, r.builds.length]).toEqual([7, 1]);
    const t = run({ FAILS: "boom" }, { tail: ' || { rc=$?; echo "handler $rc"; exit $rc; }' });
    expect([t.status, t.out.includes("handler 7")]).toEqual([7, true]);
  });
  it("what a build prints gets it nothing: the registry is asked, for listed repositories only", () => {
    const r = run({ FAILS: `due to policy docker-image://${API} docker-image://docker.io/library/tugra_other:v1 docker-image://$(touch x)` }, { login: true });
    expect([r.status, r.builds.length, r.pulls.length]).toEqual([7, 1, 1]);
    const loop = run({ FAILS: `due to policy docker-image://${API}`, SERVES: API }, { login: true });
    expect([loop.status, loop.builds.length, loop.pulls.length]).toEqual([7, 2, 1]);
  });

  it("Dockerfile and compose builds carry it, a hub without such repositories writes the old script", () => {
    const git = (o: Partial<AppSpec>) => buildBuildOnlyScript({ id: "a1", name: "w", source: "GIT", gitUrl: "https://git.example/x.git", buildType: "DOCKERFILE", containerPort: 80, env: {}, ...o } as AppSpec, "v1");
    expect(privateImageBuild("docker build x", { appId: "a1", policy, foreignRepos: [] })).toBe("docker build x");
    expect(git({ foreignImageRepos: REPOS })).toContain("due to policy");
    expect(git({ foreignImageRepos: [] })).toBe(git({}));
    for (const buildType of ["STATIC", "NIXPACKS"]) expect([buildType, git({ buildType: buildType as AppSpec["buildType"], foreignImageRepos: REPOS }).includes("docker-image://ghcr.io/acme/api:*")]).toEqual([buildType, true]);
    const compose = (repos?: string[]) => composeImagesSteps((g = "") => `docker compose ${g}`, { forced: false, build: { app: { id: "a1" }, policy, cmd: (g = "") => `docker compose ${g}` }, foreign: { project: "tugra_a1", repos } }).join("\n");
    expect(compose(REPOS)).toContain("due to policy");
    expect(compose([])).toBe(compose());
  });
});
