import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbSpec } from "../databases/database-script";
import { LOCAL_DEST } from "../backups/destination";
import { applyGlobalsLines, compareRoleFacts, parseGlobals, parseRoleFacts, parseRoles, roleFactsLines, roleListLines } from "./pg-globals-script";
import { describePg } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });

describePg("the cluster's roles travel with a copy, against a real Postgres", (lab) => {
  let store: string;
  const FILE = "2026-12-08T10-00-00-000Z.dump.gz";
  /** The script reads /etc/tugra/backups; the specs point it at a temp directory (the only thing rewritten). */
  const local = (lines: string[]) => lines.join("\n").replaceAll("/etc/tugra/backups", store);

  beforeAll(() => {
    store = mkdtempSync(join(tmpdir(), "globals-"));
    lab().start("tugra_db_src");
    lab().sql("tugra_db_src", "postgres", "create role app_user login password 'app-secret'; create role reader nologin; grant reader to app_user; create role \"odd.name\" login; create role \"two words\" nologin; create role \"line\nbreak\" nologin; alter role app_user set search_path = app");
    // the copy logs every statement, like a cluster configured for auditing
    lab().start("tugra_db_copy", { args: ["-c", "log_statement=all", "-c", "log_min_error_statement=error"] });
    // the globals object a backup stores beside the main one: pg_dumpall -g | gzip
    mkdirSync(join(store, "src", `${FILE}.d`), { recursive: true });
    const r = lab().bash(`pg_dumpall -h '${lab().socketOf("tugra_db_src")}' -p ${lab().portOf("tugra_db_src")} -U tugra -g -l app | gzip > '${join(store, "src", `${FILE}.d`, "globals.sql.gz")}'`);
    expect(r.status).toBe(0);
  }, 90_000);
  afterAll(() => rmSync(store, { recursive: true, force: true }));

  it("lists the roles of a cluster without the built-in pg_ ones", () => {
    const r = lab().bash(roleListLines(spec("src")).join("\n"));
    expect(parseRoles(r.stdout)?.sort()).toEqual(["app_user", "line\nbreak", "odd.name", "reader", "tugra", "two words"]);
  });

  it("applies every role but the login: attributes, password hash, membership and per-role settings", () => {
    const r = lab().bash(local(applyGlobalsLines(spec("copy"), "src", FILE, LOCAL_DEST)));
    expect(r.stderr).toBe("");
    expect(parseGlobals(r.stdout)).toEqual({ errors: 0 });
    expect(parseRoles(lab().bash(roleListLines(spec("copy")).join("\n")).stdout)?.sort()).toEqual(["app_user", "line\nbreak", "odd.name", "reader", "tugra", "two words"]);
    expect(lab().sql("tugra_db_copy", "postgres", "select rolcanlogin from pg_roles where rolname = 'app_user'")).toBe("t\n");
    expect(lab().sql("tugra_db_copy", "postgres", "select count(*) from pg_auth_members m join pg_roles r on r.oid = m.roleid where r.rolname = 'reader'")).toBe("1\n");
    // the password hash came over: the copy's role has the source's verifier, not an empty one
    expect(lab().sql("tugra_db_copy", "postgres", "select rolpassword is not null from pg_authid where rolname = 'app_user'")).toBe("t\n");
    expect(lab().sql("tugra_db_copy", "postgres", "select setconfig::text from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = 'app_user'")).toContain("search_path");
  });

  it("the roles of two clusters are compared by their attributes, memberships, password and settings, not by their names", () => {
    lab().start("tugra_db_facts");
    lab().bash(local(applyGlobalsLines(spec("facts"), "src", FILE, LOCAL_DEST)));
    const facts = (c: string) => parseRoleFacts(lab().bash(roleFactsLines(spec(c)).join("\n")).stdout)!;
    const wanted = ["app_user", "line\nbreak", "odd.name", "reader", "two words"];
    expect(compareRoleFacts(wanted, facts("src"), facts("facts"))).toEqual({ missing: [], differs: [] }); // odd names too
    // another attribute, another membership, another password, another setting, and a role that is gone
    lab().sql("tugra_db_facts", "postgres", "alter role \"odd.name\" createdb");
    lab().sql("tugra_db_facts", "postgres", "revoke reader from app_user");
    lab().sql("tugra_db_facts", "postgres", "alter role reader password 'something-else'");
    lab().sql("tugra_db_facts", "postgres", "alter role \"two words\" set work_mem = '64MB'");
    lab().sql("tugra_db_facts", "postgres", "drop role \"line\nbreak\"");
    const d = compareRoleFacts(wanted, facts("src"), facts("facts"));
    expect(d.missing).toEqual(["line\nbreak"]);
    expect(d.differs).toEqual([
      { role: "app_user", what: ["memberships"] },
      { role: "odd.name", what: ["attributes"] },
      { role: "reader", what: ["password"] },
      { role: "two words", what: ["settings"] },
    ]);
  });

  it("a facts list that is cut off or whose count does not match is no answer", () => {
    const ok = lab().bash(roleFactsLines(spec("src")).join("\n")).stdout;
    expect(parseRoleFacts(ok)).not.toBeNull();
    expect(parseRoleFacts(`${ok}\n…(truncated)`)).toBeNull();
    expect(parseRoleFacts(ok.split("\n").slice(1).join("\n"))).toBeNull();
    expect(parseRoleFacts("TUGRA_RD zz")).toBeNull();
  });

  it("the login's own role is left alone (it exists, with the same password)", () => {
    const before = lab().sql("tugra_db_copy", "postgres", "select md5(rolpassword::text) from pg_authid where rolname = 'tugra'");
    lab().bash(local(applyGlobalsLines(spec("copy"), "src", FILE, LOCAL_DEST)));
    expect(lab().sql("tugra_db_copy", "postgres", "select md5(rolpassword::text) from pg_authid where rolname = 'tugra'")).toBe(before);
  });

  it("running it again is harmless: a role that exists is not an error", () => {
    const r = lab().bash(local(applyGlobalsLines(spec("copy"), "src", FILE, LOCAL_DEST)));
    expect(parseGlobals(r.stdout)).toEqual({ errors: 0 });
  });

  it("a backup without globals (an older one) says none and changes nothing", () => {
    const r = lab().bash(local(applyGlobalsLines(spec("copy"), "src", "old.dump.gz", LOCAL_DEST)));
    expect(r.status).toBe(0);
    expect(parseGlobals(r.stdout)).toBe("none");
  });

  it("a line that fails for another reason is counted (a tablespace that cannot exist here)", () => {
    mkdirSync(join(store, "bad", `${FILE}.d`), { recursive: true });
    lab().bash(`printf "CREATE TABLESPACE nope OWNER tugra LOCATION '/nonexistent/dir';\\nCREATE ROLE ok_role;\\n" | gzip > '${join(store, "bad", `${FILE}.d`, "globals.sql.gz")}'`);
    const r = lab().bash(local(applyGlobalsLines(spec("copy"), "bad", FILE, LOCAL_DEST)));
    expect(parseGlobals(r.stdout)).toEqual({ errors: 1 });
    expect(lab().sql("tugra_db_copy", "postgres", "select count(*) from pg_roles where rolname = 'ok_role'")).toBe("1\n"); // the rest still applied
  });

  it("the replay writes no password verifier to the server log, though the cluster logs every statement (and does when the same SQL is replayed plainly)", () => {
    const verifier = lab().sql("tugra_db_src", "postgres", "select rolpassword from pg_authid where rolname = 'app_user'").trim();
    expect(verifier).toMatch(/^SCRAM-SHA-256\$/);
    const salt = verifier.split("$")[1].split(":")[1];
    // a fresh copy cluster, so the log holds only this replay
    lab().start("tugra_db_quiet", { args: ["-c", "log_statement=all", "-c", "log_min_error_statement=error"] });
    lab().bash(local(applyGlobalsLines(spec("quiet"), "src", FILE, LOCAL_DEST)));
    expect(lab().logOf("tugra_db_quiet")).not.toContain(salt);
    // the control: the same stored statements replayed without the quieting do reach the log, so the check above can fail
    lab().start("tugra_db_loud", { args: ["-c", "log_statement=all", "-c", "log_min_error_statement=error"] });
    lab().bash(`gunzip -c '${join(store, "src", `${FILE}.d`, "globals.sql.gz")}' | grep -v 'ROLE tugra' | psql -X -q -h '${lab().socketOf("tugra_db_loud")}' -p ${lab().portOf("tugra_db_loud")} -U tugra -d postgres >/dev/null 2>&1`);
    expect(lab().logOf("tugra_db_loud")).toContain(salt);
  }, 60_000);

  it("never prints the password", () => {
    const r = lab().bash(local(applyGlobalsLines(spec("copy"), "src", FILE, LOCAL_DEST)));
    expect(r.stdout + r.stderr).not.toContain("pw-never-printed");
  });
});

describe("parseGlobals", () => {
  it("reads the marker; nothing else is an answer", () => {
    expect(parseGlobals("TUGRA_GLOBALS none")).toBe("none");
    expect(parseGlobals("x\nTUGRA_GLOBALS errors=3\n")).toEqual({ errors: 3 });
    expect(parseGlobals("")).toBeNull();
  });
});
