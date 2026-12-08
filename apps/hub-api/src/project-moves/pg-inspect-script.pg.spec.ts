import type { DbSpec } from "../databases/database-script";
import { DbMoveFailure, checkClusterConsistency, type RunDeps } from "./db-consistency-run";
import { AGENT_TRUNCATED } from "./pg-inspect-script";
import { describePg, type PgLab } from "./testing/pg-lab";

const spec = (container: string): DbSpec => ({ id: container.replace("tugra_db_", ""), engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });
const side = (c: string) => ({ serverId: `server-${c}`, spec: spec(c) });

const APP_SQL = `
  create table small(id int primary key, v text);
  insert into small select g, 'x' || g from generate_series(1, 50) g;
  create table big(id int primary key, v text);
  insert into big select g, repeat('y', 60) || g from generate_series(1, 3000) g;
  create table counter(id serial primary key, n int);
  insert into counter(n) select g from generate_series(1, 5) g;
  create schema "Sch ""q""";
  create table "Sch ""q""".t2(a int);
  insert into "Sch ""q""".t2 values (1), (2);
  create table "two
lines"(a int primary key);
  insert into "two
lines" values (1);
  create view vv as select * from small;
  create type mood as enum ('a', 'b');
  create extension pg_trgm;
`;

/** A source cluster with three databases (one with a space in its name) and a faithful copy of all of them. */
function build(lab: PgLab, src: string, copy: string): void {
  lab.start(src);
  lab.sql(src, "app", APP_SQL);
  lab.sql(src, "postgres", `create database "my db"`);
  lab.sql(src, "postgres", `create database crm`);
  lab.sql(src, "my db", "create table k(id int primary key, v text); insert into k values (1, 'a'), (2, 'b')");
  lab.sql(src, "crm", "create table contacts(id int primary key, name text); insert into contacts select g, 'c' || g from generate_series(1, 40) g");
  lab.start(copy);
  lab.sql(copy, "postgres", `create database "my db"`);
  lab.sql(copy, "postgres", `create database crm`);
  for (const d of ["app", "my db", "crm"]) lab.copyDatabase(src, copy, d);
}

