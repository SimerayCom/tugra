/**
 * Row 20 for MongoDB, under the write fence (db-fence-other.ts): every collection of every user database, read on both servers by a script
 * that runs in the container and prints counts and digests only. Per collection: the EXACT document count (`countDocuments`, never the
 * metadata estimate), the server's own content digest in `_id` order (`dbHash`), and its indexes; per view: what it is on and its pipeline.
 *
 * The list of collections is read a page at a time (`{@link COLLECTIONS_PER_READ}`, so no answer nears the agent's 64 KiB output cap); the first
 * page says how many there are in all, so a page that is missing is noticed. A count below zero, a collection without a digest, an answer
 * without its end marker, or a total that is not the sum of the pages is a failure of the check, never a pass.
 */
import { DB_PW_ENV, MONGO_PING_JS, MONGO_SHELL_BODY } from "../importer/safe-db-scripts";
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { FP_DONE, MAX_MISMATCHES, emptySummary, fingerprintLines, plainName, type ConsistencyOutcome } from "./db-consistency-types";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export const COLLECTIONS_PER_READ = 50;

/**
 * The shell of mongo (mongosh, else the legacy mongo): runs the JavaScript for ONE page. `OFF`/`LIM` pick the slice of the sorted list of
 * `<db>.<collection>` of every user database (`admin`, `local`, `config` and `system.*` are not data).
 */
export function mongoPageJs(offset: number, limit: number): string {
  return (
    MONGO_PING_JS +
    String.raw`;var OFF=${offset},LIM=${limit};try{var bad=function(s){return /[\u0000-\u001f\u007f]/.test(s)};var canon=function(x){if(x&&typeof x==="object"){if(Array.isArray(x))return x.map(canon);var o={};Object.keys(x).sort().forEach(function(k){o[k]=canon(x[k])});return o}return x};var all=[];a.adminCommand({listDatabases:1,nameOnly:true}).databases.map(function(d){return d.name}).filter(function(n){return["admin","local","config"].indexOf(n)<0}).sort().forEach(function(n){db.getSiblingDB(n).getCollectionInfos({},false).filter(function(i){return i.name.indexOf("system.")!==0}).forEach(function(i){all.push({db:n,name:i.name,type:i.type||"collection",info:i})})});all.sort(function(x,y){var p=x.db+"."+x.name,q=y.db+"."+y.name;return p<q?-1:p>q?1:0});print("TUGRA_FP\tN\t"+all.length);var page=all.slice(OFF,OFF+LIM);var hashes={};page.forEach(function(c){if(c.type==="collection"){(hashes[c.db]=hashes[c.db]||[]).push(c.name)}});Object.keys(hashes).forEach(function(n){var r=db.getSiblingDB(n).runCommand({dbHash:1,collections:hashes[n]});if(r.ok!==1)throw new Error("dbHash");hashes[n]=r.collections});page.forEach(function(c){var ns=c.db+"."+c.name;if(bad(ns))throw new Error("name");print("TUGRA_FP\tO\t"+ns+"\t"+JSON.stringify(canon(c.info.options||{})));if(c.type==="view"){print("TUGRA_FP\tV\t"+ns+"\t"+c.info.options.viewOn+"\t"+JSON.stringify(c.info.options.pipeline));return}var k=db.getSiblingDB(c.db).getCollection(c.name);var n=k.countDocuments?k.countDocuments({}):k.count();var h=hashes[c.db][c.name];if(typeof h!=="string"||h==="")throw new Error("hash");print("TUGRA_FP\tM\t"+ns+"\t"+n+"\t"+h);k.getIndexes().map(function(x){return JSON.stringify(x)}).sort().forEach(function(x){print("TUGRA_FP\tI\t"+ns+"\t"+x)})});print("TUGRA_FP_DONE")}catch(e){print("TUGRA_FP_ERROR "+e.message);quit(1)}`
  );
}

/** The command (on the database's server); the password rides the environment. */
export function mongoFingerprintCommand(db: DbSpec, offset = 0, limit = COLLECTIONS_PER_READ): string {
  if (db.engine !== "MONGO") throw new Error("not a MongoDB database");
  return `${DB_PW_ENV}=${shq(db.credentials.password)} docker exec -e ${DB_PW_ENV} ${dbContainerName(db)} sh -c ${shq(MONGO_SHELL_BODY)} tugra-fp ${shq(db.credentials.username)} exact 1 ${shq(mongoPageJs(offset, limit))}`;
}

