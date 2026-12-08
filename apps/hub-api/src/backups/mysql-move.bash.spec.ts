import { gunzipSync, gzipSync } from "node:zlib";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildBackupScript, buildRestoreScript } from "./backup-script";
import { LOCAL_DEST } from "./destination";
import { makeLab, type Lab } from "./testing/db-lab";
import type { DbEngine, DbSpec } from "../databases/database-script";

/**
 * Rows 14, 16 and 17 of the move matrix, run for real: the hub-built backup and carry-restore scripts executed by bash against a fake
 * docker and a fake mysql / mariadb client. The fake client answers the account queries from `accounts.txt` and logs every session it
 * is given on stdin (`sessions.log`), so the ORDER (accounts, dump, grants), the DEFINER rewrite and what never shows are asserted.
 */
const HASH = "$A$005$SALTSALTSALTSALTSALT/h4shh4shh4shh4shh4shh4shh4shh4shh4shh4shh4sh";

function spec(engine: DbEngine): DbSpec {
  return { id: "src1", engine, image: "mysql:8", port: 3306, hostPort: null, credentials: { username: "app", password: "app-secret-pw", database: "appdb" } };
}

const DUMP = [
  "/*!40101 SET NAMES utf8mb4 */;",
  "CREATE TABLE `t` (`id` int);",
  "INSERT INTO `t` VALUES (1),(2);",
  // a row value that holds the text of a definition line: data, never rewritten
  "INSERT INTO `notes` VALUES ('/*!50013 DEFINER=`ghost`@`x` SQL SECURITY DEFINER */');",
  "/*!50001 CREATE ALGORITHM=UNDEFINED */",
  "/*!50013 DEFINER=`ghost`@`%` SQL SECURITY DEFINER */",
  "/*!50001 VIEW `v` AS select 1 */;",
  "DELIMITER ;;",
  "/*!50003 CREATE*/ /*!50017 DEFINER=`app`@`%`*/ /*!50003 TRIGGER `trg` BEFORE INSERT ON `t` FOR EACH ROW SET NEW.id = 1 */;;",
  "/*!50003 CREATE*/ /*!50020 DEFINER=`gone`@`10.0.0.%`*/ /*!50003 PROCEDURE `p`() SELECT 1 */;;",
  "/*!50106 CREATE*/ /*!50117 DEFINER=`root`@`localhost`*/ /*!50106 EVENT `ev` ON SCHEDULE EVERY 1 DAY DO SELECT 1 */ ;;",
  // MySQL 8.4 and MariaDB 11 write a routine without a version comment
  "CREATE DEFINER=`ghost`@`10.1.%` FUNCTION `f`() RETURNS int",
  "CREATE DEFINER=`app`@`%` PROCEDURE `p2`()",
  "DELIMITER ;",
  "",
].join("\n");

let lab: Lab;
beforeEach(() => {
  lab = makeLab();
  lab.write("dump.sql", DUMP);
  lab.write("accounts.txt", "'app'@'%'\n'reports'@'10.%'\n");
  lab.write("known.txt", "`root`@`localhost`\n`app`@`%`\n`reports`@`10.%`\n");
  // one fake for mysql and mariadb: a query (-e) is answered, anything else is a session read from stdin
  const client = `
log="$LAB/sessions.log"
q=""; prev=""
for a in "$@"; do [ "$prev" = -e ] && q="$a"; prev="$a"; done
echo "client $(basename "$0") args: $*" >> "$LAB/clients.log"
if [ -n "$q" ]; then
  echo "$q" >> "$LAB/queries.log"
  case "$q" in
    *"FROM mysql.user WHERE user <>"*) [ -n "$NO_ROOT" ] && { echo "ERROR 1045 (28000): Access denied for user 'root'@'localhost'" >&2; exit 1; }; cat "$LAB/accounts.txt" ;;
    *"SHOW CREATE USER 'app'@'%'"*) echo "CREATE USER 'app'@'%' IDENTIFIED WITH 'caching_sha2_password' AS '${HASH}' REQUIRE NONE PASSWORD EXPIRE DEFAULT ACCOUNT UNLOCK" ;;
    *"SHOW CREATE USER 'reports'@'10.%'"*) echo "CREATE USER 'reports'@'10.%' IDENTIFIED WITH 'mysql_native_password' AS '*ABCDEF0123456789ABCDEF0123456789ABCDEF01' REQUIRE NONE" ;;
    *"SHOW GRANTS FOR 'app'@'%'"*) echo "GRANT USAGE ON *.* TO \\\`app\\\`@\\\`%\\\`"; echo "GRANT ALL PRIVILEGES ON \\\`appdb\\\`.* TO \\\`app\\\`@\\\`%\\\`" ;;
    *"SHOW GRANTS FOR 'reports'@'10.%'"*) echo "GRANT SELECT ON \\\`appdb\\\`.* TO \\\`reports\\\`@\\\`10.%\\\`" ;;
    *"SHOW GRANTS FOR"*|*"SHOW CREATE USER"*) echo "ERROR 1141: no such grant" >&2; exit 1 ;;
    *"CHAR(96)"*) cat "$LAB/known.txt" ;;
    *"is_role = 'Y'"*) ;;
    *) ;;
  esac
  exit 0
fi
{ echo "--- session $(basename "$0") $*"; cat; } >> "$log"
if [ -n "$FAIL_SESSION" ] && grep -q "$FAIL_SESSION" "$log"; then
  echo "ERROR 1064 (42000) at line 2: You have an error in your SQL syntax; check the manual near 'IDENTIFIED WITH caching_sha2_password AS ${HASH}' at line 1" >&2
  exit 1
fi
exit 0
`;
  for (const n of ["mysql", "mariadb"]) lab.bin(n, client);
  lab.bin("mysqldump", `cat "$LAB/dump.sql"`);
  lab.bin("mariadb-dump", `cat "$LAB/dump.sql"`);
});
afterEach(() => lab.cleanup());

