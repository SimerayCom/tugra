import vm from "node:vm";
import { COLLECTIONS_PER_READ, addMongoPage, compareMongo, emptyMongoFingerprint, mongoFingerprintCommand, mongoPageJs, parseMongoFingerprint } from "./db-consistency-mongo";
import type { DbSpec } from "../databases/database-script";

const mongo = (): DbSpec => ({ id: "m1", engine: "MONGO", image: "mongo:7", port: 27017, hostPort: null, credentials: { username: "root", password: "mongo-secret-pw", database: "admin" } });
const page = (...lines: string[]) => lines.join("\n") + "\nTUGRA_FP_DONE\n";
const M = (ns: string, n: number, h: string) => `TUGRA_FP\tM\t${ns}\t${n}\t${h}`;
const N = (n: number) => `TUGRA_FP\tN\t${n}`;
const I = (ns: string, x: string) => `TUGRA_FP\tI\t${ns}\t${x}`;
const O = (ns: string, o = "{}") => `TUGRA_FP\tO\t${ns}\t${o}`;
/** A collection as the script prints it: its count and digest, and its creation options. */
const C = (ns: string, n: number, h: string, o = "{}") => `${M(ns, n, h)}\n${O(ns, o)}`;
const V = (ns: string, on: string, pipeline: string, o = "{}") => `TUGRA_FP\tV\t${ns}\t${on}\t${pipeline}\n${O(ns, o)}`;

