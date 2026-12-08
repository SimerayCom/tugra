import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbSpec } from "../databases/database-script";
import { buildBackupScript, buildRestoreScript } from "../backups/backup-script";
import { LOCAL_DEST } from "../backups/destination";
import { checkClusterConsistency } from "./db-consistency-run";
import { applyGlobalsLines, parseGlobals, parseRoles, roleListLines } from "./pg-globals-script";
import { describePg } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });

/**
 * A project move's data path end to end on a real Postgres: the REAL backup script dumps a cluster with two databases and its roles, the REAL
 * restore script loads them into a fresh cluster, the roles are applied, and the comparison reads both clusters. Only docker is faked (it runs
 * `docker exec <container> <cmd>` against the cluster the container stands for) and the backup folder is a temp directory.
 */
describePg("a cluster with several databases and roles moves, end to end (real backup and restore scripts)", (lab) => {
  let store: string;
  const FILE = "2026-12-08T10-00-00-000Z.dump.gz";
  const local = (script: string) => script.replaceAll("/etc/tugra/backups", store);

  beforeAll(() => {
    store = mkdtempSync(join(tmpdir(), "move-"));
    lab().start("tugra_db_src");
    lab().sql("tugra_db_src", "app", "create table orders(id int primary key, total numeric); insert into orders select g, g * 1.5 from generate_series(1, 300) g; create extension pg_trgm; create index orders_t on orders using gin ((total::text) gin_trgm_ops)");
    lab().sql("tugra_db_src", "postgres", "create database crm");
    lab().sql("tugra_db_src", "crm", "create table contacts(id int primary key, name text); insert into contacts select g, 'c' || g from generate_series(1, 120) g; create view v as select * from contacts");
    lab().sql("tugra_db_src", "postgres", "create role app_user login password 'x'; create role reader nologin; grant reader to app_user");
    lab().start("tugra_db_copy");
  }, 90_000);
  afterAll(() => rmSync(store, { recursive: true, force: true }));

  it("the backup dumps the main database, every other database and the roles", () => {
    const r = lab().bash(local(buildBackupScript(spec("src"), FILE, LOCAL_DEST)));
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
    expect(r.stdout).toMatch(/TUGRA_BACKUP_SIZE \d+/);
  });

  it("the restore loads the main database and the other one into a fresh cluster", () => {
    const r = lab().bash(local(buildRestoreScript(spec("copy"), FILE, LOCAL_DEST, "src")));
    expect(r.stderr).not.toContain("TUGRA_STALLED");
    expect(r.status).toBe(0);
    expect(lab().sql("tugra_db_copy", "app", "select count(*) from orders")).toBe("300\n");
    expect(lab().sql("tugra_db_copy", "crm", "select count(*) from contacts")).toBe("120\n");
  });

  it("the roles are applied after the data, and both clusters then hold the same roles", () => {
    const r = lab().bash(local(applyGlobalsLines(spec("copy"), "src", FILE, LOCAL_DEST).join("\n")));
    expect(parseGlobals(r.stdout)).toEqual({ errors: 0 });
    const names = (c: string) => parseRoles(lab().bash(roleListLines(spec(c)).join("\n")).stdout);
    expect(names("copy")).toEqual(names("src"));
  });

  it("the comparison finds every database of the cluster equal, the schema hash included", async () => {
    const deps = { agentWs: { sendCommand: async (_s: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: r.stdout + r.stderr }; } } };
    const res = await checkClusterConsistency(deps, { serverId: "s1", spec: spec("src") }, { serverId: "s2", spec: spec("copy") });
    expect(res.map((x) => [x.database, x.state])).toEqual([["app", "ok"], ["crm", "ok"], ["postgres", "ok"]]);
  });

  it("a database that was not restored is caught: drop crm on the copy and the comparison says missing", async () => {
    lab().sql("tugra_db_copy", "postgres", "drop database crm");
    const deps = { agentWs: { sendCommand: async (_s: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: r.stdout + r.stderr }; } } };
    const res = await checkClusterConsistency(deps, { serverId: "s1", spec: spec("src") }, { serverId: "s2", spec: spec("copy") });
    expect(res.find((x) => x.database === "crm")!.state).toBe("missing");
  });
});
