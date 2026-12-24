import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticBuildCommand } from "./static-build";

/** Runs the command with a real shell; npm and corepack only write down that they were called. */
function ran(cmd: string, files: string[] = ["package.json"]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "tugra-sb-"));
  try {
    mkdirSync(join(dir, "bin"));
    for (const b of ["npm", "pnpm", "yarn", "corepack"]) writeFileSync(join(dir, "bin", b), `#!/bin/sh\necho "${b} $*" >> "${dir}/log"\n`, { mode: 0o755 });
    for (const f of files) writeFileSync(join(dir, f), "{}");
    const r = spawnSync("sh", ["-c", cmd], { cwd: dir, encoding: "utf8", env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` } });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    return existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("staticBuildCommand", () => {
  it("installs, then builds, whatever the source left out", () => {
    expect(ran(staticBuildCommand())).toEqual(["npm install", "npm run build --if-present"]);
    expect(ran(staticBuildCommand("npm ci"))).toEqual(["npm ci", "npm run build --if-present"]);
    expect(ran(staticBuildCommand(null, "npm run site"))).toEqual(["npm install", "npm run site"]);
    expect(ran(staticBuildCommand("npm ci", "npm run a; npm run b"))).toEqual(["npm ci", "npm run a", "npm run b"]);
    expect(ran(staticBuildCommand(null, "pnpm build"), ["package.json", "pnpm-lock.yaml"])).toEqual(["corepack enable", "corepack enable", "pnpm install --frozen-lockfile", "pnpm build"]);
    expect(ran(staticBuildCommand(), [])).toEqual([]);
  });

  it("a comment ends with its own command: it does not take the build with it", () => {
    expect(ran(staticBuildCommand("npm ci # it's locked", "npm run site"))).toEqual(["npm ci", "npm run site"]);
    expect(ran(staticBuildCommand("npm ci # locked"))).toEqual(["npm ci", "npm run build --if-present"]);
  });
});