describe("MongoDB consistency check (row 20), under the write fence", () => {
  it("runs one page of the collection list through the shell, the password in the environment", () => {
    const c = mongoFingerprintCommand(mongo(), 100);
    expect(c).toContain("TUGRA_DB_PW='mongo-secret-pw' docker exec -e TUGRA_DB_PW tugra_db_m1 sh -c");
    expect(c).toContain("OFF=100,LIM=50");
    expect(c).not.toContain("--password");
    expect(c).not.toMatch(/estimatedDocumentCount/);
  });

  describe("the JavaScript, run against a stand-in for the shell", () => {
    type Coll = { name: string; type?: string; docs?: number; hash?: string; fail?: boolean; options?: { viewOn: string; pipeline: unknown[] }; indexes?: unknown[] };
    function run(dbs: Record<string, Coll[]>, offset = 0, limit = 50, over: { dbHashFails?: boolean; noHash?: string } = {}) {
      const printed: string[] = [];
      let quit = false;
      const handle = (dbName: string) => ({
        getCollectionInfos: () => dbs[dbName].map((c) => ({ name: c.name, type: c.type ?? "collection", options: c.options })),
        getCollection: (n: string) => {
          const c = dbs[dbName].find((x) => x.name === n)!;
          return { countDocuments: () => { if (c.fail) throw new Error("count"); return c.docs ?? 0; }, getIndexes: () => c.indexes ?? [{ v: 2, key: { _id: 1 }, name: "_id_" }] };
        },
        runCommand: (cmd: { dbHash?: number; collections: string[] }) => (over.dbHashFails ? { ok: 0 } : { ok: 1, collections: Object.fromEntries(cmd.collections.map((n) => [n, over.noHash === n ? "" : dbs[dbName].find((x) => x.name === n)!.hash ?? "h"])) }),
        auth: () => 1,
        adminCommand: () => ({ databases: [...Object.keys(dbs), "admin", "local", "config"].map((name) => ({ name })) }),
      });
      const ctx = { print: (s: string) => printed.push(s), quit: () => { quit = true; }, process: { env: { TUGRA_DB_PW: "x" } }, db: { getSiblingDB: handle }, U: "root", M: "exact", B: 1, JSON, Object, Array, Error };
      vm.runInNewContext(`var a=db.getSiblingDB("admin");` + mongoPageJs(offset, limit).replace(/^.*?;var OFF/s, ";var OFF"), ctx);
      return { printed, quit };
    }

    it("prints the total, each collection's exact count and digest, its indexes, a view's pipeline; system databases and system.* are left out", () => {
      const r = run({ shop: [{ name: "orders", docs: 7, hash: "abc" }, { name: "system.views" }, { name: "v", type: "view", options: { viewOn: "orders", pipeline: [{ $match: {} }] } }], other: [{ name: "c", docs: 0, hash: "z" }] });
      expect(r.printed).toEqual([
        "TUGRA_FP\tN\t3",
        "TUGRA_FP\tO\tother.c\t{}",
        "TUGRA_FP\tM\tother.c\t0\tz",
        'TUGRA_FP\tI\tother.c\t{"v":2,"key":{"_id":1},"name":"_id_"}',
        "TUGRA_FP\tO\tshop.orders\t{}",
        "TUGRA_FP\tM\tshop.orders\t7\tabc",
        'TUGRA_FP\tI\tshop.orders\t{"v":2,"key":{"_id":1},"name":"_id_"}',
        'TUGRA_FP\tO\tshop.v\t{"pipeline":[{"$match":{}}],"viewOn":"orders"}',
        'TUGRA_FP\tV\tshop.v\torders\t[{"$match":{}}]',
        "TUGRA_FP_DONE",
      ]);
    });

    it("r2: a collection's creation options (validator, validation level and action, collation, capped size...) are printed in a canonical order", () => {
      const a = run({ d: [{ name: "a", docs: 1, hash: "1", options: { validator: { $jsonSchema: { required: ["x"], bsonType: "object" } }, validationLevel: "strict", validationAction: "error" } as never }] });
      const b = run({ d: [{ name: "a", docs: 1, hash: "1", options: { validationAction: "error", validationLevel: "strict", validator: { $jsonSchema: { bsonType: "object", required: ["x"] } } } as never }] });
      const o = (r: { printed: string[] }) => r.printed.find((l) => l.startsWith("TUGRA_FP\tO\t"));
      expect(o(a)).toBe('TUGRA_FP\tO\td.a\t{"validationAction":"error","validationLevel":"strict","validator":{"$jsonSchema":{"bsonType":"object","required":["x"]}}}');
      expect(o(b)).toBe(o(a)); // the same options spelled in another key order are the same options
    });

    it("a page is a slice of the sorted list", () => {
      const dbs = { d: [{ name: "a", docs: 1, hash: "1" }, { name: "b", docs: 2, hash: "2" }, { name: "c", docs: 3, hash: "3" }] };
      expect(run(dbs, 1, 1).printed.filter((l) => l.includes("\tM\t"))).toEqual(["TUGRA_FP\tM\td.b\t2\t2"]);
      expect(run(dbs, 1, 1).printed[0]).toBe("TUGRA_FP\tN\t3");
    });

    it("a count that throws, a digest that is missing or a dbHash that fails ends the page with an error and no end marker", () => {
      for (const [dbs, over] of [
        [{ d: [{ name: "a", fail: true }] }, {}],
        [{ d: [{ name: "a", docs: 1, hash: "1" }] }, { noHash: "a" }],
        [{ d: [{ name: "a", docs: 1, hash: "1" }] }, { dbHashFails: true }],
      ] as const) {
        const r = run(dbs as never, 0, 50, over);
        expect(r.quit).toBe(true);
        expect(r.printed.some((l) => l.startsWith("TUGRA_FP_ERROR"))).toBe(true);
        expect(r.printed).not.toContain("TUGRA_FP_DONE");
      }
    });
  });

  it("an identical copy passes, every collection exact, with the summary the report shows", () => {
    const text = page(N(2), C("shop.orders", 120, "h1"), I("shop.orders", "{a}"), C("shop.users", 5, "h2"));
    const out = compareMongo(parseMongoFingerprint(text), parseMongoFingerprint(text));
    expect(out.mismatches).toEqual([]);
    expect(out.summary).toMatchObject({ objects: 2, exactObjects: 2, estimatedObjects: 0, rows: 125 });
  });

  it("a document changed with the count kept is a content mismatch; lost documents, a missing or extra collection, other indexes and a changed view are found", () => {
    const a = parseMongoFingerprint(page(N(4), C("s.o", 10, "h1"), I("s.o", "x"), C("s.u", 5, "h2"), C("s.w", 1, "h3"), V("s.v", "o", "[]")));
    const b = parseMongoFingerprint(page(N(4), C("s.o", 10, "CHANGED"), I("s.o", "x"), C("s.u", 4, "h2"), C("s.x", 1, "h3"), V("s.v", "o", "[1]")));
    expect(compareMongo(a, b).mismatches).toEqual([
      "collection s.o: the same 10 documents, but their content differs",
      "collection s.u: 5 documents on the source, 4 on the copy",
      "collection s.w is missing on the copy",
      "collection s.x is on the copy but not on the source",
      "view s.v differs or is missing on the copy",
    ]);
    const c = parseMongoFingerprint(page(N(1), C("s.o", 10, "h1"), I("s.o", "y")));
    expect(compareMongo(parseMongoFingerprint(page(N(1), C("s.o", 10, "h1"), I("s.o", "x"))), c).mismatches).toEqual(["collection s.o: its indexes differ"]);
  });

  it("r2: a validator, validation level or collation that differs is a mismatch; options that are missing on either side are never a pass", () => {
    const v1 = '{"validator":{"x":1}}';
    const a = parseMongoFingerprint(page(N(2), C("s.o", 3, "h", v1), V("s.v", "o", "[]", "{}")));
    const same = parseMongoFingerprint(page(N(2), C("s.o", 3, "h", v1), V("s.v", "o", "[]", "{}")));
    expect(compareMongo(a, same).mismatches).toEqual([]);
    const other = parseMongoFingerprint(page(N(2), C("s.o", 3, "h", '{"validator":{"x":2}}'), V("s.v", "o", "[]", "{}")));
    expect(compareMongo(a, other).mismatches).toEqual(["s.o: its options (validator, collation, capped size...) differ on the copy"]);
    const noOptions = parseMongoFingerprint(page(N(2), M("s.o", 3, "h"), V("s.v", "o", "[]", "{}")));
    expect(compareMongo(a, noOptions).mismatches).toEqual(["the options of s.o could not be read"]);
    expect(compareMongo(noOptions, a).mismatches).toEqual(["the options of s.o could not be read"]);
  });

  it("fails closed: an unreadable count, a missing digest, no end marker, two empty answers or a page that is missing", () => {
    const good = parseMongoFingerprint(page(N(1), C("s.o", 10, "h1")));
    expect(compareMongo(good, parseMongoFingerprint(page(N(1), M("s.o", -1, "h1")))).ok).toBe(false);
    expect(compareMongo(good, parseMongoFingerprint(page(N(1), M("s.o", 10, "")))).ok).toBe(false);
    expect(compareMongo(good, parseMongoFingerprint(`${N(1)}\n${C("s.o", 10, "h1")}\n`)).mismatches).toContain("the copy could not be read to its end");
    const empty = parseMongoFingerprint("MongoServerError: Authentication failed");
    expect(compareMongo(empty, empty).ok).toBe(false); // two empty parses are not "equal"
    const paged = emptyMongoFingerprint();
    addMongoPage(paged, page(N(3), C("s.a", 1, "1")));
    expect(compareMongo(paged, paged).mismatches[0]).toContain("is not complete (1 of 3)");
    addMongoPage(paged, page(N(3), C("s.b", 1, "1"), C("s.c", 1, "1")));
    expect(compareMongo(paged, paged).ok).toBe(true);
    expect(COLLECTIONS_PER_READ).toBe(50);
  });
});
