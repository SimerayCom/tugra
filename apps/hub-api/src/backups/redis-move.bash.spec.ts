import { gunzipSync, gzipSync } from "node:zlib";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildBackupScript, buildRestoreScript } from "./backup-script";
import { LOCAL_DEST } from "./destination";
import { makeLab, type Lab } from "./testing/db-lab";
import type { DbEngine, DbSpec } from "../databases/database-script";

/**
 * Rows 24 and 26 of the move matrix, run for real: the hub-built Redis / KeyDB backup and carry-restore scripts executed by bash against
 * a fake docker and a fake `redis-cli` / `keydb-cli`. The fake keeps two ACL lists (the source's and the copy's), answers ACL LIST from
 * them, takes ACL SETUSER from stdin the way redis-cli does (one command per line, a quoted argument is one token), and logs every
 * call without the password (the real client takes it from REDISCLI_AUTH or `-a`).
 */
const H1 = "9b8769a4a742959a2d0298c36fb70623f2dfacda8436237df08d8dfd5b37374c";
const H2 = "5994471abb01112afcc18159f6cc74b4f511b99806da59b3caf5a9c173cacfc5";
const SOURCE_ACL = [`user default on #${H1} ~* &* +@all`, `user svc on #${H1} ~svc:* &* -@all +get +set`, `user ro on #${H2} ~* &* -@all +@read (~tmp:* +set)`].join("\n") + "\n";

function spec(engine: DbEngine, id = "src1"): DbSpec {
  return { id, engine, image: engine === "KEYDB" ? "eqalpha/keydb:latest" : "redis:7", port: 6379, hostPort: null, credentials: { username: "default", password: "redis-secret-pw", database: "0" } };
}

let lab: Lab;
beforeEach(() => {
  lab = makeLab();
  lab.write("data/dump.rdb", "REDIS0011 fake snapshot");
  lab.write("acl.source", SOURCE_ACL);
  lab.write("acl.target", `user default on #${H1} ~* &* +@all\n`);
  lab.write("conf/appendonly", "no");
  lab.write("conf/aclfile", "/data/users.acl");
  lab.write("conf/dir", "/data");
  lab.write("conf/dbfilename", "dump.rdb");
  lab.write("conf/appendfilename", "appendonly.aof");
  lab.write("info.keyspace", "# Keyspace\ndb0:keys=3,expires=1,avg_ttl=0\n");
  lab.write("info.persistence", "aof_enabled:1\naof_rewrite_in_progress:0\naof_rewrite_scheduled:0\naof_last_bgrewrite_status:ok\n");
  const cli = `
args=(); skip=0
for a in "$@"; do
  if [ $skip = 1 ]; then skip=0; continue; fi
  case "$a" in -a) skip=1 ;; --no-auth-warning) ;; *) args+=("$a") ;; esac
done
echo "$(basename "$0") \${args[*]}" >> "$LAB/cli.log"
if [ \${#args[@]} -eq 0 ]; then
  # commands on stdin, one per line (what the carry sends)
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    if [ -n "$FAIL_ACL" ]; then echo "(error) ERR Error in ACL SETUSER modifier '#$line': Syntax error"; continue; fi
    echo "$line" >> "$LAB/acl.applied"
    line=\${line//\\"/}
    read -ra p <<< "$line"
    [ "\${p[2]}" = "$DROP_USER" ] && { echo OK; continue; }
    echo "user \${p[2]} \${line#ACL SETUSER \${p[2]} reset }" >> "$LAB/acl.target"
    echo OK
  done
  exit 0
fi
case "\${args[0]} \${args[1]}" in
  "PING ") echo PONG ;;
  "SAVE ") [ -n "$SAVE_FAIL" ] && echo "NOAUTH Authentication required." || echo OK ;;
  "CONFIG GET") printf '%s\\n%s\\n' "\${args[2]}" "$(cat "$LAB/conf/\${args[2]}" 2>/dev/null)" ;;
  "CONFIG SET") echo OK ;;
  "INFO keyspace") n=$(cat "$LAB/ks.n" 2>/dev/null || echo 0); echo $((n + 1)) > "$LAB/ks.n"; if [ "$n" -ge 1 ] && [ -f "$LAB/info.keyspace.2" ]; then cat "$LAB/info.keyspace.2"; else cat "$LAB/info.keyspace"; fi ;;
  "INFO persistence") cat "$LAB/info.persistence" ;;
  "SHUTDOWN NOSAVE") echo OK ;;
  "ACL LIST")
    [ -n "$ACL_UNSUPPORTED" ] && { echo "ERR unknown command 'ACL', with args beginning with: 'LIST'"; exit 0; }
    [ -n "$ACL_DENIED" ] && { echo "NOAUTH Authentication required."; exit 0; }
    if [ "$TUGRA_CTR" = tugra_db_src1 ]; then cat "$LAB/acl.source"; else cat "$LAB/acl.target"; fi ;;
  "ACL SAVE") if [ -s "$LAB/conf/aclfile" ] && [ -z "$SAVE_FAILS" ]; then cp "$LAB/acl.target" "$LAB/acl.saved"; echo OK; else echo "ERR This Redis instance is not configured to use an ACL file."; fi ;;
  *) echo "ERR unknown" ;;
esac
`;
  for (const n of ["redis-cli", "keydb-cli"]) lab.bin(n, cli);
  lab.write("acl.base", `user default on #${H1} ~* &* +@all\n`);
  // a restart brings back the persisted users only: the aclfile's, if the server has one
  lab.docker("restart", `if [ -s "$LAB/conf/aclfile" ]; then cp "$LAB/acl.saved" "$LAB/acl.target"; else cp "$LAB/acl.base" "$LAB/acl.target"; fi`);
  lab.docker("inspect", `case "$*" in *Config.Image*) echo "eqalpha/keydb:latest" ;; *State.Running*) echo true ;; esac`);
});
afterEach(() => lab.cleanup());

