import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argKeysOf, buildBuildOnlyScript, dockerfileArgSteps, shq } from "./deploy-script";

const run = (steps: string[]) => execFileSync("bash", ["-c", ["set -e", ...steps].join("\n")], { encoding: "utf8" });

describe("build args reach a Dockerfile that never declared them (Coolify parity)", () => {
  it("reads the keys of the emitted --build-arg flags, values with quotes included", () => {
    const flags = `--build-arg ${shq("NEXT_PUBLIC_API_URL=https://api.example.com/v1?x='y'")} --build-arg ${shq("VITE_API_URL=https://x")} `;
    expect(argKeysOf(flags)).toEqual(["NEXT_PUBLIC_API_URL", "VITE_API_URL"]);
    expect(argKeysOf("")).toEqual([]);
  });

  it("writes a copy with ARG lines after every FROM (any case), keeps the directive line first, leaves the source alone", () => {
    const d = mkdtempSync(join(tmpdir(), "dfargs-"));
    const src = join(d, "Dockerfile");
    const body = "# syntax=docker/dockerfile:1\nFROM node:22 AS deps\nRUN echo a\nfrom node:22-alpine as builder\nARG KEEP=1\nRUN npm run build\nFROM nginx\nCMD [\"nginx\"]\n";
    writeFileSync(src, body);
    const out = join(d, "out.Dockerfile");
    const log = run(dockerfileArgSteps(src, out, ["NEXT_PUBLIC_API_URL", "VITE_API_URL"]));
    expect(readFileSync(out, "utf8")).toBe(
      "# syntax=docker/dockerfile:1\nFROM node:22 AS deps\nARG NEXT_PUBLIC_API_URL\nARG VITE_API_URL\nRUN echo a\nfrom node:22-alpine as builder\nARG NEXT_PUBLIC_API_URL\nARG VITE_API_URL\nARG KEEP=1\nRUN npm run build\nFROM nginx\nARG NEXT_PUBLIC_API_URL\nARG VITE_API_URL\nCMD [\"nginx\"]\n",
    );
    expect(readFileSync(src, "utf8")).toBe(body);
    expect(log).toContain("declared 2 build argument(s)");
  });

  it("refuses a symlinked Dockerfile and drops a key that is not an identifier", () => {
    const d = mkdtempSync(join(tmpdir(), "dfargs-"));
    writeFileSync(join(d, "real"), "FROM x\n");
    symlinkSync(join(d, "real"), join(d, "Dockerfile"));
    expect(() => run(dockerfileArgSteps(join(d, "Dockerfile"), join(d, "o"), ["A"]))).toThrow();
    const steps = dockerfileArgSteps(join(d, "real"), join(d, "o2"), ["GOOD", "bad;rm -rf /"]);
    run(steps);
    expect(readFileSync(join(d, "o2"), "utf8")).toBe("FROM x\nARG GOOD\n");
  });

  it("a Dockerfile build with build args builds from the copy; without build args the command is unchanged", () => {
    const base = { id: "app1", name: "a", source: "GIT", buildType: "DOCKERFILE", gitUrl: "https://github.com/o/r.git", gitBranch: "main" } as never;
    const withArgs = buildBuildOnlyScript({ ...(base as object), buildArgs: { NEXT_PUBLIC_API_URL: "https://api.example.com" } } as never, "v1", false);
    expect(withArgs).toContain("/etc/tugra/builds/app1.args.Dockerfile");
    expect(withArgs).toMatch(/-f '\/etc\/tugra\/builds\/app1\.args\.Dockerfile'/);
    expect(withArgs).toContain("rm -f '/etc/tugra/builds/app1.args.Dockerfile'");
    const without = buildBuildOnlyScript(base, "v1", false);
    expect(without).not.toContain(".args.Dockerfile");
  });
});