const backup = (engine: DbEngine, env: Record<string, string> = {}) => lab.run(buildBackupScript(spec(engine), "t.sql.gz", LOCAL_DEST), env);
const restore = (engine: DbEngine, env: Record<string, string> = {}) => lab.run(buildRestoreScript({ ...spec(engine), id: "dst1" }, "t.sql.gz", LOCAL_DEST, "src1", { carry: true }), env);
const stored = (rel: string): string => gunzipSync(readFileSync(join(lab.dir, "backups", "src1", rel))).toString("utf8");

describe("MySQL / MariaDB move: the backup stores the accounts beside the dump (row 17)", () => {
  it("MySQL: SHOW CREATE USER + SHOW GRANTS of every non-system account, creations first, each statement ends with ;", () => {
    const r = backup("MYSQL");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/TUGRA_BACKUP_SIZE \d+/);
    const users = stored("t.sql.gz.d/users.sql.gz");
    expect(users).toContain("CREATE USER IF NOT EXISTS 'app'@'%' IDENTIFIED WITH 'caching_sha2_password'");
    expect(users).toContain("CREATE USER IF NOT EXISTS 'reports'@'10.%'");
    expect(users.indexOf("-- TUGRA-GRANTS")).toBeGreaterThan(users.lastIndexOf("CREATE USER"));
    expect(users).toContain("GRANT SELECT ON `appdb`.* TO `reports`@`10.%`;");
    for (const line of users.split("\n").filter((l) => l && !l.startsWith("--"))) expect(line.endsWith(";")).toBe(true);
    // the system accounts are never asked for
    const asked = lab.read("queries.log");
    expect(asked).toContain("NOT IN ('root','mysql.sys','mysql.session','mysql.infoschema','mariadb.sys','PUBLIC')");
    expect(asked).not.toContain("SHOW CREATE USER 'root'");
  });

  it("MariaDB: the accounts are created bare, the grants carry the hash; roles are asked for", () => {
    const r = backup("MARIADB");
    expect(r.status).toBe(0);
    const users = stored("t.sql.gz.d/users.sql.gz");
    expect(users).toContain("CREATE USER IF NOT EXISTS 'app'@'%';");
    expect(users).not.toContain("SHOW CREATE USER");
    expect(lab.read("queries.log")).toContain("is_role = 'N'");
    expect(lab.read("queries.log")).toContain("is_role = 'Y'");
  });

  it("the hashes and the root password never reach a command line or the script's own output", () => {
    const r = backup("MYSQL");
    expect(r.stdout + r.stderr).not.toContain(HASH);
    expect(lab.dockerCalls()).not.toContain(HASH);
    expect(lab.dockerCalls()).not.toContain("rootpw");
    expect(lab.read("clients.log")).not.toContain(HASH);
    expect(lab.read("clients.log")).not.toContain("rootpw");
  });

  it("when root cannot log in the object is one marker line and the backup still succeeds", () => {
    const r = backup("MYSQL", { NO_ROOT: "1" });
    expect(r.status).toBe(0);
    expect(stored("t.sql.gz.d/users.sql.gz").trim()).toBe("-- TUGRA-USERS-UNAVAILABLE");
  });

  it("an account the server will not show makes the whole object the marker, never a half list, and the backup still succeeds", () => {
    lab.write("accounts.txt", "'app'@'%'\n'broken'@'%'\n");
    const r = backup("MYSQL");
    expect(r.status).toBe(0);
    expect(stored("t.sql.gz.d/users.sql.gz").trim()).toBe("-- TUGRA-USERS-UNAVAILABLE");
  });

  it("an encrypted destination encrypts the accounts object too (gpg), and the dump flags are in place (row 14)", () => {
    const s = buildBackupScript(spec("MYSQL"), "t.sql.gz.gpg", { type: "LOCAL", encryption: { enabled: true, key: "k" } });
    expect(s).toContain("users.sql.gz.gpg");
    const plain = buildBackupScript(spec("MYSQL"), "t.sql.gz", LOCAL_DEST);
    expect(plain).toContain("--set-gtid-purged=OFF");
    expect(plain).toContain("--default-character-set=utf8mb4");
    expect(buildBackupScript(spec("MARIADB"), "t.sql.gz", LOCAL_DEST)).not.toContain("--set-gtid-purged");
  });
});

