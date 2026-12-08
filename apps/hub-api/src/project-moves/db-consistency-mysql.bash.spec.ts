import { makeLab, type Lab } from "../backups/testing/db-lab";
import { compareMysql, mysqlDigestCommand, mysqlInventoryCommand, parseMysqlDigests, parseMysqlInventory, TABLES_PER_READ, type DefinerPolicy } from "./db-consistency-mysql";
import type { DbEngine, DbSpec } from "../databases/database-script";

/**
 * Row 20 for MySQL / MariaDB, run for real: the check scripts the hub builds are executed by bash against a fake docker and a fake mysql
 * client, once for a "source" and once for a "copy" (two labs). The client VALIDATES ITS LOGIN: the application's reads must name the
 * application's own user (`-uapp`), the accounts are read as root. A script that gave the SQL text as the login (the bug of the first
 * version) gets "Access denied" here, as it does from a real server.
 */
const spec = (engine: DbEngine, id: string): DbSpec => ({ id, engine, image: "mysql:8", port: 3306, hostPort: null, credentials: { username: "app", password: "app-secret-pw", database: "appdb" } });
const grantsFile = (acct: string): string => `grants.${acct.replace(/[^A-Za-z0-9]/g, "_")}`;

const CLIENT = `
echo "$(basename "$0") $*" >> "$LAB/clients.log"
user=""; q=""; prev=""
for a in "$@"; do
  case "$a" in -u*) user="\${a#-u}";; esac
  [ "$prev" = -e ] && q="$a"; prev="$a"
done
echo "$q" >> "$LAB/queries.log"
rootq() { case "$q" in *"FROM mysql."*|"SHOW GRANTS"*|*"table_schema = 'mysql'"*) return 0;; esac; return 1; }
if rootq; then want=root; else want=app; fi
if [ "$user" != "$want" ]; then echo "ERROR 1045 (28000): Access denied for user '$user'@'localhost' (using password: YES)" >&2; exit 1; fi
[ -n "$WRONG_PASSWORD" ] && [ "$want" = app ] && [ "$MYSQL_PWD" != "app-secret-pw" ] && { echo "ERROR 1045 (28000): Access denied" >&2; exit 1; }
[ -f "$LAB/fail.query" ] && case "$q" in *"$(cat "$LAB/fail.query")"*) echo "ERROR 1146 (42S02): Table doesn't exist" >&2; exit 1;; esac
[ -f "$LAB/fail.grants" ] && case "$q" in "SHOW GRANTS"*) echo "ERROR 1141 (42000): There is no such grant" >&2; exit 1;; esac
case "$q" in
  *"table_schema = 'information_schema' AND table_name = 'CHECK_CONSTRAINTS'"*) [ -f "$LAB/no-checks" ] && echo 0 || echo 1 ;;
  *"table_schema = 'mysql' AND table_name = "*) t=\${q##*table_name = \'}; t=\${t%%\'*}; [ -f "$LAB/no.$t" ] && echo 0 || echo 1 ;;
  *"FROM information_schema.check_constraints"*) cat "$LAB/schema.checks" ;;
  *"FROM information_schema.key_column_usage"*) cat "$LAB/schema.foreign_keys" ;;
  *"is_role = 'Y'"*) cat "$LAB/roles.txt" ;;
  *"FROM mysql.roles_mapping"*) cat "$LAB/rolemap.tsv" ;;
  *"default_role <> ''"*) cat "$LAB/defaultroles.tsv" ;;
  *"FROM mysql.default_roles"*) cat "$LAB/mysql.defaultroles.tsv" ;;
  *"FROM information_schema.tables"*) cat "$LAB/tables.txt" ;;
  *"GROUP_CONCAT(CONCAT(CHAR(96)"*) t=\${q#*table_name = \\'}; t=\${t%%\\'*}; [ -f "$LAB/pk.$t" ] && cat "$LAB/pk.$t" || echo NULL ;;
  *"FROM information_schema.columns WHERE table_schema = 'appdb' AND table_name"*) t=\${q#*table_name = \\'}; t=\${t%%\\'*}; cat "$LAB/nc.$t" ;;
  *"SELECT COUNT(*) FROM \\\`appdb\\\`.\\\`"*) t=\${q#*appdb\\\`.\\\`}; t=\${t%%\\\`*}; cat "$LAB/count.$t" ;;
  *"SELECT * FROM \\\`appdb\\\`.\\\`"*) t=\${q#*appdb\\\`.\\\`}; t=\${t%%\\\`*}; echo "$t: \${q##*ORDER BY }" >> "$LAB/order.log"; cat "$LAB/rows.$t" ;;
  *"FROM information_schema.columns"*) cat "$LAB/schema.columns" ;;
  *"FROM information_schema.statistics"*) cat "$LAB/schema.indexes" ;;
  *"FROM information_schema.views WHERE table_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.views" ;;
  *"FROM information_schema.routines WHERE routine_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.routines" ;;
  *"FROM information_schema.triggers WHERE trigger_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.triggers" ;;
  *"FROM information_schema.events WHERE event_schema = 'appdb' ORDER BY"*) cat "$LAB/schema.events" ;;
  *"UNION ALL"*) cat "$LAB/definers.tsv" ;;
  *"CONCAT(user, CHAR(64), host) FROM mysql.user"*) cat "$LAB/known.txt" ;;
  *"FROM mysql.user WHERE user <>"*) [ -f "$LAB/no-root" ] && { echo "ERROR 1045 (28000): Access denied for user 'root'" >&2; exit 1; }; cat "$LAB/accounts.tsv" ;;
  "SHOW GRANTS FOR"*) k=\${q#SHOW GRANTS FOR }; k=\${k//[^A-Za-z0-9]/_}; cat "$LAB/grants.$k" ;;
esac
exit 0
`;

