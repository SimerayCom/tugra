import { AgentCoolifySource } from "./agent-coolify.source";
import { AgentCoolifyClient } from "./agent-coolify.client";
import { AgentSecretStore } from "./agent-secrets";
import { fixtureRead } from "../__fixtures__/agent-coolify.fixture";
import { fakePort } from "../__fixtures__/agent-secrets-port";
import type { Row } from "../../coolify-takeover/coolify-agent-read";

const T = "App\\Models\\";
const SD = `${T}StandaloneDocker`;
const base = (id: number, uuid: string, type: string, more: Row): Row => ({ id, uuid, name: `n-${uuid}`, image: "x:1", status: "running:healthy", environment_id: 10, destination_id: 1, destination_type: SD, is_public: false, type, ...more });

/** One database of every engine, each with a sealed password; the Redis family keeps its password in the database's own env rows. */
function allEngines() {
  const read = fixtureRead();
  const set = (name: string, rows: Row[]) => read.sections.set(name, rows);
  set("db_postgresql", [base(1, "pg", "postgresql", { postgres_user: "pgu", postgres_db: "pgdb", postgres_password_present: true })]);
  set("db_mysql", [base(2, "my", "mysql", { mysql_user: "myu", mysql_database: "mydb", mysql_password_present: true, mysql_root_password_present: true })]);
  set("db_mariadb", [base(3, "ma", "mariadb", { mariadb_user: "mau", mariadb_database: "madb", mariadb_password_present: true, mariadb_root_password_present: true })]);
  set("db_mongodb", [base(4, "mo", "mongodb", { mongo_initdb_root_username: "mou", mongo_initdb_database: "modb", mongo_initdb_root_password_present: true })]);
  set("db_keydb", [base(5, "kd", "keydb", { keydb_password_present: true })]);
  set("db_dragonfly", [base(6, "df", "dragonfly", { dragonfly_password_present: true })]);
  set("db_clickhouse", [base(7, "ch", "clickhouse", { clickhouse_admin_user: "chu", clickhouse_db: "chdb", clickhouse_admin_password_present: true })]);
  set("db_redis", [base(8, "rd", "redis", { redis_conf_present: false })]);
  set("env_vars", [{ id: 1, uuid: "evr", key: "REDIS_PASSWORD", is_preview: false, is_runtime: true, is_literal: true, is_multiline: false, is_shown_once: false, resourceable_type: `${T}StandaloneRedis`, resourceable_id: 8, value_present: true }]);
  return read;
}

const OPENED: Record<string, string> = {
  "database:pg|postgres_password": "pg-secret",
  "database:my|mysql_password": "my-secret",
  "database:my|mysql_root_password": "my-root-secret",
  "database:ma|mariadb_password": "ma-secret",
  "database:ma|mariadb_root_password": "ma-root-secret",
  "database:mo|mongo_initdb_root_password": "mo-secret",
  "database:kd|keydb_password": "kd-secret",
  "database:df|dragonfly_password": "df-secret",
  "database:ch|clickhouse_admin_password": "ch-secret",
  "env:evr|value": "rd-secret",
};

function make(opened: Record<string, string> = OPENED, granted: any = ["env", "db_credentials"]) {
  const port = fakePort({ granted, opened });
  const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
  const client = new AgentCoolifyClient({ read: async () => allEngines() }, "srv-agent");
  return { port, source: new AgentCoolifySource(client, store) };
}

describe("AgentCoolifySource.fetchDbCredentials: every engine yields the login Coolify really has", () => {
  it("returns user, password and database of each engine, and a separate root password for MySQL and MariaDB", async () => {
    const { source } = make();
    expect(await source.fetchDbCredentials("pg")).toEqual({ user: "pgu", password: "pg-secret", database: "pgdb" });
    expect(await source.fetchDbCredentials("my")).toEqual({ user: "myu", password: "my-secret", database: "mydb", rootPassword: "my-root-secret" });
    expect(await source.fetchDbCredentials("ma")).toEqual({ user: "mau", password: "ma-secret", database: "madb", rootPassword: "ma-root-secret" });
    expect(await source.fetchDbCredentials("mo")).toEqual({ user: "mou", password: "mo-secret", database: "modb" });
    expect(await source.fetchDbCredentials("ch")).toEqual({ user: "chu", password: "ch-secret", database: "chdb" });
  });

  it("the Redis family: KeyDB and Dragonfly from their column, a standalone Redis from its own REDIS_PASSWORD row", async () => {
    const { source } = make();
    expect(await source.fetchDbCredentials("kd")).toEqual({ password: "kd-secret" });
    expect(await source.fetchDbCredentials("df")).toEqual({ password: "df-secret" });
    expect(await source.fetchDbCredentials("rd")).toEqual({ password: "rd-secret" });
  });

  it("asks for the passwords of every database, config text or not, with one sealed read", async () => {
    const { source, port } = make();
    await source.fetchDbCredentials("pg");
    await source.fetchDbCredentials("rd");
    const refs = port.calls.filter((c) => c.classes[0] === "db_credentials").flatMap((c) => c.refs).sort();
    expect(refs).toEqual(["database:ch", "database:df", "database:kd", "database:ma", "database:mo", "database:my", "database:pg", "database:rd"]);
    expect(port.calls.filter((c) => c.classes[0] === "db_credentials")).toHaveLength(1);
  });

  it("is undefined when the owner did not consent or the password could not be opened: never a made-up login", async () => {
    expect(await make(OPENED, null).source.fetchDbCredentials("pg")).toBeUndefined();
    const { "database:pg|postgres_password": _drop, ...rest } = OPENED;
    expect(await make(rest).source.fetchDbCredentials("pg")).toBeUndefined();
  });

  it("the plan, the fleet and the discover read hold no password", async () => {
    const { source } = make();
    const text = JSON.stringify(await source.discover());
    for (const v of Object.values(OPENED)) expect(text).not.toContain(v);
  });
});
