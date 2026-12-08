import { compareMongo, mongoFingerprintCommand, parseMongoFingerprint } from "./db-consistency-mongo";
import type { DbSpec } from "../databases/database-script";

const mongo = (): DbSpec => ({ id: "m1", engine: "MONGO", image: "mongo:7", port: 27017, hostPort: null, credentials: { username: "root", password: "mongo-secret-pw", database: "admin" } });
const fp = (text: string) => parseMongoFingerprint(text);

describe("MongoDB consistency check (row 20)", () => {
  it("runs the importer's statistics script on each server, estimating from one million documents, with the password in the environment", () => {
    const c = mongoFingerprintCommand(mongo());
    expect(c).toContain("TUGRA_DB_PW='mongo-secret-pw' docker exec -e TUGRA_DB_PW tugra_db_m1 sh -c");
    expect(c).toContain("tugra-verify 'root' estimate 1000000");
    expect(c).not.toContain("--password");
  });

  it("reads one line per collection and ignores whatever else the shell printed", () => {
    const p = fp("warning: noise\nshop.orders\t120\t0\nshop.events\t9000000\t1\nbad line\n");
    expect([...p.collections]).toEqual([
      ["shop.orders", { docs: 120, estimated: false }],
      ["shop.events", { docs: 9_000_000, estimated: true }],
    ]);
    expect(p.sawAny).toBe(true);
    expect(fp("MongoServerError: Authentication failed").sawAny).toBe(false);
  });

  it("an identical copy passes, with exact and estimated collections told apart", () => {
    const a = fp("shop.orders\t120\t0\nshop.events\t9000000\t1\n");
    const b = fp("shop.orders\t120\t0\nshop.events\t8700000\t1\n");
    const out = compareMongo(a, b);
    expect(out.ok).toBe(true);
    expect(out.summary).toMatchObject({ objects: 2, exactObjects: 1, estimatedObjects: 1, rows: 120 });
  });

  it("a collection that lost documents, one that is missing and one that should not be there all fail, naming the collection", () => {
    const a = fp("shop.orders\t120\t0\nshop.users\t5\t0\n");
    const b = fp("shop.orders\t119\t0\nshop.extra\t1\t0\n");
    const out = compareMongo(a, b);
    expect(out.ok).toBe(false);
    expect(out.mismatches).toEqual(["collection shop.orders: 120 documents on the source, 119 on the copy", "collection shop.users is missing on the copy", "collection shop.extra is on the copy but not on the source"]);
  });

  it("a large collection that lost most of its documents fails even as an estimate", () => {
    const out = compareMongo(fp("shop.events\t9000000\t1\n"), fp("shop.events\t2000000\t1\n"));
    expect(out.ok).toBe(false);
    expect(out.mismatches[0]).toContain("(estimated)");
  });

  it("an empty instance on both sides passes with nothing counted", () => {
    expect(compareMongo(fp(""), fp("")).summary.objects).toBe(0);
  });
});
