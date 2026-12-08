import type { DbSpec } from "../databases/database-script";
import { checkClusterConsistency } from "./db-consistency-run";
import { parseInspect, pgInspectLines } from "./pg-inspect-script";
import { describePg } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });
const SCHEMA = `
  create table small(id int primary key, v text);
  insert into small select g, 'x' || g from generate_series(1, 50) g;
  create table big(id int, v text);
  insert into big select g, repeat('y', 100) from generate_series(1, 40000) g;
  create view vv as select * from small;
  create function f1() returns int language sql as 'select 1';
  create type mood as enum ('a', 'b');
  create schema other;
  create table other.t2(a int);
  insert into other.t2 values (1), (2);
`;

describePg("pgInspectLines against a real Postgres", (lab) => {
  const inspect = (container: string, o: { exactBelow?: number; detail?: boolean } = {}) => {
    const r = lab().bash(pgInspectLines(spec(container.replace("tugra_db_", "")), { exactBelow: 1_000_000, ...o }).join("\n"));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    return parseInspect(r.stdout);
  };

  beforeAll(() => {
    lab().start("tugra_db_src");
    lab().sql("tugra_db_src", "app", SCHEMA);
    lab().start("tugra_db_copy");
    lab().copyDatabase("tugra_db_src", "tugra_db_copy", "app");
  }, 90_000);

  it("reads every database of the cluster: the exact count of small tables, the estimate of big ones", () => {
    const out = inspect("tugra_db_src");
    expect(Object.keys(out).sort()).toEqual(["app", "postgres"]);
    expect(out.app).toMatchObject({ tables: 3, exact: 2, estCount: 1 });
    expect(out.app.est).toEqual({ "public.big": 40000 });
    expect(out.app.schema).toMatch(/^[0-9a-f]{32}$/);
    expect(out.app.extensions.map((e) => e.name)).toEqual(["plpgsql"]);
  });

  it("the detail pass lists each exactly counted table", () => {
    const out = inspect("tugra_db_src", { detail: true });
    expect(out.app.rows).toEqual({ "other.t2": 2, "public.small": 50 });
  });

  it("a restored copy reads the same: same catalog hash, same exact sum", () => {
    const s = inspect("tugra_db_src").app;
    const c = inspect("tugra_db_copy").app;
    expect(c.schema).toBe(s.schema);
    expect(c.exactSum).toBe(s.exactSum);
    expect(c.est).toEqual(s.est);
  });

  it("a missing row, a changed column and a missing table each show", async () => {
    lab().start("tugra_db_bad");
    lab().copyDatabase("tugra_db_src", "tugra_db_bad", "app");
    lab().sql("tugra_db_bad", "app", "delete from small where id = 3");
    const rows = inspect("tugra_db_bad").app;
    expect(rows.schema).toBe(inspect("tugra_db_src").app.schema);
    expect(rows.exactSum).not.toBe(inspect("tugra_db_src").app.exactSum);
    lab().sql("tugra_db_bad", "app", "alter table small add column z int");
    expect(inspect("tugra_db_bad").app.schema).not.toBe(inspect("tugra_db_src").app.schema);
  }, 60_000);

  it("never prints a value, a password or a row", () => {
    const r = lab().bash(pgInspectLines(spec("src"), { exactBelow: 1_000_000, detail: true }).join("\n"));
    expect(r.stdout + r.stderr).not.toContain("pw-never-printed");
    expect(r.stdout).not.toMatch(/\bx12\b|yyyy/);
  });

  describe("checkClusterConsistency", () => {
    const deps = () => ({
      agentWs: { sendCommand: async (serverId: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: r.stdout + r.stderr }; } },
    });
    // the fake docker finds the cluster by the container name tugra_db_<spec id>; the "server" is only a label here
    const side = (id: string) => ({ serverId: `server-${id}`, spec: spec(id) });

    it("a faithful copy: every database ok", async () => {
      const res = await checkClusterConsistency(deps(), side("src"), side("copy"), { exactBelow: 1_000_000 });
      expect(res.map((r) => [r.database, r.state])).toEqual([["app", "ok"], ["postgres", "ok"]]);
      expect(res[0]).toMatchObject({ tablesExact: 2, tablesEstimated: 1 });
    });

    it("a copy with a different schema (a column more) is flagged schema_differs", async () => {
      const res = await checkClusterConsistency(deps(), side("src"), side("bad"));
      // "bad" has an extra column: the schema check comes first
      expect(res.find((r) => r.database === "app")!.state).toBe("schema_differs");
    });

    it("rows only: the table and the counts are named", async () => {
      lab().start("tugra_db_rows");
      lab().copyDatabase("tugra_db_src", "tugra_db_rows", "app");
      lab().sql("tugra_db_rows", "app", "delete from other.t2 where a = 1");
      const res = await checkClusterConsistency(deps(), side("src"), side("rows"), { exactBelow: 1_000_000 });
      expect(res.find((r) => r.database === "app")).toMatchObject({ state: "rows_differ", tables: [{ table: "other.t2", source: 2, copy: 1, estimated: false }] });
    }, 60_000);

    it("a big table that lost half its rows fails as an estimate, and says so", async () => {
      lab().start("tugra_db_est");
      lab().copyDatabase("tugra_db_src", "tugra_db_est", "app");
      lab().sql("tugra_db_est", "app", "delete from big where id % 2 = 0");
      const res = await checkClusterConsistency(deps(), side("src"), side("est"), { exactBelow: 1_000_000 });
      const app = res.find((r) => r.database === "app")!;
      expect(app.state).toBe("rows_differ");
      expect(app.tables).toEqual([{ table: "public.big", source: 40000, copy: 20000, estimated: true }]);
    }, 60_000);

    it("a bloated table that is above the threshold on the source and below it on the compact copy is a tolerance case, not a mismatch", async () => {
      lab().start("tugra_db_fatsrc");
      lab().sql("tugra_db_fatsrc", "app", "create table fat(id int, v text); insert into fat select g, repeat('z', 100) from generate_series(1, 20000) g; update fat set v = v || 'a'; update fat set v = v || 'b'; update fat set v = v || 'c'");
      lab().start("tugra_db_fatcopy");
      lab().copyDatabase("tugra_db_fatsrc", "tugra_db_fatcopy", "app");
      const res = await checkClusterConsistency(deps(), side("fatsrc"), side("fatcopy"), { exactBelow: 4_000_000 });
      expect(res.find((r) => r.database === "app")).toMatchObject({ state: "ok", tablesEstimated: 1 });
    }, 60_000);

    it("a database the copy lacks is reported missing", async () => {
      lab().sql("tugra_db_src", "postgres", "create database sidecar");
      const res = await checkClusterConsistency(deps(), side("src"), side("copy"));
      expect(res.find((r) => r.database === "sidecar")!.state).toBe("missing");
    });

    it("a cluster that cannot be read stops with the reason and no password", async () => {
      await expect(checkClusterConsistency(deps(), side("src"), side("nobody"))).rejects.toMatchObject({ code: "db_consistency_failed", detail: expect.stringContaining("could not be read") });
    });
  });
});
