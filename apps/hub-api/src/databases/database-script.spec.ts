import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pullOrLocalSteps } from "../deploy/image-fallback";
import {
  dataMountFor,
  pgDataLayout,
  pgMajorOfDb,
  pgWantsParentMount,
  buildDatabaseRunScript,
  pgSslWrapper,
  sslHostDir,
  dbConfigHostDir,
  dbConfigPrepareScript,
  supportsConfigFile,
  REDIS_CONFIG_CONTAINER_PATH,
  sslPrepareScript,
  reservedDbEnvKeys,
  buildDbRemoveScript,
  buildDbResetScript,
  parseDbReset,
  buildDbStopScript,
  connectionInfo,
  publicConnectionUri,
  credentialEnv,
  engineCommand,
  enginePort,
  resolveImage, isStandardDbImage,
  supportsBackup,
  walHostDir,
  pgArchiveCommand,
  pgArchiveArgs,
  pgRecoveryTargetTime,
  WAL_CONTAINER_DIR,
  type DbCredentials,
  type DbEngine,
  type DbSpec,
} from "./database-script";

const creds: DbCredentials = { username: "tugra", password: "p@ss", database: "appdb" };

function spec(engine: DbEngine, over: Partial<DbSpec> = {}): DbSpec {
  return {
    id: "db1",
    engine,
    image: resolveImage(engine),
    port: enginePort(engine),
    hostPort: null,
    credentials: creds,
    ...over,
  };
}

describe("database-script — extra engines (Dilim 17)", () => {
  it("resolves images/ports for the 4 new engines", () => {
    expect(resolveImage("MARIADB")).toBe("mariadb:11");
    expect(resolveImage("KEYDB")).toBe("eqalpha/keydb:latest");
    expect(resolveImage("DRAGONFLY")).toBe("docker.dragonflydb.io/dragonflydb/dragonfly:latest");
    expect(resolveImage("CLICKHOUSE")).toBe("clickhouse/clickhouse-server:24");
    expect(enginePort("MARIADB")).toBe(3306);
    expect(enginePort("CLICKHOUSE")).toBe(9000);
  });

  it("maps credentials per engine", () => {
    expect(credentialEnv("MARIADB", creds)).toMatchObject({ MARIADB_ROOT_PASSWORD: "p@ss", MARIADB_USER: "tugra" });
    expect(credentialEnv("CLICKHOUSE", creds)).toMatchObject({ CLICKHOUSE_PASSWORD: "p@ss", CLICKHOUSE_DB: "appdb" });
    expect(credentialEnv("KEYDB", creds)).toEqual({});
    expect(credentialEnv("DRAGONFLY", creds)).toEqual({});
  });

  it("server command per redis-family engine", () => {
    expect(engineCommand("KEYDB", creds)).toContain("keydb-server --requirepass");
    expect(engineCommand("DRAGONFLY", creds)).toContain("--requirepass");
    expect(engineCommand("MARIADB", creds)).toBe("");
  });

  it("connection URIs: redis-family + clickhouse + mariadb (password percent-encoded)", () => {
    expect(connectionInfo(spec("KEYDB")).uri).toBe("redis://:p%40ss@tugra_db_db1:6379");
    expect(connectionInfo(spec("DRAGONFLY")).uri).toBe("redis://:p%40ss@tugra_db_db1:6379");
    expect(connectionInfo(spec("MARIADB")).uri).toBe("mysql://tugra:p%40ss@tugra_db_db1:3306/appdb");
    expect(connectionInfo(spec("CLICKHOUSE")).uri).toBe("clickhouse://tugra:p%40ss@tugra_db_db1:9000/appdb");
  });

  it("supportsBackup: every engine now supported (incl. Dragonfly + ClickHouse)", () => {
    expect(supportsBackup("MARIADB")).toBe(true);
    expect(supportsBackup("KEYDB")).toBe(true);
    expect(supportsBackup("DRAGONFLY")).toBe(true);
    expect(supportsBackup("CLICKHOUSE")).toBe(true);
  });

  it("publishes the names the source answered to as network aliases, and never a reserved or malformed one", () => {
    const s = buildDatabaseRunScript(spec("POSTGRES", { networkAliases: ["kzq3x1m9a0c8v7b6n5l4p2o1", "db.internal", "tugra-evil", "a b; rm -rf /"] }));
    expect(s).toContain("--network tugra-net --label traefik.enable=false --network-alias 'kzq3x1m9a0c8v7b6n5l4p2o1' --network-alias 'db.internal' -v ");
    expect(s).not.toContain("tugra-evil");
    expect(s).not.toContain("rm -rf");
    // a project move's copy keeps answering to the source container's own name; any other tugra_ name stays refused
    const moved = buildDatabaseRunScript(spec("POSTGRES", { networkAliases: ["tugra_db_cmx0mgu720bn3q70194hmfxuw", "tugra_db_x", "tugra_evil_cmx0mgu720bn3q70194hmfxuw"] }));
    expect(moved).toContain("--network-alias 'tugra_db_cmx0mgu720bn3q70194hmfxuw'");
    expect(moved).not.toContain("'tugra_db_x'");
    expect(moved).not.toContain("tugra_evil");
    // no alias: the script is exactly what it was
    expect(buildDatabaseRunScript(spec("POSTGRES", { networkAliases: [] }))).toBe(buildDatabaseRunScript(spec("POSTGRES")));
  });

  it("run script joins tugra-net + volume for a new engine", () => {
    const s = buildDatabaseRunScript(spec("MARIADB"));
    expect(s).toContain("--network tugra-net");
    expect(s).toContain("-v tugra_dbv_db1:/var/lib/mysql");
    expect(s).toContain("mariadb:11");
  });
});

