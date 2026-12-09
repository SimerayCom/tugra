/**
 * What a MongoDB project move needs beyond `mongodump --archive` / `mongorestore --archive --drop`.
 *
 * The data and the users travel as the importer's own proven pair (see importer/safe-db-scripts.ts): the dump is the whole instance as
 * one archive (`admin` included, so the source's users and roles are in it), the restore puts the archive under the copy with `--drop`
 * (a collection of the copy is replaced, never merged), leaves out `admin.system.version` (the copy's own feature-compatibility
 * version), and merges the users and roles through a staging database so the copy's own root user is never replaced. A move restores
 * with exactly that body (backup-script.ts runs a carrying Mongo restore as an import), password never on an argument.
 *
 * A replica set. A project move puts a replica set on ONE node: the data is dumped from the member the container is, and restored into
 * a standalone (the member list, priorities and the set name are not carried; an app that connects with `?replicaSet=` must drop it).
 * The copy starts from the source's config file, so a `replication:` block in it would make the copy a replica-set member that was
 * never initiated and refuses every write: {@link standaloneConfig} takes that block out of the COPY's config (the source's is never
 * touched).
 *
 * Pure (no I/O): shell lines and text only.
 */
import { DB_PW_ENV, MONGO_PING_JS, MONGO_SHELL_BODY } from "../importer/safe-db-scripts";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** What the source's server says about itself (read-only): version, replica-set name ("-" for a standalone), members, whether it is the primary. */
const PROBE_JS =
  MONGO_PING_JS +
  String.raw`;var v=a.runCommand({buildInfo:1}).version;var h=a.runCommand({hello:1});if(!h||h.ok!==1)h=a.runCommand({isMaster:1});var n=(h.hosts||[]).length+(h.passives||[]).length+(h.arbiters||[]).length;try{if(h.setName)n=Math.max(n,a.adminCommand({replSetGetConfig:1}).config.members.length)}catch(x){}var f="-";try{f=a.adminCommand({getParameter:1,featureCompatibilityVersion:1}).featureCompatibilityVersion.version}catch(x){}print("TUGRA_MONGO "+v+" "+(h.setName||"-")+" "+n+" "+((h.isWritablePrimary||h.ismaster)?1:0)+" "+f)`;

/** The probe command (on the source host); the password rides the environment. */
export function mongoProbeCommand(container: string, user: string, password: string): string {
  // the same shell body the importer's statistics use, with its own JavaScript
  return `${DB_PW_ENV}=${shq(password)} docker exec -e ${DB_PW_ENV} ${container} sh -c ${shq(MONGO_SHELL_BODY)} tugra-probe ${shq(user)} exact 1 ${shq(PROBE_JS)}`;
}

export interface MongoProbe {
  version: string | null;
  /** The replica set's name; null for a standalone. */
  replicaSet: string | null;
  members: number;
  primary: boolean;
  /** featureCompatibilityVersion (`7.0`); null when the server did not say. */
  fcv: string | null;
}

export function parseMongoProbe(output: string): MongoProbe | null {
  const m = output.match(/^TUGRA_MONGO (\S+) (\S+) (\d+) ([01]) (\S+)\s*$/m);
  if (!m) return null;
  return { version: /^\d+\.\d+/.test(m[1]) ? m[1] : null, replicaSet: m[2] === "-" ? null : m[2], members: Number(m[3]), primary: m[4] === "1", fcv: /^\d+\.\d+$/.test(m[5]) ? m[5] : null };
}

