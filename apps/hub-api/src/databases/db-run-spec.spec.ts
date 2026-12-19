import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDbRunSpecReadScript,
  flagNames,
  hostOfRead,
  liveDiff,
  parseDbRunSpecRead,
  runSpecArgs,
  specDiff,
  specDigest,
  specFromRead,
  validRunSpec,
  withManagedPassword,
  type DbRunSpec,
} from "./db-run-spec";
import { buildDatabaseRunScript } from "./database-script";

const ID = "a".repeat(64);
const ctr = { id: ID, name: "uuid-redis", image: "redis:7.2-alpine" };

const REDIS_ENV_IMAGE = ["PATH=/usr/local/bin:/usr/bin", "REDIS_VERSION=7.2.4"];
const redisCtr = {
  Image: "redis:7.2-alpine",
  Entrypoint: ["docker-entrypoint.sh"],
  Cmd: ["redis-server", "--requirepass", "coolify-pw", "--appendonly", "yes"],
  Env: [...REDIS_ENV_IMAGE, "REDIS_USERNAME=default", "REDIS_PASSWORD=coolify-pw"],
  User: "",
  WorkingDir: "/data",
  Healthcheck: { Test: ["CMD-SHELL", "redis-cli ping"], Interval: 5e9, Timeout: 5e9, Retries: 10 },
};
const redisImg = { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["redis-server"], Env: REDIS_ENV_IMAGE, User: "", WorkingDir: "/data", Healthcheck: null };

const HOST0 = { Id: "c".repeat(64), Hostname: "cccccccccccc", Host: { NetworkMode: "coolify", ShmSize: 67108864, LogConfig: { Type: "json-file", Config: {} } }, Networks: { coolify: { IPAMConfig: null } } };
const read = (c: unknown, i: unknown, mounts: Array<{ type: string; name: string; source: string; destination: string; rw: boolean }> = [], host: unknown = HOST0) => ({ state: "present" as const, ctr: c, img: i, host, mounts });