describe("MySQL / MariaDB move: the carry restore (rows 16 and 17)", () => {
  beforeEach(() => {
    backup("MYSQL");
  });

  it("creates the accounts, restores the dump as root, then applies the grants, in that order", () => {
    const r = restore("MYSQL");
    expect(r.status).toBe(0);
    const sessions = lab.read("sessions.log").split("--- session ").filter(Boolean);
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toContain("CREATE USER IF NOT EXISTS 'reports'@'10.%'");
    expect(sessions[0]).not.toContain("GRANT");
    expect(sessions[1]).toContain("CREATE TABLE `t`");
    expect(sessions[2]).toContain("GRANT SELECT ON `appdb`.* TO `reports`@`10.%`;");
    expect(sessions[2]).not.toContain("CREATE TABLE");
    // the dump session is the restore into the database, as root, in utf8mb4
    expect(sessions[1].split("\n")[0]).toContain("--default-character-set=utf8mb4 appdb");
    expect(lab.read("clients.log")).toContain("-uroot");
  });

  it("a DEFINER the target has is kept; one it lacks is removed; a row value that looks like a definition is never touched", () => {
    const r = restore("MYSQL");
    expect(r.status).toBe(0);
    const dump = lab.read("sessions.log").split("--- session ")[2];
    expect(dump).toContain("DEFINER=`app`@`%`"); // exists on the target: kept
    expect(dump).toContain("DEFINER=`root`@`localhost`"); // the server's own: kept
    expect(dump).not.toContain("DEFINER=`ghost`@`%`"); // the view's: removed, the SQL SECURITY clause stays
    expect(dump).toContain("/*!50013  SQL SECURITY DEFINER */");
    expect(dump).not.toContain("`gone`@`10.0.0.%`");
    expect(dump).toContain("CREATE  FUNCTION `f`() RETURNS int"); // the plain form (MySQL 8.4, MariaDB 11): removed
    expect(dump).toContain("CREATE DEFINER=`app`@`%` PROCEDURE `p2`()"); // and kept when the target has the account
    expect(dump).toContain("/*!50003 CREATE*/ /*!50020 */ /*!50003 PROCEDURE `p`() SELECT 1 */;;"); // the procedure's definer is gone, the rest is intact
    expect(dump).toContain("INSERT INTO `notes` VALUES ('/*!50013 DEFINER=`ghost`@`x` SQL SECURITY DEFINER */');"); // data
    expect(r.stderr).toContain("TUGRA_MYSQL_DEFINERS_REWRITTEN 3");
  });

  it("a backup without an account list restores the data and says so; so does one whose accounts could not be read", () => {
    for (const [content, note] of [
      [null, "holds no account list"],
      ["-- TUGRA-USERS-UNAVAILABLE\n", "could not be read"],
    ] as const) {
      lab.write("sessions.log", "");
      if (content === null) rmSync(join(lab.dir, "backups/src1/t.sql.gz.d/users.sql.gz"), { force: true });
      else lab.write("backups/src1/t.sql.gz.d/users.sql.gz", gz(content));
      const r = restore("MYSQL");
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(note);
      const sessions = lab.read("sessions.log").split("--- session ").filter(Boolean);
      expect(sessions).toHaveLength(1); // the dump only
      expect(sessions[0]).toContain("CREATE TABLE `t`");
    }
  });

  it("a failing account step stops the restore with the error code only: no account name, no hash", () => {
    const r = restore("MYSQL", { FAIL_SESSION: "CREATE USER" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_MYSQL_USERS_FAILED");
    expect(r.stderr).toContain("ERROR 1064");
    expect(r.stderr).not.toContain(HASH);
    expect(r.stderr).not.toContain("caching_sha2_password AS");
    expect(lab.read("sessions.log")).not.toContain("CREATE TABLE"); // the data was not loaded into a half-made target
  });

  it("the hashes and the root password never reach a command line, a log or the output", () => {
    const r = restore("MYSQL");
    expect(r.stdout + r.stderr).not.toContain(HASH);
    expect(lab.dockerCalls()).not.toContain(HASH);
    expect(lab.dockerCalls()).not.toContain("rootpw");
    expect(lab.read("clients.log")).not.toContain(HASH);
  });

  it("a restore that does not carry is what it was: the app user loads the dump, no account is touched", () => {
    const s = buildRestoreScript({ ...spec("MYSQL"), id: "dst1" }, "t.sql.gz", LOCAL_DEST, "src1");
    expect(s).not.toContain("users.sql");
    expect(s).toContain("-u'app' --protocol=TCP -h127.0.0.1 'appdb'");
  });
});

const gz = (text: string): Buffer => gzipSync(Buffer.from(text));