const backup = (engine: DbEngine, env: Record<string, string> = {}) => lab.run(buildBackupScript(spec(engine), "t.rdb.gz", LOCAL_DEST), env);
const restore = (engine: DbEngine, env: Record<string, string> = {}) => lab.run(buildRestoreScript(spec(engine, "dst1"), "t.rdb.gz", LOCAL_DEST, "src1", { carry: true }), env);
const storedAcl = (): string => gunzipSync(readFileSync(join(lab.dir, "backups", "src1", "t.rdb.gz.d", "acl.txt.gz"))).toString("utf8");

describe("Redis / KeyDB move: the backup stores the ACL users beside the snapshot (row 24)", () => {
  it.each([
    ["REDIS", "redis-cli"],
    ["KEYDB", "keydb-cli"],
  ] as const)("%s: every user but the default one, one line each; the snapshot is still the main object", (engine, cli) => {
    const r = backup(engine);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/TUGRA_BACKUP_SIZE=\d+/);
    expect(gunzipSync(readFileSync(join(lab.dir, "backups", "src1", "t.rdb.gz"))).toString()).toContain("REDIS0011");
    const acl = storedAcl();
    expect(acl).toContain(`user svc on #${H1} ~svc:* &* -@all +get +set`);
    expect(acl).toContain(`user ro on #${H2}`);
    expect(acl).not.toContain("user default");
    expect(lab.read("cli.log")).toContain(`${cli} ACL LIST`);
  });

  it("the companion is private (directory 0700, file 0600), whatever the umask", () => {
    const r = lab.run(`umask 022\n${buildBackupScript(spec("REDIS"), "t.rdb.gz", LOCAL_DEST)}`);
    expect(r.status).toBe(0);
    const dir = join(lab.dir, "backups/src1/t.rdb.gz.d");
    expect((statSync(dir).mode & 0o777).toString(8)).toBe("700");
    expect((statSync(join(dir, "acl.txt.gz")).mode & 0o777).toString(8)).toBe("600");
  });

  it("a server without ACL (Redis before 6) stores a marker; a refused ACL LIST stores another and the backup still succeeds", () => {
    expect(backup("REDIS", { ACL_UNSUPPORTED: "1" }).status).toBe(0);
    expect(storedAcl().trim()).toBe("-- TUGRA-ACL-UNSUPPORTED");
    expect(backup("KEYDB", { ACL_DENIED: "1" }).status).toBe(0);
    expect(storedAcl().trim()).toBe("-- TUGRA-ACL-UNAVAILABLE");
  });

  it("r2: a server with the default user alone stores an explicit marker, never an empty object", () => {
    lab.write("acl.source", `user default on #${H1} ~* &* +@all\n`);
    expect(backup("REDIS").status).toBe(0);
    expect(storedAcl().trim()).toBe("-- TUGRA-ACL-NONE");
  });

  it("the password rides the environment, not an argument; the hashes never reach a command line or the output", () => {
    const r = backup("REDIS");
    expect(lab.read("cli.log")).not.toContain("redis-secret-pw");
    expect(lab.dockerCalls()).not.toContain("redis-secret-pw"); // inherited from the environment, never an argument
    expect(lab.dockerCalls()).not.toContain(H1);
    expect(r.stdout + r.stderr).not.toContain(H1);
  });
});

