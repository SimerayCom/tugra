import vm from "node:vm";
import { buildBackupScript, buildRestoreScript } from "./backup-script";
import { LOCAL_DEST } from "./destination";
import { configReplicaSet, MONGO_STAGE_CHECK_JS, MONGO_STAGE_CLEAN_JS, MONGO_STAGE_SWITCH_JS, MONGO_STAGED_RESTORE_BODY, mongoProbeCommand, parseMongoProbe, standaloneConfig } from "./mongo-move";
import type { DbSpec } from "../databases/database-script";

const mongo = (id = "m1"): DbSpec => ({ id, engine: "MONGO", image: "mongo:7", port: 27017, hostPort: null, credentials: { username: "root", password: "mongo-secret-pw", database: "admin" } });

describe("MongoDB move (rows 18 and 19)", () => {
  describe("the restore of a move never drops into the server it restores to (row 18, the undo's restore into the ORIGINAL)", () => {
    const carry = buildRestoreScript(mongo("dst1"), "t.archive.gz", LOCAL_DEST, "src1", { carry: true });
    const plain = buildRestoreScript(mongo("dst1"), "t.archive.gz", LOCAL_DEST, "src1");

    it("restores the archive BESIDE the real databases under a name made for the run, with no --drop and no blanket authorization replacement", () => {
      expect(carry).toContain("--archive");
      expect(carry).not.toContain("--drop");
      expect(carry).not.toContain("drop:true");
      expect(MONGO_STAGED_RESTORE_BODY).toContain(`--nsFrom '$db$.$coll$' --nsTo "$S"_'$db$.$coll$'`);
      expect(MONGO_STAGED_RESTORE_BODY).toContain('--nsExclude "admin.system.version" --nsExclude "config.*"');
      expect(MONGO_STAGED_RESTORE_BODY).toContain('S="tugra_stg_$RUN"');
      expect(MONGO_STAGED_RESTORE_BODY).not.toContain("--drop");
    });

    it("the run's name is new every time, so two runs cannot meet", () => {
      const again = buildRestoreScript(mongo("dst1"), "t.archive.gz", LOCAL_DEST, "src1", { carry: true });
      expect(carry.match(/tugra-mongo 'root' ([0-9a-f]{8}) /)![1]).not.toBe(again.match(/tugra-mongo 'root' ([0-9a-f]{8}) /)![1]);
    });

    it("the password is in the environment of docker exec, never an argument; what mongorestore says is never printed", () => {
      expect(carry).not.toContain("--password");
      expect(carry).toContain("TUGRA_DB_PW='mongo-secret-pw' docker exec -i -e TUGRA_DB_PW");
      expect(MONGO_STAGED_RESTORE_BODY).toContain('> "$e" 2>&1');
      expect(MONGO_STAGED_RESTORE_BODY).not.toMatch(/cat "\$e"|tail .*"\$e"\s*$/m);
    });

    it("waits for mongod and its root user before restoring", () => {
      expect(carry.indexOf("tugra-ready")).toBeLessThan(carry.indexOf("tugra-mongo"));
    });

    it("a restore that does not carry is what it was", () => {
      expect(plain).toContain("mongorestore --username 'root' --password 'mongo-secret-pw' --authenticationDatabase admin --archive --drop");
    });
  });

  describe("the switch, run against a stand-in for the shell", () => {
    type Db = Record<string, string[]>; // database -> collections
    function world(dbs: Db, over: { failRename?: string; users?: string[]; stagedUsers?: string[]; roles?: string[]; stagedRoles?: string[]; mergeFails?: boolean } = {}) {
      const printed: string[] = [];
      const calls: string[] = [];
      let quit = false;
      const users = new Set(["admin.root", ...(over.users ?? [])]);
      const stagedUsers = over.stagedUsers ?? [];
      const roles = new Set(over.roles ?? []);
      const stagedRoles = over.stagedRoles ?? [];
      const find = (set: Set<string> | string[], not?: string) => ({ toArray: () => [...set].filter((x) => x !== not).map((id) => ({ _id: id, user: id.split(".")[1], db: id.split(".")[0], role: id.split(".")[1] })) });
      const handle = (name: string): Record<string, unknown> => ({
        getCollectionInfos: (f: { name?: string; type?: string }) => (dbs[name] ?? []).filter((c) => (!f.name || c === f.name) && (f.type !== "view")).map((c) => ({ name: c, type: "collection" })),
        getCollection: (c: string) =>
          c === "system.users" ? { findOne: () => ({ _id: "admin.root" }), find: (q: { _id?: { $ne: string } }) => find(users, q?._id?.$ne) } :
          c === "system.roles" ? { find: () => find(roles) } :
          name.endsWith("_authz") && c === "users" ? { find: () => find(stagedUsers, "admin.root"), deleteMany: () => 0, insertMany: () => 0 } :
          name.endsWith("_authz") && c === "roles" ? { find: () => find(stagedRoles) } :
          { drop: () => 0 },
        dropUser: (u: string) => { calls.push("dropUser " + u); users.delete(name + "." + u); },
        dropRole: (r: string) => { calls.push("dropRole " + r); roles.delete(name + "." + r); },
        createView: () => 0,
        dropDatabase: () => { calls.push("dropDatabase " + name); delete dbs[name]; },
        auth: () => 1,
        adminCommand: (c: Record<string, unknown>) => {
          if (c.listDatabases) return { databases: Object.keys(dbs).map((n) => ({ name: n })) };
          if (c.renameCollection) {
            const [fd, fc] = String(c.renameCollection).split("."); const [td, tc] = String(c.to).split(".");
            calls.push(`rename ${c.renameCollection} ${c.to}`);
            if (over.failRename === c.to) return { ok: 0 };
            dbs[fd] = (dbs[fd] ?? []).filter((x) => x !== fc); (dbs[td] ??= []).push(tc);
            return { ok: 1 };
          }
          return { ok: 1 };
        },
        runCommand: (c: Record<string, unknown>) => {
          if (c._mergeAuthzCollections) {
            calls.push(`merge drop=${String(c.drop)}`);
            if (over.mergeFails) return { ok: 0 };
            for (const id of stagedUsers) if (id !== "admin.root") users.add(id);
            for (const id of stagedRoles) roles.add(id);
          }
          return { ok: 1 };
        },
      });
      const ctx = { print: (x: string) => printed.push(x), quit: () => { quit = true; }, process: { env: { TUGRA_DB_PW: "x" } }, db: { getSiblingDB: handle }, U: "root", S: "tugra_stg_ab12cd34", RUN: "ab12cd34", JSON, Object, Array, Error };
      vm.runInNewContext(`var admin=db.getSiblingDB("admin");` + MONGO_STAGE_SWITCH_JS.replace(/^.*?var staged=function\(\)/s, "var staged=function()"), ctx);
      return { printed, calls, dbs, quit, users, roles };
    }

    it("renames each staged collection into place; what it replaces goes to tugra_old_<run>_<db>; the authorization is replaced by name, read back, never with drop:true", () => {
      const w = world({ tugra_stg_ab12cd34_shop: ["orders", "users"], tugra_stg_ab12cd34_authz: [], shop: ["orders"] }, { users: ["shop.old"], stagedUsers: ["shop.new", "admin.root"], roles: ["shop.oldrole"], stagedRoles: ["shop.newrole"] });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_DONE 1"]);
      expect(w.calls).toEqual(expect.arrayContaining(["rename shop.orders tugra_old_ab12cd34_shop.orders", "rename tugra_stg_ab12cd34_shop.orders shop.orders", "rename tugra_stg_ab12cd34_shop.users shop.users", "merge drop=false", "dropUser old", "dropRole oldrole"]));
      expect(w.calls.indexOf("rename shop.orders tugra_old_ab12cd34_shop.orders")).toBeLessThan(w.calls.indexOf("rename tugra_stg_ab12cd34_shop.orders shop.orders"));
      expect(w.dbs.tugra_old_ab12cd34_shop).toEqual(["orders"]); // the original is kept, recoverable
      expect(w.dbs.shop.sort()).toEqual(["orders", "users"]);
      expect([...w.users].sort()).toEqual(["admin.root", "shop.new"]);
      expect([...w.roles]).toEqual(["shop.newrole"]);
    });

    it("a rename that fails undoes every rename made, in reverse, and the original collections are where they were", () => {
      const w = world({ tugra_stg_ab12cd34_shop: ["orders", "users"], tugra_stg_ab12cd34_authz: [], shop: ["orders"] }, { failRename: "shop.users" });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR rename"]);
      expect(w.quit).toBe(true);
      expect(w.dbs.shop).toEqual(["orders"]);
      expect(w.dbs.tugra_stg_ab12cd34_shop.sort()).toEqual(["orders", "users"]);
      expect(w.dbs.tugra_old_ab12cd34_shop ?? []).toEqual([]);
    });

    it("an authorization that cannot be merged, or whose result is not what was staged, fails with a fixed code", () => {
      expect(world({ tugra_stg_ab12cd34_authz: [] }, { mergeFails: true }).printed).toEqual(["TUGRA_MONGO_STAGE_ERROR authz"]);
      expect(world({ tugra_stg_ab12cd34_authz: [] }, { stagedUsers: ["shop.new"], users: [] }).printed).toEqual(["TUGRA_MONGO_STAGE_DONE 0"]);
    });
  });

  it("the collision check refuses a database that already carries the run's prefix; the clean-up drops this run's staging databases only", () => {
    const run = (js: string, dbs: Record<string, string[]>) => {
      const printed: string[] = [];
      let quit = false;
      const dropped: string[] = [];
      const handle = (n: string) => ({ auth: () => 1, dropDatabase: () => dropped.push(n), adminCommand: () => ({ databases: Object.keys(dbs).map((name) => ({ name })) }) });
      try {
        // quit() ends the shell: here it ends the script
        vm.runInNewContext(`var admin=db.getSiblingDB("admin");` + js.replace(/^.*?var staged=function\(\)/s, "var staged=function()"), { print: (x: string) => printed.push(x), quit: () => { quit = true; throw new Error("quit"); }, process: { env: {} }, db: { getSiblingDB: handle }, U: "root", S: "tugra_stg_ab12cd34", Object, Array, Error });
      } catch (e) {
        if (!quit) throw e;
      }
      return { printed, quit, dropped };
    };
    expect(run(MONGO_STAGE_CHECK_JS, { shop: [] }).printed).toEqual(["TUGRA_MONGO_STAGE_OK"]);
    expect(run(MONGO_STAGE_CHECK_JS, { tugra_stg_ab12cd34_shop: [] })).toMatchObject({ printed: ["TUGRA_MONGO_STAGE_COLLISION"], quit: true });
    expect(run(MONGO_STAGE_CLEAN_JS, { shop: [], tugra_stg_ab12cd34_shop: [], tugra_stg_other_x: [] }).dropped).toEqual(["tugra_stg_ab12cd34_shop"]);
  });

  it("the dump is the whole instance as one archive, authenticated against admin", () => {
    const s = buildBackupScript(mongo(), "t.archive.gz", LOCAL_DEST);
    expect(s).toContain("mongodump --config");
    expect(s).toContain('--username "$1" --authenticationDatabase admin --archive');
    expect(s).not.toContain("--password"); // the password is in the environment of docker exec, in a 0600 file inside the container
    expect(s).toContain("export TUGRA_DB_PW='mongo-secret-pw'");
    expect(s).toContain("docker exec -e TUGRA_DB_PW tugra_db_m1 sh -c");
    expect(s).not.toContain("--db "); // no database named: every database, admin (the users) included
  });

  describe("the probe", () => {
    it("asks the server for its version and its replica set with the password in the environment", () => {
      const c = mongoProbeCommand("tugra_db_src1", "root", "mongo-secret-pw");
      expect(c).toContain("TUGRA_DB_PW='mongo-secret-pw' docker exec -e TUGRA_DB_PW tugra_db_src1 sh -c");
      expect(c).toContain("hello");
      expect(c).toContain("isMaster"); // Mongo before 4.4.2 has no hello
      expect(c).not.toContain("--password");
    });

    it("reads a standalone, a primary and a secondary; anything else is unknown", () => {
      expect(parseMongoProbe("TUGRA_MONGO 7.0.14 - 0 0 7.0\n")).toEqual({ version: "7.0.14", replicaSet: null, members: 0, primary: false, fcv: "7.0" });
      expect(parseMongoProbe("noise\nTUGRA_MONGO 6.0.2 rs0 3 1 -\n")).toEqual({ version: "6.0.2", replicaSet: "rs0", members: 3, primary: true, fcv: null });
      expect(parseMongoProbe("TUGRA_MONGO 6.0.2 rs0 3 0 6.0")?.primary).toBe(false);
      expect(parseMongoProbe("MongoServerError: Authentication failed")).toBeNull();
    });
  });

  describe("a replica set becomes a standalone", () => {
    const rs = ["storage:", "  dbPath: /data/db", "", "replication:", "  replSetName: rs0", "  oplogSizeMB: 1024", "", "net:", "  port: 27017", "# trailing comment", ""].join("\n");

    it("finds the set name a config declares", () => {
      expect(configReplicaSet(rs)).toBe("rs0");
      expect(configReplicaSet('replication:\n  replSetName: "prod-set"  # name\n')).toBe("prod-set");
      expect(configReplicaSet("replication: { replSetName: rs1 }\n")).toBe("rs1");
      expect(configReplicaSet("storage:\n  dbPath: /data/db\n")).toBeNull();
      expect(configReplicaSet("replication:\n  oplogSizeMB: 10\n")).toBeNull();
      expect(configReplicaSet(null)).toBeNull();
    });

    it("takes the replication block out and keeps every other line as it was", () => {
      const out = standaloneConfig(rs);
      expect(out.changed).toBe(true);
      expect(out.text).toBe(["storage:", "  dbPath: /data/db", "", "net:", "  port: 27017", "# trailing comment", ""].join("\n"));
      expect(configReplicaSet(out.text)).toBeNull();
    });

    it("a config without a replication block is returned untouched", () => {
      const plain = "storage:\n  dbPath: /data/db\nnet:\n  port: 27017\n";
      expect(standaloneConfig(plain)).toEqual({ text: plain, changed: false });
    });
  });
});
