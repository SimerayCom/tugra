import { spawnSync } from "node:child_process";
import { buildBuildOnlyScript, buildRecreateDeployScript, buildRollingDeployScript, buildRunScript, type AppSpec } from "./deploy-script";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const ID = `sha256:${"ab".repeat(32)}`;
const base: AppSpec = { id: "abc", source: "GIT", gitUrl: "https://github.com/acme/app.git", gitBranch: "main", buildType: "DOCKERFILE", env: {}, hostPort: null, containerPort: 80 };
const looked: AppSpec = { ...base, checked: { version: "scan-dep1", imageId: ID, commit: { sha: SHA, message: "fix: it" } } };
const gate = { retries: 1, intervalSec: 1, startPeriodSec: 0 };

describe("AppSpec.checked (the image the app's gate looked into)", () => {
  it("every strategy starts exactly that image, and builds or pulls nothing in its place", () => {
    const scripts = [
      buildRunScript(looked, "dep1"),
      buildRollingDeployScript(looked, "dep1", { build: true, probe: { type: "NONE" } as never, soak: { sec: 0 } as never, ...gate } as never),
      buildRecreateDeployScript(looked, "dep1", { build: true, prevVersion: null, prevCommit: null, probe: { type: "NONE" } as never, ...gate } as never),
      buildBuildOnlyScript(looked, "dep1"),
      buildRunScript({ ...looked, source: "IMAGE", image: "nginx:1", checked: { version: "scan-dep1", imageId: ID, commit: null } }, "dep1"),
    ];
    for (const s of scripts) {
      expect(s).toContain(`[ "$(docker image inspect -f '{{.Id}}' tugra_abc:scan-dep1 2>/dev/null)" = '${ID}' ] || {`);
      expect(s).toContain("docker tag tugra_abc:scan-dep1 tugra_abc:dep1");
      expect(s).not.toMatch(/git clone|docker build |docker pull 'nginx/);
      expect(spawnSync("bash", ["-n"], { input: s, encoding: "utf8" }).stderr).toBe("");
    }
    expect(scripts[0]).toContain(`TUGRA_C='${SHA}'`);
    expect(scripts[4]).not.toContain("TUGRA_COMMIT=");
  });

  it("is pushed only now", () => {
    const s = buildRunScript({ ...looked, registryPush: { auth: { url: "ghcr.io", user: "bot", token: "tok" }, tag: "ghcr.io/org/tugra_abc:dep1" } }, "dep1");
    expect(s.indexOf("docker push 'ghcr.io/org/tugra_abc:dep1'")).toBeGreaterThan(s.indexOf("docker tag tugra_abc:scan-dep1 tugra_abc:dep1"));
  });

  it("an image that was carried here or pushed by the build server is used under its own name", () => {
    expect(buildRunScript({ ...looked, prebuilt: { version: "carry-dep1", sha: SHA } }, "dep1")).toContain("docker tag tugra_abc:carry-dep1 tugra_abc:dep1");
    expect(buildRunScript({ ...looked, registryPull: { auth: { url: "ghcr.io", user: "u", token: "t" }, ref: "ghcr.io/o/x:1" } }, "dep1")).not.toContain("scan-dep1");
  });

  it("anything but an image id is refused", () => {
    expect(() => buildRunScript({ ...looked, checked: { version: "scan-dep1", imageId: "x'; reboot", commit: null } }, "dep1")).toThrow(/image id/);
  });
});