describe("the run spec of a container", () => {
  it("keeps what the container adds to its image: the command with every flag, the env the image does not set, the health check", () => {
    const r = specFromRead(read(redisCtr, redisImg));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec).toMatchObject({
      v: 1,
      image: "redis:7.2-alpine",
      exec: { entrypoint: ["docker-entrypoint.sh"], cmd: ["redis-server", "--requirepass", "coolify-pw", "--appendonly", "yes"] },
      env: ["REDIS_USERNAME=default", "REDIS_PASSWORD=coolify-pw"],
      health: { test: ["CMD-SHELL", "redis-cli ping"], interval: 5e9, timeout: 5e9, retries: 10 },
    });
    expect(r.spec.user).toBeUndefined();
    expect(r.spec.workdir).toBeUndefined();
    expect(validRunSpec(r.spec)).toBe(true);
  });

  it("records no command at all when the container runs its image's own", () => {
    const r = specFromRead(read({ ...redisCtr, Cmd: ["redis-server"], Healthcheck: null }, redisImg));
    expect(r.ok && r.spec.exec).toBeUndefined();
    expect(r.ok && r.spec.health).toBeUndefined();
  });

  it("keeps read-only mounts (a config file, a certificate) and drops the writable data mounts the volume alias carries", () => {
    const r = specFromRead(
      read(redisCtr, redisImg, [
        { type: "volume", name: "coolify-data", source: "/var/lib/docker/volumes/x", destination: "/data", rw: true },
        { type: "bind", name: "", source: "/data/coolify/databases/u/certs/server.crt", destination: "/var/lib/postgresql/certs/server.crt", rw: false },
        { type: "volume", name: "conf-vol", source: "/var/lib/docker/volumes/y", destination: "/etc/conf", rw: false },
      ]),
    );
    expect(r.ok && r.spec.mounts).toEqual([
      { type: "bind", source: "/data/coolify/databases/u/certs/server.crt", destination: "/var/lib/postgresql/certs/server.crt" },
      { type: "volume", source: "conf-vol", destination: "/etc/conf" },
    ]);
  });

  it("a read that is incomplete, from a replaced container or not valid is never a spec", () => {
    expect(specFromRead(undefined)).toEqual({ ok: false, reason: "absent" });
    expect(specFromRead({ state: "changed", mounts: [] })).toEqual({ ok: false, reason: "changed" });
    expect(specFromRead(read(null, redisImg))).toEqual({ ok: false, reason: "invalid" });
    expect(specFromRead(read({ ...redisCtr, Env: ["not an env line"] }, redisImg))).toEqual({ ok: false, reason: "invalid" });
    expect(specFromRead(read({ ...redisCtr, Cmd: ["a\u0000b"] }, redisImg))).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("applying a spec to the run line", () => {
  const spec = (specFromRead(read(redisCtr, redisImg)) as { ok: true; spec: DbRunSpec }).spec;

  it("passes the entrypoint, the command words and the env exactly as recorded, quoted", () => {
    const a = runSpecArgs(spec, { healthCmdSet: false });
    expect(a.flags).toContain("--entrypoint 'docker-entrypoint.sh'");
    expect(a.flags).toContain("-e 'REDIS_USERNAME=default'");
    expect(a.flags).toContain("--health-cmd 'redis-cli ping'");
    expect(a.flags).toContain("--health-interval=5000000000ns");
    expect(a.command).toEqual(["'redis-server'", "'--requirepass'", "'coolify-pw'", "'--appendonly'", "'yes'"]);
    expect(runSpecArgs({ ...spec, env: ["A=it's"] }, { healthCmdSet: false }).flags).toContain(`-e 'A=it'\\''s'`);
  });

  it("the recorded health check is the check: Tugra's own is never put in its place", () => {
    expect(runSpecArgs(spec, { healthCmdSet: true }).flags).toContain("--health-cmd 'redis-cli ping'");
    const script = buildDatabaseRunScript({ id: "db1", engine: "REDIS", image: "redis:7.2-alpine", port: 6379, credentials: { username: "default", password: "pw", database: "0" }, healthCmd: "redis-cli ping", runSpec: spec });
    const run = script.split("\n").find((l) => l.startsWith("docker run"))!;
    expect(run).not.toContain("--health-interval=30s");
    expect(run).toContain("--health-interval=5000000000ns");
  });

  it("the managed password wins: the redis family's `--requirepass` argument and password variables follow Tugra's stored login", () => {
    const w = withManagedPassword(spec, true, "tugra-pw");
    expect(w.exec?.cmd).toEqual(["redis-server", "--requirepass", "tugra-pw", "--appendonly", "yes"]);
    expect(w.env).toContain("REDIS_PASSWORD=tugra-pw");
    expect(w.env).toContain("REDIS_USERNAME=default");
    expect(withManagedPassword(spec, false, "x")).toBe(spec);
    expect(withManagedPassword({ ...spec, exec: { entrypoint: [], cmd: ["redis-server", "--requirepass=old"] } }, true, "n").exec?.cmd).toEqual(["redis-server", "--requirepass=n"]);
  });

  it("the container Tugra creates runs what Coolify's ran: --appendonly stays, the login is carried (the database's own run script)", () => {
    const script = buildDatabaseRunScript({
      id: "db1",
      engine: "REDIS",
      image: "redis:7.2-alpine@sha256:" + "e".repeat(64),
      port: 6379,
      credentials: { username: "default", password: "coolify-pw", database: "0" },
      runSpec: spec,
    });
    const run = script.split("\n").find((l) => l.startsWith("docker run"))!;
    expect(run).toContain("--entrypoint 'docker-entrypoint.sh'");
    expect(run).toContain("'redis-server' '--requirepass' 'coolify-pw' '--appendonly' 'yes'");
    expect(run).toContain("-e 'REDIS_PASSWORD=coolify-pw'");
    // not Tugra's own command, which has no --appendonly
    expect(run).not.toMatch(/redis-server --requirepass 'coolify-pw'(\s|$)/);
    // without a spec nothing changes
    const plain = buildDatabaseRunScript({ id: "db1", engine: "REDIS", image: "redis:7.2-alpine", port: 6379, credentials: { username: "default", password: "coolify-pw", database: "0" } });
    expect(plain).toContain("redis-server --requirepass 'coolify-pw'");
    expect(plain).not.toContain("--appendonly");
  });

  it("a Postgres spec keeps its -c settings, adds the WAL archive args when PITR is on, and ignores the TLS wrapper and config file Tugra would add", () => {
    const pg: DbRunSpec = { v: 1, image: "postgres:16", env: ["POSTGRES_USER=app", "PGDATA=/var/lib/postgresql/data/pgdata"], exec: { entrypoint: ["docker-entrypoint.sh"], cmd: ["postgres", "-c", "max_connections=300", "-c", "shared_buffers=512MB"] } };
    const base = { id: "p1", engine: "POSTGRES" as const, image: "postgres:16", port: 5432, credentials: { username: "app", password: "pw", database: "app" }, runSpec: pg };
    const plain = buildDatabaseRunScript(base).split("\n").find((l) => l.startsWith("docker run"))!;
    expect(plain).toContain("'postgres' '-c' 'max_connections=300' '-c' 'shared_buffers=512MB'");
    expect(plain).toContain("-e 'PGDATA=/var/lib/postgresql/data/pgdata'");
    const pitr = buildDatabaseRunScript({ ...base, pitr: true, ssl: true, configFile: "x" }).split("\n").find((l) => l.startsWith("docker run"))!;
    expect(pitr).toContain("'max_connections=300'");
    expect(pitr).toContain("archive_mode=on");
    expect(pitr).not.toContain("tugra-ssl");
    expect(pitr).not.toContain("config_file");
  });
});

describe("names of what differs (never values)", () => {
  it("names the options a command sets", () => {
    expect(flagNames(["redis-server", "--requirepass", "secret", "--appendonly", "yes", "--maxmemory", "256mb"])).toEqual(["--appendonly", "--maxmemory", "--requirepass"]);
    expect(flagNames(["postgres", "-c", "max_connections=300", "-c", "shared_buffers=1GB"])).toEqual(["-c max_connections", "-c shared_buffers"]);
    expect(flagNames(["sh", "-c", "redis-server --appendonly yes --save 60 1"])).toEqual(expect.arrayContaining(["--appendonly", "--save"]));
  });

  it("an identical spec differs in nothing; a dropped --appendonly, another value, a changed env, a missing mount are each named", () => {
    const a: DbRunSpec = { v: 1, image: "redis:7", env: ["A=1", "B=2"], exec: { entrypoint: ["e"], cmd: ["redis-server", "--appendonly", "yes", "--maxmemory", "1gb"] }, mounts: [{ type: "bind", source: "/c", destination: "/etc/c" }] };
    expect(specDiff(a, a)).toEqual([]);
    expect(specDiff(a, { ...a, exec: { entrypoint: ["e"], cmd: ["redis-server", "--maxmemory", "1gb"] } })).toEqual(["--appendonly"]);
    expect(specDiff(a, { ...a, exec: { entrypoint: ["e"], cmd: ["redis-server", "--appendonly", "yes", "--maxmemory", "2gb"] } })).toEqual(["--maxmemory"]);
    expect(specDiff(a, { ...a, env: ["A=1"] })).toEqual(["env:B"]);
    expect(specDiff(a, { ...a, mounts: [] })).toEqual(["mount:/etc/c"]);
    expect(specDiff(a, { ...a, exec: undefined })).toEqual(expect.arrayContaining(["entrypoint", "--appendonly", "--maxmemory"]));
    const out = specDiff({ ...a, env: ["A=secret-canary"] }, { ...a, env: ["A=other-canary"] }).join(" ");
    expect(out).not.toMatch(/canary/);
  });

  it("two specs are the same by digest only when everything is", () => {
    const a: DbRunSpec = { v: 1, image: "redis:7", env: ["A=1"] };
    expect(specDigest(a)).toBe(specDigest({ ...a }));
    expect(specDigest(a)).not.toBe(specDigest({ ...a, env: ["A=2"] }));
  });
});

describe("the read script, executed against a fake docker", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dbspec-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const docker = (body: string) => {
    writeFileSync(join(dir, "docker"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, "docker"), 0o755);
  };
  const run = (script: string, env: Record<string, string> = {}) => spawnSync("/bin/sh", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env }, encoding: "utf8" });
  const fake = `
case "$1" in
  inspect) case "$3" in
    *"json .HostConfig"*) printf '%s' "\${HOST_JSON:-}";;
    *"json .Config.Image"*) printf '%s' "$CTR_JSON";;
    *'{{.Name}}'*) echo "/\${CTR_NAME:-${ctr.name}}|\${CTR_IMAGE:-${ctr.image}}";;
    *'{{.Image}}'*) echo sha256:${"c".repeat(64)};;
    *Mounts*|*'{{range .Mounts}}'*) printf '%s\\n' "$MOUNT_LINES";;
  esac;;
  image) printf '%s' "$IMG_JSON";;
esac`;

  it("prints the container's Config as one base64 line per container and reads nothing but through docker inspect", () => {
    const s = buildDbRunSpecReadScript([ctr]);
    expect(s).not.toMatch(/docker\\s+(rm|kill|prune|rmi|run|exec|stop|start|volume)\\b/);
    expect(spawnSync("/bin/sh", ["-n", "-c", s]).status).toBe(0);
    docker(fake);
    const r = run(s, { CTR_JSON: JSON.stringify(redisCtr), IMG_JSON: JSON.stringify(redisImg), HOST_JSON: JSON.stringify(HOST0), MOUNT_LINES: `mount|volume|vol-a|/var/lib/docker/volumes/vol-a|/data|true` });
    const map = parseDbRunSpecRead(r.stdout, [ID])!;
    const got = specFromRead(map.get(ID));
    expect(got.ok && got.spec.exec?.cmd).toContain("--appendonly");
    expect(got.ok && got.spec.env).toContain("REDIS_PASSWORD=coolify-pw");
    // no value is printed in the clear
    expect(r.stdout).not.toMatch(/coolify-pw|appendonly/);
  });

  it("a container that was replaced (another name or image) is `changed`, and a cut output is never parsed", () => {
    docker(fake);
    const r = run(buildDbRunSpecReadScript([ctr]), { CTR_NAME: "other", CTR_JSON: "{}", IMG_JSON: "{}" });
    expect(parseDbRunSpecRead(r.stdout, [ID])!.get(ID)).toMatchObject({ state: "changed" });
    expect(parseDbRunSpecRead("TUGRA_DBSPEC|x|present\n…(truncated)", [ID])).toBeNull();
  });

  it("refuses a recorded container that is not a 64-hex id with a safe name and image before anything runs", () => {
    expect(() => buildDbRunSpecReadScript([{ ...ctr, id: "short" }])).toThrow();
    expect(() => buildDbRunSpecReadScript([{ ...ctr, name: "x; id" }])).toThrow();
    expect(() => buildDbRunSpecReadScript([{ ...ctr, image: "a b" }])).toThrow();
  });
});