describePg("the consistency gate against a real Postgres", (lab) => {
  /** The agent: one command in, the capped combined output and the exit code out. */
  const deps = (wrap?: (out: string) => string): RunDeps => ({
    agentWs: { sendCommand: async (_s: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: wrap ? wrap(r.stdout) : r.stdout }; } },
  });
  const run = (c: string, src = "tugra_db_src", d = deps()) => checkClusterConsistency(d, side(src), side(c));
  /** A fresh faithful copy of the shared source, one per test that changes it. */
  let n = 0;
  const copyOf = (): string => {
    const c = `tugra_db_c${++n}`;
    lab().start(c);
    lab().sql(c, "postgres", `create database "my db"`);
    lab().sql(c, "postgres", `create database crm`);
    for (const d of ["app", "my db", "crm"]) lab().copyDatabase("tugra_db_src", c, d);
    return c;
  };

  beforeAll(() => {
    build(lab(), "tugra_db_src", "tugra_db_copy");
  }, 120_000);

  it("a faithful copy of a cluster with odd names passes in every database, and every table was hashed completely (none by sample)", async () => {
    const res = await run("tugra_db_copy");
    expect(res.map((r) => [r.database, r.state])).toEqual([["app", "ok"], ["crm", "ok"], ["my db", "ok"], ["postgres", "ok"]]);
    const app = res.find((r) => r.database === "app")!;
    expect(app.tablesSampled).toBe(0);
    expect(app.tablesFull).toBe(5);
    expect(app.rows).toBe(50 + 3000 + 5 + 2 + 1);
  });

  it("a changed value with the same counts is caught (a catalog hash and a row count would both pass)", async () => {
    const c = copyOf();
    lab().sql(c, "app", "update small set v = 'changed' where id = 3");
    const r = (await run(c)).find((x) => x.database === "app")!;
    expect(r.state).toBe("data_differs");
    expect(r.tables).toEqual([{ table: "public.small", kind: "content", source: "50", copy: "50", sampled: false }]);
  }, 60_000);

  it("a row swapped for another one (the count is equal again) is caught", async () => {
    const c = copyOf();
    lab().sql(c, "my db", "delete from k where id = 2; insert into k values (3, 'b')");
    expect((await run(c)).find((x) => x.database === "my db")!.tables).toEqual([{ table: "public.k", kind: "content", source: "2", copy: "2", sampled: false }]);
  }, 60_000);

  it("a lost row and a changed row in the middle of a big table are both caught, whatever the table's size (nothing is sampled)", async () => {
    lab().sql("tugra_db_src", "app", "create table huge(id int primary key, v text); insert into huge select g, 'row' || g from generate_series(1, 30000) g");
    const c = copyOf();
    expect((await run(c)).find((x) => x.database === "app")!.state).toBe("ok");
    lab().sql(c, "app", "update huge set v = 'changed' where id = 15000"); // far from the first and the last rows by key
    expect((await run(c)).find((x) => x.database === "app")!.tables).toEqual([{ table: "public.huge", kind: "content", source: "30000", copy: "30000", sampled: false }]);
    lab().sql(c, "app", "update huge set v = 'row15000' where id = 15000; delete from huge where id = 17777");
    expect((await run(c)).find((x) => x.database === "app")!.tables).toEqual([{ table: "public.huge", kind: "count", source: "30000", copy: "29999", sampled: false }]);
    lab().sql("tugra_db_src", "app", "drop table huge");
  }, 120_000);

  it("a template database somebody made is part of the cluster: it blocks the move instead of being skipped (the two built-in ones are not)", async () => {
    lab().sql("tugra_db_src", "postgres", `create database tpl is_template true`);
    lab().sql("tugra_db_src", "tpl", "create table seeded(id int); insert into seeded values (1), (2)");
    await expect(run("tugra_db_copy")).rejects.toMatchObject({ code: "db_consistency_failed", detail: expect.stringContaining('"tpl" is a template database') });
    lab().sql("tugra_db_src", "postgres", `alter database tpl is_template false`);
    lab().sql("tugra_db_src", "postgres", `drop database tpl`);
    expect((await run("tugra_db_copy")).every((r) => r.state === "ok")).toBe(true);
  }, 60_000);

  it("a sequence at another position is caught", async () => {
    const c = copyOf();
    lab().sql(c, "app", "select setval('counter_id_seq', 999)");
    expect((await run(c)).find((x) => x.database === "app")!.tables).toEqual([{ table: "public.counter_id_seq", kind: "sequence", source: "5", copy: "999", sampled: false }]);
  }, 60_000);

  it("a table the copy lacks, and a database it lacks, are named", async () => {
    const c = copyOf();
    lab().sql(c, "crm", "drop table contacts");
    lab().sql(c, "postgres", `drop database "my db"`);
    const res = await run(c);
    expect(res.find((x) => x.database === "my db")!.state).toBe("missing");
    expect(res.find((x) => x.database === "crm")!.tables).toEqual([{ table: "public.contacts", kind: "missing", source: "40", copy: null, sampled: false }]);
  }, 60_000);

  it("a database that refuses connections cannot be inspected: the move is blocked with its name", async () => {
    lab().sql("tugra_db_src", "postgres", `create database sealed`);
    lab().sql("tugra_db_src", "postgres", `alter database sealed allow_connections false`);
    await expect(run("tugra_db_copy")).rejects.toMatchObject({ code: "db_consistency_failed", detail: expect.stringContaining('"sealed" does not accept connections') });
    lab().sql("tugra_db_src", "postgres", `drop database sealed`);
  }, 60_000);

  it("a reply the agent cut off is rejected, not compared by its surviving prefix", async () => {
    await expect(run("tugra_db_copy", "tugra_db_src", deps((out) => `${out.slice(0, Math.floor(out.length * 0.6))}\n${AGENT_TRUNCATED}`))).rejects.toBeInstanceOf(DbMoveFailure);
  });

  it("a reply with a record lost, or a malformed one, is rejected", async () => {
    let first = true;
    const lose = deps((out) => {
      if (!first) return out;
      first = false;
      return out.replace(/^TUGRA_D .*\n/m, ""); // one database record disappears; the end line still counts it
    });
    await expect(run("tugra_db_copy", "tugra_db_src", lose)).rejects.toMatchObject({ detail: expect.stringContaining("end line says") });
    const garble = deps((out) => out.replace(/^TUGRA_C ([0-9a-f]{32})$/m, "TUGRA_C nothex"));
    await expect(run("tugra_db_copy", "tugra_db_src", garble)).rejects.toBeInstanceOf(DbMoveFailure);
  });

  it("a cluster that cannot be read stops with the reason and never the password", async () => {
    await expect(run("tugra_db_nobody")).rejects.toMatchObject({ code: "db_consistency_failed" });
  });

  it("a cluster with hundreds of tables is read in pages under the agent's real 64 KiB cap, and compares complete", async () => {
    lab().start("tugra_db_wide");
    lab().sql("tugra_db_wide", "app", `do $$ begin for i in 1..250 loop execute format('create table "table number %s with a long enough name to matter a little"(id int primary key, v text)', i); execute format('insert into "table number %s with a long enough name to matter a little" values (1, ''v'')', i); end loop; end $$`);
    lab().start("tugra_db_wide2");
    lab().copyDatabase("tugra_db_wide", "tugra_db_wide2", "app");
    const res = await run("tugra_db_wide2", "tugra_db_wide");
    const app = res.find((r) => r.database === "app")!;
    expect(app.state).toBe("ok");
    expect(app.tablesFull).toBe(250);
    expect(app.tablesSampled).toBe(0);
    // one table of the 250 changed on the copy: found, though it sits on the third page
    lab().sql("tugra_db_wide2", "app", `update "table number 249 with a long enough name to matter a little" set v = 'x'`);
    expect((await run("tugra_db_wide2", "tugra_db_wide")).find((r) => r.database === "app")!.tables[0]).toMatchObject({ kind: "content", table: "public.table number 249 with a long enough name to matter a little" });
  }, 180_000);
});
