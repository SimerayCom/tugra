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
    type Coll = { type: "collection" | "view"; viewOn?: string; pipeline?: unknown[]; docs?: number };
    type Dbs = Record<string, Record<string, Coll>>;
    const C = (docs = 1): Coll => ({ type: "collection", docs });
    const V = (viewOn: string): Coll => ({ type: "view", viewOn, pipeline: [{ $match: { v: viewOn } }] });
    type Doc = { _id: string; user?: string; role?: string; db: string };
    interface Over {
      failRename?: string;
      failCreateView?: string;
      users?: string[];
      stagedUsers?: string[];
      roles?: string[];
      stagedRoles?: string[];
      mergeFails?: boolean;
      /** the n-th merge (1 = the forward one) fails: the undo's merge is the second */
      failMergeNo?: number;
      journalLoses?: boolean;
      /** dropping the switch's internal collections fails (the drop throws) */
      failWipe?: boolean;
    }
    const mkDoc = (id: string): Doc => ({ _id: id, user: id.split(".")[1], role: id.split(".")[1], db: id.split(".")[0] });
    function world(dbs: Dbs, over: Over = {}) {
      const printed: string[] = [];
      const calls: string[] = [];
      let quit = false;
      let merges = 0;
      const users = new Map<string, Doc>([["admin.root", mkDoc("admin.root")], ...(over.users ?? []).map((u) => [u, mkDoc(u)] as [string, Doc])]);
      const roles = new Map<string, Doc>((over.roles ?? []).map((r) => [r, mkDoc(r)] as [string, Doc]));
      const journal: Array<Record<string, unknown>> = [];
      /** the collections of the internal \`local\` database: name -> documents (null once dropped) */
      const local: Record<string, Doc[] | Array<Record<string, unknown>>> = {};
      const asked: string[] = [];
      // what mongorestore staged from the source's admin.system.users / roles: in local, never in an ordinary database
      local["tugra_sw_ab12cd34_stg_users"] = [mkDoc("admin.root"), ...(over.stagedUsers ?? []).map(mkDoc)];
      if ((over.stagedRoles ?? []).length) local["tugra_sw_ab12cd34_stg_roles"] = (over.stagedRoles ?? []).map(mkDoc);
      let snap: { users: string[]; roles: string[] } | undefined;
      const cur = (docs: Doc[]) => ({ toArray: () => docs, find: undefined });
      const finder = (src: () => Doc[], q?: { _id?: { $ne: string } }) => cur(src().filter((d) => d._id !== q?._id?.$ne));
      const handle = (name: string): Record<string, unknown> => (asked.push(name), {
        getCollectionNames: () => (name === "local" ? Object.keys(local) : Object.keys(dbs[name] ?? {})),
        getCollectionInfos: (f: { name?: string }) =>
          Object.entries(dbs[name] ?? {}).filter(([n]) => !f.name || n === f.name).map(([n, c]) => ({ name: n, type: c.type, options: c.type === "view" ? { viewOn: c.viewOn, pipeline: c.pipeline } : {} })),
        getCollection: (c: string) => {
          if (name === "admin" && c === "system.users") return { findOne: () => users.get("admin.root"), find: (q?: { _id?: { $ne: string } }) => finder(() => [...users.values()], q) };
          if (name === "admin" && c === "system.roles") return { find: () => finder(() => [...roles.values()]) };
          if (name === "local" && /^tugra_sw_[0-9a-f]+_ops$/.test(c)) return { insertOne: (d: Record<string, unknown>) => { journal.push(d); (local[c] ??= []).push(d as never); calls.push(`journal ${String(d.k)}`); }, drop: () => { if (over.failWipe) throw new Error("drop"); calls.push(`drop local.${c}`); delete local[c]; } };
          if (name === "local" && /^tugra_sw_[0-9a-f]+_(stg_)?(users|roles)$/.test(c)) {
            const get = () => (local[c] ?? []) as Doc[]; // reading a collection that does not exist creates nothing
            return {
              find: (q?: { _id?: { $ne: string } }) => finder(get, q),
              deleteMany: () => { if (c in local) local[c] = []; }, // as on a server: deleting from a collection that does not exist creates none
              insertMany: (d: Doc[]) => { if (!over.journalLoses) local[c] = [...get(), ...d]; },
              countDocuments: () => get().length,
              drop: () => { if (over.failWipe) throw new Error("drop"); calls.push(`drop local.${c}`); delete local[c]; },
            };
          }
          return { drop: () => { calls.push(`drop ${name}.${c}`); delete dbs[name]?.[c]; } };
        },
        dropUser: (u: string) => {
          calls.push("dropUser " + u);
          snap ??= { users: ((local["tugra_sw_ab12cd34_users"] ?? []) as Doc[]).map((d) => d._id), roles: ((local["tugra_sw_ab12cd34_roles"] ?? []) as Doc[]).map((d) => d._id) };
          users.delete(name + "." + u);
        },
        dropRole: (r: string) => { calls.push("dropRole " + r); roles.delete(name + "." + r); },
        createView: (n: string, on: string, pipeline: unknown[]) => { calls.push(`createView ${name}.${n}`); if (over.failCreateView === `${name}.${n}`) throw new Error("boom"); (dbs[name] ??= {})[n] = { type: "view", viewOn: on, pipeline }; },
        dropDatabase: () => { calls.push("dropDatabase " + name); delete dbs[name]; },
        auth: () => 1,
        adminCommand: (c: Record<string, unknown>) => {
          if (c.listDatabases) return { databases: Object.keys(dbs).map((n) => ({ name: n })) };
          if (c.renameCollection) {
            const [fd, fc] = String(c.renameCollection).split("."); const [td, tc] = String(c.to).split(".");
            calls.push(`rename ${c.renameCollection} ${c.to}`);
            if (over.failRename === c.to) return { ok: 0 };
            if (!dbs[fd]?.[fc] || dbs[td]?.[tc]) return { ok: 0 }; // a missing source or an existing target
            (dbs[td] ??= {})[tc] = dbs[fd][fc]; delete dbs[fd][fc];
            return { ok: 1 };
          }
          return { ok: 1 };
        },
        runCommand: (c: Record<string, unknown>) => {
          if (c._mergeAuthzCollections) {
            merges += 1;
            calls.push(`merge drop=${String(c.drop)} from=${String(c.tempUsersCollection)}`);
            if (over.mergeFails || over.failMergeNo === merges) return { ok: 0 };
            const tu = String(c.tempUsersCollection);
            const tr = String(c.tempRolesCollection);
            if (!tu.startsWith("local.") || !tr.startsWith("local.")) return { ok: 0 }; // saved and staged authentication records are only ever read from local
            const fromUsers = (local[tu.slice(6)] ?? []) as Doc[];
            const fromRoles = (local[tr.slice(6)] ?? []) as Doc[];
            for (const d of fromUsers) if (!users.has(d._id)) users.set(d._id, d);
            for (const d of fromRoles) if (!roles.has(d._id)) roles.set(d._id, d);
          }
          return { ok: 1 };
        },
      });
      const ctx = { print: (x: string) => printed.push(x), quit: () => { quit = true; }, process: { env: { TUGRA_DB_PW: "x" } }, db: { getSiblingDB: handle }, U: "root", S: "tugra_stg_ab12cd34", RUN: "ab12cd34", JSON, Object, Array, Error };
      vm.runInNewContext(`var admin=db.getSiblingDB("admin");` + MONGO_STAGE_SWITCH_JS.replace(/^.*?var staged=function\(\)/s, "var staged=function()"), ctx);
      return { printed, calls, dbs, quit, users, roles, journal, local, asked, snap: () => snap };
    }
    const names = (d: Record<string, Coll> | undefined) => Object.keys(d ?? {}).sort();

    it("renames each staged collection into place; what it replaces goes to tugra_old_<run>_<db>; the authorization is replaced by name, read back, never with drop:true", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C(), users: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], roles: ["shop.oldrole"], stagedRoles: ["shop.newrole"] });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_DONE 1"]);
      expect(w.calls).toEqual(expect.arrayContaining(["rename shop.orders tugra_old_ab12cd34_shop.orders", "rename tugra_stg_ab12cd34_shop.orders shop.orders", "rename tugra_stg_ab12cd34_shop.users shop.users", "dropUser old", "dropRole oldrole"]));
      expect(w.calls.filter((c) => c.startsWith("merge")).every((c) => c.startsWith("merge drop=false"))).toBe(true);
      expect(w.calls.indexOf("rename shop.orders tugra_old_ab12cd34_shop.orders")).toBeLessThan(w.calls.indexOf("rename tugra_stg_ab12cd34_shop.orders shop.orders"));
      expect(names(w.dbs.tugra_old_ab12cd34_shop)).toEqual(["orders"]); // the original is kept, recoverable
      expect(names(w.dbs.shop)).toEqual(["orders", "users"]);
      expect([...w.users.keys()].sort()).toEqual(["admin.root", "shop.new"]);
      expect([...w.roles.keys()]).toEqual(["shop.newrole"]);
    });

    it("r2 H4: every step is written to the journal before it is taken, and the replaced users and roles are kept in tugra_old_<run>_authz", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], roles: ["shop.oldrole"] });
      expect(w.journal.map((j) => j.k)).toEqual(["rn", "rn"]);
      expect(w.calls.indexOf("journal rn")).toBeLessThan(w.calls.indexOf("rename shop.orders tugra_old_ab12cd34_shop.orders"));
      // the copy of what is replaced (never the login the move runs as) was complete when the first user was dropped
      expect(w.snap()).toEqual({ users: ["shop.old"], roles: ["shop.oldrole"] });
      // the copy is read back before the first user is dropped
      const first = w.calls.indexOf("dropUser old");
      expect(first).toBeGreaterThan(w.calls.lastIndexOf("journal rn"));
    });

    it("r2 H4: a collection the copy changed into a VIEW is not dropped: the original is renamed aside, the view created, and an undo gives the collection back", () => {
      const ok = world({ tugra_stg_ab12cd34_shop: { x: V("y"), y: C() }, shop: { x: C(7) } });
      expect(ok.printed).toEqual(["TUGRA_MONGO_STAGE_DONE 1"]);
      expect(ok.calls.some((c) => c.startsWith("drop shop.x"))).toBe(false); // a populated collection is never dropped
      expect(names(ok.dbs.tugra_old_ab12cd34_shop)).toEqual(["x"]);
      expect(ok.dbs.tugra_old_ab12cd34_shop.x.docs).toBe(7);
      expect(ok.dbs.shop.x.type).toBe("view");
      // the view cannot be created: everything goes back, and the 7 documents are in shop.x again
      const bad = world({ tugra_stg_ab12cd34_shop: { x: V("y"), y: C() }, shop: { x: C(7) } }, { failCreateView: "shop.x" });
      expect(bad.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR mongo"]);
      expect(bad.dbs.shop.x).toMatchObject({ type: "collection", docs: 7 });
      expect(names(bad.dbs.shop)).toEqual(["x"]);
      expect(names(bad.dbs.tugra_old_ab12cd34_shop)).toEqual([]);
    });

    it("r2 H4: a view the copy has is dropped only after its definition is journaled, and is created again by an undo", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { x: C(2), y: C() }, shop: { x: V("z"), z: C() } }, { failRename: "shop.y" });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR rename"]);
      expect(w.journal[0]).toMatchObject({ k: "dropview", name: "x", viewOn: "z" });
      expect(w.dbs.shop.x).toMatchObject({ type: "view", viewOn: "z" }); // back as it was
      expect(names(w.dbs.shop)).toEqual(["x", "z"]);
    });

    it("a rename that fails undoes every rename made, in reverse, and the original collections are where they were", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C(), users: C() }, shop: { orders: C() } }, { failRename: "shop.users" });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR rename"]);
      expect(w.quit).toBe(true);
      expect(names(w.dbs.shop)).toEqual(["orders"]);
      expect(names(w.dbs.tugra_stg_ab12cd34_shop)).toEqual(["orders", "users"]);
      expect(names(w.dbs.tugra_old_ab12cd34_shop)).toEqual([]);
    });

    it("r2 H4: an authorization that fails to merge puts the users and roles back from the journal copy, and says so only if THAT fails", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], roles: ["shop.oldrole"], failMergeNo: 1 });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR authz"]);
      expect([...w.users.keys()].sort()).toEqual(["admin.root", "shop.old"]); // the users that were dropped are back
      expect([...w.roles.keys()]).toEqual(["shop.oldrole"]);
      expect(names(w.dbs.shop)).toEqual(["orders"]);
      expect(w.dbs.shop.orders.docs).toBe(1); // collections are back too
      // an undo that cannot restore the authorization says revert, and the clean-up in the shell body is skipped for it
      const lost = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: {} }, { users: ["shop.old"], stagedUsers: ["shop.new"], mergeFails: true });
      expect(lost.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR revert"]);
      expect(MONGO_STAGED_RESTORE_BODY).toContain('*"TUGRA_MONGO_STAGE_ERROR revert"*) ;;');
    });

    it("r2 H4: a journal copy that is not what was read stops the switch BEFORE the first user or role is dropped", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: {} }, { users: ["shop.old"], stagedUsers: ["shop.new"], journalLoses: true });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR journal"]);
      expect(w.calls.some((c) => c.startsWith("dropUser"))).toBe(false);
      expect([...w.users.keys()]).toContain("shop.old");
    });

    it("r3 H1: the switch journal and the saved authorization are kept in the internal `local` database, never in a regular database the consistency gate inventories", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: {} }, { users: ["shop.old"], stagedUsers: ["shop.new"] });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_DONE 0"]);
      expect(w.journal.length).toBeGreaterThan(0);
      expect(w.asked.filter((n) => /^tugra_old_.*_(journal|authz)$/.test(n))).toEqual([]);
      expect(Object.keys(w.dbs).filter((n) => /_(journal|authz)$/.test(n) && !n.startsWith("tugra_stg_"))).toEqual([]);
      expect(w.asked).toContain("local");
    });

    it("r3 M: after a committed switch the saved users, roles and journal are gone", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], roles: ["shop.oldrole"] });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_DONE 1"]);
      expect(w.local).toEqual({});
      expect(Object.keys(w.dbs).filter((n) => n.startsWith("tugra_old_") && /authz|journal/.test(n))).toEqual([]);
    });

    it("r3 M: after a verified rollback the saved users, roles and journal are gone too; after a rollback that failed they are kept", () => {
      const back = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], failMergeNo: 1 });
      expect(back.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR authz"]);
      expect([...back.users.keys()].sort()).toEqual(["admin.root", "shop.old"]);
      expect(back.local).toEqual({});
      const lost = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: {} }, { users: ["shop.old"], stagedUsers: ["shop.new"], mergeFails: true });
      expect(lost.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR revert"]);
      expect(Object.keys(lost.local).sort()).toEqual(["tugra_sw_ab12cd34_ops", "tugra_sw_ab12cd34_stg_users", "tugra_sw_ab12cd34_users"]);
    });

    it("r3 M: a rename that fails before any user was touched also leaves no journal behind once the renames are back", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C(), users: C() }, shop: { orders: C() } }, { failRename: "shop.users" });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR rename"]);
      expect(w.local).toEqual({});
    });

    it("r3 H: the switch reads the staged users and roles from local and never touches an ordinary database for them", () => {
      const w = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: {} }, { users: ["shop.old"], stagedUsers: ["shop.new"], stagedRoles: ["shop.newrole"] });
      expect(w.printed).toEqual(["TUGRA_MONGO_STAGE_DONE 0"]);
      expect([...w.users.keys()].sort()).toEqual(["admin.root", "shop.new"]);
      expect(w.asked.filter((n) => /_authz$/.test(n))).toEqual([]);
      expect(w.calls.filter((c) => c.startsWith("merge")).every((c) => c.includes("from=local."))).toBe(true);
    });

    it("r3 L: a failed drop of the saved records is reported, never a clean completion", () => {
      const committed = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], failWipe: true });
      expect(committed.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR cleanup"]);
      expect(committed.quit).toBe(true);
      const rolledBack = world({ tugra_stg_ab12cd34_shop: { orders: C() }, shop: { orders: C() } }, { users: ["shop.old"], stagedUsers: ["shop.new"], failMergeNo: 1, failWipe: true });
      expect([...rolledBack.users.keys()].sort()).toEqual(["admin.root", "shop.old"]); // the rollback itself was verified
      expect(rolledBack.printed).toEqual(["TUGRA_MONGO_STAGE_ERROR cleanup"]);
      expect(MONGO_STAGED_RESTORE_BODY).toContain("TUGRA_MONGO_STAGE_ERROR");
    });

    it("an authorization that cannot be merged, or whose result is not what was staged, fails with a fixed code", () => {
      expect(world({}, { mergeFails: true }).printed).toEqual(["TUGRA_MONGO_STAGE_ERROR revert"]); // the merge fails in the undo too: that is what revert says
      expect(world({}, { stagedUsers: ["shop.new"], users: [] }).printed).toEqual(["TUGRA_MONGO_STAGE_DONE 0"]);
    });
  });

  it("the collision check refuses a database that already carries the run's prefix; the clean-up drops this run's staging databases only", () => {
    const run = (js: string, dbs: Record<string, string[]>, localNames: string[] = []) => {
      const printed: string[] = [];
      let quit = false;
      const dropped: string[] = [];
      const handle = (n: string) => ({ auth: () => 1, getCollectionNames: () => (n === "local" ? localNames : []), getCollection: (c: string) => ({ drop: () => dropped.push(`${n}.${c}`) }), dropDatabase: () => dropped.push(n), adminCommand: () => ({ databases: Object.keys(dbs).map((name) => ({ name })) }) });
      try {
        // quit() ends the shell: here it ends the script
        vm.runInNewContext(`var admin=db.getSiblingDB("admin");` + js.replace(/^.*?var staged=function\(\)/s, "var staged=function()"), { print: (x: string) => printed.push(x), quit: () => { quit = true; throw new Error("quit"); }, process: { env: {} }, db: { getSiblingDB: handle }, U: "root", S: "tugra_stg_ab12cd34", RUN: "ab12cd34", Object, Array, Error });
      } catch (e) {
        if (!quit) throw e;
      }
      return { printed, quit, dropped };
    };
    expect(run(MONGO_STAGE_CHECK_JS, { shop: [] }).printed).toEqual(["TUGRA_MONGO_STAGE_OK"]);
    expect(run(MONGO_STAGE_CHECK_JS, { tugra_stg_ab12cd34_shop: [] })).toMatchObject({ printed: ["TUGRA_MONGO_STAGE_COLLISION"], quit: true });
    expect(run(MONGO_STAGE_CLEAN_JS, { shop: [], tugra_stg_ab12cd34_shop: [], tugra_stg_other_x: [] }).dropped).toEqual(["tugra_stg_ab12cd34_shop"]);
    // r3: what the restore staged from the source's users and roles (in local) is this run's staging too: a collision, and cleaned
    const staged = ["tugra_sw_ab12cd34_stg_users", "tugra_sw_ab12cd34_stg_roles", "tugra_sw_ffffffff_stg_users", "startup_log"];
    expect(run(MONGO_STAGE_CHECK_JS, { shop: [] }, staged)).toMatchObject({ printed: ["TUGRA_MONGO_STAGE_COLLISION"], quit: true });
    expect(run(MONGO_STAGE_CLEAN_JS, { shop: [] }, staged).dropped).toEqual(["local.tugra_sw_ab12cd34_stg_users", "local.tugra_sw_ab12cd34_stg_roles"]);
  });

  it("r3 H: the source's users and roles are restored under local, never to an ordinary database a readAnyDatabase account can read", () => {
    expect(MONGO_STAGED_RESTORE_BODY).toContain('--nsFrom "admin.system.users" --nsTo local.tugra_sw_"$RUN"_stg_users');
    expect(MONGO_STAGED_RESTORE_BODY).toContain('--nsFrom "admin.system.roles" --nsTo local.tugra_sw_"$RUN"_stg_roles');
    expect(MONGO_STAGED_RESTORE_BODY).not.toMatch(/_authz/);
    // mongorestore applies the LAST matching rename: the two rules for users and roles come after the general one
    expect(MONGO_STAGED_RESTORE_BODY.indexOf("--nsFrom '$db$.$coll$'")).toBeLessThan(MONGO_STAGED_RESTORE_BODY.indexOf('--nsFrom "admin.system.users"'));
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
