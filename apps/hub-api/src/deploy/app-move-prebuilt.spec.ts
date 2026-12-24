import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildBuildOnlyScript, buildRecreateDeployScript, buildRollingDeployScript, buildRunScript, parseCommit, type AppSpec } from "./deploy-script";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const base: AppSpec = { id: "abc", source: "GIT", gitUrl: "https://github.com/acme/app.git", gitBranch: "main", buildType: "DOCKERFILE", env: {}, hostPort: null, containerPort: 80 };
const pinned: AppSpec = { ...base, gitCommit: SHA, prebuilt: { version: "mvmove1", sha: SHA, message: "fix: it" } };
const gate = { retries: 1, intervalSec: 1, startPeriodSec: 0 };

describe("AppSpec.prebuilt (an app move's image built before the freeze)", () => {
  it("without it nothing changes: no inspect, no retag, the usual clone + build", () => {
    const s = buildRunScript(base, "dep1");
    expect(s).not.toMatch(/docker image inspect tugra_abc:(?!dep1)/); // no pre-built image looked up (only the build's own size is read)
    expect(s).not.toContain("using the image that was built before the move");
    expect(s).toContain("git clone --depth 1");
    expect(s).toContain("docker build $TUGRA_CGP--build-arg 'BUILDKIT_CACHE_MOUNT_NS=abc' -t tugra_abc:dep1");
  });

  it("every strategy retags the pre-built image instead of cloning first, and keeps the pinned build as the fallback", () => {
    const scripts = {
      hard: buildRunScript(pinned, "dep1"),
      rolling: buildRollingDeployScript(pinned, "dep1", { build: true, probe: { type: "NONE" } as never, soak: { sec: 0 } as never, ...gate } as never),
      recreate: buildRecreateDeployScript(pinned, "dep1", { build: true, prevVersion: null, prevCommit: null, probe: { type: "NONE" } as never, ...gate } as never),
      buildOnly: buildBuildOnlyScript(pinned, "dep1"),
    };
    for (const [name, s] of Object.entries(scripts)) {
      expect(s).toContain("if docker image inspect tugra_abc:mvmove1 >/dev/null 2>&1; then");
      expect(s).toContain("docker tag tugra_abc:mvmove1 tugra_abc:dep1");
      // the retag branch comes first; the clone + build only in the else branch
      const iInspect = s.indexOf("docker image inspect tugra_abc:mvmove1");
      const iElse = s.indexOf("\nelse\n", iInspect);
      const iClone = s.indexOf("git clone");
      expect(iElse).toBeGreaterThan(iInspect);
      expect(iClone).toBeGreaterThan(iElse);
      expect(s).toContain(`checkout '${SHA}'`);
      expect(s.slice(iClone).search(/\nfi(\n|$)/) + iClone).toBeGreaterThan(s.indexOf("docker build $TUGRA_CGP--build-arg 'BUILDKIT_CACHE_MOUNT_NS=abc' -t tugra_abc:dep1"));
      expect(name).toBeTruthy();
    }
  });

  it("the pre-built branch records the pinned commit like a real clone (marker + runtime SOURCE_COMMIT) and drops the move's tag", () => {
    const s = buildRunScript({ ...pinned, sourceCommitMode: "RUNTIME" }, "dep1");
    expect(s).toContain(`TUGRA_C='${SHA}'`);
    expect(s).toContain('echo "TUGRA_COMMIT=$TUGRA_C"');
    expect(s).toContain(`TUGRA_COMMIT_MSG_B64=${Buffer.from("fix: it").toString("base64")}`);
    expect(s).toContain("docker rmi tugra_abc:mvmove1 >/dev/null 2>&1 || true");
    expect(s).toContain("${TUGRA_C:+-e SOURCE_COMMIT=$TUGRA_C}");
  });

  it("a pushing app pushes the retagged image from the deploy", () => {
    const auth = { url: "ghcr.io", user: "bot", token: "tok" };
    const s = buildRunScript({ ...pinned, registryPush: { auth, tag: "ghcr.io/org/tugra_abc:dep1" } }, "dep1");
    const retag = s.indexOf("docker tag tugra_abc:mvmove1 tugra_abc:dep1");
    expect(s.indexOf("docker push 'ghcr.io/org/tugra_abc:dep1'")).toBeGreaterThan(retag);
    expect(s.indexOf("docker push", retag)).toBeLessThan(s.indexOf("\nelse\n", retag)); // pushed in the retag branch
  });

  it("is ignored for anything but a GIT build, and for a non-hex sha", () => {
    expect(buildRunScript({ ...pinned, source: "IMAGE", image: "nginx" }, "dep1")).not.toContain("mvmove1");
    expect(buildRunScript({ ...pinned, prebuilt: { version: "mvmove1", sha: "x; reboot", message: null } }, "dep1")).not.toContain("mvmove1");
    expect(buildRunScript({ ...pinned, registryPull: { auth: { url: "ghcr.io", user: "u", token: "t" }, ref: "ghcr.io/o/x:1" } }, "dep1")).not.toContain("docker image inspect tugra_abc:mvmove1");
  });

  it("the wrapped script is valid bash", () => {
    for (const s of [buildBuildOnlyScript(pinned, "dep1"), buildRunScript({ ...pinned, buildType: "NIXPACKS" }, "dep1"), buildRunScript({ ...pinned, baseDirectory: "apps/api" }, "dep1")]) {
      const r = spawnSync("bash", ["-n"], { input: s, encoding: "utf8" });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    }
  });

  describe("run for real with a stub docker", () => {
    const dir = mkdtempSync(join(tmpdir(), "prebuilt-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const stub = (present: boolean): { log: string; run: (script: string) => { out: string; status: number | null; calls: string[] } } => {
      const log = join(dir, `calls-${present}.log`);
      writeFileSync(log, "");
      const bin = join(dir, `bin-${present}`);
      spawnSync("mkdir", ["-p", bin]);
      writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${log}\nif [ "$1" = image ] && [ "$2" = inspect ]; then exit ${present ? 0 : 1}; fi\nexit 0\n`);
      chmodSync(join(bin, "docker"), 0o755);
      return {
        log,
        run: (script) => {
          const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
          return { out: r.stdout, status: r.status, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
        },
      };
    };

    it("image present: one retag, the commit markers parse to the pinned commit, no clone and no build", () => {
      const r = stub(true).run(buildBuildOnlyScript(pinned, "dep1"));
      expect(r.status).toBe(0);
      expect(r.calls).toEqual(["image inspect tugra_abc:mvmove1", "tag tugra_abc:mvmove1 tugra_abc:dep1", "rmi tugra_abc:mvmove1"]);
      expect(parseCommit(r.out)).toEqual({ sha: SHA, message: "fix: it" });
    });
  });
});
