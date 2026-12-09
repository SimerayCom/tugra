import { spawnSync } from "node:child_process";
import { compareRedis, parseRedisFingerprint, redisFingerprintCommand } from "./db-consistency-redis";
import { parseProbe, redisProbeCommand } from "./db-move-preflight-other";
import { parseXferBytes, xferProgressScript } from "./db-transfer-progress";
import { parseProgress, progressProbeLines } from "./xfer-progress";
import type { DbSpec } from "../databases/database-script";

/**
 * The shell the hub sends, run in the images it runs in (real docker, throwaway containers: `--rm`, no named volumes, no network but the
 * default bridge's loopback of the container itself): the Redis check and probe inside the official `redis:7` (Debian, dash, GNU tools) and
 * `redis:7-alpine` (busybox) images, and the byte counter's awk on `debian:bookworm-slim` (mawk, coreutils 9.1 dd) against a REAL dd's
 * progress file. Skipped where docker or the images are missing.
 */
const have = (image: string) => spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" }).status === 0;
const PW = "pw";
const spec = (id: string): DbSpec => ({ id, engine: "REDIS", image: "redis:7", port: 6379, hostPort: null, credentials: { username: "default", password: PW, database: "0" } });
const sh = (cmd: string) => spawnSync("bash", ["-c", cmd], { encoding: "utf8", timeout: 120_000 });

const ready = have("redis:7") && have("redis:7-alpine");
(ready ? describe : describe.skip)("the Redis check and probe inside the real images", () => {
  const names = ["tugra_db_dka", "tugra_db_dkb"];
  const images: Record<string, string> = { tugra_db_dka: "redis:7", tugra_db_dkb: "redis:7-alpine" };
  const cli = (name: string, input: string, ...args: string[]) => spawnSync("docker", ["exec", "-i", "-e", `REDISCLI_AUTH=${PW}`, name, "redis-cli", ...args], { encoding: "utf8", input });
  beforeAll(() => {
    for (const n of names) {
      spawnSync("docker", ["rm", "-f", n]);
      const r = spawnSync("docker", ["run", "-d", "--rm", "--name", n, images[n], "redis-server", "--requirepass", PW, "--save", "", "--appendonly", "no"], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`could not start ${n}: ${r.stderr}`);
    }
    for (const n of names) for (let i = 0; i < 100 && cli(n, "", "PING").stdout.trim() !== "PONG"; i++) spawnSync("sleep", ["0.2"]);
    // the same data in both, spread over three logical databases, one key with a deadline
    for (const n of names) cli(n, ["SET a 1", "SET b 2", "SELECT 3", "SET c 3", "SELECT 9", "SET d 4", "SET e 5 EX 86400"].join("\n") + "\n");
  }, 120_000);
  afterAll(() => {
    for (const n of names) spawnSync("docker", ["rm", "-f", n]);
  });

  const fp = (id: string, base: number) => {
    const r = sh(redisFingerprintCommand(spec(id), base));
    return { r, fp: parseRedisFingerprint(r.stdout) };
  };

  it("the per-database fingerprint runs under dash (redis:7) and busybox (redis:7-alpine), prints sums only, and agrees for the same data", () => {
    const base = Date.now();
    const a = fp("dka", base);
    const b = fp("dkb", base);
    expect(a.r.status).toBe(0);
    expect(b.r.status).toBe(0);
    expect(a.r.stderr).toBe("");
    expect(b.r.stderr).toBe("");
    expect([...a.fp.dbs.keys()]).toEqual([0, 3, 9]);
    const out = compareRedis(a.fp, b.fp, base, Date.now());
    expect(out.mismatches).toEqual([]);
    expect(out.summary.keyspaces).toEqual([{ db: 0, keys: 2 }, { db: 3, keys: 1 }, { db: 9, keys: 2 }]);
    expect(a.r.stdout).not.toMatch(/\bSET\b|value/);
  });

  it("a key only one image's server holds in database 3 is found in either direction, in both images", () => {
    cli("tugra_db_dkb", "SELECT 3\nSET intruder 1\n");
    const base = Date.now();
    const a = fp("dka", base).fp;
    const b = fp("dkb", base).fp;
    for (const [x, y] of [[a, b], [b, a]]) {
      const out = compareRedis(x, y, base, Date.now());
      expect(out.ok).toBe(false);
      expect(out.mismatches.join("\n")).toMatch(/database 3/);
    }
    cli("tugra_db_dkb", "SELECT 3\nDEL intruder\n");
  });

  it("the probe runs under both shells and reads role, replicas, memory settings and the connections", () => {
    for (const n of names) {
      const r = sh(redisProbeCommand(n, "redis-cli", PW));
      expect(r.status).toBe(0);
      const p = parseProbe("REDIS", r.stdout)!;
      expect(p).toMatchObject({ role: "master", replicas: 0, maxmemory: 0, policy: "noeviction", canFence: true, accountsReadable: true, mode: "standalone" });
      expect(p.modules).toBeUndefined();
      expect(p.mounts).toContain("/data"); // the host's own view of the container comes with it
    }
  });
});

(have("debian:bookworm-slim") ? describe : describe.skip)("the byte counters on debian:bookworm-slim (mawk, coreutils dd), against a real dd's progress file", () => {
  /** A real `dd status=progress` that runs for ~3 s and leaves its progress file; then both counters read it. */
  const counted = (script: string): string => {
    const run = [
      `f=/tmp/tugra-xfer.t1.x.progress`,
      `( for i in 1 2 3; do head -c 2000000 /dev/zero; sleep 1; done ) | dd bs=64k status=progress 2>$f >/dev/null`,
      script,
    ].join("\n");
    return spawnSync("docker", ["run", "--rm", "--entrypoint", "bash", "debian:bookworm-slim", "-c", run], { encoding: "utf8", timeout: 120_000 }).stdout;
  };
  it("a finished stage counts its bytes once, whichever counter reads it", () => {
    expect(parseProgress(counted(progressProbeLines("t1").join("\n")))).toBe(6_000_000);
    expect(parseXferBytes(counted(xferProgressScript("t1")))).toBe(6_000_000);
  }, 120_000);
});
