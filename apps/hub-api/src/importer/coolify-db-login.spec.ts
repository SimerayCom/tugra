import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGIN_ENGINES, buildDbLoginReadScript, isLoginEngine, loginDiff, loginDigest, loginFromRead, loginHashes, loginOfStored, parseDbLoginRead, type LoginEngine, type LoginRead } from "./coolify-db-login";

const ID = "c".repeat(64);
const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
const read = (env: Record<string, string>, args: string[] = []): LoginRead => ({ state: "present", env, args });

describe("the login of a Coolify database container", () => {
  describe("what an engine's own environment says", () => {
    it("PostgreSQL: user, password and database exactly as the container has them", () => {
      expect(loginFromRead("POSTGRES", read({ POSTGRES_USER: "app", POSTGRES_PASSWORD: "p w/1", POSTGRES_DB: "shop" }))).toEqual({ ok: true, login: { user: "app", password: "p w/1", database: "shop" } });
      // the image's own defaults when only a password is set
      expect(loginFromRead("POSTGRES", read({ POSTGRES_PASSWORD: "x" }))).toEqual({ ok: true, login: { user: "postgres", password: "x", database: "postgres" } });
    });
    it("MySQL and MariaDB: a root password that differs from the user's is kept apart; MariaDB also reads the MYSQL_ names", () => {
      expect(loginFromRead("MYSQL", read({ MYSQL_USER: "u", MYSQL_PASSWORD: "pu", MYSQL_ROOT_PASSWORD: "pr", MYSQL_DATABASE: "d" }))).toEqual({ ok: true, login: { user: "u", password: "pu", database: "d", rootPassword: "pr" } });
      expect(loginFromRead("MARIADB", read({ MYSQL_USER: "u", MYSQL_PASSWORD: "pu", MYSQL_ROOT_PASSWORD: "pu", MYSQL_DATABASE: "d" }))).toEqual({ ok: true, login: { user: "u", password: "pu", database: "d" } });
      expect(loginFromRead("MYSQL", read({ MYSQL_ROOT_PASSWORD: "only-root" }))).toMatchObject({ ok: true, login: { user: "root", password: "only-root" } });
    });
    it("MongoDB, ClickHouse and the redis family", () => {
      expect(loginFromRead("MONGO", read({ MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: "m" }))).toMatchObject({ ok: true, login: { user: "root", password: "m" } });
      expect(loginFromRead("CLICKHOUSE", read({ CLICKHOUSE_USER: "cu", CLICKHOUSE_PASSWORD: "cp", CLICKHOUSE_DB: "cd" }))).toEqual({ ok: true, login: { user: "cu", password: "cp", database: "cd" } });
      expect(loginFromRead("REDIS", read({ REDIS_PASSWORD: "env-pw" }))).toEqual({ ok: true, login: { password: "env-pw" } });
      // the command line is what the server really runs with: it wins over the variable
      expect(loginFromRead("REDIS", read({ REDIS_PASSWORD: "env-pw" }, ["--requirepass", "arg-pw"]))).toEqual({ ok: true, login: { password: "arg-pw" } });
      expect(loginFromRead("KEYDB", read({ KEYDB_PASSWORD: "k" }, ["--requirepass", "$KEYDB_PASSWORD"]))).toEqual({ ok: true, login: { password: "k" } });
    });
    it("a value that is not there is `incomplete`, a container that is gone or replaced is never read, a value Tugra could not store is `invalid`", () => {
      expect(loginFromRead("POSTGRES", read({ POSTGRES_USER: "app" }))).toEqual({ ok: false, reason: "incomplete" });
      expect(loginFromRead("REDIS", read({}))).toEqual({ ok: false, reason: "incomplete" });
      expect(loginFromRead("POSTGRES", undefined)).toEqual({ ok: false, reason: "absent" });
      expect(loginFromRead("POSTGRES", { state: "changed", env: {}, args: [] })).toEqual({ ok: false, reason: "changed" });
      expect(loginFromRead("POSTGRES", read({ POSTGRES_USER: "bad user", POSTGRES_PASSWORD: "x" }))).toEqual({ ok: false, reason: "invalid" });
      expect(loginFromRead("POSTGRES", read({ POSTGRES_PASSWORD: "line\nbreak" }))).toEqual({ ok: false, reason: "invalid" });
    });
  });

  describe("compared by hash, by field name", () => {
    it("two spellings of one login are the same; the differing FIELD NAMES come back, never a value", () => {
      expect(loginDiff("POSTGRES", loginOfStored({ username: "app", password: "p", database: "d" }), { user: "app", password: "p", database: "d" })).toEqual([]);
      expect(loginDiff("POSTGRES", loginOfStored({ username: "tugra", password: "fresh", database: "slug" }), { user: "app", password: "p", database: "d" })).toEqual(["database", "password", "user"]);
      expect(loginDiff("MYSQL", loginOfStored({ username: "u", password: "p", database: "d" }), { user: "u", password: "p", database: "d", rootPassword: "r" })).toEqual(["root_password"]);
      expect(loginDiff("REDIS", { password: "a" }, { password: "b" })).toEqual(["password"]);
      const hs = JSON.stringify(loginHashes("POSTGRES", { user: "app", password: "SECRET-CANARY", database: "d" }));
      expect(hs).not.toContain("SECRET-CANARY");
      expect(loginDigest("POSTGRES", { user: "a", password: "b", database: "c" })).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe("the host script", () => {
    it("is read-only docker inspect, prints values only base64, and names every engine it supports", () => {
      const s = buildDbLoginReadScript(LOGIN_ENGINES.map((e, i) => ({ ref: `c${i}`, engine: e })));
      expect(spawnSync("/bin/sh", ["-n", "-c", s]).status).toBe(0);
      expect(s).not.toMatch(/docker\s+(rm|kill|prune|stop|start|run|exec)\b/);
      expect(isLoginEngine("CLICKHOUSE")).toBe(true);
      expect(isLoginEngine("LIBSQL")).toBe(false);
    });
    it("refuses a hostile reference, an unsupported engine and a half-recorded container before anything runs", () => {
      expect(() => buildDbLoginReadScript([{ ref: "x; id", engine: "POSTGRES" }])).toThrow();
      expect(() => buildDbLoginReadScript([{ ref: "ok", engine: "LIBSQL" as never }])).toThrow();
      expect(() => buildDbLoginReadScript([{ ref: "ok", engine: "POSTGRES", name: "n" }])).toThrow();
    });
    describe("executed against a fake docker", () => {
      let dir: string;
      let bin: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "dblogin-"));
        bin = join(dir, "bin");
        mkdirSync(bin);
      });
      afterEach(() => rmSync(dir, { recursive: true, force: true }));
      const fake = (env: string[], cmd: string[] = [], name = "/pguuid", image = "postgres:16") => {
        writeFileSync(join(bin, "docker"), `#!/bin/sh
case "$1" in
  inspect)
    case "$2" in
      -f) case "$3" in *Config.Env*) printf '%s\\n' ${env.map((e) => `'${e}'`).join(" ")};; *Entrypoint*) printf '%s\\n' ${cmd.map((e) => `'${e}'`).join(" ")};; *) echo "${name}|${image}";; esac;;
      *) exit 0;;
    esac;;
esac
`);
        chmodSync(join(bin, "docker"), 0o755);
      };
      const run = (script: string) => spawnSync("/bin/sh", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir }, encoding: "utf8" });

      it("prints the engine's variables (and only those) as base64 and parses them back", () => {
        fake(["POSTGRES_USER=app", "POSTGRES_PASSWORD=pw with space", "POSTGRES_DB=shop", "SECRET_OTHER=never-printed", "PATH=/usr/bin"]);
        const r = run(buildDbLoginReadScript([{ ref: "pguuid", engine: "POSTGRES" }]));
        expect(r.stdout).not.toContain("never-printed");
        expect(r.stdout).not.toContain("pw with space");
        const parsed = parseDbLoginRead(r.stdout, ["pguuid"])!.get("pguuid")!;
        expect(parsed.env).toEqual({ POSTGRES_USER: "app", POSTGRES_PASSWORD: "pw with space", POSTGRES_DB: "shop" });
        expect(loginFromRead("POSTGRES" as LoginEngine, parsed)).toMatchObject({ ok: true, login: { user: "app", database: "shop" } });
      });
      it("reads the argument after --requirepass of a redis container, and nothing else of its command line", () => {
        fake(["PATH=/x"], ["redis-server", "--appendonly", "yes", "--requirepass", "arg-secret"], "/rd", "valkey/valkey:9");
        const parsed = parseDbLoginRead(run(buildDbLoginReadScript([{ ref: "rd", engine: "REDIS" }])).stdout, ["rd"])!.get("rd")!;
        expect(parsed.args).toEqual(["--requirepass", "arg-secret"]);
      });
      it("a recorded container that was replaced is `changed` and never read", () => {
        fake(["POSTGRES_PASSWORD=x"], [], "/other-name");
        const out = run(buildDbLoginReadScript([{ ref: "pguuid", engine: "POSTGRES", name: "pguuid", image: "postgres:16" }])).stdout;
        expect(parseDbLoginRead(out, ["pguuid"])!.get("pguuid")).toMatchObject({ state: "changed", env: {} });
      });
    });
    it("the parser ignores refs nobody asked for, a value that is not base64 and cut output", () => {
      const out = [`TUGRA_DBLOGIN|${ID}|present`, `TUGRA_DBLOGIN|${ID}|env|POSTGRES_PASSWORD|${b64("x")}`, `TUGRA_DBLOGIN|${ID}|env|POSTGRES_USER|not base64!`, `TUGRA_DBLOGIN|other|present`, `TUGRA_DBLOGIN|${ID}|env|NOT_ALLOWED|${b64("y")}`].join("\n");
      const m = parseDbLoginRead(out, [ID])!;
      expect(m.size).toBe(1);
      expect(m.get(ID)!.env).toEqual({ POSTGRES_PASSWORD: "x" });
      expect(parseDbLoginRead(`${out}\n…(truncated)`, [ID])).toBeNull();
    });
  });
});
