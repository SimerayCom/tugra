import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindGuardSteps, guardPathsOf } from "./bind-guard-script";
import { assertSafeCompose } from "./compose-safety";
import { buildComposeUpScript } from "./compose-script";

const compose = (volumes: string[], envFile?: string) =>
  `services:\n  a:\n    image: x\n${envFile ? `    env_file: ${envFile}\n` : ""}    volumes:\n${volumes.map((v) => `      - "${v}"`).join("\n")}\n`;

describe("guardPathsOf: the host paths Compose will open inside the data folder", () => {
  const DR = "/etc/tugra/compose/abc";
  it("collects bind sources (short and long syntax) and env files, relative or absolute, and nothing else", () => {
    const y = `services:\n  a:\n    image: x\n    env_file:\n      - .env\n      - path: ./conf/app.env\n    volumes:\n      - "./data:/d"\n      - "named:/n"\n      - "${DR}/more:/m:ro"\n      - /var/lib/anon\n      - type: bind\n        source: ./long\n        target: /l\n      - type: volume\n        source: vol\n        target: /v\n      - "/data/elsewhere:/e"\n`;
    expect(guardPathsOf(y, DR)).toEqual([`${DR}/.env`, `${DR}/conf/app.env`, `${DR}/data`, `${DR}/long`, `${DR}/more`]);
  });
});

describe("the agent-side guard (real bash, real symlinks)", () => {
  let dir: string;
  let dr: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-bg-"));
    dr = join(realpathSync(dir), "compose", "abc");
    mkdirSync(join(dr, "data", "sub"), { recursive: true });
    writeFileSync(join(dr, ".env"), "A=1\n");
    writeFileSync(join(dr, "app.env"), "B=2\n");
    mkdirSync(join(dir, "outside"));
    writeFileSync(join(dir, "outside", "secret"), "x\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (paths: string[]) => spawnSync("/bin/bash", ["-c", ["set -e", ...bindGuardSteps(dr, paths.map((p) => join(dr, p))), "echo PASSED"].join("\n")], { encoding: "utf8" });

  it("passes real directories and files, and a path that does not exist yet", () => {
    const r = run(["data", "data/sub", ".env", "app.env", "not-yet/created"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("PASSED");
  });

  it("refuses a bind source that IS a symlink, to a host directory or to a file", () => {
    symlinkSync(join(dir, "outside"), join(dr, "evil"));
    symlinkSync(join(dir, "outside", "secret"), join(dr, "leak.env"));
    for (const p of ["evil", "leak.env"]) {
      const r = run([p]);
      expect(`${p}:${r.status}`).toBe(`${p}:1`);
      expect(r.stdout).toContain("symbolic link");
      expect(r.stdout).not.toContain("PASSED");
      expect(r.stdout).not.toContain(p); // the path is never echoed (it may have come from a variable)
    }
  });

  it("refuses a path that goes THROUGH a symlink somewhere in the middle, existing or not", () => {
    symlinkSync(join(dir, "outside"), join(dr, "data", "link"));
    expect(run(["data/link/deeper"]).status).toBe(1);
    expect(run(["data/link"]).status).toBe(1);
  });

  it("refuses when the data folder itself is a symlink", () => {
    rmSync(join(dr), { recursive: true, force: true });
    symlinkSync(join(dir, "outside"), dr);
    const r = run(["data"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("data folder is missing or is a symbolic link");
  });

  it("a symlink that points back INSIDE the folder is still refused (no symlinks at all below the folder)", () => {
    symlinkSync(join(dr, "data"), join(dr, "alias"));
    expect(run(["alias"]).status).toBe(1);
  });
});

describe("the deploy script carries the guard before compose runs, and the policy keeps env files inside the folder", () => {
  const app = { id: "abc", source: "COMPOSE" as const, env: {}, hostPort: null, containerPort: null };
  it("the up script re-checks each bind source and env file under the data folder before up", () => {
    const s = buildComposeUpScript({ ...app, composeFile: compose(["./data:/d"], ".env") });
    expect(s).toContain("TUGRA_DR='/etc/tugra/compose/abc'");
    expect(s.indexOf("TUGRA_BI=0")).toBeLessThan(s.indexOf("docker compose --progress plain"));
    expect(s).toContain("'data' '.env'".replace("'data' '.env'", "'.env' 'data'"));
  });
  it("a compose with no host path under the folder gets no guard lines", () => {
    expect(buildComposeUpScript({ ...app, composeFile: "services:\n  a:\n    image: x\n" })).not.toContain("TUGRA_DR=");
  });
  it("an absolute env_file outside the app's data folder is refused at deploy time", () => {
    const opts = { dataRoot: "/etc/tugra/compose/abc", project: "tugra_abc" };
    expect(() => assertSafeCompose(compose([], "/mnt/secrets/app.env"), opts)).toThrow(/env_file outside the app's data folder/);
    expect(() => assertSafeCompose(compose([], "/etc/tugra/compose/abc/app.env"), opts)).not.toThrow();
    expect(() => assertSafeCompose(compose([], "./app.env"), opts)).not.toThrow();
  });
});
