/**
 * Redis / KeyDB after a move, under the write fence (db-fence-other.ts): the copy holds EVERY key the source holds, with the same type, value
 * and time to live, and the same ACL users. The check script runs in each server's container (`redis-cli` / `keydb-cli`, the password in the
 * environment) and prints sums, never keys or values:
 *
 *  - EVERY logical database that holds keys (db0 .. db15 and beyond: the ones `INFO keyspace` lists) is read on its own, with `-n <db>`;
 *    the sums below are kept per database, so a key the copy holds in database 3 alone, or lost from database 7, is told from the others;
 *  - a Lua function reads a database's keyspace a page of keys at a time (SCAN), builds for each key `type | key | value` (a hash by sorted field, a set
 *    sorted, a list and a sorted set in order, a stream by entry) and takes its SHA-1; those digests are SUMMED (so the order SCAN walks the
 *    keys in does not matter), per class of key:
 *      N  no time to live;  L  a deadline later than {@link VOLATILE_MINUTES} minutes from the read: the digests, and the sum of the deadlines
 *      (which must agree within 3 s per key);  V0..V19  a deadline within the next twenty minutes, one class per minute;
 *    and the number of keys of a type the check cannot read (a module's), which fails the check;
 *  - `K <db> <sums...>`: one per database that holds keys; `D <n>`: how many were read (a missing one is a failure of the check);
 *  - `A <user> <digest>`: one per ACL user (a digest of the ACL line: a password hash never leaves the server). The default user's line is digested
 *    WITHOUT its password tokens (its flags, key and channel patterns and command rules are what is compared: the password is the login the check
 *    itself used on both servers).
 *
 * Only keys that LEGITIMATELY expired between the two reads may be missing from the copy: a class V minute whose end has passed by the time the
 * copy was read may hold fewer keys than the source's; every other class, and every digest of keys that did not expire, must be equal.
 * An ACL list that cannot be read, a page that errors or an answer without its end marker is a failure of the check, never a pass.
 */
import { dbContainerName, type DbSpec } from "../databases/database-script";
import { FP_DONE, MAX_MISMATCHES, emptySummary, fingerprintLines, type ConsistencyOutcome } from "./db-consistency-types";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** Keys that expire within this many minutes of the read are told apart, minute by minute. */
export const VOLATILE_MINUTES = 20;
/** Keys read per SCAN page. */
const PAGE_KEYS = 500;
/** Per class: count, digest high half, digest low half; L adds the deadline sum. */
const NUMS = 4 + 4 + 3 * VOLATILE_MINUTES + 1;
const ZERO: readonly number[] = Array.from({ length: NUMS }, () => 0);

/** The Lua of one page: returns `[cursor, N(3)+..., unsupported]`. No single quote in it (it sits in a shell word). */
export const REDIS_PAGE_LUA = String.raw`local function enc(x) x=tostring(x); return #x..":"..x end
local function flat(r) if type(r)=="table" then local o={} for i=1,#r do o[#o+1]=flat(r[i]) end return "["..table.concat(o,",").."]" end return enc(r) end
local base=tonumber(ARGV[3]); local t=redis.call("TIME"); local now=t[1]*1000+math.floor(t[2]/1000)
local res=redis.call("SCAN",ARGV[1],"COUNT",ARGV[2])
local n={0,0,0}; local l={0,0,0,0}; local v={}; for i=1,${VOLATILE_MINUTES} do v[i]={0,0,0} end; local u=0
for _,k in ipairs(res[2]) do
  local ty=redis.call("TYPE",k)["ok"]; local pt=redis.call("PTTL",k)
  if pt~=-2 then
    local val
    if ty=="string" then val=redis.call("GET",k)
    elseif ty=="list" then val=flat(redis.call("LRANGE",k,0,-1))
    elseif ty=="set" then local m=redis.call("SMEMBERS",k); table.sort(m); val=flat(m)
    elseif ty=="zset" then val=flat(redis.call("ZRANGE",k,0,-1,"WITHSCORES"))
    elseif ty=="hash" then local h=redis.call("HGETALL",k); local p={} for i=1,#h,2 do p[#p+1]={h[i],h[i+1]} end table.sort(p,function(a,b) return a[1]<b[1] end) val=flat(p)
    elseif ty=="stream" then
      -- the entries, the last id ever generated and every consumer group with its last delivered id, its consumers and its pending entries
      -- (count, smallest and largest id, count per consumer): a copy that kept the entries and lost the groups would serve different reads
      local g={}; local gi=redis.call("XINFO","GROUPS",k)
      for i=1,#gi do local e=gi[i]; local f={} for j=1,#e,2 do f[e[j]]=e[j+1] end
        g[#g+1]={f["name"],f["consumers"],f["pending"],f["last-delivered-id"],redis.call("XPENDING",k,f["name"])} end
      table.sort(g,function(a,b) return a[1]<b[1] end)
      local si=redis.call("XINFO","STREAM",k); local lg=""; for j=1,#si,2 do if si[j]=="last-generated-id" then lg=si[j+1] end end
      val=flat(redis.call("XRANGE",k,"-","+")).."|"..enc(lg).."|"..flat(g)
    else val=nil end
    if val==nil then u=u+1 else
      local d=redis.sha1hex(ty.."|"..enc(k).."|"..enc(val)); local hi=tonumber(string.sub(d,1,6),16); local lo=tonumber(string.sub(d,7,12),16)
      if pt<0 then n[1]=n[1]+1; n[2]=n[2]+hi; n[3]=n[3]+lo
      else local dl=now+pt-base
        if dl>${VOLATILE_MINUTES}*60000 then l[1]=l[1]+1; l[2]=l[2]+hi; l[3]=l[3]+lo; l[4]=l[4]+dl
        else local i=math.floor(math.max(dl,0)/60000)+1; v[i][1]=v[i][1]+1; v[i][2]=v[i][2]+hi; v[i][3]=v[i][3]+lo end
      end
    end
  end
end
local out={res[1]}; for _,x in ipairs(n) do out[#out+1]=x end; for _,x in ipairs(l) do out[#out+1]=x end
for i=1,${VOLATILE_MINUTES} do for j=1,3 do out[#out+1]=v[i][j] end end; out[#out+1]=u
return out`;