describe("how the container runs beyond its command (HostConfig)", () => {
  const CH_HOST = {
    ...HOST0,
    Host: {
      ...HOST0.Host,
      Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }],
      CapAdd: ["SYS_NICE", "IPC_LOCK"],
      ShmSize: 268435456,
      Init: true,
      CpusetCpus: "0",
      CpuShares: 1024,
      Memory: 2147483648,
      MemorySwappiness: 60,
      Sysctls: { "net.core.somaxconn": "1024" },
      LogConfig: { Type: "fluentd", Config: { "fluentd-address": "tcp://127.0.0.1:24224", tag: "db" } },
    },
  };
  const spec = (specFromRead(read(redisCtr, redisImg, [], CH_HOST)) as { ok: true; spec: DbRunSpec }).spec;

  it("records the ulimits, capabilities, shm size, init, cpu pinning, limits, sysctls and the log driver Coolify's container has", () => {
    expect(spec.host).toEqual({
      ulimits: [{ name: "nofile", soft: 262144, hard: 262144 }],
      capAdd: ["IPC_LOCK", "SYS_NICE"],
      shmSize: 268435456,
      init: true,
      cpusetCpus: "0",
      cpuShares: 1024,
      memory: 2147483648,
      memorySwappiness: 60,
      sysctls: { "net.core.somaxconn": "1024" },
      log: { type: "fluentd", opts: { "fluentd-address": "tcp://127.0.0.1:24224", tag: "db" } },
    });
    // docker's own defaults are no setting: a container started with none of these records none
    expect((specFromRead(read(redisCtr, redisImg)) as { ok: true; spec: DbRunSpec }).spec.host).toBeUndefined();
  });

  it("never records a log option that may hold a secret: the container is left out by name instead", () => {
    for (const Config of [{ "splunk-token": "tok-1", "splunk-url": "https://splunk.example.com" }, { "loki-url": "https://user:pw@loki.example.com/push" }]) {
      const s = (specFromRead(read(redisCtr, redisImg, [], { ...HOST0, Host: { ...HOST0.Host, LogConfig: { Type: "splunk", Config } } })) as { ok: true; spec: DbRunSpec }).spec;
      expect(s.host?.log).toBeUndefined();
      expect(s.host?.unsupported).toEqual(["log-opt"]);
      expect(JSON.stringify(s)).not.toMatch(/tok-1|pw@/);
    }
  });

  it("Tugra's container is created with every one of them, and the source's log driver replaces Tugra's log rotation", () => {
    const script = buildDatabaseRunScript({ id: "db1", engine: "CLICKHOUSE", image: "redis:7.2-alpine", port: 8123, credentials: { username: "u", password: "p", database: "d" }, memoryMb: 512, runSpec: spec });
    const run = script.split("\n").find((l) => l.startsWith("docker run"))!;
    for (const f of ["--ulimit 'nofile=262144:262144'", "--cap-add 'SYS_NICE'", "--cap-add 'IPC_LOCK'", "--shm-size 268435456b", "--init", "--cpuset-cpus '0'", "--cpu-shares 1024", "--memory 2147483648b", "--memory-swappiness 60", "--sysctl 'net.core.somaxconn=1024'", "--log-driver 'fluentd'", "--log-opt 'fluentd-address=tcp://127.0.0.1:24224'"]) expect(run).toContain(f);
    expect(run).not.toContain("max-size=10m");
    // the recorded memory comes after Tugra's own limit, so it is the one docker keeps
    expect(run.indexOf("--memory 2147483648b")).toBeGreaterThan(run.indexOf("--memory 512m"));
  });

  it("a fixed IP, GPUs or a shared namespace cannot be reproduced: named, so the database is held back instead of moved without it", () => {
    const h = hostOfRead({ ...HOST0, Host: { ...HOST0.Host, DeviceRequests: [{ Count: -1 }], PidMode: "host" }, Networks: { coolify: { IPAMConfig: { IPv4Address: "10.0.1.5" } } } });
    expect(h?.unsupported).toEqual(["gpus", "ip", "pid"]);
    const r = specFromRead(read(redisCtr, redisImg, [], { ...HOST0, Networks: { coolify: { IPAMConfig: { IPv4Address: "10.0.1.5" } } } }));
    expect(r.ok && specDiff(r.spec, r.spec)).toEqual(["ip"]);
  });

  it("a HostConfig with a value that is no plain word is not a spec (nothing built from it reaches a shell)", () => {
    expect(specFromRead(read(redisCtr, redisImg, [], { ...HOST0, Host: { ...HOST0.Host, CapAdd: ["SYS_ADMIN; id"] } }))).toEqual({ ok: false, reason: "invalid" });
    expect(specFromRead({ state: "present", ctr: redisCtr, img: redisImg, mounts: [] })).toEqual({ ok: false, reason: "invalid" });
    expect(validRunSpec({ ...spec, host: { ...spec.host, capAdd: ["a b"] } })).toBe(false);
  });
});

