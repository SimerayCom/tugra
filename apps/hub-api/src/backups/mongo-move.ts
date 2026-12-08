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
  String.raw`;var v=a.runCommand({buildInfo:1}).version;var h=a.runCommand({hello:1});if(!h||h.ok!==1)h=a.runCommand({isMaster:1});print("TUGRA_MONGO "+v+" "+(h.setName||"-")+" "+((h.hosts||[]).length)+" "+((h.isWritablePrimary||h.ismaster)?1:0))`;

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
}

export function parseMongoProbe(output: string): MongoProbe | null {
  const m = output.match(/^TUGRA_MONGO (\S+) (\S+) (\d+) ([01])\s*$/m);
  if (!m) return null;
  return { version: /^\d+\.\d+/.test(m[1]) ? m[1] : null, replicaSet: m[2] === "-" ? null : m[2], members: Number(m[3]), primary: m[4] === "1" };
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
