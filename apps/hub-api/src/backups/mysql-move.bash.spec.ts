import { gunzipSync, gzipSync } from "node:zlib";
import { readFileSync, rmSync, statSync } from "node:fs";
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
  "CREATE DEFINER=`ghost`@`10.1.%` FUNCTION `f`() RETURNS int RETURN 1 ;;",
  "/*!50106 CREATE*/ /*!50117 DEFINER=`root`@`localhost`*/ /*!50106 EVENT `ev` ON SCHEDULE EVERY 1 DAY DO SELECT 1 */ ;;",
  // MySQL 8.4 and MariaDB 11 write a routine without a version comment
  "CREATE DEFINER=`app`@`%` PROCEDURE `p2`() SELECT 1 ;;",
  // the body of a routine: a line that LOOKS like a header, inside a string and inside BEGIN ... END, is text and must come out as it went in
  "CREATE DEFINER=`app`@`%` PROCEDURE `p3`()",
  "BEGIN",
  "  SET @t = 'first line",
  "CREATE DEFINER=`ghost`@`%` PROCEDURE `fake`() in a string';",
  "/*!50013 DEFINER=`ghost`@`%` SQL SECURITY DEFINER */",
  "  -- CREATE DEFINER=`ghost`@`%` in a comment",
  "END ;;",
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
[ -n "$SLOW_SESSION" ] && { cat >/dev/null; sleep 30; }
{ echo "--- session $(basename "$0") $*"; cat; } >> "$log"
if [ -n "$FAIL_SESSION" ] && grep -q "$FAIL_SESSION" "$log"; then
  echo "ERROR 1064 (42000) at line 2: You have an error in your SQL syntax; check the manual near 'IDENTIFIED WITH caching_sha2_password AS ${HASH}' at line 1" >&2
  exit 1
