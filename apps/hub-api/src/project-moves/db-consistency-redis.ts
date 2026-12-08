/**
 * Redis / KeyDB after a move: the copy holds the source's keys and the source's ACL users. The check script runs inside each server's
 * container (`redis-cli` / `keydb-cli`, the password in REDISCLI_AUTH, never an argument) and prints, tab separated:
 *   K <db> <keys> <expires>   one per keyspace (INFO keyspace)
 *   A <user> <digest>         one per ACL user but the default one: a digest of its ACL line, so a password hash never leaves the server
 *
 * A key with a time to live may expire between the two reads, so the keys WITHOUT an expiry must be equal and the total of the copy may
 * not exceed the source's nor fall under the keys that never expire. With no expiring key the totals must be equal.
 */
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { FP_DONE, MAX_MISMATCHES, emptySummary, fingerprintLines, type ConsistencyOutcome } from "./db-consistency-types";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export interface RedisFingerprint {
  keyspaces: Map<string, { keys: number; expires: number }>;
  users: Map<string, string>;
  done: boolean;
}

export function redisFingerprintCommand(db: DbSpec): string {
  if (db.engine !== "REDIS" && db.engine !== "KEYDB") throw new Error("not a Redis / KeyDB database");
  const cli = db.engine === "KEYDB" ? "keydb-cli" : "redis-cli";
  const body = [
    `h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d" " -f1; elif command -v md5sum >/dev/null 2>&1; then md5sum | cut -d" " -f1; else cksum | tr " " "-"; fi; }`,
    `ks=$(${cli} --no-auth-warning INFO keyspace 2>&1 | tr -d '\\r') || exit 1`,
    `case "$ks" in *"# Keyspace"*) ;; *) echo "TUGRA_FP_ERROR: INFO keyspace" >&2; exit 1;; esac`,
    `printf '%s\\n' "$ks" | awk -F'[:=,]' '/^db[0-9]+:/ { printf "TUGRA_FP\\tK\\t%s\\t%s\\t%s\\n", $1, $3, $5 }'`,
    `acl=$(${cli} --no-auth-warning ACL LIST 2>&1 | tr -d '\\r')`,
    `printf '%s\\n' "$acl" | while IFS= read -r l; do case "$l" in "user default "*) ;; "user "*) n=\${l#user }; n=\${n%% *}; printf 'TUGRA_FP\\tA\\t%s\\t%s\\n' "$n" "$(printf '%s' "$l" | h)";; esac; done`,
    `echo ${FP_DONE}`,
  ].join("\n");
  return `docker exec -e ${shq(`REDISCLI_AUTH=${db.credentials.password}`)} ${dbContainerName(db)} sh -c ${shq(body)}`;
}

export function parseRedisFingerprint(output: string): RedisFingerprint {
  const fp: RedisFingerprint = { keyspaces: new Map(), users: new Map(), done: output.includes(FP_DONE) };
  for (const f of fingerprintLines(output)) {
    if (f[0] === "K" && f.length >= 4) fp.keyspaces.set(f[1], { keys: Number(f[2]), expires: Number(f[3]) });
    else if (f[0] === "A" && f.length >= 3) fp.users.set(f[1], f[2]);
  }
  return fp;
}

export function compareRedis(src: RedisFingerprint, dst: RedisFingerprint): ConsistencyOutcome {
  const bad: string[] = [];
  const out = emptySummary();
  let countsOk = true;
  let usersOk = true;
  const say = (s: string) => {
    if (bad.length < MAX_MISMATCHES) bad.push(s);
  };
  for (const [db, s] of src.keyspaces) {
    out.objects++;
    out.exactObjects++;
    out.rows += s.keys;
    const d = dst.keyspaces.get(db);
    const dKeys = d?.keys ?? 0;
    const sNever = s.keys - s.expires;
    const dNever = dKeys - (d?.expires ?? 0);
    const exact = s.expires === 0 ? dKeys === s.keys : dNever === sNever && dKeys <= s.keys && dKeys >= sNever;
    if (!exact) {
      countsOk = false;
      say(`${db}: ${s.keys} keys on the source (${sNever} without an expiry), ${dKeys} on the copy (${dNever})`);
    }
  }
  for (const [db, d] of dst.keyspaces) if (!src.keyspaces.has(db) && d.keys > 0) {
    countsOk = false;
    say(`${db}: ${d.keys} keys on the copy, none on the source`);
  }
  out.usersChecked = true;
  out.users = src.users.size;
  for (const [u, digest] of src.users) {
    if (dst.users.get(u) !== digest) {
      usersOk = false;
      say(dst.users.has(u) ? `ACL user ${u} differs on the copy` : `ACL user ${u} is missing on the copy`);
    }
  }
  if (!src.done || !dst.done) {
    countsOk = false;
    say("a check did not run to its end");
  }
  return { ok: countsOk && usersOk, countsOk, schemaOk: true, usersOk, summary: out, mismatches: bad };
}