/** The set name a mongod config file declares (`replication.replSetName`), null when it declares none. */
export function configReplicaSet(text: string | null): string | null {
  if (!text) return null;
  let inBlock = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (/^replication\s*:/.test(line)) {
      inBlock = true;
      const inline = line.match(/replSetName\s*:\s*["']?([^"'\s,}]+)/);
      if (inline) return inline[1];
      continue;
    }
    if (inBlock) {
      if (/^\S/.test(line) && line.trim() !== "") inBlock = false;
      else {
        const m = line.match(/^\s+replSetName\s*:\s*["']?([^"'\s]+)/);
        if (m) return m[1];
      }
    }
  }
  return null;
}

/**
 * The config of a standalone copy: the `replication:` block removed (its set name, oplog size, election settings: all meaningless on one
 * node and the first of them keeps the node from accepting writes). Everything else is kept byte for byte.
 */
export function standaloneConfig(text: string): { text: string; changed: boolean } {
  const out: string[] = [];
  let skipping = false;
  let changed = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (/^replication\s*:/.test(line)) {
      skipping = true;
      changed = true;
      continue;
    }
    if (skipping) {
      // the block ends at the next line that starts at column 0 and is not a comment
      if (line.trim() === "" || /^\s/.test(line) || /^#/.test(line)) continue;
      skipping = false;
    }
    out.push(raw);
  }
  return { text: out.join("\n"), changed };
}

// ───────────────────────────── the staged restore ─────────────────────────────

/** A restore NEVER drops into the server it restores to. The archive is restored beside the real databases, under a name made for this run
 *  (`tugra_stg_<run>_<db>`; the source's users and roles, which carry credential records, under `local.tugra_sw_<run>_stg_users` / `_stg_roles`, where no
 *  `readAnyDatabase` account reaches them), after a check that nothing of that run exists; only a
 *  restore that reports no failed document is switched in, collection by collection (`renameCollection`, which is metadata only), with what it
 *  replaces moved to `tugra_old_<run>_<db>` and every rename undone, in reverse, if one fails. Users and roles are replaced by name, explicitly (the
 *  copy's own login is kept as it is), then read back. */
const STAGE_COMMON = String.raw`var env=function(n){return typeof process!=="undefined"?process.env[n]:_getEnv(n)};var admin=db.getSiblingDB("admin");admin.auth(U,env("TUGRA_DB_PW"));var staged=function(){var o=[];admin.adminCommand({listDatabases:1,nameOnly:true}).databases.forEach(function(d){if(d.name.indexOf(S+"_")===0)o.push(d.name)});return o};var L=db.getSiblingDB("local");var stagedLocal=function(){return L.getCollectionNames().filter(function(n){return n.indexOf("tugra_sw_"+RUN+"_")===0})};`;

/** Before the restore: no database and no internal collection already carries this run's prefix (a collision would mix two restores). */
export const MONGO_STAGE_CHECK_JS = STAGE_COMMON + String.raw`if(staged().length>0||stagedLocal().length>0){print("TUGRA_MONGO_STAGE_COLLISION");quit(1)}print("TUGRA_MONGO_STAGE_OK")`;

/** After a failed restore or switch: this run's staging databases go, and so does what the run kept in local (staged and saved credential records). */
export const MONGO_STAGE_CLEAN_JS = STAGE_COMMON + String.raw`staged().forEach(function(n){db.getSiblingDB(n).dropDatabase()});stagedLocal().forEach(function(n){try{L.getCollection(n).drop()}catch(x){}})`;

/**
 * The switch. `U` the login, `S` the staging prefix, `RUN` the run id. Prints fixed codes only.
 *
 * Nothing the copy holds is ever dropped: a collection that is in the way is renamed to `tugra_old_<run>_<db>`, a view that is in the way is
 * dropped only after its definition is journaled (a view holds no data), and the users and roles about to be replaced are copied to
 * `local.tugra_sw_<run>_users` / `_roles` and read back BEFORE the first of them is dropped. Every step is written to `local.tugra_sw_<run>_ops`
 * before it is taken. The switch keeps its own state in `local`, never in a regular database: no data inventory (the consistency gate skips `local`)
 * and no dump (mongodump leaves it out) sees it, and `readAnyDatabase` does not reach it, so the saved authentication records are readable by the
 * admin only. Once the switch is committed, or its undo is verified, those three collections are dropped; an undo that failed leaves them for the
 * owner. A failure takes the steps taken back in reverse (renames back, created views dropped, dropped views created again, the users and roles
 * put back from the journal copy and compared). A failure of that undo says `revert` and leaves everything, staging databases included, as it is.
 */
export const MONGO_STAGE_SWITCH_JS =
  STAGE_COMMON +
  String.raw`var NJ="tugra_sw_"+RUN+"_ops",NU="tugra_sw_"+RUN+"_users",NR="tugra_sw_"+RUN+"_roles",NSU="tugra_sw_"+RUN+"_stg_users",NSR="tugra_sw_"+RUN+"_stg_roles";var J=L.getCollection(NJ);var done=[];var kept=0;var authzChanged=false;var cleanFail=false;var cu=[];var cr=[];
var wipe=function(){[NJ,NU,NR,NSU,NSR].forEach(function(n){try{L.getCollection(n).drop()}catch(x){}});try{return stagedLocal().length===0}catch(x){return false}};
var jn=function(o){o.n=done.length;J.insertOne(JSON.parse(JSON.stringify(o)));done.push(o)};
var rn=function(from,to){var o={k:"rn",from:from,to:to};jn(o);var r=admin.adminCommand({renameCollection:from,to:to});if(r.ok!==1)throw new Error("rename");o.d=true};
var ids=function(c,f){return c.find(f||{}).toArray().map(function(x){return x._id}).sort().join("|")};
var back=function(){var bad=false;done.slice().reverse().forEach(function(o){if(!o.d)return;try{
if(o.k==="rn"){var r=admin.adminCommand({renameCollection:o.to,to:o.from});if(r.ok!==1)bad=true}
else if(o.k==="mkview"){db.getSiblingDB(o.db).getCollection(o.name).drop()}
else if(o.k==="dropview"){db.getSiblingDB(o.db).createView(o.name,o.viewOn,o.pipeline,o.collation?{collation:o.collation}:{})}
}catch(x){bad=true}});
if(authzChanged){try{
admin.getCollection("system.users").find({_id:{$ne:"admin."+U}}).toArray().forEach(function(u){db.getSiblingDB(u.db).dropUser(u.user)});
admin.getCollection("system.roles").find().toArray().forEach(function(r){db.getSiblingDB(r.db).dropRole(r.role)});
var m=admin.runCommand({_mergeAuthzCollections:1,tempUsersCollection:"local."+NU,tempRolesCollection:"local."+NR,db:"",drop:false});if(!m||m.ok!==1)bad=true;
if(ids(admin.getCollection("system.users"))!==["admin."+U].concat(cu.map(function(x){return x._id})).sort().join("|"))bad=true;
if(ids(admin.getCollection("system.roles"))!==cr.map(function(x){return x._id}).sort().join("|"))bad=true
}catch(x){bad=true}}
return !bad};
try{
staged().forEach(function(sn){var real=sn.slice(S.length+1);var sdb=db.getSiblingDB(sn);var rdb=db.getSiblingDB(real);var old="tugra_old_"+RUN+"_"+real;
var away=function(name){var ei=rdb.getCollectionInfos({name:name})[0];if(!ei)return;
if(ei.type==="view"){var o={k:"dropview",db:real,name:name,viewOn:ei.options.viewOn,pipeline:ei.options.pipeline,collation:ei.options.collation};jn(o);rdb.getCollection(name).drop();o.d=true;kept++}
else{rn(real+"."+name,old+"."+name);kept++}};
sdb.getCollectionInfos({},false).forEach(function(i){if(i.name.indexOf("system.")===0||i.type==="view")return;away(i.name);rn(sn+"."+i.name,real+"."+i.name)});
sdb.getCollectionInfos({},false).forEach(function(i){if(i.type!=="view")return;away(i.name);var o={k:"mkview",db:real,name:i.name};jn(o);rdb.createView(i.name,i.options.viewOn,i.options.pipeline,i.options.collation?{collation:i.options.collation}:{});o.d=true})});
var me=admin.getCollection("system.users").findOne({_id:"admin."+U});if(!me)throw new Error("login");
var suc=L.getCollection(NSU);var su=suc.find({_id:{$ne:"admin."+U}}).toArray();var sr=L.getCollection(NSR).find().toArray();
cu=admin.getCollection("system.users").find({_id:{$ne:"admin."+U}}).toArray();cr=admin.getCollection("system.roles").find().toArray();
var cuc=L.getCollection(NU),crc=L.getCollection(NR);cuc.deleteMany({});crc.deleteMany({});if(cu.length)cuc.insertMany(cu);if(cr.length)crc.insertMany(cr);
if(cuc.countDocuments({})!==cu.length||crc.countDocuments({})!==cr.length)throw new Error("journal");
authzChanged=true;
cu.forEach(function(u){db.getSiblingDB(u.db).dropUser(u.user)});
cr.forEach(function(r){db.getSiblingDB(r.db).dropRole(r.role)});
suc.deleteMany({});if(su.length)suc.insertMany(su);
var m=admin.runCommand({_mergeAuthzCollections:1,tempUsersCollection:"local."+NSU,tempRolesCollection:"local."+NSR,db:"",drop:false});if(!m||m.ok!==1)throw new Error("authz");
if(ids(admin.getCollection("system.users"))!==["admin."+U].concat(su.map(function(x){return x._id})).sort().join("|"))throw new Error("verify");
if(ids(admin.getCollection("system.roles"))!==sr.map(function(x){return x._id}).sort().join("|"))throw new Error("verify");
staged().forEach(function(n){db.getSiblingDB(n).dropDatabase()});
if(wipe())print("TUGRA_MONGO_STAGE_DONE "+kept);else cleanFail=true
}catch(e){var ok=back();var wiped=ok?wipe():false;print("TUGRA_MONGO_STAGE_ERROR "+(!ok?"revert":!wiped?"cleanup":(e.message==="rename"||e.message==="login"||e.message==="authz"||e.message==="verify"||e.message==="journal")?e.message:"mongo"));quit(1)}
if(cleanFail){print("TUGRA_MONGO_STAGE_ERROR cleanup");quit(1)}`;

/**
 * The in-container body of the staged restore (`sh -c`), the archive on stdin: `$1` user, `$2` run id (hex), `$3` the collision check, `$4` the
 * switch, `$5` the clean-up (the JavaScript constants above). The password is TUGRA_DB_PW; it reaches mongorestore through a 0600 config file.
 * What mongorestore says is never printed (it can quote a document): only the fixed codes of this module.
 */
export const MONGO_STAGED_RESTORE_BODY = [
  String.raw`umask 077; d=/dev/shm; [ -w "$d" ] || d=/tmp; f=$(mktemp "$d/tugra-dbcfg.XXXXXX") || exit 1; e=$(mktemp "$d/tugra-dbout.XXXXXX") || exit 1; trap "rm -f \"$f\" \"$e\"" EXIT`,
  String.raw`mongorestore --help 2>&1 | grep -q -- --config || { echo "TUGRA_MONGO_STAGE_ERROR tool"; exit 1; }`,
  String.raw`{ printf "password: \""; printf "%s" "$TUGRA_DB_PW" | sed "s/[\\\\\"]/\\\\&/g" | tr -d "\n"; printf "\"\n"; } > "$f" || exit 1`,
  String.raw`m=mongosh; command -v mongosh >/dev/null 2>&1 || m=mongo; U="$1"; RUN="$2"; S="tugra_stg_$RUN"; CK="$3"; SW="$4"; CL="$5"`,
  String.raw`js() { "$m" --quiet --norc --eval "var U=\"$U\",S=\"$S\",RUN=\"$RUN\"; $1"; }`,
  String.raw`out=$(js "$CK") || { echo "$out" | grep -o "TUGRA_MONGO_STAGE_COLLISION" | head -n 1; exit 1; }`,
  String.raw`case "$out" in *TUGRA_MONGO_STAGE_OK*) ;; *) echo "TUGRA_MONGO_STAGE_ERROR check"; exit 1;; esac`,
  // mongorestore applies the LAST matching rename: the general rule (every namespace goes under the staging prefix) comes first, the two for the users and roles after it
  // (listed the other way round the users land in `tugra_stg_<run>_admin.system.users`, which the switch never reads, and no account of the source is carried)
  String.raw`mongorestore --config "$f" --username "$U" --authenticationDatabase admin --archive --nsExclude "admin.system.version" --nsExclude "config.*" --nsFrom '$db$.$coll$' --nsTo "$S"_'$db$.$coll$' --nsFrom "admin.system.users" --nsTo local.tugra_sw_"$RUN"_stg_users --nsFrom "admin.system.roles" --nsTo local.tugra_sw_"$RUN"_stg_roles > "$e" 2>&1; rc=$?`,
  String.raw`n=$(grep -Eo '[0-9]+ document\(s\) failed to restore' "$e" | tail -n 1 | grep -Eo '^[0-9]+')`,
  String.raw`if [ "$rc" != 0 ] || [ "$n" != 0 ]; then js "$CL" >/dev/null 2>&1; echo "TUGRA_MONGO_STAGE_ERROR restore"; exit 1; fi`,
  // a switch whose own undo failed leaves everything as it is (the staging databases hold the restored data): only a clean undo cleans up
  String.raw`out=$(js "$SW") || { case "$out" in *"TUGRA_MONGO_STAGE_ERROR revert"*) ;; *) js "$CL" >/dev/null 2>&1;; esac; echo "$out" | grep -Eo "TUGRA_MONGO_STAGE_ERROR [a-z]+" | head -n 1; exit 1; }`,
  String.raw`printf "%s\n" "$out" | grep -E "^TUGRA_MONGO_STAGE_DONE [0-9]+$" || { echo "TUGRA_MONGO_STAGE_ERROR switch"; exit 1; }`,
].join("\n");

/** Wait for mongod and its root user. `assign`: the password is put in the environment of this command (a restore); false = the script has exported it already. */
export function mongoReadyLoop(container: string, user: string, assign: boolean, password = ""): string {
  const pre = assign ? `${DB_PW_ENV}=${shq(password)} ` : "";
  return (
    `i=0; until ${pre}docker exec -e ${DB_PW_ENV} ${container} sh -c ${shq(MONGO_SHELL_BODY)} tugra-ready ${shq(user)} exact 1 ${shq(MONGO_PING_JS)} >/dev/null 2>&1; ` +
    `do i=$((i+1)); [ $i -ge 60 ] && { echo "tugra: mongo not ready" >&2; exit 1; }; sleep 1; done`
  );
}

/** The lines of a move's MongoDB restore: wait for the server and its root user, then restore the archive (`decoded`) into staging and switch it in. */
export function mongoStagedRestoreLines(container: string, user: string, password: string, decoded: string, runId: string): string[] {
  if (!/^[A-Za-z0-9_.@+-]{1,80}$/.test(user) || !/^[0-9a-f]{8,16}$/.test(runId) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) throw new Error("invalid MongoDB restore input");
  if (typeof password !== "string" || password.length === 0 || password.length > 256 || /[\u0000-\u001f\u007f]/.test(password)) throw new Error("the database password cannot be carried through a config file");
  const withPw = `${DB_PW_ENV}=${shq(password)}`;
  const ready =
    `i=0; until ${withPw} docker exec -e ${DB_PW_ENV} ${container} sh -c ${shq(MONGO_SHELL_BODY)} tugra-ready ${shq(user)} exact 1 ${shq(MONGO_PING_JS)} >/dev/null 2>&1; ` +
    `do i=$((i+1)); [ $i -ge 60 ] && { echo "TUGRA_MONGO_STAGE_ERROR ready" >&2; exit 1; }; sleep 1; done`;
  return [ready, `${decoded} | ${withPw} docker exec -i -e ${DB_PW_ENV} ${container} sh -c ${shq(MONGO_STAGED_RESTORE_BODY)} tugra-mongo ${shq(user)} ${runId} ${shq(MONGO_STAGE_CHECK_JS)} ${shq(MONGO_STAGE_SWITCH_JS)} ${shq(MONGO_STAGE_CLEAN_JS)}`];
}