describe("Redis / KeyDB move: the carry restore applies the users, makes them durable and checks them after a restart (rows 24 and 26)", () => {
  beforeEach(() => {
    backup("REDIS");
    lab.write("conf/aclfile", "/data/users.acl");
  });

  it.each([
    ["REDIS", "redis-cli"],
    ["KEYDB", "keydb-cli"],
  ] as const)("%s: each user is set from stdin (a selector stays one argument), saved, the server restarted, and ACL LIST must show every carried line", (engine, cli) => {
    const r = restore(engine);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const applied = lab.read("acl.applied");
    expect(applied).toContain(`ACL SETUSER svc reset on #${H1} ~svc:* &* -@all +get +set`);
    expect(applied).toContain(`ACL SETUSER ro reset on #${H2} ~* &* -@all +@read "(~tmp:* +set)"`);
    expect(applied).not.toContain("default");
    expect(lab.exists("acl.saved")).toBe(true);
    expect(lab.dockerCalls()).toContain("restart tugra_db_dst1");
    expect(lab.read("cli.log")).toContain(`${cli} ACL SAVE`);
    // the secrets: the password is never an argument, the hashes are never a command line
    expect(lab.read("cli.log")).not.toContain("redis-secret-pw");
    expect(lab.dockerCalls()).not.toContain("redis-secret-pw");
    expect(lab.dockerCalls()).not.toContain(H1);
    expect(r.stdout + r.stderr).not.toContain(H1);
  });

  it("a server that keeps no users across a restart (no aclfile, no user lines in its configuration) fails, naming the user", () => {
    lab.write("conf/aclfile", "");
    const r = restore("REDIS");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_REDIS_ACL_MISMATCH: user svc is not kept across a restart");
    expect(r.stderr).not.toContain(H1);
  });

  it("an ACL SAVE that fails on a server that has an aclfile is a failure", () => {
    const r = restore("REDIS", { SAVE_FAILS: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_REDIS_ACL_FAILED: save");
  });

  it("a user the copy does not hold fails the restore, naming the user only", () => {
    const r = restore("REDIS", { DROP_USER: "svc" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_REDIS_ACL_MISMATCH: user svc is not on the copy");
    expect(r.stderr).not.toContain(H1);
  });

  it("a refused command fails the restore with a fixed code: what redis-cli said (a quoted modifier holds a hash) is never printed", () => {
    const r = restore("KEYDB", { FAIL_ACL: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr.trim()).toBe("TUGRA_REDIS_ACL_FAILED: command");
  });

  it("a refused command is seen however many replies follow it", () => {
    lab.write("acl.source", SOURCE_ACL + Array.from({ length: 1000 }, (_, i) => `user u${i} on #${H2} ~u${i}:* &* -@all +get`).join("\n") + "\n");
    expect(backup("REDIS").status).toBe(0);
    const r = restore("REDIS", { FAIL_ACL: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr.trim()).toBe("TUGRA_REDIS_ACL_FAILED: command");
  });

  it("a backup without an ACL object, and one whose ACL list could not be read, STOP the restore; a server without ACL (Redis before 6) has nothing to carry", () => {
    rmSync(join(lab.dir, "backups/src1/t.rdb.gz.d/acl.txt.gz"), { force: true });
    let r = restore("REDIS");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_REDIS_ACL_FAILED: absent");
    lab.write("backups/src1/t.rdb.gz.d/acl.txt.gz", gzipSync(Buffer.from("-- TUGRA-ACL-UNAVAILABLE\n")));
    r = restore("REDIS");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_REDIS_ACL_FAILED: unavailable");
    expect(lab.exists("acl.applied")).toBe(false);
    lab.write("backups/src1/t.rdb.gz.d/acl.txt.gz", gzipSync(Buffer.from("-- TUGRA-ACL-UNSUPPORTED\n")));
    r = restore("REDIS");
    expect(r.status).toBe(0);
    expect(lab.exists("acl.applied")).toBe(false);
  });

  it("r2: the marker for 'no user but the default' restores with nothing to apply; an EMPTY object (a producer that failed or was cut short) stops the restore", () => {
    lab.write("backups/src1/t.rdb.gz.d/acl.txt.gz", gzipSync(Buffer.from("-- TUGRA-ACL-NONE\n")));
    let r = restore("REDIS");
    expect(r.status).toBe(0);
    expect(lab.exists("acl.applied")).toBe(false);
    lab.write("backups/src1/t.rdb.gz.d/acl.txt.gz", gzipSync(Buffer.from("")));
    r = restore("REDIS");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_REDIS_ACL_FAILED: unavailable");
  });

  it("a restore that does not carry sets no user", () => {
    const r = lab.run(buildRestoreScript(spec("REDIS", "dst1"), "t.rdb.gz", LOCAL_DEST, "src1"));
    expect(r.status).toBe(0);
    expect(lab.exists("acl.applied")).toBe(false);
  });
});

describe("KeyDB restore path (row 26): the Redis restore, with keydb-cli and keydb-server", () => {
  it("append-only file off: the snapshot is copied in with the server killed (no shutdown save), then PING, and the keyspace is read with keydb-cli", () => {
    backup("KEYDB");
    const r = restore("KEYDB");
    expect(r.status).toBe(0);
    const calls = lab.dockerCalls();
    expect(calls).toContain("kill tugra_db_dst1");
    expect(calls).toContain(`cp ${lab.dir}/tugra_db_dst1.rdb tugra_db_dst1:/data/dump.rdb\n`);
    expect(calls.indexOf("kill tugra_db_dst1")).toBeLessThan(calls.indexOf(`cp ${lab.dir}/tugra_db_dst1.rdb`));
    expect(lab.read("cli.log")).not.toContain("redis-cli");
  });

  it("append-only file on: the dump is loaded by a throwaway keydb-server (one thread, append-only off, no snapshots), rewritten as the new base, and the key count is checked", () => {
    lab.write("conf/appendonly", "yes");
    backup("KEYDB");
    const r = restore("KEYDB");
    // a failure shows what the script said
    expect([r.status, r.status === 0 ? "" : r.stderr]).toEqual([0, ""]);
    const calls = lab.dockerCalls();
    expect(calls).toMatch(/run -d --name tugra_db_dst1-tugra-load --network none --volumes-from tugra_db_dst1 eqalpha\/keydb:latest keydb-server --dir \/data --dbfilename dump\.rdb --appendonly no --save/);
    expect(lab.read("cli.log")).toContain("keydb-cli CONFIG SET appendonly yes");
    expect(lab.read("cli.log")).toContain("keydb-cli SHUTDOWN NOSAVE");
  });

  it("append-only file on: what the server says after the lines the restore looks for does not fail the check", () => {
    lab.write("conf/appendonly", "yes");
    lab.write("info.persistence", lab.read("info.persistence") + Array.from({ length: 20_000 }, (_, i) => `other_field_${i}:0`).join("\n") + "\n");
    expect(backup("KEYDB").status).toBe(0);
    const r = restore("KEYDB");
    expect(r.stderr).not.toContain("could not write the append-only file");
    expect(r.status).toBe(0);
  });

  it("the key count of the copy must match the dump's: a copy holding fewer keys fails the restore", () => {
    lab.write("conf/appendonly", "yes");
    backup("KEYDB");
    // the throwaway holds 2 keys without an expiry, the restarted copy answers 1
    lab.write("info.keyspace.2", "# Keyspace\ndb0:keys=2,expires=1,avg_ttl=0\n");
    const r = restore("KEYDB");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("KEYDB holds 1 keys without expiry after the restore, the dump holds 2");
  });
});