export interface MongoFingerprint {
  /** `<db>.<collection>` -> exact count and the server's digest of its content. */
  collections: Map<string, { docs: number; digest: string }>;
  indexes: Map<string, string[]>;
  views: Map<string, string>;
  /** `<db>.<collection>` -> the collection's (or view's) creation options as canonical JSON: validator, validation level and action, collation, capped size, time series... */
  options: Map<string, string>;
  /** How many collections and views the server said it has (the first page). */
  total: number | null;
  /** Every page's end marker was seen. */
  complete: boolean;
}

export function emptyMongoFingerprint(): MongoFingerprint {
  return { collections: new Map(), indexes: new Map(), views: new Map(), options: new Map(), total: null, complete: true };
}

/** Adds one page's answer to a fingerprint. */
export function addMongoPage(fp: MongoFingerprint, output: string): void {
  fp.complete = fp.complete && output.includes(FP_DONE) && !output.includes("TUGRA_FP_ERROR");
  for (const f of fingerprintLines(output)) {
    if (f[0] === "N") fp.total = Number(f[1]);
    else if (f[0] === "M" && f.length >= 4) fp.collections.set(plainName(f[1]), { docs: Number(f[2]), digest: f[3] });
    else if (f[0] === "I" && f.length >= 3) fp.indexes.set(f[1], [...(fp.indexes.get(f[1]) ?? []), f[2]]);
    else if (f[0] === "O" && f.length >= 3) fp.options.set(plainName(f[1]), f[2]);
    else if (f[0] === "V" && f.length >= 4) fp.views.set(plainName(f[1]), `${f[2]} ${f[3]}`);
  }
}

export const parseMongoFingerprint = (output: string): MongoFingerprint => {
  const fp = emptyMongoFingerprint();
  addMongoPage(fp, output);
  return fp;
};

export function compareMongo(src: MongoFingerprint, dst: MongoFingerprint): ConsistencyOutcome {
  const bad: string[] = [];
  const out = emptySummary();
  let ok = true;
  const say = (s: string) => {
    ok = false;
    if (bad.length < MAX_MISMATCHES) bad.push(s);
  };
  for (const [side, fp] of [["source", src], ["copy", dst]] as const) {
    if (!fp.complete) say(`the ${side} could not be read to its end`);
    if (fp.total === null || fp.total !== fp.collections.size + fp.views.size) say(`the ${side} list is not complete (${fp.collections.size + fp.views.size} of ${fp.total ?? "an unknown number"})`);
  }
  for (const [name, s] of src.collections) {
    out.objects++;
    const d = dst.collections.get(name);
    if (!d) {
      say(`collection ${name} is missing on the copy`);
      continue;
    }
    if (!(s.docs >= 0) || !(d.docs >= 0) || !s.digest || !d.digest) {
      say(`collection ${name} could not be read completely`);
      continue;
    }
    out.exactObjects++;
    out.rows += s.docs;
    if (s.docs !== d.docs) say(`collection ${name}: ${s.docs} documents on the source, ${d.docs} on the copy`);
    else if (s.digest !== d.digest) say(`collection ${name}: the same ${s.docs} documents, but their content differs`);
    else if ((src.indexes.get(name) ?? []).join("\n") !== (dst.indexes.get(name) ?? []).join("\n")) say(`collection ${name}: its indexes differ`);
  }
  // the options a collection was created with (its validator, validation level and action, collation, capped size, time series...) change what a write
  // is allowed to do: a copy without them takes documents the source would have refused. Every collection and view must say its options on both sides.
  for (const name of [...src.collections.keys(), ...src.views.keys()]) {
    const a = src.options.get(name);
    const b = dst.options.get(name);
    if (a === undefined || (b === undefined && (dst.collections.has(name) || dst.views.has(name)))) say(`the options of ${name} could not be read`);
    else if (b !== undefined && a !== b) say(`${name}: its options (validator, collation, capped size...) differ on the copy`);
  }
  for (const name of dst.collections.keys()) if (!src.collections.has(name)) say(`collection ${name} is on the copy but not on the source`);
  for (const [name, v] of src.views) if (dst.views.get(name) !== v) say(`view ${name} differs or is missing on the copy`);
  for (const name of dst.views.keys()) if (!src.views.has(name)) say(`view ${name} is on the copy but not on the source`);
  return { ok, countsOk: ok, schemaOk: true, usersOk: true, summary: out, mismatches: bad };
}
