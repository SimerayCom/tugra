import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbSpec } from "../databases/database-script";
import { buildBackupScript, buildRestoreScript } from "../backups/backup-script";
import { LOCAL_DEST } from "../backups/destination";
import { checkClusterConsistency, readClusterExtensions, type RunDeps } from "./db-consistency-run";
import { createExtensionsLines, wantedExtensions } from "./pg-extensions-script";
import { fenceLines, isFenced, isUnfenced, unfenceLines } from "./pg-fence-script";
import { applyGlobalsLines, parseGlobals, parseRoles, roleListLines } from "./pg-globals-script";
import { describePg, until } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });
const FILE = "2026-12-08T10-00-00-000Z.dump.gz";

/**
 * A project move's data path on a real Postgres, in the order the runner runs it: the source is fenced against an outside writer and the copy
 * is fenced from its first moment; the REAL backup script dumps the cluster and its roles; on the copy the extensions are checked and created,
 * then the roles are applied (before any database object); the REAL restore script loads the databases; the comparison reads both clusters;
 * only then the copy is opened to its clients. Only docker is faked (it runs `docker exec <container> <cmd>` against the cluster the container
 * stands for) and the backup folder is a temp directory. The cluster has a policy that names a role, an extension in its own schema, a database
 * with a space in its name and a second database, so each of those is exercised by the one run.
 */
