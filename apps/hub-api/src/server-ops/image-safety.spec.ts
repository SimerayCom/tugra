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
import { buildCleanupScript, RETAG_RUNNING_IMAGES } from "./cleanup-script";
import { buildImageRemoveScriptForTags, rollbackVersion } from "../deploy/deploy-script";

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
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["ps -aq --filter name=tugra_", "image prune -f", "builder prune -af --filter until=168h", "builder prune -af --keep-storage 10GB"]);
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
    for (const ok of ["docker rmi tugra_abc:v1", "docker image prune -f", "docker builder prune -af --filter until=1h", "docker rm -f tugra_abc", "docker volume prune -f --filter label=com.docker.volume.anonymous"]) {
      expect(FORCED_IMAGE_REMOVAL.test(ok)).toBe(false);
    }
  });
});

describe("a container's image keeps its name (4 Dec 2026: the engine upgrade dropped second tags)", () => {
  // a fake docker: one Tugra container started as tugra_a:v1 whose tag is gone, one foreign container; logs every call
  const fake = (dir: string, opts: { inUse?: boolean } = {}) =>
    writeFileSync(
      join(dir, "docker"),
      [
        "#!/bin/bash",
        'echo "$*" >> "$LOG"',
        'case "$*" in',
        '  "ps -aq --filter name=tugra_") echo c1; echo c2;;',
        "  \"inspect -f {{.Config.Image}} c1\") echo tugra_a:v1;;",
        "  \"inspect -f {{.Config.Image}} c2\") echo nginx:latest;;",
        "  \"inspect -f {{.Image}} c1\") echo sha256:abc;;",
        '  "image inspect tugra_a:v1") exit 1;;',
        `  "ps -aq --filter ancestor=tugra_a:old") ${opts.inUse ? "echo c1" : "true"};;`,
        "esac",
        "exit 0",
      ].join("\n"),
    );
  const run = (script: string, opts: { inUse?: boolean } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-img-"));
    try {
      fake(dir, opts);
      chmodSync(join(dir, "docker"), 0o755);
      const log = join(dir, "log");
      writeFileSync(log, "");
      const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}`, LOG: log }, encoding: "utf8" });
      return { status: r.status, out: r.stdout, calls: readFileSync(log, "utf8").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("cleanup gives a Tugra container's image its lost tag back, from the container's own image id, and nothing else", () => {
    const r = run(RETAG_RUNNING_IMAGES);
    expect(r.status).toBe(0);
    expect(r.calls).toContain("tag sha256:abc tugra_a:v1");
    expect(r.calls.filter((c) => c.startsWith("tag "))).toHaveLength(1); // the foreign nginx container is left alone
    expect(r.calls.some((c) => /^(rmi|image rm|image prune)/.test(c))).toBe(false);
    expect(r.out).toContain("TUGRA_RETAGGED tugra_a:v1");
  });

  it("keep-N pruning never removes a tag whose image a container uses, and reports it as not removed", () => {
    const used = run(buildImageRemoveScriptForTags("a", ["tugra_a:old"]), { inUse: true });
    expect(used.calls.some((c) => c.startsWith("rmi"))).toBe(false);
    expect(used.status).toBe(1); // the caller keeps its record of the tag
    const free = run(buildImageRemoveScriptForTags("a", ["tugra_a:old"]));
    expect(free.calls).toContain("rmi tugra_a:old");
    expect(free.status).toBe(0);
  });

  it("a rollback to a rollback runs the image that row recorded, not an image named after the row", () => {
    expect(rollbackVersion({ id: "a" }, { id: "rb2", imageTag: "tugra_a:dep1" })).toBe("dep1");
    expect(rollbackVersion({ id: "a" }, { id: "dep1", imageTag: "tugra_a:dep1" })).toBe("dep1");
    expect(rollbackVersion({ id: "a" }, { id: "dep9", imageTag: null })).toBe("dep9");
    expect(rollbackVersion({ id: "a" }, { id: "dep9", imageTag: "tugra_b:x; rm -rf /" })).toBe("dep9"); // another app's or a bad tag: never used
  });
});