describe("TLS files and the live env", () => {
  it("keeps Coolify's TLS certificate and key (writable binds of the exact files) and its CA, so verify-full clients keep trusting the server", () => {
    const r = specFromRead(
      read(redisCtr, redisImg, [
        { type: "volume", name: "pg-data", source: "/var/lib/docker/volumes/pg-data/_data", destination: "/var/lib/postgresql/data", rw: true },
        { type: "bind", name: "", source: "/data/coolify/databases/u1/ssl/server.crt", destination: "/var/lib/postgresql/certs/server.crt", rw: true },
        { type: "bind", name: "", source: "/data/coolify/databases/u1/ssl/server.key", destination: "/var/lib/postgresql/certs/server.key", rw: true },
        { type: "bind", name: "", source: "/data/coolify/ssl/coolify-ca.crt", destination: "/etc/ssl/certs/coolify-ca.crt", rw: false },
      ]),
    ) as { ok: true; spec: DbRunSpec };
    expect(r.spec.mounts).toEqual([
      { type: "bind", source: "/data/coolify/databases/u1/ssl/server.crt", destination: "/var/lib/postgresql/certs/server.crt", rw: true },
      { type: "bind", source: "/data/coolify/databases/u1/ssl/server.key", destination: "/var/lib/postgresql/certs/server.key", rw: true },
      { type: "bind", source: "/data/coolify/ssl/coolify-ca.crt", destination: "/etc/ssl/certs/coolify-ca.crt" },
    ]);
    const flags = runSpecArgs(r.spec, {}).flags;
    expect(flags).toContain("-v '/data/coolify/databases/u1/ssl/server.key:/var/lib/postgresql/certs/server.key'");
    expect(flags).toContain("-v '/data/coolify/ssl/coolify-ca.crt:/etc/ssl/certs/coolify-ca.crt:ro'");
  });

  it("the live env wins over the env the import wrote: the recorded variables come after the record's own", () => {
    const spec = (specFromRead(read(redisCtr, redisImg)) as { ok: true; spec: DbRunSpec }).spec;
    const script = buildDatabaseRunScript({ id: "db1", engine: "REDIS", image: "redis:7.2-alpine", port: 6379, credentials: { username: "default", password: "coolify-pw", database: "0" }, env: { REDIS_USERNAME: "imported" }, runSpec: spec });
    const run = script.split("\n").find((l) => l.startsWith("docker run"))!;
    expect(run.indexOf("-e 'REDIS_USERNAME=default'")).toBeGreaterThan(run.indexOf("-e 'REDIS_USERNAME=imported'"));
  });
});

