import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLab } from "../backups/testing/db-lab";
import { compareRedis, parseRedisFingerprint, redisFingerprintCommand } from "./db-consistency-redis";
import type { DbSpec } from "../databases/database-script";

/**
 * The Redis check against REAL redis-server processes (skipped where there is no redis-server on the PATH): the Lua digest of every type of
 * key, the deadline classes, the ACL digests. Two servers hold the same snapshot; the script is run through the lab's fake `docker exec`, with a
 * `redis-cli` that talks to the port its container name selects.
 */
const have = spawnSync("redis-server", ["--version"]).status === 0;
const spec = (id: string): DbSpec => ({ id, engine: "REDIS", image: "redis:7", port: 6379, hostPort: null, credentials: { username: "default", password: "pw", database: "0" } });
const PORTS: Record<string, number> = { src1: 36391, dst1: 36392 };

(have ? describe : describe.skip)("Redis consistency check against real servers", () => {
  const procs: ChildProcess[] = [];
  let dir: string;
  const cli = (port: number, ...args: string[]) => spawnSync("redis-cli", ["-p", String(port), "-a", "pw", "--no-auth-warning", ...args], { encoding: "utf8" });
  const start = (name: string, port: number, rdbFrom?: string) => {
    const d = join(dir, name);
    mkdirSync(d, { recursive: true });
    if (rdbFrom) copyFileSync(rdbFrom, join(d, "dump.rdb"));
    procs.push(spawn("redis-server", ["--port", String(port), "--dir", d, "--requirepass", "pw", "--save", "", "--appendonly", "no", "--daemonize", "no"], { stdio: "ignore" }));
    for (let i = 0; i < 50 && cli(port, "PING").stdout.trim() !== "PONG"; i++) spawnSync("sleep", ["0.1"]);
  };
  const fp = (id: string, base: number) => {
    const lab = makeLab();
    lab.bin("redis-cli", `exec redis-cli -p ${PORTS[id]} "$@"`.replace(/^exec redis-cli/, "exec " + process.env.REDIS_CLI_PATH));
    const r = lab.run(redisFingerprintCommand(spec(id), base));
    lab.cleanup();
    return { r, fp: parseRedisFingerprint(r.stdout) };
  };

  beforeAll(() => {
    process.env.REDIS_CLI_PATH = spawnSync("sh", ["-c", "command -v redis-cli"], { encoding: "utf8" }).stdout.trim();
    dir = mkdtempSync(join(tmpdir(), "redis-real-"));
    start("src", PORTS.src1);
    const p = PORTS.src1;
    cli(p, "SET", "s1", "hello");
    cli(p, "RPUSH", "l1", "a", "b", "c");
    cli(p, "SADD", "set1", "z", "y", "x");
    cli(p, "ZADD", "z1", "1", "a", "2", "b");
    cli(p, "HSET", "h1", "f2", "2", "f1", "1");
    cli(p, "XADD", "st1", "1-1", "k", "v");
    cli(p, "XGROUP", "CREATE", "st1", "g1", "0"); // a consumer group with one delivered, unacknowledged entry (its pending list)
    cli(p, "XREADGROUP", "GROUP", "g1", "c1", "COUNT", "1", "STREAMS", "st1", ">");
    cli(p, "SET", "ttl-soon", "v", "PX", "300000"); // within the twenty minutes
    cli(p, "SET", "ttl-late", "v", "EX", "86400");
    cli(p, "ACL", "SETUSER", "svc", "on", ">svcpw", "~svc:*", "+get");
    cli(p, "SAVE");
    start("dst", PORTS.dst1, join(dir, "src", "dump.rdb"));
    cli(PORTS.dst1, "ACL", "SETUSER", "svc", "on", ">svcpw", "~svc:*", "+get");
  });
  afterAll(() => {
    for (const p of procs) p.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  it("two servers holding the same data agree, key of every type, the deadlines and the ACL user included; nothing is printed but sums and digests", () => {
    const base = Date.now();
    const a = fp("src1", base);
    const b = fp("dst1", base);
    expect(a.r.status).toBe(0);
    expect(a.r.stderr).toBe("");
    const out = compareRedis(a.fp, b.fp, base, Date.now());
    expect(out.mismatches).toEqual([]);
    expect(out.summary.rows).toBe(8); // 6 keys without an expiry, one that expires within twenty minutes, one that expires later
    expect(a.fp.users.has("svc")).toBe(true);
    expect(a.fp.users.has("default")).toBe(true); // the default user's policy is compared too (without its password)
    expect(a.r.stdout).not.toContain("hello");
    expect(a.r.stdout).not.toContain("svcpw");
  });

  it("a value changed with the count kept, a key lost, a deadline moved far, and a lost ACL user are all found", () => {
    const base = Date.now();
    const a = fp("src1", base);
    cli(PORTS.dst1, "SET", "s1", "CHANGED");
    expect(compareRedis(a.fp, fp("dst1", base).fp, base, Date.now()).mismatches[0]).toContain("their content differs");
    cli(PORTS.dst1, "SET", "s1", "hello");
    cli(PORTS.dst1, "DEL", "set1");
    expect(compareRedis(a.fp, fp("dst1", base).fp, base, Date.now()).ok).toBe(false);
    cli(PORTS.dst1, "SADD", "set1", "z", "y", "x");
    cli(PORTS.dst1, "EXPIRE", "ttl-late", "172800");
    expect(compareRedis(a.fp, fp("dst1", base).fp, base, Date.now()).mismatches).toContain("keys that expire later: their deadlines differ");
    cli(PORTS.dst1, "EXPIRE", "ttl-late", "86400");
    cli(PORTS.dst1, "ACL", "DELUSER", "svc");
    expect(compareRedis(a.fp, fp("dst1", base).fp, base, Date.now()).mismatches).toContain("ACL user svc is missing on the copy");
  });

  it("r2: a stream's consumer groups and pending deliveries are part of its digest", () => {
    const base = Date.now();
    const a = fp("src1", base);
    cli(PORTS.dst1, "XACK", "st1", "g1", "1-1"); // the delivery was acknowledged on the copy only
    // (what the tests above did to the copy's deadlines and its svc user is not what this one is about)
    const streamOnly = (m: string[]) => m.filter((x) => !x.includes("expire later") && !x.includes("ACL user svc"));
    const lost = compareRedis(a.fp, fp("dst1", base).fp, base, Date.now());
    expect(lost.ok).toBe(false);
    expect(lost.mismatches[0]).toContain("their content differs");
    cli(PORTS.dst1, "XGROUP", "DESTROY", "st1", "g1");
    expect(compareRedis(a.fp, fp("dst1", base).fp, base, Date.now()).ok).toBe(false);
    // put it back as it was (a group at 0, one delivery to c1) and the copy agrees again
    cli(PORTS.dst1, "XGROUP", "CREATE", "st1", "g1", "0");
    cli(PORTS.dst1, "XREADGROUP", "GROUP", "g1", "c1", "COUNT", "1", "STREAMS", "st1", ">");
    expect(streamOnly(compareRedis(a.fp, fp("dst1", base).fp, base, Date.now()).mismatches)).toEqual([]);
  });

  it("a key that expired between the two reads may be missing, once its minute is over; before that it may not", () => {
    const base = Date.now();
    const a = fp("src1", base);
    cli(PORTS.dst1, "ACL", "SETUSER", "svc", "on", ">svcpw", "~svc:*", "+get");
    cli(PORTS.dst1, "DEL", "ttl-soon");
    const b = fp("dst1", base);
    expect(compareRedis(a.fp, b.fp, base, base + 60_000).ok).toBe(false); // the key's minute (4, a 300 s deadline) is not over yet
    expect(compareRedis(a.fp, b.fp, base, base + 6 * 60_000).mismatches.filter((m) => m.includes("minute"))).toEqual([]);
  });

  it("r2: the default user's policy (not its password) is compared; a copy that lets it do more is found", () => {
    const base = Date.now();
    const a = fp("src1", base);
    cli(PORTS.dst1, "ACL", "SETUSER", "default", "-flushall");
    const out = compareRedis(a.fp, fp("dst1", base).fp, base, Date.now());
    expect(out.mismatches).toContain("ACL user default differs on the copy");
  });
});