fi
exit 0
`;
  for (const n of ["mysql", "mariadb"]) lab.bin(n, client);
  lab.bin("mysqldump", `if [ "$1" = --help ]; then echo "--set-gtid-purged --no-tablespaces"; exit 0; fi; cat "$LAB/dump.sql"`);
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
    expect(r.stdout).toMatch(/TUGRA_BACKUP_SIZE=\d+/);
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

  it("the accounts are stored beside the dump privately: the directory 0700, the file 0600, whatever the umask", () => {
    const r = lab.run(`umask 022\n${buildBackupScript(spec("MYSQL"), "t.sql.gz", LOCAL_DEST)}`);
    expect(r.status).toBe(0);
    const dir = join(lab.dir, "backups/src1/t.sql.gz.d");
    expect((statSync(dir).mode & 0o777).toString(8)).toBe("700");
    expect((statSync(join(dir, "users.sql.gz")).mode & 0o777).toString(8)).toBe("600");
  });

  it("an existing account is told the source's authentication string too: CREATE USER IF NOT EXISTS and then ALTER USER, so a password that differs cannot hide", () => {
    backup("MYSQL");
    const users = stored("t.sql.gz.d/users.sql.gz");
    expect(users).toContain("CREATE USER IF NOT EXISTS 'app'@'%' IDENTIFIED WITH 'caching_sha2_password'");
    expect(users).toContain("ALTER USER 'app'@'%' IDENTIFIED WITH 'caching_sha2_password'");
    expect(users.indexOf("ALTER USER 'app'")).toBeLessThan(users.indexOf("-- TUGRA-GRANTS"));
  });

  it("an encrypted destination encrypts the accounts object too (gpg); the dump takes the options its CLIENT has (row 14, MySQL 5.5)", () => {
    const s = buildBackupScript(spec("MYSQL"), "t.sql.gz.gpg", { type: "LOCAL", encryption: { enabled: true, key: "k" } });
    expect(s).toContain("users.sql.gz.gpg");
    const dumpWith = (help: string) => {
      lab.bin("mysqldump", `if [ "$1" = --help ]; then echo "${help}"; exit 0; fi; echo "$*" > "$LAB/dump.args"; cat "$LAB/dump.sql"`);
      const r = backup("MYSQL");
      expect(r.status).toBe(0);
      return lab.read("dump.args");
    };
    const modern = dumpWith("  --set-gtid-purged=name  --no-tablespaces");
    expect(modern).toContain("--set-gtid-purged=OFF");
    expect(modern).toContain("--no-tablespaces");
    expect(modern).toContain("--default-character-set=utf8mb4");
    expect(modern).toContain("--single-transaction --quick --routines --events --triggers");
    // a MySQL 5.5 client knows neither: it keeps the arguments it always had, and the dump works
    const old = dumpWith("  --single-transaction  --routines");
    expect(old).not.toContain("--set-gtid-purged");
    expect(old).not.toContain("--no-tablespaces");
    expect(old).toContain("--single-transaction --quick --routines --events --triggers");
    expect(buildBackupScript(spec("MARIADB"), "t.sql.gz", LOCAL_DEST)).not.toContain("--set-gtid-purged");
  });
});

describe("MySQL / MariaDB move: the carry restore (rows 16 and 17)", () => {
  beforeEach(() => {
    backup("MYSQL");
  });
  const withOrphan = (engine: DbEngine = "MYSQL", env: Record<string, string> = {}) =>
    lab.run(buildRestoreScript({ ...spec(engine), id: "dst1" }, "t.sql.gz", LOCAL_DEST, "src1", { carry: true, orphanDefiner: "`app`@`%`" }), env);

  it("creates the accounts, restores the dump as root, then applies the grants, in that order", () => {
    const r = withOrphan();
    expect(r.status).toBe(0);
    const sessions = lab.read("sessions.log").split("--- session ").filter(Boolean);
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toContain("CREATE USER IF NOT EXISTS 'reports'@'10.%'");
    expect(sessions[0]).toContain("ALTER USER 'reports'@'10.%'");
    expect(sessions[0]).not.toContain("GRANT");
    expect(sessions[1]).toContain("CREATE TABLE `t`");
    expect(sessions[2]).toContain("GRANT SELECT ON `appdb`.* TO `reports`@`10.%`;");
    expect(sessions[1].split("\n")[0]).toContain("--default-character-set=utf8mb4 appdb");
    expect(lab.read("clients.log")).toContain("-uroot");
  });

  it("only a definer HEADER is rewritten: one the target has is kept, one nobody has goes to the application login the owner accepted (never root), text that looks like a header is left alone", () => {
    const r = withOrphan();
    expect(r.status).toBe(0);
    const dump = lab.read("sessions.log").split("--- session ")[2];
    expect(dump).toContain("DEFINER=`app`@`%`");
    expect(dump).toContain("DEFINER=`root`@`localhost`");
    expect(dump).not.toContain("`gone`@`10.0.0.%`");
    expect(dump).toContain("/*!50013 DEFINER=`app`@`%` SQL SECURITY DEFINER */"); // the view's header: the security clause stays
    expect(dump).toContain("/*!50003 CREATE*/ /*!50020 DEFINER=`app`@`%`*/ /*!50003 PROCEDURE `p`() SELECT 1 */;;");
    expect(dump).toContain("CREATE DEFINER=`app`@`%` FUNCTION `f`() RETURNS int RETURN 1 ;;");
    expect(dump).not.toContain("DEFINER=`root`@`%`");
    // the routine whose body holds look-alikes: every line of it is as it was
    for (const line of ["  SET @t = 'first line", "CREATE DEFINER=`ghost`@`%` PROCEDURE `fake`() in a string';", "/*!50013 DEFINER=`ghost`@`%` SQL SECURITY DEFINER */", "  -- CREATE DEFINER=`ghost`@`%` in a comment"]) expect(dump).toContain(`${line}\n`);
    expect(dump).toContain("INSERT INTO `notes` VALUES ('/*!50013 DEFINER=`ghost`@`x` SQL SECURITY DEFINER */');"); // data
    expect(r.stderr).toContain("TUGRA_MYSQL_DEFINERS_REWRITTEN 3");
  });

  it("without the owner's acceptance a definer nobody has STOPS the restore, and nothing is loaded after it", () => {
    const r = lab.run(buildRestoreScript({ ...spec("MYSQL"), id: "dst1" }, "t.sql.gz", LOCAL_DEST, "src1", { carry: true }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_MYSQL_DEFINER_MISSING");
    expect(lab.read("sessions.log")).not.toContain("GRANT SELECT"); // the grants are not applied to a half-loaded copy
  });

  it("a backup without an account list, and one whose accounts could not be read, STOP the restore before any data is loaded", () => {
    for (const [content, code] of [
      [null, "absent"],
      ["-- TUGRA-USERS-UNAVAILABLE\n", "unavailable"],
    ] as const) {
      lab.write("sessions.log", "");
      if (content === null) rmSync(join(lab.dir, "backups/src1/t.sql.gz.d/users.sql.gz"), { force: true });
      else lab.write("backups/src1/t.sql.gz.d/users.sql.gz", gz(content));
      const r = withOrphan();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`TUGRA_MYSQL_USERS_FAILED: ${code}`);
      expect(lab.read("sessions.log")).not.toContain("CREATE TABLE");
    }
  });

  it("a failing account step stops the restore with the error NUMBER only: no account name, no hash, no text of the server's", () => {
    const r = withOrphan("MYSQL", { FAIL_SESSION: "CREATE USER" });
    expect(r.status).not.toBe(0);
    expect(r.stderr.trim().split("\n").filter((l) => l.startsWith("TUGRA_MYSQL"))).toEqual(["TUGRA_MYSQL_USERS_FAILED: ERROR 1064"]);
    expect(r.stderr).not.toContain(HASH);
    expect(r.stderr).not.toContain("syntax");
    expect(lab.read("sessions.log")).not.toContain("CREATE TABLE");
  });

  it("the hashes and the root password never reach a command line, a log or the output", () => {
    const r = withOrphan();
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

describe("a carry restore stopped by its watcher stops what it started inside the database container too (Codex wiring r1 H3)", () => {
  it("at the deadline the import's server sessions are killed through the container (killing the host's docker client alone leaves them running)", () => {
    expect(backup("MYSQL").status).toBe(0);
    const t0 = Date.now();
    const r = lab.run(buildRestoreScript({ ...spec("MYSQL"), id: "dst1" }, "t.sql.gz", LOCAL_DEST, "src1", { carry: true, deadlineSec: 3 }), { SLOW_SESSION: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_STALLED: the run did not finish within its deadline of 3s");
    expect((Date.now() - t0) / 1000).toBeLessThan(25);
    expect(lab.read("queries.log")).toContain("FROM information_schema.processlist WHERE id <> CONNECTION_ID() AND user = 'root' AND host LIKE '127.0.0.1:%'");
  });

  it("a MongoDB carry restore's cancel stops the staged mongorestore inside the container; other engines have nothing to stop", () => {
    const mongo = buildRestoreScript({ id: "dst1", engine: "MONGO", image: "mongo:7", port: 27017, hostPort: null, credentials: { username: "root", password: "pw", database: "admin" } } as DbSpec, "t.archive.gz", LOCAL_DEST, "src1", { carry: true });
    expect(mongo).toMatch(/__cancel\(\) \{ .*docker exec tugra_db_dst1 sh -c .*mongorestore/);
  });
});
