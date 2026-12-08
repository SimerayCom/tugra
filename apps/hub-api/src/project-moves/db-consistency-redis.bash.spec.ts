import { makeLab, type Lab } from "../backups/testing/db-lab";
import { compareRedis, parseRedisFingerprint, redisFingerprintCommand } from "./db-consistency-redis";
import type { DbEngine, DbSpec } from "../databases/database-script";

/** Row 24 / 26 after the restore, the check script run for real against a fake docker and a fake redis-cli / keydb-cli. */
const spec = (engine: DbEngine, id: string): DbSpec => ({ id, engine, image: engine === "KEYDB" ? "eqalpha/keydb:latest" : "redis:7", port: 6379, hostPort: null, credentials: { username: "default", password: "redis-secret-pw", database: "0" } });
const H = "9b8769a4a742959a2d0298c36fb70623f2dfacda8436237df08d8dfd5b37374c";

const CLI = `
echo "$(basename "$0") $*" >> "$LAB/cli.log"
case "$*" in
  *"INFO keyspace"*) [ -f "$LAB/no-keyspace" ] && { echo "NOAUTH Authentication required."; exit 0; }; cat "$LAB/info.keyspace" ;;
  *"ACL LIST"*) cat "$LAB/acl.txt" ;;
esac
`;

function populate(lab: Lab, over: { keyspace?: string; acl?: string } = {}) {
  lab.write("info.keyspace", over.keyspace ?? "# Keyspace\r\ndb0:keys=10,expires=2,avg_ttl=1000\r\ndb1:keys=4,expires=0,avg_ttl=0,subexpiry=0\r\n");
  lab.write("acl.txt", over.acl ?? `user default on #${H} ~* &* +@all\nuser svc on #${H} ~svc:* &* -@all +get\n`);
  lab.bin("redis-cli", CLI);
  lab.bin("keydb-cli", CLI);
}

let src: Lab;
let dst: Lab;
beforeEach(() => {
  src = makeLab();
  dst = makeLab();
});
afterEach(() => {
  src.cleanup();
  dst.cleanup();
});
const read = (lab: Lab, engine: DbEngine, id: string) => {
  const r = lab.run(redisFingerprintCommand(spec(engine, id)));
  return { ...r, fp: parseRedisFingerprint(r.stdout) };
};

describe.each([["REDIS", "redis-cli"], ["KEYDB", "keydb-cli"]] as const)("%s consistency check, the script run for real", (engine, cli) => {
  it("reads the keyspaces (KeyDB's extra fields too) and a digest per ACL user but the default one", () => {
    populate(src);
    const a = read(src, engine, "src1");
    expect(a.status).toBe(0);
    expect(a.fp.done).toBe(true);
    expect([...a.fp.keyspaces]).toEqual([["db0", { keys: 10, expires: 2 }], ["db1", { keys: 4, expires: 0 }]]);
    expect([...a.fp.users.keys()]).toEqual(["svc"]);
    expect(src.read("cli.log")).toContain(`${cli} --no-auth-warning INFO keyspace`);
  });

  it("an identical copy passes", () => {
    populate(src);
    populate(dst);
    const out = compareRedis(read(src, engine, "src1").fp, read(dst, engine, "dst1").fp);
    expect(out.mismatches).toEqual([]);
    expect(out.ok).toBe(true);
    expect(out.summary).toMatchObject({ objects: 2, rows: 14, usersChecked: true, users: 1 });
  });

  it("keys that expired in between do not fail it; keys that never expire must all be there", () => {
    populate(src);
    populate(dst, { keyspace: "# Keyspace\r\ndb0:keys=9,expires=1,avg_ttl=1\r\ndb1:keys=4,expires=0,avg_ttl=0\r\n" });
    expect(compareRedis(read(src, engine, "src1").fp, read(dst, engine, "dst1").fp).ok).toBe(true);
    populate(dst, { keyspace: "# Keyspace\r\ndb0:keys=7,expires=0,avg_ttl=0\r\ndb1:keys=4,expires=0,avg_ttl=0\r\n" });
    const bad = compareRedis(read(src, engine, "src1").fp, read(dst, engine, "dst1").fp);
    expect(bad.ok).toBe(false);
    expect(bad.mismatches).toEqual(["db0: 10 keys on the source (8 without an expiry), 7 on the copy (7)"]);
  });

  it("a keyspace with no expiring key must match exactly", () => {
    populate(src);
    populate(dst, { keyspace: "# Keyspace\r\ndb0:keys=10,expires=2,avg_ttl=1000\r\ndb1:keys=3,expires=0,avg_ttl=0\r\n" });
    expect(compareRedis(read(src, engine, "src1").fp, read(dst, engine, "dst1").fp).mismatches).toEqual(["db1: 4 keys on the source (4 without an expiry), 3 on the copy (3)"]);
  });

  it("an ACL user that is missing or changed fails; a password hash is never part of the output", () => {
    populate(src);
    populate(dst, { acl: `user default on #${H} ~* &* +@all\n` });
    const a = read(src, engine, "src1");
    let out = compareRedis(a.fp, read(dst, engine, "dst1").fp);
    expect(out.mismatches).toEqual(["ACL user svc is missing on the copy"]);
    populate(dst, { acl: `user default on #${H} ~* &* +@all\nuser svc on #${H} ~svc:* &* -@all +get +set\n` });
    out = compareRedis(a.fp, read(dst, engine, "dst1").fp);
    expect(out.mismatches).toEqual(["ACL user svc differs on the copy"]);
    expect(a.stdout + a.stderr).not.toContain(H);
  });

  it("the password rides the environment of docker exec only", () => {
    populate(src);
    const r = read(src, engine, "src1");
    expect(r.stdout + r.stderr).not.toContain("redis-secret-pw");
    expect(src.read("cli.log")).not.toContain("redis-secret-pw");
    expect(redisFingerprintCommand(spec(engine, "src1"))).toContain("-e 'REDISCLI_AUTH=redis-secret-pw'");
  });

  it("a server that refuses the keyspace read fails the script instead of reporting an empty keyspace", () => {
    populate(src);
    src.write("no-keyspace", "");
    const r = read(src, engine, "src1");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_FP_ERROR");
  });
});
