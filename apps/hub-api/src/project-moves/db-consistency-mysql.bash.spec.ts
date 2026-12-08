import { makeLab, type Lab } from "../backups/testing/db-lab";
import { compareMysql, exactTablesOf, mysqlFingerprintCommand, parseMysqlFingerprint } from "./db-consistency-mysql";
import type { DbEngine, DbSpec } from "../databases/database-script";

/**
 * Row 20 for MySQL / MariaDB, run for real: the check script the hub builds is executed by bash against a fake docker and a fake
 * mysql client, once for a "source" and once for a "copy" (two labs), and the two outputs are compared by the hub's own parser. The fake
 * answers every query from the files of its lab, so a difference between the labs is a difference between the two databases.
 */
function spec(engine: DbEngine, id: string): DbSpec {
  return { id, engine, image: "mysql:8", port: 3306, hostPort: null, credentials: { username: "app", password: "app-secret-pw", database: "appdb" } };
}

const CLIENT = `
echo "$(basename "$0") $*" >> "$LAB/clients.log"
q=""; prev=""
for a in "$@"; do [ "$prev" = -e ] && q="$a"; prev="$a"; done
echo "$q" >> "$LAB/queries.log"
case "$q" in
  *"FROM information_schema.tables"*) cat "$LAB/tables.tsv" ;;
  *"SELECT COUNT(*) FROM \\\`appdb\\\`.\\\`"*) t=\${q#*appdb\\\`.\\\`}; t=\${t%%\\\`*}; cat "$LAB/count.$t" ;;
  *"information_schema.columns"*) cat "$LAB/schema.columns" ;;
  *"information_schema.statistics"*) cat "$LAB/schema.indexes" ;;
  *"FROM information_schema.views WHERE table_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.views" ;;
  *"information_schema.routines WHERE routine_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.routines" ;;
  *"information_schema.triggers WHERE trigger_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.triggers" ;;
  *"information_schema.events WHERE event_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.events" ;;
  *"UNION ALL"*) cat "$LAB/definers.tsv" ;;
  *"FROM mysql.user WHERE user <>"*) [ -f "$LAB/no-root" ] && { echo "ERROR 1045 (28000): Access denied for user 'root'" >&2; exit 1; }; cat "$LAB/accounts.tsv" ;;
  *"SHOW GRANTS FOR"*) k=\${q#SHOW GRANTS FOR }; k=\${k//[^A-Za-z0-9]/_}; cat "$LAB/grants.$k" ;;
esac
exit 0
`;

/** One simulated database: the same content in every lab unless a test changes a file. */
function populate(lab: Lab) {
  lab.write("tables.tsv", "orders\t12\nusers\t3\nbig\t5000000\n");
  lab.write("count.orders", "12\n");
  lab.write("count.users", "3\n");
  lab.write("schema.columns", "orders\tid\t1\tint\tNO\t\t\t\nusers\tid\t1\tint\tNO\t\t\t\n");
  lab.write("schema.indexes", "orders\tPRIMARY\t1\tid\t0\tBTREE\n");
  lab.write("schema.views", "v_orders\tDEFINER\n");
  lab.write("schema.routines", "PROCEDURE\tp\n");
  lab.write("schema.triggers", "trg\torders\tBEFORE\tINSERT\n");
  lab.write("schema.events", "");
  lab.write("definers.tsv", "view\tv_orders\tapp@%\nroutine\tp\tapp@%\ntrigger\ttrg\tapp@%\n");
  lab.write("accounts.tsv", "'app'@'%'\tcaching_sha2_password\n'reports'@'10.%'\tmysql_native_password\n");
  lab.write(grantsFile("'app'@'%'"), "GRANT USAGE ON *.* TO `app`@`%`\nGRANT ALL PRIVILEGES ON `appdb`.* TO `app`@`%`\n");
  lab.write(grantsFile("'reports'@'10.%'"), "GRANT SELECT ON `appdb`.* TO `reports`@`10.%`\n");
  for (const n of ["mysql", "mariadb"]) lab.bin(n, CLIENT);
}

const grantsFile = (acct: string): string => `grants.${acct.replace(/[^A-Za-z0-9]/g, "_")}`;

