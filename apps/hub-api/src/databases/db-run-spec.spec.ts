import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDbRunSpecReadScript,
  flagNames,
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

const read = (c: unknown, i: unknown, mounts: Array<{ type: string; name: string; source: string; destination: string; rw: boolean }> = []) => ({ state: "present" as const, ctr: c, img: i, mounts });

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

  it("a health check Tugra's record sets itself is not overridden", () => {
    expect(runSpecArgs(spec, { healthCmdSet: true }).flags.some((f) => f.startsWith("--health"))).toBe(false);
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
    const r = run(s, { CTR_JSON: JSON.stringify(redisCtr), IMG_JSON: JSON.stringify(redisImg), MOUNT_LINES: `TUGRA_DBSPEC|${ID}|mount|volume|vol-a|/var/lib/docker/volumes/vol-a|/data|true` });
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
