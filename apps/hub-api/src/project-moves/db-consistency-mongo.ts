/**
 * Row 20 of the move matrix for MongoDB: per-collection document counts of the copy against the source. The importer already counts the
 * documents of every user database of an instance (exact, or the metadata estimate from a threshold, flagged) with the password on no
 * argument; the move runs that same script on both servers and compares the lines. `admin`, `local` and `config` are not data.
 *
 * Collections the source counted exactly are exact on the copy; a collection at or above the threshold is an estimate on both sides
 * (labelled so in the report) and agrees when the two are within the same margin the SQL estimates use.
 */
import { safeStatsCommand } from "../importer/safe-db-scripts";
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { EXACT_ROWS_BELOW, MAX_MISMATCHES, emptySummary, estimatesAgree, plainName, type ConsistencyOutcome } from "./db-consistency-types";

export interface MongoFingerprint {
  /** `<db>.<collection>` → documents and whether that is an estimate; -1 = not counted. */
  collections: Map<string, { docs: number; estimated: boolean }>;
}

export function mongoFingerprintCommand(db: DbSpec, below: number = EXACT_ROWS_BELOW): string {
  if (db.engine !== "MONGO") throw new Error("not a MongoDB database");
  return safeStatsCommand("MONGO", dbContainerName(db), db.credentials.username, db.credentials.password, db.credentials.database, "estimate", below);
}

/** One line per collection: `<db>.<collection><TAB><documents><TAB><estimated 0|1>`. Anything else the shell said is ignored. */
export function parseMongoFingerprint(output: string): MongoFingerprint & { sawAny: boolean } {
  const collections = new Map<string, { docs: number; estimated: boolean }>();
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^([^\t]+)\t(-?\d+)\t([01])$/);
    if (m) collections.set(plainName(m[1]), { docs: Number(m[2]), estimated: m[3] === "1" });
  }
  return { collections, sawAny: collections.size > 0 };
}

export function compareMongo(src: MongoFingerprint, dst: MongoFingerprint): ConsistencyOutcome {
  const bad: string[] = [];
  const out = emptySummary();
  let ok = true;
  const say = (s: string) => {
    ok = false;
    if (bad.length < MAX_MISMATCHES) bad.push(s);
  };
  for (const [name, s] of src.collections) {
    if (s.docs < 0) continue;
    out.objects++;
    const d = dst.collections.get(name);
    if (!d || d.docs < 0) {
      say(`collection ${name} is missing on the copy`);
      continue;
    }
    if (!s.estimated && !d.estimated) {
      out.exactObjects++;
      out.rows += s.docs;
      if (s.docs !== d.docs) say(`collection ${name}: ${s.docs} documents on the source, ${d.docs} on the copy`);
    } else {
      out.estimatedObjects++;
      if (!estimatesAgree(s.docs, d.docs)) say(`collection ${name}: about ${s.docs} documents (estimated) on the source, about ${d.docs} on the copy`);
    }
  }
  for (const name of dst.collections.keys()) if (!src.collections.has(name)) say(`collection ${name} is on the copy but not on the source`);
  return { ok, countsOk: ok, schemaOk: true, usersOk: true, summary: out, mismatches: bad };
}