describe("database-script", () => {
  describe("resolveImage / enginePort", () => {
    it("resolves default images and ports per engine", () => {
      expect(resolveImage("POSTGRES")).toBe("postgres:16");
      expect(resolveImage("MYSQL")).toBe("mysql:8");
      expect(resolveImage("REDIS")).toBe("redis:7-alpine");
      expect(resolveImage("MONGO")).toBe("mongo:7");
      expect(resolveImage("POSTGRES", "15")).toBe("postgres:15");
      expect(enginePort("POSTGRES")).toBe(5432);
      expect(enginePort("REDIS")).toBe(6379);
    });
  });

  describe("credentialEnv", () => {
    it("maps credentials to each engine's bootstrap env", () => {
      expect(credentialEnv("POSTGRES", creds)).toMatchObject({ POSTGRES_PASSWORD: "p@ss", POSTGRES_DB: "appdb" });
      expect(credentialEnv("MYSQL", creds)).toMatchObject({ MYSQL_ROOT_PASSWORD: "p@ss", MYSQL_USER: "tugra" });
      expect(credentialEnv("MONGO", creds)).toMatchObject({ MONGO_INITDB_ROOT_PASSWORD: "p@ss" });
      expect(credentialEnv("REDIS", creds)).toEqual({});
    });
  });

  describe("reservedDbEnvKeys", () => {
    it("reserves the credential keys PLUS the image's auth-override vars", () => {
      const pg = reservedDbEnvKeys("POSTGRES");
      expect(pg.has("POSTGRES_PASSWORD")).toBe(true); // credential key
      expect(pg.has("POSTGRES_HOST_AUTH_METHOD")).toBe(true); // disables password auth
      expect(pg.has("POSTGRES_PASSWORD_FILE")).toBe(true); // re-sources the password
      expect(pg.has("TZ")).toBe(false); // a legitimate var stays allowed
      expect(reservedDbEnvKeys("MYSQL").has("MYSQL_RANDOM_ROOT_PASSWORD")).toBe(true);
      expect(reservedDbEnvKeys("MARIADB").has("MYSQL_ALLOW_EMPTY_PASSWORD")).toBe(true); // mariadb honours MYSQL_*
      expect(reservedDbEnvKeys("MONGO").has("MONGO_INITDB_ROOT_PASSWORD_FILE")).toBe(true);
      expect(reservedDbEnvKeys("CLICKHOUSE").has("CLICKHOUSE_SKIP_USER_SETUP")).toBe(true);
      // Redis-family carry auth via server args, not env — nothing to reserve.
      expect(reservedDbEnvKeys("REDIS").size).toBe(0);
    });
  });

  describe("engineCommand", () => {
    it("passes the password to redis via --requirepass; empty for others", () => {
      expect(engineCommand("REDIS", creds)).toContain("--requirepass");
      expect(engineCommand("POSTGRES", creds)).toBe("");
    });
    it("R31: a copy of a Coolify Redis / KeyDB runs with --appendonly yes after the password; a config file decides on its own; off = byte-identical", () => {
      expect(engineCommand("REDIS", creds, { appendOnly: true })).toBe(`${engineCommand("REDIS", creds)} --appendonly yes`);
      expect(engineCommand("KEYDB", creds, { appendOnly: true })).toBe(`${engineCommand("KEYDB", creds)} --appendonly yes`);
      expect(engineCommand("REDIS", creds, { appendOnly: true, configFile: true })).not.toContain("--appendonly");
      expect(engineCommand("POSTGRES", creds, { appendOnly: true })).toBe("");
      const on = buildDatabaseRunScript(spec("REDIS", { appendOnly: true }));
      expect(on).toMatch(/redis-server --requirepass '[^']*' --appendonly yes/);
      expect(buildDatabaseRunScript(spec("REDIS", { appendOnly: false }))).toBe(buildDatabaseRunScript(spec("REDIS")));
      expect(buildDatabaseRunScript(spec("REDIS", { appendOnly: true, configFile: "appendonly yes\n" }))).not.toContain("--appendonly");
    });
  });

  describe("buildDatabaseRunScript", () => {
    it("joins tugra-net, mounts a named volume, no traefik/domain", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES"));
      expect(s).toContain("docker network create tugra-net");
      expect(s).toContain("--network tugra-net");
      expect(s).toContain("-v tugra_dbv_db1:/var/lib/postgresql/data");
      expect(s).toContain("--name tugra_db_db1");
      expect(s).toContain("-e 'POSTGRES_PASSWORD=p@ss'");
      // the one proxy label is the one that keeps the proxy away, whatever labels a custom image has
      expect(s.replace("--label traefik.enable=false", "")).not.toContain("traefik");
      expect(s).toContain("--label traefik.enable=false");
      expect(s).not.toContain("certresolver");
    });

    it("adds a host port mapping only when requested", () => {
      expect(buildDatabaseRunScript(spec("POSTGRES"))).not.toContain("-p ");
      expect(buildDatabaseRunScript(spec("POSTGRES", { hostPort: 5455 }))).toContain("-p 5455:5432");
    });

    it("caps json-file logs so a chatty database can't fill the host disk", () => {
      expect(buildDatabaseRunScript(spec("POSTGRES"))).toContain("--log-driver json-file --log-opt max-size=10m --log-opt max-file=3");
    });

    it("appends the redis requirepass command after the image", () => {
      const s = buildDatabaseRunScript(spec("REDIS"));
      expect(s).toContain("redis:7-alpine");
      expect(s).toContain("redis-server --requirepass");
    });

    it("injects user env vars (shell-quoted) BEFORE the engine credential env so creds always win", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES", { env: { TZ: "Europe/Istanbul", PGDATA: "/data" } }));
      expect(s).toContain("-e 'TZ=Europe/Istanbul'");
      expect(s).toContain("-e 'PGDATA=/data'");
      // user var appears before the managed credential var (later -e flags win in docker)
      expect(s.indexOf("-e 'TZ=Europe/Istanbul'")).toBeLessThan(s.indexOf("-e 'POSTGRES_PASSWORD=p@ss'"));
    });

    it("shell-quotes a malicious user env value (no injection)", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES", { env: { EVIL: "x'; rm -rf /; '" } }));
      expect(s).toContain("-e 'EVIL=x'\\''; rm -rf /; '\\'''");
    });

    it("emits no user env flags when none are set", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES"));
      // only the single credential block's flags; nothing extra
      expect(s).toContain("-e 'POSTGRES_PASSWORD=p@ss'");
    });

    it("mounts extra volumes under per-database derived names (alongside the managed data volume)", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES", { volumes: [{ name: "cache", path: "/cache" }, { name: "cfg", path: "/etc/x" }] }));
      expect(s).toContain("-v tugra_dbv_db1:/var/lib/postgresql/data"); // managed data volume
      expect(s).toContain("-v tugra_dbv_db1_cache:/cache");
      expect(s).toContain("-v tugra_dbv_db1_cfg:/etc/x");
    });
  });

  describe("buildDbResetScript", () => {
    // a fake docker that keeps its volumes and containers in files
    const FAKE = `#!/bin/sh
echo "$*" >> "$BOX/calls"
case "$*" in "$FAIL"*) [ -n "$FAIL" ] && exit 1;; esac
case "$*" in
  "volume ls -q") cat "$BOX/vols";;
  *".Mountpoint"*) echo /docker/volumes/tugra_dbv_db1/_data;;
  "volume inspect "*" tugra_dbv_db1") cat "$BOX/device";;
  "volume inspect "*) cat "$BOX/devices";;
  "ps -a --filter "*) cat "$BOX/users";;
  "rm -f "*) : > "$BOX/users";;
  "volume rm "*) [ -s "$BOX/users" ] && exit 1; grep -Fxv -- "$3" "$BOX/vols" > "$BOX/v2"; mv "$BOX/v2" "$BOX/vols";;
esac
exit 0
`;
    const run = (o: { vols?: string[]; device?: string; devices?: string[]; users?: string[]; fail?: string } = {}) => {
      const d = mkdtempSync(join(tmpdir(), "db-reset-"));
      try {
        writeFileSync(join(d, "docker"), FAKE);
        chmodSync(join(d, "docker"), 0o755);
        const put = (f: string, l: string[] = []) => writeFileSync(join(d, f), l.map((x) => `${x}\n`).join(""));
        put("vols", o.vols ?? ["tugra_dbv_db1", "tugra_dbv_db1_extra"]);
        put("device", [o.device ?? ""]);
        put("devices", o.devices ?? ["", ""]);
        put("users", o.users ?? ["tugra_db_db1"]);
        const r = spawnSync("sh", ["-c", buildDbResetScript({ id: "db1" })], { env: { PATH: `${d}:/usr/bin:/bin`, BOX: d, FAIL: o.fail ?? "" }, encoding: "utf8" });
        return { result: parseDbReset(r.stdout), vols: readFileSync(join(d, "vols"), "utf8").split("\n").filter(Boolean), calls: readFileSync(join(d, "calls"), "utf8") };
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    };

    it("removes the container and the data volume only, and reports done once the volume is gone", () => {
      expect(run()).toMatchObject({ result: "done", vols: ["tugra_dbv_db1_extra"] });
      expect(run({ vols: ["tugra_dbv_db1_extra"], users: [] }).result).toBe("done"); // a second run after a half-finished one
    });

    it("touches nothing when the volume is an alias, is shared, or Docker does not answer", () => {
      const cases: Array<[Parameters<typeof run>[0], string]> = [
        [{ device: "/var/lib/docker/volumes/abc-data/_data" }, "linked"],
        [{ users: ["tugra_db_db1", "other"] }, "shared"],
        [{ devices: ["", "/docker/volumes/tugra_dbv_db1/_data"] }, "shared"],
        [{ fail: "volume ls" }, "unsure"],
        [{ fail: "volume inspect" }, "unsure"],
        [{ fail: "ps -a" }, "unsure"],
      ];
      for (const [o, want] of cases) {
        const r = run(o);
        expect([r.result, r.vols.length]).toEqual([want, 2]);
        expect(r.calls).not.toMatch(/^(rm|volume rm) /m);
      }
    });

    it("a volume that is still there afterwards is a failure, and so is an answer that was cut", () => {
      expect(run({ fail: "volume rm" })).toMatchObject({ result: "failed" });
      expect(run({ fail: "rm -f" })).toMatchObject({ result: "failed" });
      expect(parseDbReset("")).toBe("failed");
    });
  });

  describe("buildDbRemoveScript", () => {
    it("removes the container and its volume (data dropped) by default", () => {
      const s = buildDbRemoveScript({ id: "db1" });
      expect(s).toContain("docker rm -f tugra_db_db1");
      expect(s).toContain("docker volume rm tugra_dbv_db1");
    });

    it("keeps the data volume when keepVolume is set (only the container is removed)", () => {
      const s = buildDbRemoveScript({ id: "db1" }, { keepVolume: true });
      expect(s).toContain("docker rm -f tugra_db_db1");
      expect(s).not.toContain("docker volume rm");
    });

    it("also removes extra named volumes so a deleted database orphans none", () => {
      const s = buildDbRemoveScript({ id: "db1", volumes: [{ name: "cache", path: "/cache" }] });
      expect(s).toContain("docker volume rm tugra_dbv_db1 ");
      expect(s).toContain("docker volume rm tugra_dbv_db1_cache ");
    });

    it("keepVolume leaves the extra volumes too", () => {
      const s = buildDbRemoveScript({ id: "db1", volumes: [{ name: "cache", path: "/cache" }] }, { keepVolume: true });
      expect(s).not.toContain("docker volume rm");
    });

    it("walSpool: reclaims the host WAL dir only when opted in (byte-identical otherwise)", () => {
      expect(buildDbRemoveScript({ id: "db1" })).not.toContain("/etc/tugra/wal/");
      const s = buildDbRemoveScript({ id: "db1" }, { walSpool: true });
      expect(s).toContain("rm -rf /etc/tugra/wal/db1");
    });

    it("walSpool is a no-op under keepVolume (recreate keeps the WAL)", () => {
      const s = buildDbRemoveScript({ id: "db1" }, { walSpool: true, keepVolume: true });
      expect(s).not.toContain("/etc/tugra/wal/");
    });

    it("walRestore reclaims a replay target's staged-WAL dir only when opted in (byte-identical otherwise)", () => {
      expect(buildDbRemoveScript({ id: "db1" })).not.toContain("wal-restore");
      expect(buildDbRemoveScript({ id: "db1" }, { walRestore: true })).toContain("rm -rf /etc/tugra/wal-restore/db1");
    });
  });

  describe("buildDbStopScript", () => {
    it("is byte-identical to before by default", () => {
      expect(buildDbStopScript({ id: "db1" })).toBe("docker stop tugra_db_db1 2>/dev/null || true");
      expect(buildDbStopScript({ id: "db1" }, {})).toBe("docker stop tugra_db_db1 2>/dev/null || true");
    });
    it("adds a shutdown grace (`-t N`) when asked — the PITR recreate's graceful stop", () => {
      expect(buildDbStopScript({ id: "db1" }, { graceSec: 60 })).toBe("docker stop -t 60 tugra_db_db1 2>/dev/null || true");
      expect(buildDbStopScript({ id: "db1" }, { graceSec: 0 })).toBe("docker stop tugra_db_db1 2>/dev/null || true");
    });
  });

  describe("resource limits + health-check", () => {
    it("adds --memory/--cpus/--health-cmd flags when set", () => {
      const s = buildDatabaseRunScript(
        spec("POSTGRES", { memoryMb: 512, cpus: 0.5, healthCmd: "pg_isready -U tugra || exit 1" }),
      );
      expect(s).toContain("--memory 512m");
      expect(s).toContain("--cpus 0.5");
      expect(s).toContain("--health-cmd 'pg_isready -U tugra || exit 1'");
      expect(s).toContain("--health-interval=30s");
    });

    it("omits limit flags when unset", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES"));
      expect(s).not.toContain("--memory");
      expect(s).not.toContain("--cpus");
      expect(s).not.toContain("--health-cmd");
    });
  });

  describe("connectionInfo", () => {
    it("builds an engine-specific URI with the container name as host", () => {
      expect(connectionInfo(spec("POSTGRES")).uri).toBe("postgresql://tugra:p%40ss@tugra_db_db1:5432/appdb");
      expect(connectionInfo(spec("MYSQL")).uri).toBe("mysql://tugra:p%40ss@tugra_db_db1:3306/appdb");
      expect(connectionInfo(spec("REDIS")).uri).toBe("redis://:p%40ss@tugra_db_db1:6379");
      expect(connectionInfo(spec("MONGO")).uri).toBe("mongodb://tugra:p%40ss@tugra_db_db1:27017");
      expect(connectionInfo(spec("POSTGRES")).internalHost).toBe("tugra_db_db1");
    });
  });

  describe("publicConnectionUri", () => {
    it("swaps the host and port for the server's public address + mapped host port", () => {
      // same encoding as the internal URI, but reachable from outside Tugra's network
      expect(publicConnectionUri(spec("POSTGRES"), "203.0.113.5", 15432)).toBe("postgresql://tugra:p%40ss@203.0.113.5:15432/appdb");
      expect(publicConnectionUri(spec("REDIS"), "203.0.113.5", 16379)).toBe("redis://:p%40ss@203.0.113.5:16379");
      expect(publicConnectionUri(spec("MONGO"), "203.0.113.5", 17017)).toBe("mongodb://tugra:p%40ss@203.0.113.5:17017");
      expect(publicConnectionUri(spec("LIBSQL"), "203.0.113.5", 18080)).toBe("http://203.0.113.5:18080");
    });

    it("brackets an IPv6 literal host", () => {
      expect(publicConnectionUri(spec("POSTGRES"), "2001:db8::1", 15432)).toBe("postgresql://tugra:p%40ss@[2001:db8::1]:15432/appdb");
    });
  });

  describe("LIBSQL (sqld)", () => {
    it("resolves the sqld image + port + defaults", () => {
      expect(resolveImage("LIBSQL")).toBe("ghcr.io/tursodatabase/libsql-server:latest");
      expect(enginePort("LIBSQL")).toBe(8080);
    });

    it("has no credential env and no server command (runs on sqld defaults)", () => {
      expect(credentialEnv("LIBSQL", creds)).toEqual({});
      expect(engineCommand("LIBSQL", creds)).toBe("");
    });

    it("builds a credential-free HTTP connection URI (no built-in auth in v1)", () => {
      expect(connectionInfo(spec("LIBSQL")).uri).toBe("http://tugra_db_db1:8080");
    });

    it("has no dump/restore backup pipeline", () => {
      expect(supportsBackup("LIBSQL")).toBe(false);
    });

    it("runs on the internal network with a persistent volume and no credential -e flags", () => {
      const s = buildDatabaseRunScript(spec("LIBSQL"));
      expect(s).toContain("--network tugra-net");
      expect(s).toContain("tugra_dbv_db1:/var/lib/sqld");
      expect(s).not.toContain("-e "); // no credential env for sqld
    });
  });

  describe("PITR (5.4) — WAL archiving run builder", () => {
    // Frozen pre-slice output. These GOLDENS are the real regression guard for "the PITR layer is inert when
    // off": a `toBe` against the whole script fails on ANY drift (a stray space, a non-filtered "" flag, an
    // ordering change), which a self-comparison or `not.toContain` cannot catch. POSTGRES is the engine PITR
    // targets; REDIS exercises the non-empty engine-command slot (the other place the command token is built).
    const PG_GOLDEN =
      "set -e\n" +
      "docker network create tugra-net 2>/dev/null || true\n" +
      `${pullOrLocalSteps("postgres:16").join("\n")}\n` +
      "docker rm -f tugra_db_db1 2>/dev/null || true\n" +
      "docker run -d --name tugra_db_db1 --restart unless-stopped --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 --network tugra-net --label traefik.enable=false -v tugra_dbv_db1:/var/lib/postgresql/data --cap-drop NET_RAW -e 'POSTGRES_USER=tugra' -e 'POSTGRES_PASSWORD=p@ss' -e 'POSTGRES_DB=appdb' 'postgres:16'\n" +
      "docker ps --filter name=tugra_db_db1 --format '{{.Status}}'";
    const REDIS_GOLDEN =
      "set -e\n" +
      "docker network create tugra-net 2>/dev/null || true\n" +
      `${pullOrLocalSteps("redis:7-alpine").join("\n")}\n` +
      "docker rm -f tugra_db_db1 2>/dev/null || true\n" +
      "docker run -d --name tugra_db_db1 --restart unless-stopped --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 --network tugra-net --label traefik.enable=false -v tugra_dbv_db1:/data --cap-drop NET_RAW 'redis:7-alpine' redis-server --requirepass 'p@ss'\n" +
      "docker ps --filter name=tugra_db_db1 --format '{{.Status}}'";

    it("a database stored on the exact image (postgres:16-alpine@sha256:...) pulls and runs that digest, on any server it is started on", () => {
      const ref = `postgres:16-alpine@sha256:${"b".repeat(64)}`;
      const s = buildDatabaseRunScript({ ...spec("POSTGRES"), image: ref });
      expect(s).toContain(`docker pull '${ref}'`);
      expect(s).toContain(`'${ref}'\n`);
      expect(s).not.toContain("'postgres:16'");
    });

    it("a digest-pinned image the box already has is never pulled again: a registry outage or rate limit cannot fail the start (an in-place switch's downtime window); a tag still is", async () => {
      const ref = `postgres:16-alpine@sha256:${"b".repeat(64)}`;
      const s = buildDatabaseRunScript({ ...spec("POSTGRES"), image: ref });
      expect(s).toContain(`if ! docker image inspect '${ref}' >/dev/null 2>&1; then`);
      expect(s.split("\n").filter((l) => /^docker pull /.test(l))).toEqual([]);
      // a tag may move: it is pulled as before
      expect(buildDatabaseRunScript(spec("POSTGRES"))).toContain("\nif docker pull 'postgres:16'; then\n");
      // executed: with the image present no pull is attempted, with it missing it is
      const { execFileSync } = await import("node:child_process");
      const head = s.slice(s.indexOf("if ! docker image inspect"), s.indexOf("docker rm -f tugra_db_db1"));
      const run = (present: boolean) => execFileSync("bash", ["-c", `docker() { if [ "$1" = image ]; then ${present ? "return 0" : "return 1"}; fi; echo "PULL $*"; }\n${head}`], { encoding: "utf8" });
      expect(run(true)).toBe("");
      expect(run(false)).toBe(`PULL pull ${ref}\n`);
    });

    // executed against a fake docker: a registry that refuses the pull does not stop a start of the image already on the server
    describe("the pull of a database image falls back to the copy on the server", () => {
      const withDocker = async (script: string, o: { pull: boolean; local: string[] }) => {
        const { spawnSync: sp } = await import("node:child_process");
        const body = `docker() { case "$1" in pull) echo "pull $*"; ${o.pull ? "return 0" : "echo refused >&2; return 1"};; image) case " ${o.local.join(" ")} " in *" $3 "*) return 0;; esac; return 1;; *) echo "run $1";; esac; }\n${script}`;
        const r = sp("bash", ["-s"], { input: body, encoding: "utf8" });
        return { status: r.status, out: `${r.stdout}${r.stderr}` };
      };
      const pullPart = (s: string): string => s.slice(s.indexOf("\nif "), s.indexOf("docker rm -f tugra_db_db1")).replace(/^\n/, "");
      it("a tag the registry refuses but the server has: the start goes on and says so", async () => {
        const s = buildDatabaseRunScript(spec("POSTGRES"));
        const r = await withDocker(`set -e\n${pullPart(s)}\necho DONE`, { pull: false, local: ["postgres:16"] });
        expect(r.status).toBe(0);
        expect(r.out).toContain("TUGRA_IMAGE_LOCAL");
        expect(r.out).toContain("DONE");
      });
      it("neither pullable nor on the server: the worded error and exit 1, nothing after it runs", async () => {
        const s = buildDatabaseRunScript(spec("POSTGRES"));
        const r = await withDocker(`set -e\n${pullPart(s)}\necho DONE`, { pull: false, local: [] });
        expect(r.status).toBe(1);
        expect(r.out).toContain("TUGRA_IMAGE_UNAVAILABLE");
        expect(r.out).not.toContain("DONE");
      });
      it("a Tugra-owned local tag is never pulled: on the server it starts, absent it stops with the worded error", async () => {
        const ref = `localhost/tugra-exact/database-db1:${"5".repeat(12)}`;
        const s = buildDatabaseRunScript({ ...spec("POSTGRES"), image: ref });
        expect(s).not.toContain("docker pull");
        const ok = await withDocker(`set -e\n${pullPart(s)}\necho DONE`, { pull: true, local: [ref] });
        expect(ok.status).toBe(0);
        expect(ok.out).not.toContain("pull ");
        expect(ok.out).toContain("DONE");
        const gone = await withDocker(`set -e\n${pullPart(s)}\necho DONE`, { pull: true, local: [] });
        expect(gone.status).toBe(1);
        expect(gone.out).toContain("TUGRA_IMAGE_UNAVAILABLE");
        expect(gone.out).not.toContain("pull ");
      });
    });

    it("is byte-identical to the pre-slice script when pitr is off/undefined (POSTGRES + REDIS goldens)", () => {
      expect(buildDatabaseRunScript(spec("POSTGRES"))).toBe(PG_GOLDEN);
      expect(buildDatabaseRunScript(spec("POSTGRES", { pitr: false }))).toBe(PG_GOLDEN);
      expect(buildDatabaseRunScript(spec("REDIS"))).toBe(REDIS_GOLDEN);
      // ...and the whole WAL layer leaves zero trace on the off-path.
      expect(PG_GOLDEN).not.toContain("archive_mode");
      expect(PG_GOLDEN).not.toContain("/tugra-wal");
      expect(PG_GOLDEN).not.toContain("/etc/tugra/wal");
    });

    it("never arms the WAL archive for another engine: MySQL gets its binary log, one without PITR nothing", () => {
      const mysql = buildDatabaseRunScript(spec("MYSQL", { pitr: true }));
      expect(mysql).toContain("log-bin");
      for (const s of [mysql, buildDatabaseRunScript(spec("MYSQL"))]) expect(s).not.toMatch(/archive_mode|tugra-wal/);
      expect(buildDatabaseRunScript(spec("MYSQL"))).not.toContain("log-bin");
      expect(buildDatabaseRunScript(spec("REDIS", { pitr: true }))).toBe(REDIS_GOLDEN);
    });

    it("on Postgres: mounts the host WAL spool, arms archive_mode, and fixes the mount's owner", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES", { pitr: true }));
      // bind-mount host spool → container dir (NOT a named volume, so the shipper reads it on the host path)
      expect(s).toContain(`-v ${walHostDir("db1")}:${WAL_CONTAINER_DIR}`);
      // spool created + locked down before the container mounts it
      expect(s).toContain("mkdir -p /etc/tugra/wal/db1 && chmod 700 /etc/tugra/wal/db1");
      // archive args ride the engine-command slot
      expect(s).toContain("-c archive_mode=on");
      expect(s).toContain("-c archive_timeout=300");
      expect(s).toContain("archive_command=");
      // postgres runs as its own uid; the root-owned bind is chowned after the container is up
      expect(s).toContain(`docker exec -u root tugra_db_db1 chown postgres:postgres ${WAL_CONTAINER_DIR}`);
    });

    it("archive_command is idempotent (already-archived → exit 0), durable (fsync) and atomic (.part then rename)", () => {
      const cmd = pgArchiveCommand();
      expect(cmd).toContain(`[ -f "${WAL_CONTAINER_DIR}/%f" ] && exit 0`);
      expect(cmd).toContain(`${WAL_CONTAINER_DIR}/%f.part`);
      // the segment is fsync'd BEFORE the rename publishes it — otherwise a power loss could leave a truncated
      // segment the idempotence guard treats as archived forever (silent WAL-chain break).
      expect(cmd).toMatch(/sync "[^"]*%f\.part".*&& mv .*%f\.part.*%f"/);
    });

    it("pgArchiveArgs shell-quotes the archive_command as a single -c token", () => {
      const args = pgArchiveArgs();
      // the command contains spaces/&&/; — it must arrive as ONE quoted arg, never split across -c flags
      expect(args).toContain("-c archive_command='");
      expect(args.match(/-c archive_mode=on/g)).toHaveLength(1);
    });
  });

  describe("PITR replay (5.6) — recovery run builder", () => {
    const T = new Date("2026-11-13T10:20:30.123Z");

    it("is byte-identical to the plain run when recovery is absent/null", () => {
      const base = buildDatabaseRunScript(spec("POSTGRES"));
      expect(buildDatabaseRunScript(spec("POSTGRES", { recovery: null }))).toBe(base);
      expect(base).not.toContain("wal-restore");
      expect(base).not.toContain("restore_command");
    });

    it("on Postgres: mounts the staged WAL read-only and passes ephemeral -c recovery flags (promote at the target, no archiving)", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES", { recovery: { targetTime: T } }));
      expect(s).toContain("-v /etc/tugra/wal-restore/db1:/tugra-wal-restore:ro");
      expect(s).toContain("-c restore_command='test -f \"/tugra-wal-restore/%f\" && cp \"/tugra-wal-restore/%f\" \"%p\"'");
      expect(s).toContain("-c recovery_target_time='2026-11-13 10:20:30.123+00'"); // UTC with an explicit offset
      expect(s).toContain("-c recovery_target_action=promote");
      expect(s).toContain("-c recovery_target_timeline=current");
      expect(s).toContain("-c archive_mode=off");
      expect(s).not.toContain("archive_mode=on"); // a recovering copy never archives, even if pitr were set
      expect(s).not.toContain("/etc/tugra/wal/db1:"); // no archive spool mount
    });

    it("recovery wins over pitr (mutually exclusive) and is ignored for non-Postgres engines", () => {
      const s = buildDatabaseRunScript(spec("POSTGRES", { recovery: { targetTime: T }, pitr: true }));
      expect(s).toContain("recovery_target_time");
      expect(s).not.toContain("archive_mode=on");
      const my = buildDatabaseRunScript(spec("MYSQL"));
      expect(buildDatabaseRunScript(spec("MYSQL", { recovery: { targetTime: T } }))).toBe(my);
    });

    it("pgRecoveryTargetTime formats a Date as UTC with ms and explicit +00 (never a user string)", () => {
      expect(pgRecoveryTargetTime(T)).toBe("2026-11-13 10:20:30.123+00");
    });
  });
});