describe("the verdict compares Tugra's RUNNING container with Coolify's, not the record with itself", () => {
  const coolify = (specFromRead(read(redisCtr, redisImg, [], { ...HOST0, Host: { ...HOST0.Host, Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }] } })) as { ok: true; spec: DbRunSpec }).spec;
  const tugraCtr = { ...redisCtr, Entrypoint: ["docker-entrypoint.sh"], Healthcheck: { Test: ["CMD-SHELL", "redis-cli ping"], Interval: 5e9, Timeout: 5e9, Retries: 10 } };

  it("the same container is the same", () => {
    const tugra = (specFromRead(read(tugraCtr, redisImg, [], { ...HOST0, Id: "d".repeat(64), Hostname: "dddddddddddd", Host: { ...HOST0.Host, NetworkMode: "tugra-db", LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } }, Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }] } })) as { ok: true; spec: DbRunSpec }).spec;
    expect(liveDiff(coolify, tugra)).toEqual([]);
  });

  it("a ulimit, a variable or a check that is not there is named (never a value)", () => {
    const tugra = (specFromRead(read({ ...tugraCtr, Env: [...REDIS_ENV_IMAGE, "REDIS_USERNAME=other", "REDIS_PASSWORD=coolify-pw"], Healthcheck: { Test: ["CMD-SHELL", "true"], Interval: 3e10 } }, redisImg, [], HOST0)) as { ok: true; spec: DbRunSpec }).spec;
    const d = liveDiff(coolify, tugra);
    expect(d).toEqual(["env:REDIS_USERNAME", "healthcheck", "ulimit:nofile"]);
    expect(d.join(" ")).not.toMatch(/other|coolify-pw/);
  });

  it("an exec-form check is the same as the quoted shell form docker run gives it; the login variables Tugra sets are not a difference", () => {
    const c = { ...coolify, health: { test: ["CMD", "pg_isready", "-U", "app"], interval: 5e9 } };
    const t = { ...coolify, health: { test: ["CMD-SHELL", "'pg_isready' '-U' 'app'"], interval: 5e9 }, env: [...coolify.env, "POSTGRES_DB=app"] };
    expect(liveDiff(c, t, ["POSTGRES_DB"])).toEqual([]);
    expect(liveDiff(c, t)).toEqual(["env:POSTGRES_DB"]);
  });
});

