/**
 * Redis / KeyDB after a move, under the write fence (db-fence-other.ts): the copy holds EVERY key the source holds, with the same type, value
 * and time to live, and the same ACL users. The check script runs in each server's container (`redis-cli` / `keydb-cli`, the password in the
 * environment) and prints sums, never keys or values:
 *
 *  - a Lua function reads the keyspace a page of keys at a time (SCAN), builds for each key `type | key | value` (a hash by sorted field, a set
 *    sorted, a list and a sorted set in order, a stream by entry) and takes its SHA-1; those digests are SUMMED (so the order SCAN walks the
 *    keys in does not matter), per class of key:
 *      N  no time to live;  L  a deadline later than {@link VOLATILE_MINUTES} minutes from the read: the digests, and the sum of the deadlines
 *      (which must agree within 3 s per key);  V0..V19  a deadline within the next twenty minutes, one class per minute;
 *    and the number of keys of a type the check cannot read (a module's), which fails the check;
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
    `acc=$(mktemp 2>/dev/null || echo "/tmp/.tugrafp.$$"); trap 'rm -f "$acc"' EXIT; : > "$acc"; cur=0`,
    `while :; do`,
    `  o=$(${cli} --no-auth-warning EVAL "$LUA" 0 "$cur" ${PAGE_KEYS} ${base} 2>&1 | tr -d '\\r') || fail eval`,
    `  printf '%s\\n' "$o" | grep -Eqv '^-?[0-9]+$' && fail page`,
    `  cur=$(printf '%s\\n' "$o" | sed -n 1p); printf '%s\\n' "$o" | sed 1d >> "$acc"`,
    `  [ "$cur" = 0 ] && break`,
    `done`,
    `awk -v n=${NUMS} '{ s[(NR-1)%n] += $1 } END { printf "TUGRA_FP\\tK"; for (i = 0; i < n; i++) printf "\\t%.0f", s[i]; printf "\\n" }' "$acc"`,
    `acl=$(${cli} --no-auth-warning ACL LIST 2>&1 | tr -d '\\r')`,
    `case "$acl" in *"unknown command"*|*"unknown subcommand"*) echo "TUGRA_FP\tS\tnoacl";; "user "*) printf '%s\\n' "$acl" | while IFS= read -r l; do case "$l" in "user "*) n=\${l#user }; n=\${n%% *}; x=$l; [ "$n" = default ] && x=$(printf '%s' "$l" | sed -E 's/ [#<>!][^ ]*//g'); printf 'TUGRA_FP\\tA\\t%s\\t%s\\n' "$n" "$(printf '%s' "$x" | h)";; esac; done;; *) fail acl;; esac`,
    `echo ${FP_DONE}`,
  ].join("\n");
  return `REDISCLI_AUTH=${shq(db.credentials.password)} docker exec -e REDISCLI_AUTH ${dbContainerName(db)} sh -c ${shq(body)}`;
}

export interface RedisFingerprint {
  /** [N: count, hi, lo] [L: count, hi, lo, deadline sum] [V0..V19: count, hi, lo] unsupported */
  sums: number[] | null;
  users: Map<string, string>;
  noAcl: boolean;
  done: boolean;
}

export function parseRedisFingerprint(output: string): RedisFingerprint {
  const fp: RedisFingerprint = { sums: null, users: new Map(), noAcl: false, done: output.includes(FP_DONE) };
  for (const f of fingerprintLines(output)) {
    if (f[0] === "K" && f.length === NUMS + 1) fp.sums = f.slice(1).map(Number);
    else if (f[0] === "A" && f.length >= 3) fp.users.set(f[1], f[2]);
    else if (f[0] === "S" && f[1] === "noacl") fp.noAcl = true;
  }
  return fp;
}

/**
 * `copyReadAt`: the epoch ms the copy's read ended, `base` the epoch ms both reads counted their minutes from. A class V minute may hold fewer
 * keys on the copy only when its end had passed (`base + (minute + 1) * 60000 <= copyReadAt`): the keys in it expired.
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
  if (!src.done || !dst.done || !src.sums || !dst.sums) {
    say("counts", "a check did not run to its end");
    return { ok: false, countsOk: false, schemaOk: true, usersOk, summary: out, mismatches: bad };
  }
  const s = src.sums;
  const d = dst.sums;
  const unsupported = NUMS - 1;
  if (s[unsupported] > 0 || d[unsupported] > 0) say("counts", `${s[unsupported] + d[unsupported]} keys are of a type the check cannot read`);
  if (copyReadAt - base > VOLATILE_MINUTES * 60_000 * 0.75) say("counts", "the check took too long to tell keys that expire from keys that were lost");
  const eq = (i: number, n: number) => s.slice(i, i + n).join() === d.slice(i, i + n).join();
  if (!eq(0, 3)) say("counts", `keys without an expiry: ${s[0]} on the source, ${d[0]} on the copy${s[0] === d[0] ? " (their content differs)" : ""}`);
  if (!eq(3, 3)) say("counts", `keys that expire later: ${s[3]} on the source, ${d[3]} on the copy${s[3] === d[3] ? " (their content differs)" : ""}`);
  else if (Math.abs(s[6] - d[6]) > s[3] * 3000) say("counts", "keys that expire later: their deadlines differ");
  for (let m = 0; m < VOLATILE_MINUTES; m++) {
    const at = 7 + m * 3;
    const expired = base + (m + 1) * 60_000 <= copyReadAt;
    if (expired ? d[at] > s[at] : !eq(at, 3)) say("counts", `keys that expire in minute ${m}: ${s[at]} on the source, ${d[at]} on the copy`);
  }
  out.objects = 1;
  out.exactObjects = 1;
  out.rows = s[0] + s[3] + Array.from({ length: VOLATILE_MINUTES }, (_, m) => s[7 + m * 3]).reduce((a, b) => a + b, 0);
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
