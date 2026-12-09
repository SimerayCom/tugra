import { spawn, spawnSync } from "node:child_process";
import { compareMongo, mongoFingerprintCommand, parseMongoFingerprint } from "../project-moves/db-consistency-mongo";
import { MONGO_DUMP_BODY } from "../importer/safe-db-scripts";
import { MONGO_STAGE_CHECK_JS, MONGO_STAGE_CLEAN_JS, MONGO_STAGE_SWITCH_JS, MONGO_STAGED_RESTORE_BODY } from "./mongo-move";
import type { DbSpec } from "../databases/database-script";

/**
 * The staged restore of a project move against REAL mongod servers (two throwaway `mongo:7` containers, no named volume: tmpfs, removed on
 * exit). Runs only where TUGRA_REAL_MONGO=1 and the image is present. What it pins: an ordinary move into an empty copy ends with the
 * consistency gate green (the switch's own bookkeeping is no collection of the data), and no saved authentication record outlives the switch.
 */
const have = process.env.TUGRA_REAL_MONGO === "1" && spawnSync("docker", ["image", "inspect", "mongo:7"]).status === 0;
const PW = "root-pw-1";
const spec = (id: string): DbSpec => ({ id, engine: "MONGO", image: "mongo:7", port: 27017, hostPort: null, credentials: { username: "root", password: PW, database: "admin" } });
const sh = (cmd: string, input?: Buffer) => spawnSync("sh", ["-c", cmd], { input, encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
const text = (b: Buffer | string | null | undefined) => (b ? b.toString("utf8") : "");

(have ? describe : describe.skip)("MongoDB staged restore against real servers", () => {
  jest.setTimeout(600_000);
  const tag = `m2${process.pid}`;
  const names = { src: `tugra_db_${tag}s`, dst: `tugra_db_${tag}d` };
  const ids = { src: `${tag}s`, dst: `${tag}d` };

  const run = (name: string) =>
    sh(`docker run -d --rm --name ${name} --tmpfs /data/db --tmpfs /data/configdb -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=${PW} mongo:7 >/dev/null`);
  const shell = (name: string, js: string) => sh(`docker exec ${name} mongosh --quiet --norc -u root -p ${PW} --authenticationDatabase admin --eval '${js.replaceAll("'", "'\\''")}'`);
  const waitReady = (name: string) => {
    for (let i = 0; i < 90; i++) {
      const r = shell(name, "db.runCommand({ping:1}).ok");
      if (r.status === 0 && text(r.stdout).trim() === "1") return;
      spawnSync("sleep", ["1"]);
    }
    throw new Error(`${name} did not come up`);
  };
  const dump = (): Buffer => {
    const r = spawnSync("docker", ["exec", "-e", `TUGRA_DB_PW=${PW}`, names.src, "sh", "-c", MONGO_DUMP_BODY, "tugra-dump", "root"], { maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`dump failed: ${text(r.stderr).slice(0, 300)}`);
    return r.stdout;
  };
  const restore = (archive: Buffer, runId: string) =>
    spawnSync("docker", ["exec", "-i", "-e", `TUGRA_DB_PW=${PW}`, names.dst, "sh", "-c", MONGO_STAGED_RESTORE_BODY, "tugra-mongo", "root", runId, MONGO_STAGE_CHECK_JS, MONGO_STAGE_SWITCH_JS, MONGO_STAGE_CLEAN_JS], { input: archive, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const fingerprint = (id: string) => {
    const r = sh(mongoFingerprintCommand(spec(id)));
    return parseMongoFingerprint(text(r.stdout));
  };
  const out = (name: string, js: string) => text(shell(name, js).stdout).trim();

  beforeAll(() => {
    for (const n of Object.values(names)) {
      const r = run(n);
      if (r.status !== 0) throw new Error(`docker run failed: ${text(r.stderr)}`);
    }
    for (const n of Object.values(names)) waitReady(n);
    shell(names.src, `var s=db.getSiblingDB("shop");s.orders.insertMany([{_id:1,v:"a"},{_id:2,v:"b"}]);s.orders.createIndex({v:1});s.createView("big","orders",[{$match:{_id:2}}]);s.createUser({user:"app",pwd:"app-pw",roles:[{role:"readWrite",db:"shop"}]})`);
  });

  afterAll(() => {
    for (const n of Object.values(names)) spawnSync("docker", ["rm", "-f", n]);
  });

  it("an ordinary move into an empty copy: the switch commits, the consistency gate is green, nothing of the switch's bookkeeping is left behind", () => {
    const r = restore(dump(), "ab12cd34");
    expect(r.stdout).toContain("TUGRA_MONGO_STAGE_DONE");
    const verdict = compareMongo(fingerprint(ids.src), fingerprint(ids.dst));
    expect(verdict.mismatches).toEqual([]);
    expect(verdict.ok).toBe(true);
    // no regular database carries the switch's journal or the saved authentication records
    expect(out(names.dst, `JSON.stringify(db.adminCommand({listDatabases:1,nameOnly:true}).databases.map(function(d){return d.name}).filter(function(n){return /^tugra_(old|stg)_/.test(n)}))`)).toBe("[]");
    // the internal namespace is clean too
    expect(out(names.dst, `JSON.stringify(db.getSiblingDB("local").getCollectionNames().filter(function(n){return n.indexOf("tugra_sw_")===0}))`)).toBe("[]");
    // the source's own user came across
    expect(out(names.dst, `db.getSiblingDB("admin").getCollection("system.users").countDocuments({user:"app"})`)).toBe("1");
  });

  it("the undo of a switch reads the saved users from `local`: the merge accepts that namespace", () => {
    const o = out(names.dst, `var a=db.getSiblingDB("admin");db.getSiblingDB("zz").createUser({user:"u1",pwd:"p",roles:[{role:"read",db:"zz"}]});var cu=a.getCollection("system.users").find({_id:"zz.u1"}).toArray();var L=db.getSiblingDB("local");L.getCollection("tugra_sw_t_users").insertMany(cu);db.getSiblingDB("zz").dropUser("u1");var gone=a.getCollection("system.users").countDocuments({_id:"zz.u1"});var m=a.runCommand({_mergeAuthzCollections:1,tempUsersCollection:"local.tugra_sw_t_users",tempRolesCollection:"local.tugra_sw_t_roles",db:"",drop:false});print(gone+" "+m.ok+" "+a.getCollection("system.users").countDocuments({_id:"zz.u1"}));L.getCollection("tugra_sw_t_users").drop();db.getSiblingDB("zz").dropUser("u1")`);
    expect(o.split("\n")[0]).toBe("0 1 1");
  });

  it("a copy that already holds users: their saved records live only while the switch runs, never in a database a readAnyDatabase account can read", () => {
    shell(names.dst, `var d=db.getSiblingDB("other");d.createUser({user:"old",pwd:"old-pw",roles:[{role:"read",db:"other"}]});db.getSiblingDB("admin").createUser({user:"reader",pwd:"reader-pw",roles:[{role:"readAnyDatabase",db:"admin"}]});db.getSiblingDB("shop").orders.insertOne({_id:99,v:"extra"})`);
    const r = restore(dump(), "ef56ab78");
    expect(r.stdout).toContain("TUGRA_MONGO_STAGE_DONE");
    // the displaced collection is kept in its recoverable place; the authentication copy is not left anywhere readable
    const leftovers = out(names.dst, `JSON.stringify(db.adminCommand({listDatabases:1,nameOnly:true}).databases.map(function(d){return d.name}).filter(function(n){return /^tugra_old_.*_(authz|journal)$/.test(n)}))`);
    expect(leftovers).toBe("[]");
    expect(out(names.dst, `JSON.stringify(db.getSiblingDB("local").getCollectionNames().filter(function(n){return n.indexOf("tugra_sw_")===0}))`)).toBe("[]");
  });
  it("r3 H: a readAnyDatabase user of the destination can read no staged credential record at any point of the restore", async () => {
    shell(names.dst, `db.getSiblingDB("admin").createUser({user:"poller",pwd:"poller-pw",roles:[{role:"readAnyDatabase",db:"admin"}]})`);
    // the poller reads every collection of every database it can see, over and over, for the whole restore, and keeps what holds a SCRAM record
    const js = `var end=Date.now()+9000;var hits={};print("READY");while(Date.now()<end){var names=[];try{names=db.adminCommand({listDatabases:1,nameOnly:true}).databases.map(function(d){return d.name})}catch(e){}names.forEach(function(n){try{var h=db.getSiblingDB(n);h.getCollectionNames().forEach(function(c){if(c.indexOf("system.")===0)return;try{h.getCollection(c).find().limit(20).forEach(function(x){if(JSON.stringify(x).indexOf("SCRAM")>=0)hits[n+"."+c]=1})}catch(e){}})}catch(e){}});sleep(5)}print("HITS "+JSON.stringify(Object.keys(hits)))`;
    const child = spawn("docker", ["exec", names.dst, "mongosh", "--quiet", "--norc", "-u", "poller", "-p", "poller-pw", "--authenticationDatabase", "admin", "--eval", js]);
    let outText = "";
    child.stdout.on("data", (b: Buffer) => (outText += b.toString("utf8")));
    const done = new Promise<void>((resolve) => child.on("close", () => resolve()));
    for (let i = 0; i < 100 && !outText.includes("READY"); i++) await new Promise((r) => setTimeout(r, 100));
    expect(outText).toContain("READY");
    const r = restore(dump(), "12ab34cd");
    expect(r.stdout).toContain("TUGRA_MONGO_STAGE_DONE");
    await done;
    expect(outText).toContain("HITS []");
  });
});