/** The command (on the database's own server); `base` is the epoch ms both sides count the minutes from. */
export function redisFingerprintCommand(db: DbSpec, base: number): string {
  if (db.engine !== "REDIS" && db.engine !== "KEYDB") throw new Error("not a Redis / KeyDB database");
  if (!Number.isInteger(base) || base < 0) throw new Error("invalid base time");
  const cli = db.engine === "KEYDB" ? "keydb-cli" : "redis-cli";
  const body = [
    `h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d" " -f1; elif command -v md5sum >/dev/null 2>&1; then md5sum | cut -d" " -f1; else cksum | tr " " "-"; fi; }`,
    `fail() { echo "TUGRA_FP_ERROR: $1" >&2; exit 1; }`,
    `LUA=${shq(REDIS_PAGE_LUA)}`,
    `acc=$(mktemp 2>/dev/null || echo "/tmp/.tugrafp.$$"); trap 'rm -f "$acc"' EXIT`,
    // the logical databases that hold keys: the db<N> lines of INFO keyspace (an answer without its header is an error, never "no keys")
    `ks=$(${cli} --no-auth-warning INFO keyspace 2>&1 | tr -d '\\r')`,
    `case "$ks" in *"# Keyspace"*) ;; *) fail keyspace;; esac`,
    `dbs=$(printf '%s\\n' "$ks" | sed -n 's/^db\\([0-9][0-9]*\\):.*/\\1/p')`,
    `nd=0`,
    `for db in $dbs; do`,
    `  : > "$acc"; cur=0`,
    `  while :; do`,
    `    o=$(${cli} --no-auth-warning -n "$db" EVAL "$LUA" 0 "$cur" ${PAGE_KEYS} ${base} 2>&1 | tr -d '\\r') || fail eval`,
    `    printf '%s\\n' "$o" | grep -Eqv '^-?[0-9]+$' && fail page`,
    `    cur=$(printf '%s\\n' "$o" | sed -n 1p); printf '%s\\n' "$o" | sed 1d >> "$acc"`,
    `    [ "$cur" = 0 ] && break`,
    `  done`,
    `  awk -v n=${NUMS} -v db="$db" '{ s[(NR-1)%n] += $1 } END { printf "TUGRA_FP\\tK\\t%s", db; for (i = 0; i < n; i++) printf "\\t%.0f", s[i]; printf "\\n" }' "$acc"`,
    `  nd=$((nd + 1))`,
    `done`,
    `printf 'TUGRA_FP\\tD\\t%s\\n' "$nd"`,
    `acl=$(${cli} --no-auth-warning ACL LIST 2>&1 | tr -d '\\r')`,
    `case "$acl" in *"unknown command"*|*"unknown subcommand"*) echo "TUGRA_FP\tS\tnoacl";; "user "*) printf '%s\\n' "$acl" | while IFS= read -r l; do case "$l" in "user "*) n=\${l#user }; n=\${n%% *}; x=$l; [ "$n" = default ] && x=$(printf '%s' "$l" | sed -E 's/ [#<>!][^ ]*//g'); printf 'TUGRA_FP\\tA\\t%s\\t%s\\n' "$n" "$(printf '%s' "$x" | h)";; esac; done;; *) fail acl;; esac`,
    `echo ${FP_DONE}`,
  ].join("\n");
  return `REDISCLI_AUTH=${shq(db.credentials.password)} docker exec -e REDISCLI_AUTH ${dbContainerName(db)} sh -c ${shq(body)}`;
}

export interface RedisFingerprint {
  /** Per logical database that holds keys: [N: count, hi, lo] [L: count, hi, lo, deadline sum] [V0..V19: count, hi, lo] unsupported */
  dbs: Map<number, number[]>;
  /** How many databases the script says it read (`D`); null when it never said. */
  expected: number | null;
  users: Map<string, string>;
  noAcl: boolean;
  done: boolean;
}