function populate(lab: Lab) {
  lab.write("tables.txt", "nopk\norders\n");
  lab.write("pk.orders", "`id`\n");
  lab.write("nc.nopk", "2\n");
  lab.write("count.orders", "12\n");
  lab.write("count.nopk", "3\n");
  lab.write("rows.orders", "1\ta\n2\tb\n");
  lab.write("rows.nopk", "1\tx\n1\tx\n2\ty\n");
  lab.write("schema.columns", "orders\tid\t1\tint\tNO\t<NULL>\t\t\t\t\n");
  lab.write("schema.indexes", "orders\tPRIMARY\t1\tid\t\t0\tBTREE\n");
  lab.write("schema.views", "v_orders\tselect 1\tNONE\tYES\tDEFINER\n");
  lab.write("schema.routines", "PROCEDURE\tp\t\tBEGIN SELECT 1; END\tNO\tCONTAINS SQL\tDEFINER\n");
  lab.write("schema.triggers", "trg\torders\tBEFORE\tINSERT\tROW\tSET NEW.id = 1\n");
  lab.write("schema.events", "");
  lab.write("schema.foreign_keys", "orders\torders_fk\t1\tcustomer\tappdb\tcustomers\tid\tCASCADE\tRESTRICT\n");
  lab.write("schema.checks", "orders_chk\t(`qty` > 0)\n");
  lab.write("roles.txt", "'reader'@''\n");
  lab.write(grantsFile("'reader'@''"), "GRANT SELECT ON `appdb`.* TO `reader`\n");
  lab.write("rolemap.tsv", "reports\t10.%\treader\tN\n");
  lab.write("defaultroles.tsv", "'reports'@'10.%'\treader\n");
  lab.write("mysql.defaultroles.tsv", "'reports'@'10.%'\t'reader'@'%'\n");
  lab.write("definers.tsv", "view\tv_orders\tapp@%\nroutine\tPROCEDURE:p\tapp@%\ntrigger\ttrg\tapp@%\n");
  lab.write("known.txt", "app@%\nreports@10.%\nroot@localhost\n");
  lab.write("accounts.tsv", "'app'@'%'\tcaching_sha2_password\tHASHA\n'reports'@'10.%'\tmysql_native_password\tHASHR\n");
  lab.write(grantsFile("'app'@'%'"), "GRANT ALL PRIVILEGES ON `appdb`.* TO `app`@`%`\n");
  lab.write(grantsFile("'reports'@'10.%'"), "GRANT SELECT ON `appdb`.* TO `reports`@`10.%`\n");
  for (const n of ["mysql", "mariadb"]) lab.bin(n, CLIENT);
}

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