describePg("a cluster moves end to end, in the runner's order, against a real Postgres", (lab) => {
  let store: string;
  const local = (script: string) => script.replaceAll("/etc/tugra/backups", store);
  const deps = (): RunDeps => ({ agentWs: { sendCommand: async (_s: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: r.stdout }; } } });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(() => {
    store = mkdtempSync(join(tmpdir(), "move-"));
  });
  afterAll(() => rmSync(store, { recursive: true, force: true }));

  /** A source cluster with the fixture above (reachable over TCP, as an app's own connection string is). */
  function source(name: string): void {
    lab().start(name, { tcp: true });
    lab().sql(name, "postgres", `create role app_reader nologin; create role app_user login password 'app-secret'; grant app_reader to app_user`);
    lab().sql(name, "postgres", `create database reports`);
    lab().sql(name, "postgres", `create database crm`);
    lab().sql(name, "app", "create schema ext; create extension citext with schema ext; create extension pg_trgm; create table orders(id int primary key, owner ext.citext, total numeric); insert into orders select g, 'u' || g, g * 1.5 from generate_series(1, 300) g; create index orders_t on orders using gin ((total::text) gin_trgm_ops); alter table orders enable row level security; create policy see on orders for select to app_reader using (true); create table w(id serial primary key)");
    lab().sql(name, "reports", "create table k(id int primary key, v text); insert into k values (1, 'a'), (2, 'b')");
    lab().sql(name, "crm", "create table contacts(id int primary key, name text); insert into contacts select g, 'c' || g from generate_series(1, 120) g");
  }

  it("fence, backup, extensions, roles, restore, comparison, unfence: the whole move, with a writer outside the project that never stops", async () => {
    source("tugra_db_src");
    const writer = lab().spawnBackground(`while true; do psql -X -q -h 127.0.0.1 -p ${lab().portOf("tugra_db_src")} -U tugra -d app -c 'insert into w default values' 2>/dev/null; sleep 0.05; done`);
    // the copy logs every statement, the way a cluster configured for auditing does
    lab().start("tugra_db_copy", { args: ["-c", "log_statement=all"] });
    lab().sql("tugra_db_copy", "postgres", `create database reports`);
    lab().sql("tugra_db_copy", "postgres", `create database crm`);
    try {
      await until("the writer is getting rows in", () => Number(lab().sql("tugra_db_src", "app", "select count(*) from w").trim()) > 3);

      // 1. the source refuses its network clients from here on, the copy from its first moment
      expect(isFenced(lab().bash(fenceLines(spec("src")).join("\n")).stdout)).toBe(true);
      expect(isFenced(lab().bash(fenceLines(spec("copy")).join("\n")).stdout)).toBe(true);

      // 2. the real backup script: the main database, the others, the roles
      const b = lab().bash(local(buildBackupScript(spec("src"), FILE, LOCAL_DEST)));
      expect({ status: b.status, cut: b.stdout.includes("truncated") }).toEqual({ status: 0, cut: false });
      expect(b.stdout).toMatch(/TUGRA_BACKUP_SIZE=\d+/);

      // 3. before the restore, on the empty copy: the extensions at their installed versions, then the roles
      const wanted = wantedExtensions(await readClusterExtensions(deps(), { serverId: "s", spec: spec("src") }));
      expect(wanted.map((e) => e.name)).toEqual(["citext", "pg_trgm"]);
      const ext = lab().bash(createExtensionsLines(spec("copy"), wanted, wanted).join("\n"));
      expect(ext.status).toBe(0);
      const roles = lab().bash(local(applyGlobalsLines(spec("copy"), "src", FILE, LOCAL_DEST).join("\n")));
      expect(parseGlobals(roles.stdout)).toEqual({ errors: 0 });

      // 4. the real restore script: it succeeds because the role the policy names exists already
      const r = lab().bash(local(buildRestoreScript(spec("copy"), FILE, LOCAL_DEST, "src")));
      expect({ status: r.status, stalled: r.stdout.includes("TUGRA_STALLED") }).toEqual({ status: 0, stalled: false });
      expect(lab().sql("tugra_db_copy", "app", "select count(*) from orders")).toBe("300\n");
      expect(lab().sql("tugra_db_copy", "crm", "select count(*) from contacts")).toBe("120\n");
      expect(lab().sql("tugra_db_copy", "app", "select polroles::regrole[]::text from pg_policy")).toBe("{app_reader}\n");

      // 5. the roles are all there, and the comparison finds every database equal, extension versions, schemas and sequences included
      const names = async (c: string) => parseRoles(lab().bash(roleListLines(spec(c)).join("\n")).stdout);
      expect(await names("copy")).toEqual(await names("src"));
      const res = await checkClusterConsistency(deps(), { serverId: "s1", spec: spec("src") }, { serverId: "s2", spec: spec("copy") });
      expect(res.map((x) => [x.database, x.state])).toEqual([["app", "ok"], ["crm", "ok"], ["postgres", "ok"], ["reports", "ok"]]);

      // 6. the writer got nothing in after the fence: the source's rows are the rows the dump and the comparison saw
      const frozen = lab().sql("tugra_db_src", "app", "select count(*) from w").trim();
      await wait(1000);
      expect(lab().sql("tugra_db_src", "app", "select count(*) from w").trim()).toBe(frozen);
      expect(lab().sql("tugra_db_copy", "app", "select count(*) from w").trim()).toBe(frozen);

      // 7. verified: the copy opens to its clients; the source stays fenced
      expect(isUnfenced(lab().bash(unfenceLines(spec("copy")).join("\n")).stdout)).toBe(true);
      const tcp = (c: string) => lab().bash(`psql -X -q -At -h 127.0.0.1 -p ${lab().portOf(c)} -U tugra -d app -c 'select 1' 2>&1`).stdout;
      expect(tcp("tugra_db_src")).toMatch(/reject/i);

      // 8. the copy's server log, which records every statement, holds no password verifier
      const verifier = lab().sql("tugra_db_src", "postgres", "select rolpassword from pg_authid where rolname = 'app_user'").trim();
      expect(verifier).toMatch(/^SCRAM-SHA-256\$/);
      expect(lab().logOf("tugra_db_copy")).not.toContain(verifier.split("$")[1].split(":")[1]);
    } finally {
      writer.stop();
    }
  }, 240_000);

  it("a role the database objects name must exist BEFORE the restore: without it the restore fails (why the order matters)", () => {
    source("tugra_db_s2");
    lab().bash(local(buildBackupScript(spec("s2"), FILE, LOCAL_DEST)));
    lab().start("tugra_db_c2");
    lab().sql("tugra_db_c2", "postgres", `create database reports`);
    lab().sql("tugra_db_c2", "postgres", `create database crm`);
    const r = lab().bash(local(buildRestoreScript(spec("c2"), FILE, LOCAL_DEST, "s2")));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/app_reader/);
  }, 120_000);
});