describe("database-script: TLS for PostgreSQL (R22)", () => {
  const pg = (extra: Record<string, unknown> = {}) => ({ ...spec("POSTGRES"), ...extra });

  it("ssl off or absent: the run script is byte-identical to before (no wrapper, no mount, no host cert step)", () => {
    const plain = buildDatabaseRunScript(spec("POSTGRES"));
    expect(buildDatabaseRunScript(pg({ ssl: false }))).toBe(plain);
    expect(plain).not.toContain("tugra-ssl");
    expect(plain).not.toContain("openssl");
  });

  it("ssl on: prepares the pair on the host once, mounts it read-only and starts the server through the wrapper", () => {
    const s = buildDatabaseRunScript(pg({ ssl: true }));
    expect(s).toContain("openssl req -new -x509");
    expect(s).toContain(`-v ${sslHostDir("db1")}:/tugra-ssl-src:ro`);
    expect(s).toContain("docker-entrypoint.sh postgres -c ssl=on");
    expect(s).toContain("ssl_cert_file=/var/lib/tugra-ssl/server.crt");
    expect(s).toContain("chown postgres:postgres");
    // the prepare step runs BEFORE the container starts
    expect(s.indexOf("openssl req")).toBeLessThan(s.indexOf("docker run"));
    // the image stays the last quoted word before the wrapper; the wrapper is a single shell word
    expect(s).toMatch(/'postgres:16' sh -c '.*' sh/);
  });

  it("the cert is generated only when missing, the key is 0600 and the dir 0700", () => {
    const p = sslPrepareScript("db1");
    expect(p).toContain(`[ -s ${sslHostDir("db1")}/server.crt ] && [ -s ${sslHostDir("db1")}/server.key ] || openssl`);
    expect(p).toContain("chmod 600");
    expect(p).toContain("chmod 700");
    expect(p).toContain("command -v openssl");
  });

  it("server args (PITR archiving) ride after the wrapper so the entrypoint forwards them to postgres", () => {
    const s = buildDatabaseRunScript(pg({ ssl: true, pitr: true }));
    const wrapperEnd = s.indexOf("' sh ");
    expect(wrapperEnd).toBeGreaterThan(0);
    expect(s.slice(wrapperEnd)).toContain("-c archive_mode=on");
    expect(pgSslWrapper()).toContain('"$@"');
  });

  it("only PostgreSQL gets TLS: any other engine ignores the flag", () => {
    expect(buildDatabaseRunScript({ ...spec("MYSQL"), ssl: true })).toBe(buildDatabaseRunScript(spec("MYSQL")));
    expect(buildDatabaseRunScript({ ...spec("REDIS"), ssl: true })).toBe(buildDatabaseRunScript(spec("REDIS")));
  });

  it("the remove script drops the host pair only when asked (opt-in), and never when the volume is kept", () => {
    expect(buildDbRemoveScript({ id: "db1" })).not.toContain("dbssl");
    expect(buildDbRemoveScript({ id: "db1" }, { ssl: true })).toContain(`rm -rf ${sslHostDir("db1")}`);
    expect(buildDbRemoveScript({ id: "db1" }, { ssl: true, keepVolume: true })).not.toContain("dbssl");
  });
});