const SECRET_HASH = "$A$005$SALTSALTSALTSALTSALT/h4shh4shh4shh4shh4shh4shh4shh4shh4shh4shh4sh";

let src: Lab;
let dst: Lab;
beforeEach(() => {
  src = makeLab();
  dst = makeLab();
  populate(src);
  populate(dst);
});
afterEach(() => {
  src.cleanup();
  dst.cleanup();
});

function fingerprint(lab: Lab, command: string) {
  const r = lab.run(command);
  return { ...r, fp: parseMysqlFingerprint(r.stdout) };
}

function both(engine: DbEngine = "MYSQL") {
  const a = fingerprint(src, mysqlFingerprintCommand(spec(engine, "src1")));
  const b = fingerprint(dst, mysqlFingerprintCommand(spec(engine, "dst1"), { kind: "list", tables: exactTablesOf(a.fp) }));
  return { a, b };
}

describe("MySQL / MariaDB consistency check (row 20), the script run for real", () => {
  it("small tables are counted one by one, a large one is an estimate; the copy counts exactly the tables the source did", () => {
    const { a, b } = both();
    expect(a.status).toBe(0);
    expect(a.fp.done).toBe(true);
    expect(a.fp.tables.get("orders")).toEqual({ rows: 12, kind: "x" });
    expect(a.fp.tables.get("big")).toEqual({ rows: 5000000, kind: "e" });
    expect(exactTablesOf(a.fp).sort()).toEqual(["orders", "users"]);
    // the copy was told which: its "big" is the estimate again, never counted
    expect(b.fp.tables.get("big")?.kind).toBe("e");
    expect(dst.read("queries.log")).not.toContain("COUNT(*) FROM `appdb`.`big`");
    expect(src.read("queries.log")).not.toContain("COUNT(*) FROM `appdb`.`big`");
  });

  it("an identical copy passes, with the summary the report shows (exact and estimated tables, accounts)", () => {
    const { a, b } = both();
    const out = compareMysql(a.fp, b.fp);
    expect(out.mismatches).toEqual([]);
    expect(out.ok).toBe(true);
    expect(out.summary).toMatchObject({ objects: 3, exactObjects: 2, estimatedObjects: 1, rows: 15, schemaChecked: true, usersChecked: true, users: 2, definersRewritten: 0 });
  });

  it("a copy that lost rows fails, naming the table and both counts", () => {
    dst.write("count.orders", "11\n");
    const { a, b } = both();
    const out = compareMysql(a.fp, b.fp);
    expect(out.ok).toBe(false);
    expect(out.countsOk).toBe(false);
    expect(out.mismatches).toEqual(["table orders: 12 rows on the source, 11 on the copy"]);
  });

  it("a missing table, a large table that lost most of its rows, and an extra table are all found", () => {
    dst.write("tables.tsv", "orders\t12\nbig\t1000000\nextra\t1\n");
    dst.write("count.extra", "1\n");
    const { a, b } = both();
    const out = compareMysql(a.fp, b.fp);
    expect(out.ok).toBe(false);
    expect(out.mismatches).toEqual(
      expect.arrayContaining(["table users is missing on the copy", "table big: about 5000000 rows (estimated) on the source, about 1000000 on the copy", "table extra is on the copy but not on the source"]),
    );
  });

  it("two estimates inside the sampling margin agree", () => {
    dst.write("tables.tsv", "orders\t12\nusers\t3\nbig\t4200000\n");
    const { a, b } = both();
    expect(compareMysql(a.fp, b.fp).ok).toBe(true);
  });

  it("a changed column, index, view, routine, trigger or event is a schema mismatch that says which", () => {
    for (const [file, group] of [
      ["schema.columns", "columns"],
      ["schema.indexes", "indexes"],
      ["schema.views", "views"],
      ["schema.routines", "routines"],
      ["schema.triggers", "triggers"],
      ["schema.events", "events"],
    ] as const) {
      populate(dst);
      dst.write(file, "something else\n");
      const { a, b } = both();
      const out = compareMysql(a.fp, b.fp);
      expect(out.schemaOk).toBe(false);
      expect(out.mismatches).toEqual([`the ${group} of the copy differ from the source's`]);
    }
  });

  it("a definer the move replaced is counted, not a mismatch", () => {
    dst.write("definers.tsv", "view\tv_orders\troot@localhost\nroutine\tp\tapp@%\ntrigger\ttrg\troot@localhost\n");
    const { a, b } = both();
    const out = compareMysql(a.fp, b.fp);
    expect(out.ok).toBe(true);
    expect(out.summary.definersRewritten).toBe(2);
  });

  it("an account that is missing, or whose grants differ, fails; the password hash is not part of the comparison", () => {
    dst.write("accounts.tsv", "'app'@'%'\tcaching_sha2_password\n");
    let { a, b } = both();
    expect(compareMysql(a.fp, b.fp).mismatches).toEqual(["account 'reports'@'10.%' is missing on the copy"]);
    populate(dst);
    dst.write(grantsFile("'reports'@'10.%'"), "GRANT SELECT, INSERT ON `appdb`.* TO `reports`@`10.%`\n");
    ({ a, b } = both());
    expect(compareMysql(a.fp, b.fp).mismatches).toEqual(["account 'reports'@'10.%': its plugin or grants differ on the copy"]);
    // MariaDB's GRANT USAGE line carries the hash: a different hash of the same account is the same account
    populate(src);
    populate(dst);
    src.write(grantsFile("'reports'@'10.%'"), "GRANT USAGE ON *.* TO `reports`@`10.%` IDENTIFIED BY PASSWORD '*AAAA'\nGRANT SELECT ON `appdb`.* TO `reports`@`10.%`\n");
    dst.write(grantsFile("'reports'@'10.%'"), "GRANT USAGE ON *.* TO `reports`@`10.%` IDENTIFIED BY PASSWORD '*BBBB'\nGRANT SELECT ON `appdb`.* TO `reports`@`10.%`\n");
    ({ a, b } = both("MARIADB"));
    expect(compareMysql(a.fp, b.fp).usersOk).toBe(true);
  });

  it("a server whose root login does not work says its accounts were not checked; the data still is", () => {
    src.write("no-root", "");
    dst.write("no-root", "");
    const { a, b } = both();
    const out = compareMysql(a.fp, b.fp);
    expect(out.ok).toBe(true);
    expect(out.summary.usersChecked).toBe(false);
    expect(out.summary.schemaChecked).toBe(true);
  });

  it("a run that did not reach its end is never taken as a match", () => {
    const { a, b } = both();
    const cut = parseMysqlFingerprint(src.run(mysqlFingerprintCommand(spec("MYSQL", "src1"))).stdout.replace("TUGRA_FP_DONE", ""));
    expect(compareMysql(cut, b.fp).ok).toBe(false);
    expect(a.fp.done).toBe(true);
  });

  it("the application's password rides the environment only; no hash, no row value is in the script's output", () => {
    src.write(grantsFile("'app'@'%'"), `GRANT USAGE ON *.* TO \`app\`@\`%\` IDENTIFIED BY PASSWORD '${SECRET_HASH}'\n`);
    const cmd = mysqlFingerprintCommand(spec("MYSQL", "src1"));
    const r = src.run(cmd);
    expect(r.stdout + r.stderr).not.toContain(SECRET_HASH);
    expect(r.stdout + r.stderr).not.toContain("app-secret-pw");
    expect(src.read("clients.log")).not.toContain("app-secret-pw");
    expect(cmd).toContain("MYSQL_PWD='app-secret-pw'"); // the same way the dump hands it over
    expect(src.read("clients.log")).not.toContain("rootpw");
  });

  it("MySQL asks for fresh statistics (information_schema_stats_expiry), MariaDB does not know that variable", () => {
    fingerprint(src, mysqlFingerprintCommand(spec("MYSQL", "src1")));
    expect(src.read("queries.log")).toContain("information_schema_stats_expiry = 0");
    const lab2 = makeLab();
    populate(lab2);
    fingerprint(lab2, mysqlFingerprintCommand(spec("MARIADB", "m1")));
    expect(lab2.read("queries.log")).not.toContain("information_schema_stats_expiry");
    lab2.cleanup();
  });

  it("a database name that is not plain is refused before a script is built", () => {
    expect(() => mysqlFingerprintCommand({ ...spec("MYSQL", "x"), credentials: { username: "app", password: "p", database: "a'; DROP" } })).toThrow();
  });
});