/** Everything the service reads from one side. */
function read(lab: Lab, engine: DbEngine, id: string, tables?: string[]) {
  const inv = lab.run(mysqlInventoryCommand(spec(engine, id)));
  const i = parseMysqlInventory(inv.stdout);
  const dg = lab.run(mysqlDigestCommand(spec(engine, id), tables ?? i.tables));
  return { inv, i, dg, d: parseMysqlDigests(dg.stdout) };
}
function both(engine: DbEngine = "MYSQL", policy?: DefinerPolicy) {
  const a = read(src, engine, "src1");
  const b = read(dst, engine, "dst1", a.i.tables);
  return { a, b, out: compareMysql(a.i, b.i, a.d, b.d, policy) };
}

describe("MySQL / MariaDB consistency check (row 20), the scripts run for real", () => {
  it("reads as the application's own login (the first version passed the SQL text as the login) and the accounts as root", () => {
    const { a } = both();
    expect(a.inv.status).toBe(0);
    expect(a.dg.status).toBe(0);
    const clients = src.read("clients.log").split("\n").filter(Boolean);
    expect(clients.some((c) => / -uapp /.test(c))).toBe(true);
    expect(clients.some((c) => / -uroot /.test(c))).toBe(true);
    expect(clients.every((c) => / -uapp /.test(c) || / -uroot /.test(c))).toBe(true);
  });

  it("every table is counted exactly and its rows digested; a table with a primary key is read in that order, one without in column order", () => {
    const { a } = both();
    expect(a.d.tables.get("orders")).toMatchObject({ rows: 12 });
    expect(a.d.tables.get("orders")!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(src.read("order.log")).toContain("orders: `id`");
    expect(src.read("order.log")).toContain("nopk: 1,2");
    expect(src.read("queries.log")).not.toMatch(/table_rows/); // no estimate anywhere
  });

  it("an identical copy passes, with the summary the report shows", () => {
    const { out } = both();
    expect(out.mismatches).toEqual([]);
    expect(out.ok).toBe(true);
    expect(out.summary).toMatchObject({ objects: 2, exactObjects: 2, estimatedObjects: 0, rows: 15, schemaChecked: true, usersChecked: true, users: 2, definersRewritten: 0 });
  });

  it("a row changed with the count kept (an update) is a content mismatch", () => {
    dst.write("rows.orders", "1\ta\n2\tCHANGED\n");
    const { out } = both();
    expect(out.ok).toBe(false);
    expect(out.mismatches).toEqual(["table orders: the same 12 rows, but their content differs"]);
  });

  it("a copy that lost rows, lacks a table or has an extra one fails, naming the table", () => {
    dst.write("count.orders", "11\n");
    dst.write("tables.txt", "orders\nextra\n");
    dst.write("count.extra", "1\n");
    dst.write("rows.extra", "1\n");
    dst.write("nc.extra", "1\n");
    const { out } = both();
    expect(out.ok).toBe(false);
    expect(out.mismatches).toEqual(expect.arrayContaining(["table orders: 12 rows on the source, 11 on the copy", "table nopk is missing on the copy", "table extra is on the copy but not on the source"]));
  });

  it("a large table is not estimated: it is counted and digested like any other", () => {
    src.write("count.orders", "9000000\n");
    dst.write("count.orders", "4000000\n");
    const { out } = both();
    expect(out.mismatches).toEqual(["table orders: 9000000 rows on the source, 4000000 on the copy"]);
    expect(out.summary.estimatedObjects).toBe(0);
  });

  it("a changed column default, index, view body, routine body, trigger action or event is a schema mismatch that says which", () => {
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
      const { out } = both();
      expect(out.schemaOk).toBe(false);
      expect(out.mismatches).toEqual([`the ${group} of the copy differ from the source's`]);
    }
  });

  it("an object keeps its definer; one that belonged to an account the source never had belongs to the account the owner accepted, else it is a mismatch", () => {
    src.write("definers.tsv", "view\tv_orders\tghost@%\nroutine\tp\tapp@%\ntrigger\ttrg\tapp@%\n");
    dst.write("definers.tsv", "view\tv_orders\tapp@%\nroutine\tp\tapp@%\ntrigger\ttrg\tapp@%\n");
    expect(both("MYSQL").out.mismatches).toEqual(["view v_orders: defined by ghost@% on the source, by app@% on the copy"]);
    const ok = both("MYSQL", { orphanTo: "app@%" }).out;
    expect(ok.ok).toBe(true);
    expect(ok.summary.definersRewritten).toBe(1);
    // an account that does exist on the source must not change hands, whatever the owner accepted
    src.write("definers.tsv", "view\tv_orders\treports@10.%\nroutine\tp\tapp@%\ntrigger\ttrg\tapp@%\n");
    expect(both("MYSQL", { orphanTo: "app@%" }).out.ok).toBe(false);
  });

  it("r2: foreign keys and check constraints are part of the schema; a server without check constraints has none on either side", () => {
    dst.write("schema.foreign_keys", "orders\torders_fk\t1\tcustomer\tappdb\tcustomers\tid\tNO ACTION\tRESTRICT\n");
    expect(both().out.mismatches).toEqual(["the foreign_keys of the copy differ from the source's"]);
    populate(dst);
    dst.write("schema.checks", "orders_chk\t(`qty` >= 0)\n");
    expect(both().out.mismatches).toEqual(["the checks of the copy differ from the source's"]);
    populate(dst);
    dst.write("schema.checks", "");
    expect(both().out.ok).toBe(false); // a check constraint that was lost
    populate(dst);
    src.write("no-checks", "");
    dst.write("no-checks", "");
    expect(both().out.ok).toBe(true); // MySQL 5.7: no such table on either side; what the unread files hold is not asked
    // a server that HAS the table and cannot read it fails the script
    const other = makeLab();
    try {
      populate(other);
      other.write("fail.query", "FROM information_schema.check_constraints");
      expect(other.run(mysqlInventoryCommand(spec("MYSQL", "src1"))).status).not.toBe(0);
    } finally {
      other.cleanup();
    }
  });

  it("r2: a routine is told by its type as well as its name; a name printed twice is a mismatch, not the last one that won", () => {
    src.write("definers.tsv", "routine\tPROCEDURE:p\tapp@%\nroutine\tFUNCTION:p\treports@10.%\n");
    dst.write("definers.tsv", "routine\tPROCEDURE:p\treports@10.%\nroutine\tFUNCTION:p\tapp@%\n");
    expect(both().out.mismatches).toEqual(["routine PROCEDURE:p: defined by app@% on the source, by reports@10.% on the copy", "routine FUNCTION:p: defined by reports@10.% on the source, by app@% on the copy"]);
    populate(src);
    populate(dst);
    dst.write("definers.tsv", "view\tv_orders\tapp@%\nview\tv_orders\tapp@%\nroutine\tPROCEDURE:p\tapp@%\ntrigger\ttrg\tapp@%\n");
    expect(both().out.mismatches).toContain("view v_orders is listed twice by the copy");
  });

  it("r2 #7: a SHOW GRANTS that fails stops the inventory (it never hashes an error as if it were the grants), for logins and roles alike", () => {
    src.write("fail.grants", "");
    const r = src.run(mysqlInventoryCommand(spec("MYSQL", "src1")));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_FP_ERROR: grants");
    expect(r.stdout).not.toContain("TUGRA_FP_DONE");
    const m = src.run(mysqlInventoryCommand(spec("MARIADB", "src1")));
    expect(m.status).not.toBe(0);
  });

  it("r2: MariaDB roles, who holds them and each login's default role are compared with the accounts", () => {
    const base = both("MARIADB");
    expect(base.out.mismatches).toEqual([]);
    expect(base.a.inv.stdout).toMatch(/TUGRA_FP\tU\trole:'reader'@''\t[0-9a-f]{64}/);
    dst.write(grantsFile("'reader'@''"), "GRANT SELECT, DELETE ON `appdb`.* TO `reader`\n");
    expect(both("MARIADB").out.mismatches).toEqual(["account role:'reader'@'': its password, plugin or grants differ on the copy"]);
    populate(dst);
    dst.write("roles.txt", "");
    expect(both("MARIADB").out.mismatches).toEqual(["account role:'reader'@'' is missing on the copy"]);
    populate(dst);
    dst.write("rolemap.tsv", "reports\t10.%\treader\tY\n");
    expect(both("MARIADB").out.mismatches).toEqual(["the rolemap of the copy differ from the source's"]);
    populate(dst);
    dst.write("defaultroles.tsv", "");
    expect(both("MARIADB").out.mismatches).toEqual(["the defaultroles of the copy differ from the source's"]);
  });

  it("r2: MySQL 8's default roles are compared; a server without the table has the digest of nothing on both sides", () => {
    dst.write("mysql.defaultroles.tsv", "");
    expect(both("MYSQL").out.mismatches).toEqual(["the defaultroles of the copy differ from the source's"]);
    populate(dst);
    src.write("no.default_roles", "");
    dst.write("no.default_roles", "");
    expect(both("MYSQL").out.ok).toBe(true);
  });

  it("an account that is missing, or whose password, plugin or grants differ, fails", () => {
    dst.write("accounts.tsv", "'app'@'%'\tcaching_sha2_password\tHASHA\n");
    expect(both().out.mismatches).toEqual(["account 'reports'@'10.%' is missing on the copy"]);
    populate(dst);
    dst.write("accounts.tsv", "'app'@'%'\tcaching_sha2_password\tHASHA\n'reports'@'10.%'\tmysql_native_password\tOTHERHASH\n");
    expect(both().out.mismatches).toEqual(["account 'reports'@'10.%': its password, plugin or grants differ on the copy"]);
    populate(dst);
    dst.write(grantsFile("'reports'@'10.%'"), "GRANT SELECT, INSERT ON `appdb`.* TO `reports`@`10.%`\n");
    expect(both().out.usersOk).toBe(false);
  });

  it("accounts that cannot be read fail the check closed (root login refused)", () => {
    src.write("no-root", "");
    dst.write("no-root", "");
    const { out } = both();
    expect(out.ok).toBe(false);
    expect(out.usersOk).toBe(false);
    expect(out.mismatches).toContain("the accounts could not be read, so they could not be checked");
  });

  it("a read that fails stops the script with an error code; a table name the script cannot quote is refused", () => {
    src.write("fail.query", "SELECT COUNT(*) FROM `appdb`.`orders`");
    const r = src.run(mysqlDigestCommand(spec("MYSQL", "src1"), ["orders"]));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_FP_ERROR");
    expect(() => mysqlDigestCommand(spec("MYSQL", "src1"), ["bad;name"])).toThrow();
    src.write("tables.txt", "orders\nbad name\n");
    expect(compareMysql(read(src, "MYSQL", "src1", ["orders"]).i, read(dst, "MYSQL", "dst1", ["orders"]).i, read(src, "MYSQL", "src1", ["orders"]).d, read(dst, "MYSQL", "dst1", ["orders"]).d).mismatches).toEqual(expect.arrayContaining(["table bad name has a name the check cannot read"]));
  });

  it("an answer without its end marker, or a table without a digest, is never a match", () => {
    const { a, b } = both();
    const cut = parseMysqlDigests(src.run(mysqlDigestCommand(spec("MYSQL", "src1"), a.i.tables)).stdout.replace("TUGRA_FP_DONE", ""));
    expect(compareMysql(a.i, b.i, cut, b.d).ok).toBe(false);
    const missing = { ...b.d, tables: new Map([...b.d.tables].filter(([k]) => k !== "orders")) };
    expect(compareMysql(a.i, b.i, a.d, missing).mismatches).toContain("table orders could not be read completely");
    const negative = { ...b.d, tables: new Map([...b.d.tables, ["orders", { rows: -1, digest: "x" }]]) };
    expect(compareMysql(a.i, b.i, a.d, negative).ok).toBe(false);
  });

  it("the tables are read a hundred at a time, so no answer comes near the agent's output cap", () => {
    expect(TABLES_PER_READ).toBe(100);
    expect(() => mysqlDigestCommand(spec("MYSQL", "x"), Array.from({ length: 101 }, (_, i) => `t${i}`))).toThrow();
  });

  it("the application's password rides the environment only; no hash, no row value is printed", () => {
    const cmd = mysqlInventoryCommand(spec("MYSQL", "src1"));
    expect(cmd.startsWith("MYSQL_PWD='app-secret-pw' docker exec -e MYSQL_PWD ")).toBe(true);
    const r = src.run(cmd);
    expect(r.stdout + r.stderr).not.toContain("app-secret-pw");
    expect(r.stdout + r.stderr).not.toContain("HASHA");
    expect(src.read("clients.log")).not.toContain("app-secret-pw");
    expect(src.dockerCalls()).not.toContain("app-secret-pw");
  });

  it("a database name that is not plain is refused before a script is built", () => {
    expect(() => mysqlInventoryCommand({ ...spec("MYSQL", "x"), credentials: { username: "app", password: "p", database: "a'; DROP" } })).toThrow();
  });
});
