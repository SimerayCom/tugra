import { spawnSync } from "node:child_process";
import { makeLab } from "../backups/testing/db-lab";
import { compareMysql, mysqlDigestCommand, mysqlInventoryCommand, parseMysqlDigests, parseMysqlInventory } from "./db-consistency-mysql";
import { fenceCommand, fenceOk, parsePrev } from "./db-fence-other";
import type { DbSpec } from "../databases/database-script";

/**
 * Against a REAL MySQL / MariaDB server, when one is named: `TUGRA_REAL_MYSQL_PORT` (a server on 127.0.0.1 with database `appdb`, a login `app` with
 * password `app-secret-pw` and ALL on it, tables `orders` (id primary key, note, amt) and `nopk`, a view `v`, a trigger `trg`, a procedure `p`, and a root
 * login with password `rootpw`) and `TUGRA_REAL_MYSQL_CLIENT` (the mysql client). Skipped otherwise. The scripts run through the lab's fake
 * `docker exec`; the client is the real one.
 */
const port = process.env.TUGRA_REAL_MYSQL_PORT;
const client = process.env.TUGRA_REAL_MYSQL_CLIENT ?? "mysql";
const spec: DbSpec = { id: "src1", engine: "MYSQL", image: "mysql:5.7", port: 3306, hostPort: null, credentials: { username: "app", password: "app-secret-pw", database: "appdb" } };

(port ? describe : describe.skip)("MySQL consistency check and fence against a real server", () => {
  const lab = makeLab();
  beforeAll(() => lab.bin("mysql", `exec ${client} -P${port} "$@"`));
  afterAll(() => lab.cleanup());
  const sql = (user: string, pw: string, q: string) => spawnSync(client, [`-u${user}`, `-p${pw}`, "--protocol=TCP", "-h127.0.0.1", `-P${port}`, "-N", "appdb", "-e", q], { encoding: "utf8" });
  const read = () => {
    const inv = lab.run(mysqlInventoryCommand(spec));
    const i = parseMysqlInventory(inv.stdout);
    return { inv, i, d: parseMysqlDigests(lab.run(mysqlDigestCommand(spec, i.tables)).stdout) };
  };

  it("reads a real schema completely, and the same server compares equal to itself", () => {
    const a = read();
    expect(a.inv.status).toBe(0);
    expect(a.i.tables.sort()).toEqual(["nopk", "orders"]);
    expect(a.i.users).not.toBeNull();
    const out = compareMysql(a.i, a.i, a.d, a.d);
    expect(out.mismatches).toEqual([]);
    expect(out.summary.exactObjects).toBe(2);
  });

  it("finds a row changed with the count kept, a new column default, a view body, with the real server's own answers", () => {
    const before = read();
    const changes: Array<[string, string, string, string]> = [
      ["UPDATE orders SET note = 'changed' WHERE id = 1", "UPDATE orders SET note = 'a' WHERE id = 1", "counts", "content differs"],
      ["ALTER TABLE orders ALTER COLUMN amt SET DEFAULT 9.99", "ALTER TABLE orders ALTER COLUMN amt SET DEFAULT 1.50", "schema", "columns"],
      ["CREATE OR REPLACE DEFINER = 'app'@'%' SQL SECURITY DEFINER VIEW v AS SELECT id FROM orders", "CREATE OR REPLACE DEFINER = 'app'@'%' SQL SECURITY DEFINER VIEW v AS SELECT id, note FROM orders", "schema", "views"],
    ];
    for (const [change, undo, kind, word] of changes) {
      expect(sql("root", "rootpw", change).status).toBe(0);
      const after = read();
      const out = compareMysql(before.i, after.i, before.d, after.d);
      expect(out.ok).toBe(false);
      expect(out.mismatches.join(" ")).toContain(word);
      expect(kind === "counts" ? out.countsOk : out.schemaOk).toBe(false);
      expect(sql("root", "rootpw", undo).status).toBe(0);
    }
    const restored = read();
    expect(compareMysql(before.i, restored.i, before.d, restored.d).mismatches).toEqual([]);
  });

  it("the fence: the application can no longer write, can still read, and writes again once it is lifted", () => {
    const up = lab.run(fenceCommand("MYSQL", "src1", spec.credentials, "raise"));
    expect(fenceOk(up.stdout)).toBe(true);
    const prev = parsePrev(up.stdout)!;
    expect(sql("app", "app-secret-pw", "UPDATE orders SET note = 'x' WHERE id = 1").stderr).toContain("--read-only");
    expect(sql("app", "app-secret-pw", "SELECT COUNT(*) FROM orders").status).toBe(0);
    const down = lab.run(fenceCommand("MYSQL", "src1", spec.credentials, "release", { engine: "MYSQL", on: true, prev }));
    expect(fenceOk(down.stdout)).toBe(true);
    expect(sql("app", "app-secret-pw", "UPDATE orders SET note = 'a' WHERE id = 1").status).toBe(0);
  });
});
