/**
 * Tugra never removes an image a container uses. The in-place takeover keeps the exact images it runs with a pin (a created, never started
 * container of that image); docker itself refuses to remove an image such a container uses UNLESS the removal is forced, or is a blanket
 * `image prune -a` that the owner asked for elsewhere. So: the server cleanup only prunes what docker already protects, and no code of the
 * hub forces an image removal.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCleanupScript } from "./cleanup-script";

const SRC = join(__dirname, "..");

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (p.endsWith(".ts") && !/\.(spec|test|testing)\.ts$/.test(p) && !p.includes(`${join("/", "testing")}/`)) out.push(p);
  }
  return out;
}

/** The code lines of a file: comment lines (`//`, `*`, `/*`) are not commands. */
const codeLines = (src: string): string[] => src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

describe("the server cleanup never removes an image a pin or a container uses", () => {
  const FORCED_IMAGE_REMOVAL = /docker\s+(rmi|image\s+rm)\b[^\n`'"]*(\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force\b)|docker\s+image\s+prune\b[^\n`'"|;]*(\s-[a-zA-Z]*a[a-zA-Z]*\b|\s--all\b)|docker\s+system\s+prune\b/;

  it("the cleanup command only prunes dangling layers and build cache, never `-a`, never a forced or tagged removal", () => {
    for (const volumes of [false, true]) {
      const script = buildCleanupScript({ volumes });
      expect(script).not.toMatch(FORCED_IMAGE_REMOVAL);
      expect(script).not.toMatch(/\brmi\b|image rm|image prune[^;|]*(\s-[a-zA-Z]*a[a-zA-Z]*\b|--all)|system prune/);
      // `image prune -f` only skips docker's confirmation prompt: docker never prunes an image any container (running, stopped, created) uses
      expect(script).toContain("docker image prune -f ||");
    }
  });

  it("runs exactly the docker commands it says (executed against a fake docker): one image prune without -a, one build-cache prune, nothing else about images", () => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-cleanup-"));
    try {
      const log = join(dir, "log");
      writeFileSync(join(dir, "docker"), '#!/bin/bash\necho "$*" >> "$LOG"\nexit 0\n');
      chmodSync(join(dir, "docker"), 0o755);
      writeFileSync(log, "");
      const r = spawnSync("bash", ["-s"], { input: buildCleanupScript({ volumes: false }), env: { PATH: `${dir}:${process.env.PATH}`, LOG: log }, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["image prune -f", "builder prune -af --filter until=168h", "builder prune -af --keep-storage 10GB"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no code of the hub forces an image removal (rmi -f / image rm -f), prunes every unused image (image prune -a) or runs a system prune", () => {
    const hits: string[] = [];
    for (const file of sources(SRC)) {
      for (const line of codeLines(readFileSync(file, "utf8"))) {
        if (FORCED_IMAGE_REMOVAL.test(line)) hits.push(`${file.slice(SRC.length + 1)}: ${line.trim().slice(0, 140)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("the guard itself catches the forbidden forms (so an empty result above means something)", () => {
    for (const bad of ["docker rmi -f abc", "docker rmi --force abc", "docker image rm -f abc", "docker image prune -a -f", "docker image prune -af", "docker image prune --all", "docker system prune -f", "docker rmi -f $(docker images -q)"]) {
      expect(FORCED_IMAGE_REMOVAL.test(bad)).toBe(true);
    }
    for (const ok of ["docker rmi tugra_abc:v1", "docker image prune -f", "docker builder prune -af --filter until=1h", "docker rm -f tugra_abc", "docker volume prune -f"]) {
      expect(FORCED_IMAGE_REMOVAL.test(ok)).toBe(false);
    }
  });
});
