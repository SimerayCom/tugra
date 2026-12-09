import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RedisRealLab, haveRedisServer } from "../backups/testing/redis-real-lab";
import { assessOtherDbMoves, judgeModules, parseProbe, redisModuleTargetLines, redisProbeCommand, type OtherDbFacts } from "./db-move-preflight-other";

/**
 * Rows R5, R6, R11 and R12 of the project-move matrix (Redis section), against REAL servers: the hub's own probe script is run through the
 * lab's `docker exec` into real redis-server processes (replica pairs, a Sentinel, a server with a memory limit and open connections), and for the
 * modules in the official `redis/redis-stack-server` image (Redis 7.2 here has no modules) in a throwaway container. What the probe prints goes
 * through the same parser and rules the preflight uses.
 */
const PW = "pw";

(haveRedisServer() ? describe : describe.skip)("Redis preflight against real servers", () => {
  let rl: RedisRealLab;
  const kids: ChildProcess[] = [];
  beforeEach(() => (rl = new RedisRealLab()));
  afterEach(() => {
    for (const k of kids.splice(0)) k.kill("SIGKILL");
    rl.stop();
  });

  /** The probe, as the preflight runs it on the source server, against the real server of database `id`. */
  const probe = (id: string) => {
    const r = rl.exec(redisProbeCommand(`tugra_db_${id}`, "redis-cli", PW));
    return { r, probe: parseProbe("REDIS", r.stdout) };
  };
  const fact = (name: string, p: ReturnType<typeof parseProbe>, over: Partial<OtherDbFacts> = {}): OtherDbFacts => ({ name, engine: "REDIS", image: "redis:7", configReplicaSet: null, probe: p, ...over });
  const codes = (r: ReturnType<typeof assessOtherDbMoves>) => r.blockers.map((b) => b.code);

  describe("row R11: Sentinel or replica setups say so, clearly, before anything moves", () => {
    it("a plain standalone server passes", () => {
      rl.addServer("solo");
      const { r, probe: p } = probe("solo");
      expect(r.status).toBe(0);
      expect(p).toMatchObject({ role: "master", replicas: 0, canFence: true });
      expect(codes(assessOtherDbMoves([fact("solo", p)], {}))).toEqual([]);
    });

    it("a REAL replica (replicaof) is a blocker; so is its master, which has a replica", () => {
      const master = rl.addServer("master");
      rl.addServer("replica", { args: ["--replicaof", "127.0.0.1", String(master), "--masterauth", PW] });
      for (let i = 0; i < 100 && !/master_link_status:up/.test(rl.run("replica", "INFO", "replication")); i++) spawnSync("sleep", ["0.1"]);
      expect(rl.run("replica", "INFO", "replication")).toContain("master_link_status:up");
      const onReplica = probe("replica").probe!;
      expect(onReplica.role).toBe("slave");
      expect(assessOtherDbMoves([fact("replica", onReplica)], {}).blockers).toEqual([{ code: "db_redis_replication", ref: "replica" }]);
      const onMaster = probe("master").probe!;
      expect(onMaster).toMatchObject({ role: "master", replicas: 1 });
      expect(assessOtherDbMoves([fact("master", onMaster)], {}).blockers).toEqual([{ code: "db_redis_replication", ref: "master" }]);
    });

    it("a REAL Sentinel is a blocker of its own", () => {
      const master = rl.addServer("master");
      const conf = join(rl.lab.dir, "sentinel.conf");
      writeFileSync(conf, `sentinel monitor mymaster 127.0.0.1 ${master} 1\nsentinel auth-pass mymaster ${PW}\n`);
      rl.addServer("sent", { first: [conf, "--sentinel"], noPassword: true });
      const out = rl.exec(redisProbeCommand("tugra_db_sent", "redis-cli", PW));
      const p = parseProbe("REDIS", out.stdout)!;
      expect(p.mode).toBe("sentinel");
      expect(assessOtherDbMoves([fact("sent", p)], {}).blockers).toContainEqual({ code: "db_redis_sentinel", ref: "sent" });
    });
  });

  describe("row R6: maxmemory and the eviction policy", () => {
    const GB = 1024 ** 3;
    it("the live limit and policy are read from the server, and a limit the copy would not get is said", () => {
      rl.addServer("lim", { args: ["--maxmemory", "100mb", "--maxmemory-policy", "allkeys-lru"] });
      const p = probe("lim").probe!;
      expect(p).toMatchObject({ maxmemory: 100 * 1024 * 1024, policy: "allkeys-lru" });
      // set at runtime / by the start command: the config file of the record has nothing about it, the copy starts without
      expect(assessOtherDbMoves([fact("lim", p, { configText: null })], {}).warnings).toContainEqual({ code: "db_redis_memory_not_carried", ref: "lim", bytes: 100 * 1024 * 1024 });
      // the record's config file says the same: carried as it is
      expect(assessOtherDbMoves([fact("lim", p, { configText: "# memory\nmaxmemory 100mb\nmaxmemory-policy allkeys-lru\n" })], {}).warnings).toEqual([]);
      // the file says another size: not what runs now, so the copy would differ
      expect(assessOtherDbMoves([fact("lim", p, { configText: "maxmemory 200mb\nmaxmemory-policy allkeys-lru\n" })], {}).warnings.map((w) => w.code)).toEqual(["db_redis_memory_not_carried"]);
    });

    it("a limit larger than the memory of the new server warns; a smaller one and no limit do not", () => {
      rl.addServer("lim", { args: ["--maxmemory", "8gb"] });
      rl.addServer("nolim");
      const big = probe("lim").probe!;
      const cfg = "maxmemory 8gb\n";
      expect(assessOtherDbMoves([fact("lim", big, { configText: cfg, targetMemBytes: 4 * GB })], {}).warnings).toEqual([{ code: "db_redis_maxmemory_exceeds_target", ref: "lim", bytes: 8 * GB }]);
      expect(assessOtherDbMoves([fact("lim", big, { configText: cfg, targetMemBytes: 16 * GB })], {}).warnings).toEqual([]);
      expect(assessOtherDbMoves([fact("nolim", probe("nolim").probe!, { targetMemBytes: 1 * GB })], {}).warnings).toEqual([]);
    });
  });

  describe("row R12: a published port and the connections on it", () => {
    it("the move report names the database, its published port and how many clients were connected", () => {
      rl.addServer("cache");
      // two real clients, connected and idle (what a worker outside the project looks like to the server)
      for (let i = 0; i < 2; i++) kids.push(spawn(rl.cli, ["-p", String(rl.portOf("cache")), "-a", PW, "--no-auth-warning", "SUBSCRIBE", `chan${i}`], { stdio: "ignore" }));
      for (let i = 0; i < 100 && probe("cache").probe!.clients !== 2; i++) spawnSync("sleep", ["0.1"]);
      const p = probe("cache").probe!;
      expect(p.clients).toBe(2); // the probe's own connection is not counted
      const w = assessOtherDbMoves([fact("cache", p, { hostPort: 6482 })], {}).warnings;
      expect(w).toContainEqual({ code: "db_published_port_writers", ref: "cache|6482|2" });
      // a database that publishes nothing has no outside writers to name
      expect(assessOtherDbMoves([fact("cache", p, { hostPort: null })], {}).warnings.map((x) => x.code)).not.toContain("db_published_port_writers");
    });
  });

  describe("row R5: modules (real redis-stack-server container: Redis 7.2 here loads none)", () => {
    const docker = spawnSync("docker", ["image", "inspect", "redis/redis-stack-server:latest"]).status === 0 && spawnSync("docker", ["image", "inspect", "redis:7"]).status === 0;
    (docker ? it : it.skip)("a source that loaded RedisJSON, RediSearch and RedisBloom: the preflight blocks with their names when the image of the copy has none, and not when it has them", () => {
      const name = "tugra_db_stackrow";
      const run = spawnSync("docker", ["run", "-d", "--rm", "--name", name, "-e", `REDIS_ARGS=--requirepass ${PW}`, "redis/redis-stack-server:latest"], { encoding: "utf8" });
      expect(run.status).toBe(0);
      try {
        for (let i = 0; i < 100 && spawnSync("docker", ["exec", "-e", `REDISCLI_AUTH=${PW}`, name, "redis-cli", "PING"], { encoding: "utf8" }).stdout.trim() !== "PONG"; i++) spawnSync("sleep", ["0.3"]);
        const out = spawnSync("bash", ["-c", redisProbeCommand(name, "redis-cli", PW)], { encoding: "utf8" });
        expect(out.status).toBe(0);
        const p = parseProbe("REDIS", out.stdout)!;
        const names = (p.modules ?? []).map((m) => m.name);
        expect(names).toEqual(expect.arrayContaining(["ReJSON", "search", "bf"]));
        for (const m of p.modules!) expect(m.path).toMatch(/^\/opt\/redis-stack\/lib\/.+\.so$/);
        // the copy's image: plain redis:7 has none of the files
        const onPlain = spawnSync("bash", ["-c", redisModuleTargetLines("redis:7", p.modules!.map((m) => m.path!)).join("\n")], { encoding: "utf8" });
        const missing = judgeModules(p.modules!, p.mounts ?? [], onPlain.stdout)!;
        expect(missing.sort()).toEqual(names.sort());
        const blocked = assessOtherDbMoves([fact("stack", p, { image: "redis:7", missingModules: missing })], {});
        expect(blocked.blockers).toContainEqual({ code: "db_redis_module_unavailable", ref: "stack", codes: missing });
        // the copy would run the stack image itself: nothing is missing
        const onStack = spawnSync("bash", ["-c", redisModuleTargetLines("redis/redis-stack-server:latest", p.modules!.map((m) => m.path!)).join("\n")], { encoding: "utf8" });
        const none = judgeModules(p.modules!, p.mounts ?? [], onStack.stdout)!;
        expect(none).toEqual([]);
        expect(codes(assessOtherDbMoves([fact("stack", p, { image: "redis/redis-stack-server:latest", missingModules: none })], {}))).toEqual([]);
        // an image that could not be asked is said (a warning), never taken for "nothing missing"
        expect(assessOtherDbMoves([fact("stack", p, { missingModules: null })], {}).warnings).toContainEqual({ code: "db_redis_modules_unverified", ref: "stack" });
      } finally {
        spawnSync("docker", ["rm", "-f", name]);
      }
    }, 180_000);

    it("a module file that comes from a mount is not judged against the image; a module with no known file is unverified", () => {
      expect(judgeModules([{ name: "mod", path: "/mods/x.so" }], ["/data", "/mods"], "")).toEqual([]);
      expect(judgeModules([{ name: "mod", path: null }], [], "")).toBeNull();
      expect(judgeModules([{ name: "mod", path: "/opt/x.so" }], [], null)).toBeNull();
      expect(judgeModules([{ name: "mod", path: "/opt/x.so" }], [], "TUGRA_MOD missing /opt/x.so\n")).toEqual(["mod"]);
    });
  });
});

