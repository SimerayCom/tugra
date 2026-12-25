/**
 * A deploy never fails only because a registry refuses a pull while the exact image is on the server: the generated shell is EXECUTED
 * (bash reading the script on stdin, like the agent runs it) against a fake `docker` on PATH.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeUpScript } from "./compose-script";
import { buildComposeGitUpScript } from "./compose-git";
import { buildRunScript, type AppSpec } from "./deploy-script";
import { buildInspectEntrypointScript } from "./service-script";
import { IMAGE_LOCAL_MARK, IMAGE_UNAVAILABLE_MARK, composeRefreshSteps, composeUpGuard, pullOrLocalSteps } from "./image-fallback";

const bashOk = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const d = bashOk ? describe : describe.skip;

// Fake docker. PULL_FAIL: space separated refs whose pull fails (or ALL). LOCAL: refs present on the box. COMPOSE_IMAGES: the pulled services of `compose config`,
// COMPOSE_BUILT: services with a `build:` section that also carry an `image:` name.
// UP_RC: exit code of `compose ... up`. Every call is appended to $LOG.
const FAKE = `#!/bin/bash
echo "$*" >> "$LOG"
case "$1" in
  pull)
    ref="\${@: -1}"
    if [ "$PULL_FAIL" = ALL ] || case " $PULL_FAIL " in *" $ref "*) true;; *) false;; esac; then echo "Error response from daemon: unauthorized: authentication required" >&2; exit 1; fi
    exit 0;;
  image)
    ref="\${@: -1}"
    case " $LOCAL " in *" $ref "*) exit 0;; esac
    exit 1;;
  compose)
    case " $* " in
      *" config "*) [ -n "$CONFIG_FAIL" ] && exit 1
        echo "name: p"; echo "services:"; n=0
        for i in $COMPOSE_BUILT; do n=$((n+1)); printf '  b%s:\\n    build:\\n      context: /src\\n    image: %s\\n    restart: always\\n' "$n" "$i"; done
        for i in $COMPOSE_IMAGES; do n=$((n+1)); printf '  s%s:\\n    image: %s\\n    restart: always\\n' "$n" "$i"; done
        echo "volumes:"; echo "  data:"; echo "    name: p_data"; echo "    image: not-a-service-image"
        exit 0;;
      *" up "*) exit "\${UP_RC:-0}";;
    esac
    exit 0;;
esac
exit 0
`;

d("pull with a local fallback (real bash + fake docker)", () => {
  let dir: string;
  let log: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-imgfb-"));
    log = join(dir, "log");
    writeFileSync(join(dir, "docker"), FAKE);
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string, env: Record<string, string> = {}) => {
    writeFileSync(log, "");
    const r = spawnSync("bash", ["-s"], { input: script, env: { PATH: `${dir}:${process.env.PATH}`, LOG: log, ...env }, encoding: "utf8" });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, log: readFileSync(log, "utf8") };
  };
  const REF = "minio/minio:RELEASE.2025-04-22T22-12-26Z";

  describe("an IMAGE ref", () => {
    const script = ["set -e", ...pullOrLocalSteps(REF, { quiet: true }), "echo DONE"].join("\n");

    it("pulls first and says nothing special when the pull works (an image that CAN be pulled is refreshed as before)", () => {
      const r = run(script, { LOCAL: REF });
      expect(r.status).toBe(0);
      expect(r.log).toContain(`pull -q ${REF}`);
      expect(r.out).not.toContain(IMAGE_LOCAL_MARK);
      expect(r.out).toContain("DONE");
    });

    it("any pull error with the image on the server: carries on with the local copy and names the image in the log", () => {
      const r = run(script, { PULL_FAIL: "ALL", LOCAL: REF });
      expect(r.status).toBe(0);
      expect(r.out).toContain(`${IMAGE_LOCAL_MARK}:`);
      expect(r.out).toContain(REF);
      expect(r.out).toContain("DONE");
      expect(r.out).not.toContain(IMAGE_UNAVAILABLE_MARK);
    });

    it("pull refused and the image not on the server: a specific error, exit 1, nothing after it runs", () => {
      const r = run(script, { PULL_FAIL: "ALL", LOCAL: "other:1" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(`${IMAGE_UNAVAILABLE_MARK}:`);
      expect(r.out).toContain(REF);
      expect(r.out).toMatch(/can no longer be downloaded and is not on this server/);
      expect(r.out).not.toContain("DONE");
    });

    it("checks the local copy by the exact reference, including a pinned repo:tag@sha256 digest", () => {
      const pinned = `${REF}@sha256:${"a".repeat(64)}`;
      const s = ["set -e", ...pullOrLocalSteps(pinned, { quiet: true }), "echo DONE"].join("\n");
      expect(run(s, { PULL_FAIL: "ALL", LOCAL: pinned }).status).toBe(0);
      expect(run(s, { PULL_FAIL: "ALL", LOCAL: REF }).status).toBe(1); // the tag alone is not the pinned image
    });

    it("a Tugra-owned local tag (the exact image a takeover kept) is never pulled: it must be on the server, or the worded error stops the script", () => {
      const local = `localhost/tugra-exact/app-abc:${"5".repeat(12)}`;
      const s = ["set -e", ...pullOrLocalSteps(local, { quiet: true }), "echo DONE"].join("\n");
      expect(s).not.toContain("docker pull");
      const ok = run(s, { LOCAL: local });
      expect(ok.status).toBe(0);
      expect(ok.log).not.toContain("pull");
      expect(ok.out).toContain("DONE");
      const gone = run(s, { LOCAL: "other:1" });
      expect(gone.status).toBe(1);
      expect(gone.out).toContain(`${IMAGE_UNAVAILABLE_MARK}:`);
      expect(gone.out).toContain(local);
      expect(gone.log).not.toContain("pull");
    });

    it("the exit code and the stream of the worded lines can be chosen (a script whose callers read exit 13 and stderr)", () => {
      const s = ["set -e", ...pullOrLocalSteps(REF, { silent: true, exitCode: 13, stderr: true }), "echo DONE"].join("\n");
      const r = run(s, { PULL_FAIL: "ALL", LOCAL: "other:1" });
      expect(r.status).toBe(13);
      expect(r.stdout).not.toContain(IMAGE_UNAVAILABLE_MARK);
      expect(r.out).toContain(IMAGE_UNAVAILABLE_MARK);
      expect(run(s, { PULL_FAIL: "ALL", LOCAL: REF }).status).toBe(0);
    });

    it("an odd reference can never inject shell or reach the log unquoted", () => {
      const evil = "x';touch /tmp/pwn;'";
      const s = pullOrLocalSteps(evil, { quiet: false }).join("\n");
      const r = run(`set -e\n${s}`, { PULL_FAIL: "ALL", LOCAL: "" });
      expect(r.status).toBe(1);
      expect(r.log).not.toContain("touch /tmp/pwn\n");
      expect(() => spawnSync("bash", ["-n"], { input: s })).not.toThrow();
    });
  });

  describe("the deploy scripts use it", () => {
    const app = { id: "abc", source: "IMAGE", image: REF, env: {}, hostPort: null, containerPort: 9000 } as unknown as AppSpec;

    it("an IMAGE deploy pulls through the fallback (marker + exact ref present, order kept: pull, digest, tag)", () => {
      const s = buildRunScript(app, "v1", true);
      expect(s).toContain(`docker pull -q '${REF}'`);
      expect(s).toContain(IMAGE_UNAVAILABLE_MARK);
      expect(s).toContain(IMAGE_LOCAL_MARK);
      expect(s.indexOf("docker pull -q")).toBeLessThan(s.indexOf("TUGRA_DIGEST"));
      expect(s.indexOf("TUGRA_DIGEST")).toBeLessThan(s.indexOf("docker tag"));
    });

    it("the executed IMAGE prep step: registry answers 401, the image is on the box -> the tag is made from the local copy", () => {
      const s = buildRunScript(app, "v1", true);
      // run only the prep part: from the pull up to (and including) the tag
      const start = s.indexOf("if docker pull");
      expect(start).toBeGreaterThan(-1);
      const prep = s.slice(start, s.indexOf("docker tag", start)).split("\n");
      const tagLine = s.slice(s.indexOf("docker tag", start)).split("\n")[0];
      const r = run(["set -e", ...prep, tagLine, "echo TAGGED"].join("\n"), { PULL_FAIL: "ALL", LOCAL: REF });
      expect(r.status).toBe(0);
      expect(r.log).toMatch(/tag minio\/minio:RELEASE\S+ tugra_abc:v1/);
      expect(r.out).toContain("TAGGED");
    });

    it("a rollback that pulls its registry ref and a swarm entrypoint probe use the same fallback", () => {
      const rb = buildRunScript({ ...app, source: "GIT", registryPull: { ref: "ghcr.io/org/tugra_abc:v1" } } as unknown as AppSpec, "v1", true);
      expect(rb).toContain(IMAGE_UNAVAILABLE_MARK);
      expect(buildInspectEntrypointScript("ghcr.io/o/app:1")).toContain(IMAGE_UNAVAILABLE_MARK);
    });
  });

  describe("compose: --pull always (noCache) follows the same rule per image", () => {
    const refresh = (cmd = "docker compose -p p -f f config") => [...composeRefreshSteps(cmd)].join("\n");
    const upCmd = () => "docker compose -p p -f f up -d $TUGRA_PULL --remove-orphans";
    const full = (up: string) => ["set -e", refresh(), up, "echo UP-OK"].join("\n");

    it("every image pulls: --pull always stays, nothing is reported", () => {
      const r = run(full(composeUpStep()), { COMPOSE_IMAGES: "a:1 b:2", LOCAL: "" });
      expect(r.status).toBe(0);
      expect(r.log).toContain("pull -q a:1");
      expect(r.log).toContain("pull -q b:2");
      expect(r.log).toContain("up -d --pull always");
      expect(r.out).not.toContain(IMAGE_LOCAL_MARK);
    });

    it("one image is refused by its registry but on the box: it says so, and `up` no longer tries to pull", () => {
      const r = run(full(composeUpStep()), { COMPOSE_IMAGES: "a:1 minio/minio:old", PULL_FAIL: "minio/minio:old", LOCAL: "minio/minio:old" });
      expect(r.status).toBe(0);
      expect(r.out).toContain(`${IMAGE_LOCAL_MARK}:`);
      expect(r.out).toContain("minio/minio:old");
      expect(r.log).toContain("up -d --remove-orphans");
      expect(r.log).not.toContain("--pull always");
    });

    it("a Tugra-owned local tag of a stack member is never pulled and `up` is not asked to pull it; absent from the box, a failing `up` names it", () => {
      const local = `localhost/tugra-exact/service-s1:${"5".repeat(12)}`;
      const r = run(full(composeUpStep()), { COMPOSE_IMAGES: `a:1 ${local}`, LOCAL: local });
      expect(r.status).toBe(0);
      expect(r.log).toContain("pull -q a:1");
      expect(r.log).not.toContain(`pull -q ${local}`);
      expect(r.log).toContain("up -d --remove-orphans");
      expect(r.log).not.toContain("--pull always");
      const gone = run(full(composeUpStep()), { COMPOSE_IMAGES: local, LOCAL: "", UP_RC: "1" });
      expect(gone.status).toBe(1);
      expect(gone.out).toContain(`${IMAGE_UNAVAILABLE_MARK}:`);
      expect(gone.out).toContain(local);
      expect(gone.log).not.toContain("pull");
    });

    it("an image that cannot be pulled and is not on the box makes a failing `up` name it with the specific error", () => {
      const r = run(full(composeUpStep()), { COMPOSE_IMAGES: "gone/img:1", PULL_FAIL: "ALL", LOCAL: "", UP_RC: "1" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(`${IMAGE_UNAVAILABLE_MARK}:`);
      expect(r.out).toContain("gone/img:1");
      expect(r.out).not.toContain("UP-OK");
    });

    it("a failing `up` for another reason keeps its own exit code and adds no image error", () => {
      const r = run(full(composeUpStep()), { COMPOSE_IMAGES: "a:1", UP_RC: "17" });
      expect(r.status).toBe(17);
      expect(r.out).not.toContain(IMAGE_UNAVAILABLE_MARK);
    });

    it("a built service (build: + image: name) is never pulled, never counted as missing, and never drops --pull always (base images stay refreshed)", () => {
      const r = run(full(composeUpStep()), { COMPOSE_BUILT: "myorg/built:1", COMPOSE_IMAGES: "a:1", PULL_FAIL: "myorg/built:1", LOCAL: "myorg/built:1" });
      expect(r.status).toBe(0);
      expect(r.log).not.toContain("pull -q myorg/built:1");
      expect(r.log).toContain("pull -q a:1");
      expect(r.log).toContain("up -d --pull always");
      expect(r.out).not.toContain(IMAGE_LOCAL_MARK);
      expect(r.log).not.toContain("not-a-service-image");
      // and when the build fails, its image name is not reported as "can no longer be downloaded"
      const f = run(full(composeUpStep()), { COMPOSE_BUILT: "myorg/built:1", PULL_FAIL: "ALL", LOCAL: "", UP_RC: "1" });
      expect(f.status).toBe(1);
      expect(f.out).not.toContain(IMAGE_UNAVAILABLE_MARK);
    });

    it("a name the stack builds is no registry's under any spelling: not pulled, not missing; an `up` that pulls by itself is not asked to either", () => {
      const env = { COMPOSE_BUILT: "built", COMPOSE_IMAGES: "a:1 built:latest docker.io/library/built", PULL_FAIL: "built:latest docker.io/library/built", LOCAL: "built:latest docker.io/library/built" };
      const own = run(full(composeUpStep()), env);
      expect(own.status).toBe(0);
      expect(own.log.split("\n").filter((l) => l.startsWith("pull "))).toEqual(["pull -q a:1"]);
      expect(own.log).toContain("up -d --pull always"); // the script's own `up` pulls nothing: the flag only keeps the base images of the build fresh
      expect(own.out).not.toContain(IMAGE_LOCAL_MARK);
      const adopted = run(["set -e", ...composeRefreshSteps("docker compose -p p -f f config", { upPulls: true }), composeUpStep()].join("\n"), env);
      expect(adopted.status).toBe(0);
      expect(adopted.log).toContain("pull -q a:1");
      expect(adopted.log).toContain("up -d --remove-orphans");
      expect(adopted.log).not.toContain("--pull always");
      const f = run(full(composeUpStep()), { ...env, PULL_FAIL: "ALL", LOCAL: "a:1", UP_RC: "1" });
      expect(f.out).not.toContain(IMAGE_UNAVAILABLE_MARK);
    });

    it("an unreadable stack (config fails) falls back to plain --pull always exactly like before", () => {
      const r = run(full(composeUpStep()), { CONFIG_FAIL: "1", COMPOSE_IMAGES: "a:1" });
      expect(r.status).toBe(0);
      expect(r.log).toContain("up -d --pull always");
    });

    function composeUpStep(): string {
      return composeUpGuard(upCmd());
    }

    it("buildComposeUpScript(noCache) wires it: refresh before `up`, `up` itself pulls nothing, a plain deploy refreshes nothing", () => {
      const compose = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n    restart: unless-stopped", env: {}, hostPort: null, containerPort: null } as unknown as AppSpec;
      const forced = buildComposeUpScript(compose, true);
      expect(forced).toMatch(/ config 2>\/dev\/null \| awk /);
      expect(forced).toContain("$TUGRA_PULL");
      expect(forced.indexOf("TUGRA_IMGS=")).toBeLessThan(forced.indexOf("up -d --pull never"));
      expect(forced).toContain(IMAGE_UNAVAILABLE_MARK);
      const plain = buildComposeUpScript(compose, false);
      expect(plain).not.toContain("--pull always");
      expect(plain).not.toContain("TUGRA_MISSING=");
      expect(() => spawnSync("bash", ["-n"], { input: forced })).not.toThrow();
      expect(spawnSync("bash", ["-n"], { input: forced }).status).toBe(0);
    });

    it("the git-compose force deploy builds without the cache and gets the same refresh", () => {
      const g = { id: "abc", source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null } as unknown as AppSpec;
      const s = buildComposeGitUpScript(g, "a".repeat(64), true);
      expect(s).toContain("TUGRA_IMGS=");
      expect(s).toContain("build ${TUGRA_PULL:+--pull} --no-cache --build-arg ");
      expect(s).toContain("up -d --pull never --force-recreate --remove-orphans");
      expect(s).toContain(IMAGE_UNAVAILABLE_MARK);
      expect(buildComposeGitUpScript(g, "a".repeat(64), false)).not.toContain("TUGRA_MISSING=");
    });
  });
});