export function parseRedisFingerprint(output: string): RedisFingerprint {
  const fp: RedisFingerprint = { dbs: new Map(), expected: null, users: new Map(), noAcl: false, done: output.includes(FP_DONE) };
  for (const f of fingerprintLines(output)) {
    if (f[0] === "K" && f.length === NUMS + 2 && /^\d+$/.test(f[1])) fp.dbs.set(Number(f[1]), f.slice(2).map(Number));
    else if (f[0] === "D" && /^\d+$/.test(f[1] ?? "")) fp.expected = Number(f[1]);
    else if (f[0] === "A" && f.length >= 3) fp.users.set(f[1], f[2]);
    else if (f[0] === "S" && f[1] === "noacl") fp.noAcl = true;
  }
  return fp;
}

/** Keys a database holds: the ones without an expiry, the ones that expire later and the ones in each of the next twenty minutes. */
const keysOf = (v: readonly number[]): number => v[0] + v[3] + Array.from({ length: VOLATILE_MINUTES }, (_, m) => v[7 + m * 3]).reduce((a, b) => a + b, 0);

/**
 * `copyReadAt`: the epoch ms the copy's read ended, `base` the epoch ms both reads counted their minutes from. A class V minute may hold fewer
 * keys on the copy only when its end had passed (`base + (minute + 1) * 60000 <= copyReadAt`): the keys in it expired.
 *
 * Every logical database either side holds keys in is compared on its own (a database one side does not list counts as empty there): what is
 * said about a database other than 0 starts with its number.
 */
export function compareRedis(src: RedisFingerprint, dst: RedisFingerprint, base: number, copyReadAt: number): ConsistencyOutcome {
  const bad: string[] = [];
  const out = emptySummary();
  let countsOk = true;
  let usersOk = true;
  const say = (kind: "counts" | "users", s: string) => {
    if (kind === "counts") countsOk = false;
    else usersOk = false;
    if (bad.length < MAX_MISMATCHES) bad.push(s);
  };
  const complete = (f: RedisFingerprint) => f.done && f.expected !== null && f.expected === f.dbs.size;
  if (!complete(src) || !complete(dst)) {
    say("counts", "a check did not run to its end");
    return { ok: false, countsOk: false, schemaOk: true, usersOk, summary: out, mismatches: bad };
  }
  const unsupported = NUMS - 1;
  if (copyReadAt - base > VOLATILE_MINUTES * 60_000 * 0.75) say("counts", "the check took too long to tell keys that expire from keys that were lost");
  const numbers = [...new Set([...src.dbs.keys(), ...dst.dbs.keys()])].sort((a, b) => a - b);
  const keyspaces: Array<{ db: number; keys: number }> = [];
  for (const db of numbers) {
    const s = src.dbs.get(db) ?? ZERO;
    const d = dst.dbs.get(db) ?? ZERO;
    const where = db === 0 ? "" : `database ${db}: `;
    if (s[unsupported] > 0 || d[unsupported] > 0) say("counts", `${where}${s[unsupported] + d[unsupported]} keys are of a type the check cannot read`);
    const eq = (i: number, n: number) => s.slice(i, i + n).join() === d.slice(i, i + n).join();
    if (!eq(0, 3)) say("counts", `${where}keys without an expiry: ${s[0]} on the source, ${d[0]} on the copy${s[0] === d[0] ? " (their content differs)" : ""}`);
    if (!eq(3, 3)) say("counts", `${where}keys that expire later: ${s[3]} on the source, ${d[3]} on the copy${s[3] === d[3] ? " (their content differs)" : ""}`);
    else if (Math.abs(s[6] - d[6]) > s[3] * 3000) say("counts", `${where}keys that expire later: their deadlines differ`);
    for (let m = 0; m < VOLATILE_MINUTES; m++) {
      const at = 7 + m * 3;
      const expired = base + (m + 1) * 60_000 <= copyReadAt;
      if (expired ? d[at] > s[at] : !eq(at, 3)) say("counts", `${where}keys that expire in minute ${m}: ${s[at]} on the source, ${d[at]} on the copy`);
    }
    const keys = keysOf(s);
    if (keys > 0) {
      keyspaces.push({ db, keys });
      out.rows += keys;
    }
  }
  out.objects = keyspaces.length;
  out.exactObjects = keyspaces.length;
  if (keyspaces.length > 0) out.keyspaces = keyspaces;
  if (src.noAcl) {
    if (!dst.noAcl && dst.users.size > 0) say("users", "the copy has ACL users the source cannot have");
  } else {
    out.usersChecked = true;
    out.users = src.users.size;
    for (const [u, digest] of src.users) {
      if (!dst.users.has(u)) say("users", `ACL user ${u} is missing on the copy`);
      else if (dst.users.get(u) !== digest) say("users", `ACL user ${u} differs on the copy`);
    }
  }
  return { ok: countsOk && usersOk, countsOk, schemaOk: true, usersOk, summary: out, mismatches: bad };
}