describe("a CMD-SHELL check of more than one string (Coolify's redis: [CMD-SHELL, redis-cli, ping])", () => {
  const coolify = ["CMD-SHELL", "redis-cli", "ping"];
  it("is carried as the same sh -c call docker runs, and Tugra's container built from it compares the same", async () => {
    const { healthShellCmd } = await import("./db-run-spec");
    const cmd = healthShellCmd(coolify);
    expect(cmd).toBe("sh -c 'redis-cli' 'ping'");
    const base = { env: [], health: { test: coolify, interval: 15e9, timeout: 5e9, startPeriod: 5e9, retries: 5 } } as never;
    const tugra = { env: [], health: { test: ["CMD-SHELL", cmd], interval: 15e9, timeout: 5e9, startPeriod: 5e9, retries: 5 } } as never;
    expect(specDiff(base, tugra)).not.toContain("healthcheck");
    // the old joined form runs `redis-cli ping`, which is not what Coolify's check runs: still a difference
    const joined = { env: [], health: { test: ["CMD-SHELL", "redis-cli ping"], interval: 15e9, timeout: 5e9, startPeriod: 5e9, retries: 5 } } as never;
    expect(specDiff(base, joined)).toContain("healthcheck");
    expect(runSpecArgs(base, {}).flags).toContain(`--health-cmd 'sh -c '\\''redis-cli'\\'' '\\''ping'\\'''`);
  });
  it("runs exactly what docker runs for the recorded check (the extra strings are positional parameters, not words)", async () => {
    const { healthShellCmd } = await import("./db-run-spec");
    const dir = mkdtempSync(join(tmpdir(), "hc-"));
    try {
      writeFileSync(join(dir, "redis-cli"), '#!/bin/sh\necho "args:$*"\n');
      chmodSync(join(dir, "redis-cli"), 0o755);
      const env = { ...process.env, PATH: `${dir}:/usr/bin:/bin` };
      // docker: sh -c <test[1]> <test[2..]>
      const docker = spawnSync("/bin/sh", ["-c", coolify[1], ...coolify.slice(2)], { env, encoding: "utf8" }).stdout;
      // Tugra: --health-cmd X runs sh -c X
      const tugra = spawnSync("/bin/sh", ["-c", healthShellCmd(coolify)], { env, encoding: "utf8" }).stdout;
      expect(tugra).toBe(docker);
      expect(docker).toBe("args:\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a MariaDB 11 container taken over in place", () => {
  // MariaDB 11 images ship `mariadb`/`mariadb-admin` (no `mysql*` names) and a `healthcheck.sh` the compose files of Coolify use
  const MARIA_ENV_IMAGE = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "GOSU_VERSION=1.17", "MARIADB_VERSION=1:11.4.4+maria~ubu2404"];
  const mariaCtr = {
    Image: "mariadb:11.4",
    Entrypoint: ["docker-entrypoint.sh"],
    Cmd: ["mariadbd", "--character-set-server=utf8mb4", "--max-connections=500"],
    Env: [...MARIA_ENV_IMAGE, "MARIADB_ROOT_PASSWORD=root-pw", "MARIADB_USER=app", "MARIADB_PASSWORD=app-pw", "MARIADB_DATABASE=shop"],
    User: "",
    WorkingDir: "",
    Healthcheck: { Test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"], Interval: 10e9, Timeout: 5e9, Retries: 3 },
  };
  const mariaImg = { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["mariadbd"], Env: MARIA_ENV_IMAGE, User: "", WorkingDir: "", Healthcheck: null };
  const mounts = [
    { type: "volume", name: "coolify-mariadb-data", source: "/var/lib/docker/volumes/m", destination: "/var/lib/mysql", rw: true },
    { type: "bind", name: "", source: "/data/coolify/databases/m/custom.cnf", destination: "/etc/mysql/conf.d/custom.cnf", rw: false },
  ];
  const spec = (() => {
    const r = specFromRead(read(mariaCtr, mariaImg, mounts));
    if (!r.ok) throw new Error("not a spec");
    return r.spec;
  })();

  it("records the server flags, the login the container was given, its own health check and the config file, not the data directory", () => {
    expect(spec).toMatchObject({
      image: "mariadb:11.4",
      exec: { entrypoint: ["docker-entrypoint.sh"], cmd: ["mariadbd", "--character-set-server=utf8mb4", "--max-connections=500"] },
      env: ["MARIADB_ROOT_PASSWORD=root-pw", "MARIADB_USER=app", "MARIADB_PASSWORD=app-pw", "MARIADB_DATABASE=shop"],
      health: { test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"], interval: 10e9, timeout: 5e9, retries: 3 },
      mounts: [{ type: "bind", source: "/data/coolify/databases/m/custom.cnf", destination: "/etc/mysql/conf.d/custom.cnf" }],
    });
    expect(validRunSpec(spec)).toBe(true);
  });

  it("the container Tugra creates runs mariadbd with the same flags and checks its health with the image's own healthcheck.sh", () => {
    const script = buildDatabaseRunScript({
      id: "db1",
      engine: "MARIADB",
      image: "mariadb:11.4@sha256:" + "e".repeat(64),
      port: 3306,
      credentials: { username: "app", password: "app-pw", database: "shop", rootPassword: "root-pw" },
      runSpec: spec,
    });
    const run = script.split("\n").find((l) => l.startsWith("docker run"))!;
    expect(run).toContain("'mariadbd' '--character-set-server=utf8mb4' '--max-connections=500'");
    const health = /--health-cmd (.+?) --health-interval/.exec(run)?.[1] ?? "";
    expect(health).toContain("healthcheck.sh");
    expect(health).toContain("--innodb_initialized");
    expect(run).toContain("--health-retries=3");
    expect(run).toContain("-e 'MARIADB_ROOT_PASSWORD=root-pw'");
    expect(run).toContain("/etc/mysql/conf.d/custom.cnf");
    // the data directory is Tugra's volume at the image's own path
    expect(run).toMatch(/:\/var\/lib\/mysql/);
    // never the old `mysql*` client names a MariaDB 11 image no longer has
    expect(run).not.toMatch(/\bmysqladmin\b/);
  });

  it("a Tugra container that lost a server flag or the health check is named, never with its value", () => {
    const tugra: DbRunSpec = { ...spec, exec: { entrypoint: ["docker-entrypoint.sh"], cmd: ["mariadbd", "--character-set-server=utf8mb4"] }, health: undefined };
    const diff = liveDiff(spec, tugra);
    expect(diff).toEqual(expect.arrayContaining(["--max-connections", "healthcheck"]));
    expect(diff.join(" ")).not.toMatch(/500|root-pw|app-pw/);
    expect(liveDiff(spec, spec)).toEqual([]);
  });
});