describe("database-script: the PostgreSQL data layout (16 / 17 / 18)", () => {
  const mount = (s: string) => /-v tugra_dbv_db1:(\S+)/.exec(s)?.[1];

  it("PostgreSQL 16 and 17 keep the original mount and a byte-identical script (no layout lines)", () => {
    for (const v of ["16", "17"]) {
      const s = buildDatabaseRunScript(spec("POSTGRES", { image: `postgres:${v}`, pgLayout: "data" }));
      expect(mount(s)).toBe("/var/lib/postgresql/data");
      expect(s).not.toContain("PGANON");
      expect(s).toBe(buildDatabaseRunScript(spec("POSTGRES", { image: `postgres:${v}` })));
    }
  });

  it("a new PostgreSQL 18 database mounts the volume at /var/lib/postgresql and leaves PGDATA to the image", () => {
    const s = buildDatabaseRunScript(spec("POSTGRES", { image: "postgres:18", pgLayout: "parent" }));
    expect(mount(s)).toBe("/var/lib/postgresql");
    expect(s).not.toContain("PGDATA");
    expect(s).not.toContain("PGANON");
  });

  it("a PostgreSQL 18 database created before the fix keeps its mount and re-attaches the anonymous volume it already uses", () => {
    const s = buildDatabaseRunScript(spec("POSTGRES", { image: "postgres:18", pgLayout: "legacy-anon" }));
    expect(mount(s)).toBe("/var/lib/postgresql/data");
    expect(s).toContain("PGANON=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination \"/var/lib/postgresql\"}}{{with index . \"Name\"}}{{.}}{{end}}{{end}}{{end}}' tugra_db_db1 2>/dev/null || true)");
    expect(s.indexOf("PGANON=$(")).toBeLessThan(s.indexOf("docker rename tugra_db_db1 tugra_db_db1_prev"));
    expect(s).toContain("${PGANON:+-v ${PGANON}:/var/lib/postgresql}");
  });

  it("the other engines ignore a layout", () => {
    for (const e of ["MYSQL", "REDIS", "MONGO"] as DbEngine[]) {
      expect(buildDatabaseRunScript(spec(e, { pgLayout: "parent" }))).toBe(buildDatabaseRunScript(spec(e)));
    }
  });

  it("layout resolution: parent flag wins, an unflagged 18+ row is legacy, 16/17/other engines are plain", () => {
    expect(pgDataLayout({ engine: "POSTGRES", version: "18", image: "postgres:18", pgParentMount: true })).toBe("parent");
    expect(pgDataLayout({ engine: "POSTGRES", version: "18.1", image: "postgres:18", pgParentMount: false })).toBe("legacy-anon");
    expect(pgDataLayout({ engine: "POSTGRES", version: "latest", image: "docker.io/library/postgres:19-alpine" })).toBe("legacy-anon");
    expect(pgDataLayout({ engine: "POSTGRES", version: "17", image: "postgres:17" })).toBe("data");
    expect(pgDataLayout({ engine: "POSTGRES", version: "16.4", image: "postgres:16" })).toBe("data");
    expect(pgDataLayout({ engine: "MYSQL", version: "18", image: "mysql:8", pgParentMount: true })).toBe("data");
    expect(pgMajorOfDb("17-alpine")).toBe(17);
    expect(pgMajorOfDb("", "postgres:18-alpine")).toBe(18);
    expect(pgMajorOfDb("latest", "custom/img:1")).toBeNull();
    expect(pgWantsParentMount("18")).toBe(true);
    expect(pgWantsParentMount("17")).toBe(false);
    expect(dataMountFor("POSTGRES", "parent")).toBe("/var/lib/postgresql");
    expect(dataMountFor("POSTGRES", "legacy-anon")).toBe("/var/lib/postgresql/data");
    expect(dataMountFor("MYSQL", "parent")).toBe("/var/lib/mysql");
  });

  it("the major is read from the image first: a default version 16 does not hide a postgres:18 image", () => {
    expect(pgMajorOfDb("16", "postgres:18")).toBe(18);
    expect(pgMajorOfDb("16", "docker.io/library/postgres:18.1-alpine")).toBe(18);
    expect(pgMajorOfDb("18", "postgres:17")).toBe(17);
    expect(pgMajorOfDb("16", "postgres:18@sha256:" + "a".repeat(64))).toBe(18);
    expect(pgMajorOfDb("16", "registry.example.test:5000/mirror/postgres:18")).toBe(18);
    // floating tags of the official image are the newest major, whatever the stored version says
    for (const image of ["postgres:latest", "postgres:alpine", "postgres", "postgres:bookworm", "postgres:alpine3.22"]) expect(pgMajorOfDb("16", image)).toBe(18);
    expect(pgMajorOfDb("latest", null)).toBe(18);
    expect(pgMajorOfDb("alpine", "")).toBe(18);
    // derived images keep the official layout and say their major in the tag
    expect(pgMajorOfDb("16", "postgis/postgis:18-3.6")).toBe(18);
    expect(pgMajorOfDb("16", "postgis/postgis:17-3.5-alpine")).toBe(17);
    expect(pgMajorOfDb("16", "pgvector/pgvector:pg18")).toBe(18);
    expect(pgMajorOfDb("16", "timescale/timescaledb:2.17.0-pg18")).toBe(18);
    expect(pgMajorOfDb("18", "timescale/timescaledb:2.17.0-pg16")).toBe(16);
    // an image that says nothing leaves the decision to the stored version
    expect(pgMajorOfDb("17", "custom/img:1")).toBe(17);
    expect(pgMajorOfDb("latest", "custom/img:1")).toBeNull();
    expect(pgWantsParentMount("16", "postgres:18")).toBe(true);
    expect(pgWantsParentMount("16", "postgres:latest")).toBe(true);
    expect(pgWantsParentMount("16", "postgis/postgis:18-3.6")).toBe(true);
    expect(pgWantsParentMount("18", "postgres:16")).toBe(false);
    expect(pgDataLayout({ engine: "POSTGRES", version: "16", image: "postgres:18" })).toBe("legacy-anon");
    expect(pgDataLayout({ engine: "POSTGRES", version: "latest", image: "postgres:latest" })).toBe("legacy-anon");
    expect(pgDataLayout({ engine: "POSTGRES", version: "16", image: "postgres:16-alpine" })).toBe("data");
  });

  describe("the legacy-anon scripts under a real shell (a stateful fake docker on PATH)", () => {
    // containers: name -> name of the anonymous volume mounted at /var/lib/postgresql ("" = none). `inspect -f` prints it, `rename`/`rm`/`run` move it.
    const FAKE_DOCKER = [
      "#!/bin/sh",
      'echo "$*" >> "$FAKE/log"',
      'C="$FAKE/c"',
      'case "$1" in',
      '  inspect) shift; f=0; if [ "$1" = -f ]; then f=1; shift 2; fi; n="$1"; [ -e "$C/$n" ] || exit 1; [ "$f" = 1 ] && cat "$C/$n"; exit 0;;',
      '  rename) mv "$C/$2" "$C/$3" || exit 1;;',
      '  rm) shift; n=""; for a in "$@"; do n="$a"; done; rm -f "$C/$n";;',
      '  run) [ -z "$FAKE_RUN_FAIL" ] || exit 125; n=""; p=""; anon=""; for a in "$@"; do [ "$p" = --name ] && n="$a"; case "$a" in *:/var/lib/postgresql) anon="${a%%:*}";; esac; p="$a"; done; printf %s "$anon" > "$C/$n";;',
      "esac",
      "exit 0",
      "",
    ].join("\n");

    function runFake(script: string, containers: Record<string, string>, opts: { runFails?: boolean } = {}) {
      const dir = mkdtempSync(join(tmpdir(), "tugra-pgl-"));
      try {
        mkdirSync(join(dir, "c"));
        for (const [n, anon] of Object.entries(containers)) writeFileSync(join(dir, "c", n), anon);
        writeFileSync(join(dir, "docker"), FAKE_DOCKER);
        chmodSync(join(dir, "docker"), 0o755);
        writeFileSync(join(dir, "run.sh"), script);
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE: dir, FAKE_RUN_FAIL: opts.runFails ? "1" : "" };
        const r = spawnSync("sh", [join(dir, "run.sh")], { env, encoding: "utf8" });
        const log = readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean);
        const after: Record<string, string> = {};
        for (const n of readdirSync(join(dir, "c"))) after[n] = readFileSync(join(dir, "c", n), "utf8");
        return { status: r.status, log, after, runLine: log.find((l) => l.startsWith("run -d")) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const legacyRun = () => buildDatabaseRunScript(spec("POSTGRES", { image: "postgres:18", pgLayout: "legacy-anon" }));
    const NAME = "tugra_db_db1";
    const ANON = "0123456789abcdef".repeat(4);

    it("passes the anonymous volume as its own -v argument when the old container has one, and drops the old container only afterwards", () => {
      const r = runFake(legacyRun(), { [NAME]: ANON });
      expect(r.status).toBe(0);
      expect(r.runLine).toContain(`-v tugra_dbv_db1:/var/lib/postgresql/data -v ${ANON}:/var/lib/postgresql `);
      expect(r.after).toEqual({ [NAME]: ANON }); // the new container holds the volume, nothing is left under the aside name
      expect(r.log.findIndex((l) => l.startsWith("run -d"))).toBeLessThan(r.log.indexOf(`rm -f ${NAME}_prev`, r.log.findIndex((l) => l.startsWith("run -d"))));
    });

    it("adds nothing when there is no old container (first start)", () => {
      const r = runFake(legacyRun(), {});
      expect(r.status).toBe(0);
      expect(r.runLine).toContain("-v tugra_dbv_db1:/var/lib/postgresql/data ");
      expect(r.runLine).not.toMatch(/-v \S+:\/var\/lib\/postgresql /);
    });

    it("a failed start puts the old container back instead of leaving its anonymous volume dangling", () => {
      const r = runFake(legacyRun(), { [NAME]: ANON }, { runFails: true });
      expect(r.status).toBe(125);
      expect(r.after).toEqual({ [NAME]: ANON }); // the old container is back under its name, still holding the volume
      expect(r.log).toContain(`start ${NAME}`);
    });

    it("an earlier recreate that died between the rename and the run is picked up: the aside container is the one re-attached", () => {
      const r = runFake(legacyRun(), { [`${NAME}_prev`]: ANON });
      expect(r.status).toBe(0);
      expect(r.runLine).toContain(`-v ${ANON}:/var/lib/postgresql `);
      expect(r.after).toEqual({ [NAME]: ANON });
    });

    it("another layout keeps the plain remove-then-run sequence (no aside name)", () => {
      for (const pgLayout of ["data", "parent"] as const) {
        expect(buildDatabaseRunScript(spec("POSTGRES", { image: "postgres:18", pgLayout }))).not.toContain("_prev");
      }
    });

    const rmScript = (opts: Parameters<typeof buildDbRemoveScript>[1]) => buildDbRemoveScript({ id: "db1" }, opts);

    it("deleting a legacy-anon database removes its anonymous volume with the data volume", () => {
      const r = runFake(rmScript({ legacyAnon: true }), { [NAME]: ANON });
      expect(r.status).toBe(0);
      expect(r.log).toContain(`volume rm ${ANON}`);
      expect(r.log).toContain("volume rm tugra_dbv_db1");
      expect(r.log.findIndex((l) => l === `rm -f ${NAME}`)).toBeLessThan(r.log.indexOf(`volume rm ${ANON}`));
    });

    it("never removes a volume somebody named, keeps it with keepVolume, and is a no-op for other layouts", () => {
      expect(runFake(rmScript({ legacyAnon: true }), { [NAME]: "my-own-volume" }).log.join("\n")).not.toContain("volume rm my-own-volume");
      expect(runFake(rmScript({ legacyAnon: true }), { [NAME]: "" }).log.filter((l) => l.startsWith("volume rm "))).toEqual(["volume rm tugra_dbv_db1"]);
      expect(runFake(rmScript({ legacyAnon: true, keepVolume: true }), { [NAME]: ANON }).log).not.toContain(`volume rm ${ANON}`);
      expect(rmScript({})).not.toContain("PGANON");
      expect(rmScript({})).toBe(buildDbRemoveScript({ id: "db1" }));
    });
  });
});

describe("database-script: custom config file (Redis redis.conf)", () => {
  const conf = "maxmemory 256mb\nappendonly yes\n# it's a 'quoted' $HOME `line`\n";

  it("no config file: the run script is byte-identical to before", () => {
    const plain = buildDatabaseRunScript(spec("REDIS"));
    expect(buildDatabaseRunScript(spec("REDIS", { configFile: null }))).toBe(plain);
    expect(buildDatabaseRunScript(spec("REDIS", { configFile: "" }))).toBe(plain);
    expect(plain).not.toContain("redis.conf");
    expect(plain).not.toContain("base64");
  });

  it("writes the file on the host before the container starts, mounts it read-only and tells redis-server to load it first", () => {
    const s = buildDatabaseRunScript(spec("REDIS", { configFile: conf }));
    const dir = dbConfigHostDir("db1");
    expect(s).toContain(`-v ${dir}/redis.conf:${REDIS_CONFIG_CONTAINER_PATH}:ro`);
    expect(s).toContain(`redis-server ${REDIS_CONFIG_CONTAINER_PATH} --requirepass`);
    expect(s.indexOf("base64 -d")).toBeLessThan(s.indexOf("docker run"));
    // the managed password stays a command-line argument, so a `requirepass` in the file can never replace it
    expect(s).toMatch(/--requirepass 'p@ss'\s*\n/);
  });

  it("the text rides as base64: no quote, dollar sign or backtick of it can reach the shell", () => {
    const p = dbConfigPrepareScript("db1", conf);
    expect(p).not.toContain("maxmemory");
    expect(p).not.toContain("$HOME");
    expect(p).toContain(`mkdir -p ${dbConfigHostDir("db1")}`);
    const b64 = /printf %s '([A-Za-z0-9+/=]+)'/.exec(p)![1];
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe(conf);
    expect(p).toContain("chmod 644");
  });

  it("the script really writes the file byte for byte (run with sh on a scratch dir)", () => {
    const scratch = mkdtempSync(join(tmpdir(), "dbconf-"));
    try {
      const script = dbConfigPrepareScript("db1", conf).split(dbConfigHostDir("db1")).join(scratch);
      const r = spawnSync("sh", ["-c", script], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(readFileSync(join(scratch, "redis.conf"), "utf8")).toBe(conf);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("engines without a config file ignore a stray value", () => {
    for (const e of ["DRAGONFLY", "CLICKHOUSE", "LIBSQL"] as DbEngine[]) {
      expect(supportsConfigFile(e)).toBe(false);
      expect(buildDatabaseRunScript(spec(e, { configFile: conf }))).toBe(buildDatabaseRunScript(spec(e)));
    }
    for (const e of ["REDIS", "KEYDB", "POSTGRES", "MYSQL", "MARIADB", "MONGO"] as DbEngine[]) expect(supportsConfigFile(e)).toBe(true);
  });

  it("KeyDB loads /etc/keydb/keydb.conf first and keeps the password a command-line argument", () => {
    const s = buildDatabaseRunScript(spec("KEYDB", { configFile: conf }));
    expect(s).toContain(`-v ${dbConfigHostDir("db1")}/keydb.conf:/etc/keydb/keydb.conf:ro`);
    expect(s).toMatch(/keydb-server \/etc\/keydb\/keydb\.conf --requirepass 'p@ss'/);
    expect(buildDatabaseRunScript(spec("KEYDB", { configFile: null }))).toBe(buildDatabaseRunScript(spec("KEYDB")));
  });

  it("Postgres mounts postgresql.conf, points config_file at it and still listens on every address", () => {
    const s = buildDatabaseRunScript(spec("POSTGRES", { configFile: conf }));
    expect(s).toContain(`-v ${dbConfigHostDir("db1")}/postgresql.conf:/etc/postgresql/postgresql.conf:ro`);
    expect(s).toContain("-c config_file=/etc/postgresql/postgresql.conf -c 'listen_addresses=*'");
    expect(s.indexOf("base64 -d")).toBeLessThan(s.indexOf("docker run"));
    expect(buildDatabaseRunScript(spec("POSTGRES", { configFile: null }))).not.toContain("config_file");
  });

  it("Postgres: the config flags sit before the PITR archive args and inside the TLS wrapper's arguments", () => {
    const pitr = buildDatabaseRunScript(spec("POSTGRES", { configFile: conf, pitr: true }));
    expect(pitr.indexOf("config_file=")).toBeLessThan(pitr.indexOf("archive_mode=on"));
    const tls = buildDatabaseRunScript(spec("POSTGRES", { configFile: conf, ssl: true }));
    expect(tls).toMatch(/sh -c '.*' sh -c config_file=\/etc\/postgresql\/postgresql\.conf/);
  });

  it("MySQL and MariaDB drop the file into conf.d (no flag) read-only", () => {
    for (const e of ["MYSQL", "MARIADB"] as DbEngine[]) {
      const s = buildDatabaseRunScript(spec(e, { configFile: conf }));
      expect(s).toContain(`-v ${dbConfigHostDir("db1")}/tugra-custom.cnf:/etc/mysql/conf.d/tugra-custom.cnf:ro`);
      expect(s).not.toContain("--defaults");
      expect(s).toContain(`> ${dbConfigHostDir("db1")}/tugra-custom.cnf`);
    }
  });

  it("Mongo mounts mongod.conf and starts mongod with --config", () => {
    const s = buildDatabaseRunScript(spec("MONGO", { configFile: conf }));
    expect(s).toContain(`-v ${dbConfigHostDir("db1")}/mongod.conf:/etc/mongo/mongod.conf:ro`);
    expect(s).toMatch(/mongo:[^ ']+'? --config \/etc\/mongo\/mongod\.conf\s*\n/);
  });

  it("each engine's file is written under its own name", () => {
    expect(dbConfigPrepareScript("db1", "x", "POSTGRES")).toContain(`> ${dbConfigHostDir("db1")}/postgresql.conf`);
    expect(dbConfigPrepareScript("db1", "x", "MONGO")).toContain(`> ${dbConfigHostDir("db1")}/mongod.conf`);
    expect(dbConfigPrepareScript("db1", "x")).toContain(`> ${dbConfigHostDir("db1")}/redis.conf`);
  });

  it("the remove script drops the host copy only when asked", () => {
    expect(buildDbRemoveScript({ id: "db1" })).not.toContain("dbconf");
    expect(buildDbRemoveScript({ id: "db1" }, { configFile: true })).toContain(`rm -rf ${dbConfigHostDir("db1")}`);
  });
});

describe("isStandardDbImage", () => {
  const std = resolveImage("POSTGRES", "16");
  it("an exact pin of the standard image is still the standard image", () => {
    expect(isStandardDbImage("POSTGRES", "16", std)).toBe(true);
    expect(isStandardDbImage("POSTGRES", "16", `${std}@sha256:${"a".repeat(64)}`)).toBe(true);
  });
  it("another repository or tag is not, pinned or not", () => {
    expect(isStandardDbImage("POSTGRES", "16", "pgvector/pgvector:pg16")).toBe(false);
    expect(isStandardDbImage("POSTGRES", "16", `pgvector/pgvector:pg16@sha256:${"b".repeat(64)}`)).toBe(false);
    expect(isStandardDbImage("POSTGRES", "16", `${std}@sha256:short`)).toBe(false);
  });
});
