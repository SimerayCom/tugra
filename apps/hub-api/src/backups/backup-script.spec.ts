import { spawnSync as __spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir as __tmpdir } from "node:os";
import { join as __join } from "node:path";
import {
  backupFilename,
  backupPath,
  buildBackupScript,
  buildBackupExportUrlScript,
  buildDeleteBackupScript,
  buildDumpUploadScript,
  buildImportScript,
  buildRestoreScript,
  stallWatchLines,
  xferMark,
  xferStageRestore,
  buildEncryptionCheckScript,
  gpgMissingTail,
  GPG_HOME_PRELUDE,
  GPG_PREFLIGHT,
  scrubRestoreOutput,
  scrubRunOutput,
  collapseProgress,
} from "./backup-script";
import { LOCAL_DEST, type DestinationSpec } from "./destination";
import { resolveImage, enginePort, type DbEngine, type DbSpec } from "../databases/database-script";

function spec(engine: DbEngine): DbSpec {
  return {
    id: "db1",
    engine,
    image: resolveImage(engine),
    port: enginePort(engine),
    hostPort: null,
    credentials: { username: "tugra", password: "pw", database: "appdb" },
  };
}

const s3Dest: DestinationSpec = {
  type: "S3",
  s3: { bucket: "my-bucket", region: "us-east-1", endpoint: "s3.amazonaws.com", accessKey: "AK", secretKey: "SK", prefix: "tugra" },
  encryption: { enabled: false, key: "" },
};
const s3Encrypted: DestinationSpec = { ...s3Dest, encryption: { enabled: true, key: "secretpass" } };

describe("backup-script", () => {
  describe("backupFilename", () => {
    it("adds .gz, and .gpg when the destination encrypts", () => {
      expect(backupFilename("POSTGRES", "2026-06-16T10-00-00", LOCAL_DEST)).toBe("2026-06-16T10-00-00.dump.gz");
      expect(backupFilename("POSTGRES", "t", s3Encrypted)).toBe("t.dump.gz.gpg");
      expect(backupFilename("MONGO", "t", LOCAL_DEST)).toBe("t.archive.gz");
      expect(backupFilename("REDIS", "t", LOCAL_DEST)).toBe("t.rdb.gz");
      expect(backupFilename("DRAGONFLY", "t", LOCAL_DEST)).toBe("t.rdb.gz");
      expect(backupFilename("CLICKHOUSE", "t", LOCAL_DEST)).toBe("t.zip.gz");
    });
  });

  describe("buildBackupScript — LOCAL (regression)", () => {
    it("dumps to a file on disk and prints the byte size", () => {
      const s = buildBackupScript(spec("POSTGRES"), "t.dump.gz", LOCAL_DEST);
      expect(s).toContain("mkdir -p /etc/tugra/backups/db1");
      expect(s).toContain("pg_dump -Fc -Z0 --no-owner --no-acl -U 'tugra' 'appdb'");
      expect(s).toContain("| gzip");
      expect(s).toContain("> /etc/tugra/backups/db1/t.dump.gz");
      expect(s).toContain("stat -c %s '/etc/tugra/backups/db1/t.dump.gz'");
      expect(s.trim().split("\n").pop()).toContain("TUGRA_BACKUP_SIZE=");
      expect(s).not.toContain("mc --quiet pipe");
      expect(s).not.toContain("gpg");
    });
  });

  describe("no password on any host argument list (r2 H5)", () => {
    const PW = "S3cr3t-pw-1234";
    const withPw = (engine: DbEngine): DbSpec => ({ ...spec(engine), credentials: { username: "tugra", password: PW, database: "appdb" } });
    for (const engine of ["MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB", "DRAGONFLY"] as DbEngine[]) {
      for (const [label, dest] of [["S3", s3Dest], ["S3+gpg", s3Encrypted], ["local", LOCAL_DEST]] as const) {
        it(`${engine} to ${label}: the password is only ever exported or an assignment prefix, never inside bash -c or after docker -e`, () => {
          const s = buildBackupScript(withPw(engine), "t.gz", dest);
          for (const line of s.split("\n")) {
            if (!line.includes(PW)) continue;
            const q = `'${PW}'`;
            const ok = line.startsWith(`export `) || /^[A-Z_]+='S3cr3t-pw-1234' docker exec -e [A-Z_]+ /.test(line);
            expect({ line: line.slice(0, 120), ok }).toEqual({ line: line.slice(0, 120), ok: true });
            expect(line).not.toMatch(/bash -o pipefail -c/);
            expect(line).not.toMatch(new RegExp(`-e [A-Z_]+=['"]?${PW}`));
            void q;
          }
          expect(s).not.toMatch(new RegExp(`(bash|sh) [^\\n]*-c '[^\\n]*${PW}`));
        });
      }
    }
    it("the Redis ACL producer after an S3 dump names the variable only", () => {
      const s = buildBackupScript(withPw("REDIS"), "t.rdb.gz", s3Dest);
      expect(s).toContain("export REDISCLI_AUTH=");
      expect(s.split("\n").filter((l) => l.includes("ACL") && l.includes(PW))).toEqual([]);
    });
  });

  describe("buildDumpUploadScript — atomicLocal", () => {
    it("is byte-identical to today when the option is off (LOCAL writes straight to the final path)", () => {
      const plain = buildDumpUploadScript("cat /x", "db1/wal", "seg.gz", LOCAL_DEST);
      const off = buildDumpUploadScript("cat /x", "db1/wal", "seg.gz", LOCAL_DEST, null, { atomicLocal: false });
      expect(off).toBe(plain);
      expect(plain).toContain("> /etc/tugra/backups/db1/wal/seg.gz");
      expect(plain).not.toContain(".part");
      expect(plain).not.toContain("mv ");
    });

    it("writes <file>.part then mv when atomicLocal is on (a crash never leaves a truncated final object)", () => {
      const s = buildDumpUploadScript("cat /x", "db1/wal", "seg.gz", LOCAL_DEST, null, { atomicLocal: true });
      expect(s).toContain("> /etc/tugra/backups/db1/wal/seg.gz.part");
      expect(s).toContain("mv /etc/tugra/backups/db1/wal/seg.gz.part /etc/tugra/backups/db1/wal/seg.gz");
      expect(s).toContain("stat -c %s '/etc/tugra/backups/db1/wal/seg.gz'");
    });

    it("has no effect on the S3 branch (mc --quiet pipe is already atomic)", () => {
      const on = buildDumpUploadScript("cat /x", "db1/wal", "seg.gz", s3Dest, null, { atomicLocal: true });
      const off = buildDumpUploadScript("cat /x", "db1/wal", "seg.gz", s3Dest);
      expect(on).toBe(off);
      expect(on).not.toContain(".part");
    });
  });

  describe("buildBackupScript — S3", () => {
    it("streams the dump to S3 via mc --quiet pipe with creds in MC_HOST", () => {
      const s = buildBackupScript(spec("POSTGRES"), "t.dump.gz", s3Dest);
      expect(s).toContain("command -v mc"); // install-on-demand
      expect(s).toContain("MC_HOST_tdest=");
      expect(s).toContain("mc --quiet pipe tdest/my-bucket/tugra/db1/t.dump.gz");
      expect(s).toContain("mc stat --json tdest/my-bucket/tugra/db1/t.dump.gz");
      expect(s).not.toContain("gpg"); // encryption off
    });

    it("inserts a gpg AES-256 step when the destination encrypts", () => {
      const s = buildBackupScript(spec("POSTGRES"), "t.dump.gz.gpg", s3Encrypted);
      // pipeline is wrapped in `sh -c '...'`, so inner quotes are escaped — just
      // assert the gpg symmetric AES-256 step and the passphrase are present.
      expect(s).toContain("gpg --batch --yes --passphrase-fd 3");
      expect(s).toContain("--symmetric --cipher-algo AES256");
      expect(s).toContain("mc --quiet pipe");
    });

    it("streams every engine to stdout (no temp dump file in the container)", () => {
      expect(buildBackupScript(spec("MYSQL"), "t", s3Dest)).toContain("mysqldump");
      expect(buildBackupScript(spec("MONGO"), "t", s3Dest)).toContain("mongodump --config");
      expect(buildBackupScript(spec("REDIS"), "t", s3Dest)).toContain("redis-cli");
    });

    it("Dragonfly: SAVE RDB single-file snapshot, reply must be OK (no -e), password via REDISCLI_AUTH", () => {
      const s = buildBackupScript(spec("DRAGONFLY"), "t", s3Dest);
      expect(s).toContain("redis-cli --no-auth-warning SAVE RDB tugra_backup"); // reply captured + checked
      expect(s).not.toContain("redis-cli -e"); // the Dragonfly build can exit 0 with -e → don't rely on it
      expect(s).toContain('[ "$r" = OK ]'); // snapshot read ONLY when SAVE replied OK
      expect(s).toContain("cat /data/tugra_backup.rdb");
      expect(s).toContain("export REDISCLI_AUTH='pw'");
      expect(s).not.toContain("redis-cli -a"); // password never on redis-cli's own argv
    });

    it("Redis/KeyDB: SAVE reply must be exactly OK before cat (no stale dump on bad auth), pw via REDISCLI_AUTH", () => {
      for (const [engine, cli] of [["REDIS", "redis-cli"], ["KEYDB", "keydb-cli"]] as const) {
        const s = buildBackupScript(spec(engine), "t.rdb.gz", LOCAL_DEST);
        expect(s).toContain(`r=$(${cli} --no-auth-warning SAVE 2>&1)`); // reply captured…
        expect(s).toContain('if [ "$r" = OK ]'); // …and the dump is read ONLY when SAVE replied OK
        expect(s).toContain("cat /data/dump.rdb");
        expect(s).toContain("export REDISCLI_AUTH='pw'"); // the password is exported by the (private) script…
        expect(s).toContain("docker exec -e REDISCLI_AUTH tugra_db_db1 sh -c"); // …and docker is given the NAME only
        expect(s).not.toContain(`${cli} -a`); // never on the cli's own argv (host `ps`)
        expect(s).not.toContain("SAVE >/dev/null 2>&1 && cat"); // the old silent-stale-dump chain is gone
      }
    });

    it("ClickHouse: BACKUP … TO File under allowed_path, double-quoted identifier (no backtick substitution)", () => {
      const s = buildBackupScript(spec("CLICKHOUSE"), "t", s3Dest);
      expect(s).toContain("BACKUP DATABASE");
      expect(s).toContain('\\"appdb\\"'); // identifier double-quote-quoted (NOT backtick → no shell cmd-subst)
      expect(s).not.toContain(`${String.fromCharCode(96)}appdb${String.fromCharCode(96)}`); // no raw `appdb`
      expect(s).toContain("/var/lib/clickhouse/backups/tugra_backup.zip"); // default backups.allowed_path
      expect(s).not.toContain("Disk("); // File backend, not the config-dependent Disk backend
      // connect explicitly as the managed user (default-user has no grant) + wait for the server to accept
      expect(s).toContain('--user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"');
      expect(s).toContain('--query "SELECT 1"'); // readiness poll before the BACKUP
      // hand the backups dir to the clickhouse user (docker exec is root → server uid 101 can't write .lock)
      expect(s).toContain("chown clickhouse:clickhouse /var/lib/clickhouse/backups");
    });

    it("R32: a MySQL / MariaDB dump carries stored procedures, functions and scheduled events (mysqldump leaves them out by default), and triggers", () => {
      for (const engine of ["MYSQL", "MARIADB"] as const) {
        const s = buildBackupScript(spec(engine), "t", s3Dest);
        for (const f of ["--routines", "--events", "--triggers"]) expect([engine, f, s.includes(` ${f} `)]).toEqual([engine, f, true]);
      }
    });

    it("dumps MySQL/MariaDB with consistent-snapshot flags (no table locks) over forced TCP, after a readiness wait", () => {
      const my = buildBackupScript(spec("MYSQL"), "t", s3Dest);
      expect(my).toContain("mysqldump --single-transaction --quick --routines --events --triggers $f"); // $f: the options this client has (--no-tablespaces, --set-gtid-purged)
      expect(my).toContain("--protocol=TCP -h127.0.0.1"); // default unix-socket path is unreliable across images
      expect(my).toContain('mysql -u'); // readiness prelude polls the mysql client
      expect(my).toContain('SELECT 1'); // …with SELECT 1 before the dump runs
      // the readiness wait must precede the dump (so a just-provisioned server isn't dumped before it's up)
      expect(my.indexOf("SELECT 1")).toBeLessThan(my.indexOf("mysqldump"));
      const maria = buildBackupScript(spec("MARIADB"), "t", s3Dest);
      expect(maria).toContain("mariadb-dump --single-transaction --quick");
      expect(maria).toContain("--protocol=TCP -h127.0.0.1");
      expect(maria).toContain('mariadb -u'); // MariaDB readiness uses the mariadb client
      expect(maria.indexOf("SELECT 1")).toBeLessThan(maria.indexOf("mariadb-dump"));
    });
  });

  describe("buildRestoreScript", () => {
    it("new custom-format .dump: cat | gunzip | pg_restore --clean --if-exists (idempotent)", () => {
      const s = buildRestoreScript(spec("POSTGRES"), "t.dump.gz", LOCAL_DEST);
      expect(s).toContain("cat /etc/tugra/backups/db1/t.dump.gz");
      expect(s).toContain("gunzip");
      expect(s).toContain("pg_restore --no-owner --clean --if-exists --single-transaction -U 'tugra' -d 'appdb'");
      // custom format loads via pg_restore, never a psql data-load (the readiness SELECT 1 poll aside); the cluster's other databases follow
      const main = s.split("\n").find((l) => l.includes("t.dump.gz |"))!;
      expect(main).not.toContain("ON_ERROR_STOP");
      expect(s).toContain("/etc/tugra/backups/db1/t.dump.gz.d");
    });

    it("legacy plain .sql backups still restore via psql, now atomic + fail-loud (back-compat)", () => {
      const s = buildRestoreScript(spec("POSTGRES"), "t.sql.gz", LOCAL_DEST);
      expect(s).toContain("cat /etc/tugra/backups/db1/t.sql.gz");
      expect(s).toContain("psql -v ON_ERROR_STOP=1 --single-transaction -U 'tugra' -d 'appdb'");
      const main = s.split("\n").find((l) => l.includes("t.sql.gz |"))!;
      expect(main).not.toContain("pg_restore");
    });

    it("S3 + encrypted custom restore: mc cat | gpg -d | gunzip | pg_restore", () => {
      const s = buildRestoreScript(spec("POSTGRES"), "t.dump.gz.gpg", s3Encrypted);
      expect(s).toContain("mc cat tdest/my-bucket/tugra/db1/t.dump.gz.gpg");
      expect(s).toContain("--decrypt");
      expect(s).toContain("gunzip");
      expect(s).toContain("pg_restore --no-owner --clean --if-exists --single-transaction");
    });

    it("Postgres restore waits for the engine to accept connections first (fresh-container verify/clone race guard)", () => {
      const s = buildRestoreScript(spec("POSTGRES"), "t.dump.gz", LOCAL_DEST);
      expect(s).toContain(`-c "SELECT 1"`); // readiness poll on the target role+db (quotes escaped inside sh -c)
      expect(s).toContain("postgres not ready"); // fail-loud on a never-ready server
      expect(s.indexOf("SELECT 1")).toBeLessThan(s.indexOf("pg_restore")); // …before the restore runs
    });

    it("Mongo restore waits for authenticated mongod before restoring (fresh-container verify/clone race guard)", () => {
      const s = buildRestoreScript(spec("MONGO"), "t.archive.gz", LOCAL_DEST);
      expect(s).toContain("a.runCommand({ping:1})"); // readiness ping (mongosh || legacy mongo), authenticated from the environment
      expect(s).toContain("TUGRA_DB_PW='pw' docker exec -e TUGRA_DB_PW"); // never -p on an argument list
      expect(s).not.toContain(" -p 'pw'");
      expect(s).toContain("mongo not ready");
      expect(s.indexOf("ping:1")).toBeLessThan(s.indexOf("mongorestore")); // …before the restore runs
    });

    it("Redis restore kills (no shutdown-save) before swapping the rdb, then waits for PONG", () => {
      const s = buildRestoreScript(spec("REDIS"), "t.rdb.gz", LOCAL_DEST);
      expect(s).toContain("head -c5 /tmp/tugra_db_db1.rdb | grep -q REDIS"); // signature guard before the swap
      expect(s).toContain("docker kill tugra_db_db1"); // SIGKILL → no graceful SAVE clobbering our file
      expect(s).toContain('docker cp /tmp/tugra_db_db1.rdb tugra_db_db1:"$dir/$dbf"'); // the server's own data directory and dump file name
      expect(s).toContain("docker start tugra_db_db1");
      expect(s).toContain("grep -q PONG"); // readiness: a failed boot surfaces instead of looking like success
      expect(s).not.toContain("docker restart"); // restart would SAVE the wiped DB over the restored file
      // kill must precede the copy (so the file isn't overwritten on shutdown)
      expect(s.indexOf("docker kill")).toBeLessThan(s.indexOf("docker cp"));
    });

    it("R30: a Redis / KeyDB with the append-only file on gets the dump loaded with it OFF, then turned on and rewritten (never empty, never the seed's AOF)", () => {
      for (const [engine, cli, server] of [["REDIS", "redis-cli", "redis-server"], ["KEYDB", "keydb-cli", "keydb-server"]] as const) {
        const s = buildRestoreScript(spec(engine), "t.rdb.gz", LOCAL_DEST);
        const at = (needle: string) => {
          const i = s.indexOf(needle);
          expect([engine, needle, i >= 0]).toEqual([engine, needle, true]);
          return i;
        };
        // the live settings are read before the container is stopped, and an unreadable one stops the restore
        const read = at(`${cli} --no-auth-warning CONFIG GET "$1"`);
        expect(s).toContain("REDISCLI_AUTH='pw' docker exec -e REDISCLI_AUTH tugra_db_db1"); // the password from the environment, never an argument
        expect(s).not.toContain(`${cli} -a`);
        at('case "$aof" in yes|no) ;; *)');
        const kill = at("docker kill tugra_db_db1");
        expect(read).toBeLessThan(kill);
        // append-only on: the old files go first, the throwaway server loads the dump with the file off and no network ...
        const rm = at(`rm -rf -- "$1/$2"; rm -f -- "$1/$3"' sh "$dir" "$adir" "$afile"`);
        const helper = at(`docker run -d --name tugra_db_db1-tugra-load --network none --volumes-from tugra_db_db1 "$img" ${server} --dir "$dir" --dbfilename "$dbf" --appendonly no --save ''`);
        expect(rm).toBeLessThan(helper);
        // ... turns it on, waits for the rewrite and checks it went well, then the real container starts and must hold the same keys
        const on = at(`docker exec tugra_db_db1-tugra-load ${cli} CONFIG SET appendonly yes`);
        const done = at("aof_rewrite_in_progress:0");
        at("aof_last_bgrewrite_status:ok");
        const start = s.lastIndexOf("docker start tugra_db_db1\n");
        expect(helper).toBeLessThan(on);
        expect(on).toBeLessThan(done);
        expect(done).toBeLessThan(start);
        at('[ "$got" = "$want" ]');
        at('[ "$(cfg appendonly)" = yes ]');
        // the throwaway server is always removed, and the password never reaches it (no auth, no network)
        expect(s).toContain("docker rm -f tugra_db_db1-tugra-load >/dev/null 2>&1 || true' EXIT");
        expect(s.slice(helper, s.indexOf("\n", helper))).not.toContain("pw");
      }
    });

    it("Dragonfly restore validates the RDB signature BEFORE DFLY LOAD (no wipe on a bad file) + reply must be OK", () => {
      const s = buildRestoreScript(spec("DRAGONFLY"), "t.rdb.gz", LOCAL_DEST);
      expect(s).toContain("gunzip");
      expect(s).toContain("cat > /data/tugra_restore.rdb");
      expect(s).toContain("head -c5 /data/tugra_restore.rdb | grep -q REDIS"); // signature check before the destructive load
      expect(s).toContain("redis-cli --no-auth-warning DFLY LOAD /data/tugra_restore.rdb");
      expect(s).not.toContain("redis-cli -e"); // the Dragonfly build can exit 0 with -e → don't rely on it
      expect(s).toContain('[ "$r" = OK ]'); // success requires the load reply to be exactly OK
      // the signature gate must precede DFLY LOAD (which flushes-then-loads)
      expect(s.indexOf("grep -q REDIS")).toBeLessThan(s.indexOf("DFLY LOAD"));
      expect(s).not.toContain("docker restart");
    });

    it("ClickHouse restore stages to a temp DB then swaps (never destroy-before-validate)", () => {
      const s = buildRestoreScript(spec("CLICKHOUSE"), "t.zip.gz", LOCAL_DEST);
      expect(s).toContain("gunzip");
      expect(s).toContain("cat > /var/lib/clickhouse/backups/tugra_restore.zip");
      expect(s).toContain("RESTORE DATABASE");
      expect(s).toContain("__tugra_restore_tmp"); // restores into a temp DB first
      expect(s).toContain("RENAME DATABASE"); // then swaps temp → real
      expect(s).toContain("FROM File(");
      expect(s).toContain('\\"appdb\\"'); // double-quoted identifier, not backtick
      // the real DB is dropped only AFTER a successful restore-to-temp (real DROP is the LAST DROP)
      expect(s.indexOf("RESTORE DATABASE")).toBeLessThan(s.lastIndexOf("DROP DATABASE"));
    });

    it("restore-to (clone): reads the object under the SOURCE id, restores into the TARGET container", () => {
      // db = the TARGET we load into (container tugra_db_db1), storageDbId = the SOURCE the backup was saved under
      const s = buildRestoreScript(spec("POSTGRES"), "t.dump.gz", s3Dest, "src-db-9");
      expect(s).toContain("mc cat tdest/my-bucket/tugra/src-db-9/t.dump.gz"); // object key uses the SOURCE id
      expect(s).not.toContain("/db1/t.dump.gz"); // NOT the target's id (the clone bug)
      expect(s).toContain(`docker exec -i -e PGAPPNAME="$__run" -e TUGRA_RUN="$__run" -e PGPASSWORD='pw' tugra_db_db1`); // but restores INTO the target container
      // local destination clone resolves the source path the same way
      const l = buildRestoreScript(spec("POSTGRES"), "t.dump.gz", LOCAL_DEST, "src-db-9");
      expect(l).toContain("cat /etc/tugra/backups/src-db-9/t.dump.gz");
      // default (no storageDbId) keeps the same-db behaviour
      expect(buildRestoreScript(spec("POSTGRES"), "t.dump.gz", s3Dest)).toContain("tugra/db1/t.dump.gz");
    });
  });

  describe("buildImportScript", () => {
    it("curls the URL and pipes through gunzip into the engine restore", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://x/d.sql.gz", { encrypted: false, key: "", gzip: true });
      expect(s).toContain("curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x/d.sql.gz'");
      expect(s).toContain("gunzip");
      // external dump → fail-loud psql (ON_ERROR_STOP) but NOT --single-transaction:
      // the dump may carry its own BEGIN/COMMIT or a CREATE DATABASE.
      expect(s).toContain("psql -v ON_ERROR_STOP=1 -U 'tugra' -d 'appdb'");
      expect(s).not.toContain("--single-transaction");
      expect(s).not.toContain("--decrypt");
    });

    it("adds gpg --decrypt when encrypted, and skips gunzip when gzip=false", () => {
      const enc = buildImportScript(spec("POSTGRES"), "https://x/d.sql.gz.gpg", { encrypted: true, key: "pp", gzip: true });
      expect(enc).toContain("--decrypt");
      const plain = buildImportScript(spec("POSTGRES"), "https://x/d.sql", { encrypted: false, key: "", gzip: false });
      expect(plain).not.toContain("gunzip");
      expect(plain).toContain("curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x/d.sql'");
    });

    it("Postgres: a plain-SQL URL uses psql (sql-loose, non-atomic)", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://x/d.sql.gz", { encrypted: false, key: "", gzip: true });
      expect(s).toContain("psql -v ON_ERROR_STOP=1 -U 'tugra'");
      expect(s).not.toContain("pg_restore");
      expect(s).not.toContain("--single-transaction"); // external SQL — not forced-atomic
    });

    it("Postgres: a .dump(.gz) migration URL uses pg_restore (custom format), even with a presigned query string", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://s3/b/db1/2026.dump.gz?X-Amz-Signature=sig", { encrypted: false, key: "", gzip: true });
      expect(s).toContain("pg_restore -f - --no-owner --clean --if-exists --single-transaction"); // R37: read as SQL and inspected first
      expect(s).toContain("psql -X -q -o /dev/null -v ON_ERROR_STOP=1");
    });

    it("a look-alike .dumped URL is NOT treated as custom format (precise match)", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://x/mydb.dumped.gz", { encrypted: false, key: "", gzip: true });
      expect(s).not.toContain("pg_restore");
      expect(s).toContain("psql");
    });

    it("pgFormat:'custom' forces pg_restore for a foreign dump whose extension lies (Coolify .dmp)", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://x/backup.dmp.gz", { encrypted: false, key: "", gzip: true, pgFormat: "custom" });
      expect(s).toContain("pg_restore -f - --no-owner --clean --if-exists --single-transaction"); // R37: read as SQL and inspected first
      expect(s).toContain("psql -X -q -o /dev/null -v ON_ERROR_STOP=1");
    });

    it("pgFormat:'sql' forces psql even when the URL ends in .dump (explicit override beats the sniff)", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://x/2026.dump.gz", { encrypted: false, key: "", gzip: true, pgFormat: "sql" });
      expect(s).toContain("psql -v ON_ERROR_STOP=1 -U 'tugra'");
      expect(s).not.toContain("pg_restore");
    });

    it("a .dump only in the query string does NOT flip to custom (path-anchored detection)", () => {
      const s = buildImportScript(spec("POSTGRES"), "https://host/plain-export.sql?ref=https://o/x.dump", { encrypted: false, key: "", gzip: false });
      expect(s).not.toContain("pg_restore");
      expect(s).toContain("psql");
    });

    it("non-Postgres engines ignore the pg mode (mysql client regardless of .dump)", () => {
      const s = buildImportScript(spec("MYSQL"), "https://x/2026.dump.gz", { encrypted: false, key: "", gzip: true });
      expect(s).toContain("mysql --binary-mode -u'root'"); // import loads a foreign dump as root (DEFINER/privilege safety)
      expect(s).not.toContain("pg_restore");
    });

    it("import hardens the restore against a foreign installation's artifacts, clone does NOT", () => {
      // MySQL/MariaDB: import restores as root (target root pw == creds.password); clone stays the app user.
      const myImport = buildImportScript(spec("MYSQL"), "https://x/d.sql.gz", { encrypted: false, key: "", gzip: true });
      expect(myImport).toContain("mysql --binary-mode -u'root'");
      const myClone = buildRestoreScript(spec("MYSQL"), "t.sql.gz", LOCAL_DEST);
      expect(myClone).toContain("mysql -u'tugra'");
      expect(myClone).not.toContain("-u'root'");
      expect(myClone).not.toContain("--binary-mode");
      // Mongo: import stages the source's users and roles and merges them, so the source's root user never clobbers the target's; clone keeps them.
      const mongoImport = buildImportScript(spec("MONGO"), "https://x/d.archive.gz", { encrypted: false, key: "", gzip: true });
      expect(mongoImport).toContain('--archive --drop --nsExclude "admin.system.version"');
      expect(mongoImport).toContain("_mergeAuthzCollections");
      // ...and the password is never on an argv (host or container): it goes through a 0600 config file, the env carries it in
      expect(mongoImport).not.toContain("--password");
      expect(mongoImport).toContain("docker exec -i -e TUGRA_DB_PW tugra_db_db1 sh -c ");
      expect(mongoImport).toContain("TUGRA_DB_PW='pw' docker exec");
      const mongoClone = buildRestoreScript(spec("MONGO"), "t.archive.gz", LOCAL_DEST);
      expect(mongoClone).toContain("--archive --drop");
      expect(mongoClone).not.toContain("--nsExclude");
      expect(mongoClone).toContain("--password"); // Tugra's own clone path is unchanged
    });

    it("a foreign ClickHouse backup restores argv-safe, into a destination that may be named differently from the source", () => {
      const ch = buildImportScript(spec("CLICKHOUSE"), "https://x/d.zip.gz", { encrypted: false, key: "", gzip: true });
      expect(ch).not.toContain("--password");
      expect(ch).toContain("docker exec -i -e TUGRA_DB_PW tugra_db_db1 sh -c ");
      expect(ch).toContain("--config-file"); // the client reads user + password from a 0600 file
      expect(ch).toContain("metadata/[A-Za-z0-9_]*"); // the source database is read from the backup's own entry names
      expect(ch).toContain("RESTORE DATABASE");
      expect(ch).toContain("RENAME DATABASE"); // stage-then-swap, as before
      // Tugra's own restore keeps its command
      const own = buildRestoreScript(spec("CLICKHOUSE"), "t.zip.gz", LOCAL_DEST);
      expect(own).toContain('--password "$CLICKHOUSE_PASSWORD"');
    });

    it("an import refuses a password a config file cannot carry", () => {
      const bad = { ...spec("MONGO"), credentials: { ...spec("MONGO").credentials, password: "a\nb" } };
      expect(() => buildImportScript(bad, "https://x/d.archive.gz", { encrypted: false, key: "", gzip: true })).toThrow(/config file/);
    });
  });

  describe("buildBackupExportUrlScript", () => {
    it("builds an mc share download presigned-URL command (shq target) against the backup object", () => {
      const s = buildBackupExportUrlScript("db1", "2026.dump.gz", s3Dest, "24h");
      expect(s).toContain("command -v mc"); // MC_INSTALL
      expect(s).toContain("mc share download --expire '24h' --json 'tdest/my-bucket/tugra/db1/2026.dump.gz'");
    });
    it("refuses a LOCAL destination (no presignable object)", () => {
      expect(() => buildBackupExportUrlScript("db1", "2026.dump.gz", LOCAL_DEST, "24h")).toThrow(/S3/);
    });
  });

  describe("buildDeleteBackupScript", () => {
    it("removes a local file or an S3 object", () => {
      expect(buildDeleteBackupScript("db1", "t.sql.gz", LOCAL_DEST)).toContain("rm -f /etc/tugra/backups/db1/t.sql.gz");
      expect(buildDeleteBackupScript("db1", "t.sql.gz", s3Dest)).toContain("mc rm tdest/my-bucket/tugra/db1/t.sql.gz");
    });
  });

  describe("backupPath", () => {
    it("builds a per-db path", () => {
      expect(backupPath("db1", "t.sql.gz")).toBe("/etc/tugra/backups/db1/t.sql.gz");
    });
  });

  describe("scrubRestoreOutput", () => {
    it("redacts customer row data from restore errors but keeps the diagnostic scaffolding", () => {
      const out = [
        'pg_restore: error: could not execute query',
        'ERROR:  duplicate key value violates unique constraint "users_email_key"',
        'DETAIL:  Key (email)=(alice@example.com) already exists.',
        'CONTEXT:  COPY users, line 42: "1,alice@example.com,$2b$10$secrethash"',
        "STATEMENT:  INSERT INTO users VALUES ('alice@example.com','secret')",
      ].join("\n");
      const s = scrubRestoreOutput(out);
      // sensitive values gone
      expect(s).not.toContain("alice@example.com");
      expect(s).not.toContain("secrethash");
      expect(s).not.toContain("secret')");
      expect(s).toContain("<redacted>");
      // diagnostic scaffolding kept
      expect(s).toContain('unique constraint "users_email_key"');
      expect(s).toContain("duplicate key value");
    });

    it("masks a MySQL Duplicate entry value and caps to the last 2KB", () => {
      expect(scrubRestoreOutput("Duplicate entry 'bob@x.io' for key 'PRIMARY'")).toContain("Duplicate entry '<redacted>' for key 'PRIMARY'");
      expect(scrubRestoreOutput("x".repeat(5000)).length).toBe(2000);
    });
  });

  describe("extra engines (Dilim 17)", () => {
    it("MariaDB dumps via mariadb-dump and restores via mariadb client, each after a readiness wait", () => {
      expect(buildBackupScript(spec("MARIADB"), "t.sql.gz", LOCAL_DEST)).toContain("mariadb-dump --single-transaction --quick --routines --events --triggers -u'tugra'");
      const r = buildRestoreScript(spec("MARIADB"), "t.sql.gz", LOCAL_DEST);
      expect(r).toContain("mariadb -u'tugra' --protocol=TCP -h127.0.0.1 'appdb'");
      // the restore waits for the (possibly just-created) server before piping the dump in
      expect(r).toContain('SELECT 1');
      expect(r.indexOf("SELECT 1")).toBeLessThan(r.lastIndexOf("-e MYSQL_PWD")); // the restore client is the last one
    });

    it("KeyDB dumps via keydb-cli SAVE + rdb", () => {
      const s = buildBackupScript(spec("KEYDB"), "t.rdb.gz", LOCAL_DEST);
      // wrapped in `sh -c '...'` so inner quotes are escaped — assert tool + SAVE
      expect(s).toContain("keydb-cli");
      expect(s).toContain("--no-auth-warning SAVE");
      expect(s).toContain("cat /data/dump.rdb");
    });

    it("Dragonfly / ClickHouse backup + restore are now supported (build without throwing)", () => {
      expect(() => buildBackupScript(spec("DRAGONFLY"), "t.rdb.gz", LOCAL_DEST)).not.toThrow();
      expect(() => buildBackupScript(spec("CLICKHOUSE"), "t.zip.gz", LOCAL_DEST)).not.toThrow();
      expect(() => buildRestoreScript(spec("DRAGONFLY"), "t.rdb.gz", LOCAL_DEST)).not.toThrow();
      expect(() => buildRestoreScript(spec("CLICKHOUSE"), "t.zip.gz", LOCAL_DEST)).not.toThrow();
    });
  });
});

describe("scrubRunOutput — credential-free run output (backup errorTail)", () => {
  it("redacts every supplied secret literal, even one straddling the 2KB tail cut", () => {
    const secret = "TopSecretValue123";
    const out = "x".repeat(1990) + secret + "y".repeat(5);
    const scrubbed = scrubRunOutput(out, [secret]);
    expect(scrubbed).not.toContain(secret);
    expect(scrubbed).not.toContain("TopSecret"); // not even a fragment left at the cut boundary
    expect(scrubbed.length).toBeLessThanOrEqual(2000);
  });

  it("redacts URI userinfo and PASSWORD=/SECRET=/TOKEN= assignments", () => {
    const s = scrubRunOutput("dial postgres://bob:p%40ss@db:5432/x\nPGPASSWORD=abc123\nMC_HOST_tugra=https://AK:SK@s3.example\nsecret: zzz");
    expect(s).not.toMatch(/p%40ss|abc123|AK:SK|zzz/);
    expect(s).toContain("postgres://<redacted>@db:5432/x");
  });

  it("still applies the row-data scrub (DETAIL / Key (…)=(…))", () => {
    const s = scrubRunOutput("ERROR: dup\nDETAIL:  Key (email)=(a@b.c) already exists.");
    expect(s).not.toContain("a@b.c");
  });

  it("ignores empty / very short secrets (no mangling) and tolerates no secrets", () => {
    expect(scrubRunOutput("abc abc", ["", null, undefined, "ab"])).toBe("abc abc");
    expect(scrubRunOutput("plain failure")).toBe("plain failure");
  });
});

describe("GPG preflight + encryption check", () => {
  it("is the FIRST line of an encrypted dump script and absent for unencrypted ones", () => {
    const enc = buildDumpUploadScript("DUMP", "db1", "f.gz.gpg", s3Encrypted);
    expect(enc.split("\n")[3]).toBe(GPG_PREFLIGHT);
    expect(enc).toContain("TUGRA_GPG_MISSING");
    expect(buildDumpUploadScript("DUMP", "db1", "f.gz", s3Dest)).not.toContain("TUGRA_GPG_MISSING");
    expect(buildDumpUploadScript("DUMP", "db1", "f.gz", LOCAL_DEST)).not.toContain("gpg");
  });

  it("unencrypted LOCAL / S3 dump scripts keep their pipeline, keep its stderr out of the run's output and end with the size line", () => {
    const local = buildDumpUploadScript("DUMP", "db1", "f.gz", LOCAL_DEST).split("\n");
    expect(local.slice(0, 2)).toEqual(["set -e", "set -o pipefail"]);
    expect(local).toContain("mkdir -p /etc/tugra/backups/db1");
    expect(local.some((l) => l.includes("{ DUMP | gzip > /etc/tugra/backups/db1/f.gz; } 2>&1 1>/dev/null; } | __tugra_bound"))).toBe(true);
    expect(local.some((l) => l.includes("TUGRA_BACKUP_SIZE=%s"))).toBe(true); // the size record, then the check that the stored object could be read
    expect(local.pop()).toContain("could not be verified");
    const s3 = buildDumpUploadScript("DUMP", "db1", "f.gz", s3Dest);
    expect(s3.split("\n").slice(0, 2)).toEqual(["set -e", "set -o pipefail"]);
    expect(s3).toContain("bash -o pipefail -c 'DUMP | gzip | mc --quiet pipe tdest/my-bucket/tugra/db1/f.gz' 2>&1 1>/dev/null; } | __tugra_bound");
    expect(s3).toContain("TUGRA_BACKUP_SIZE=%s");
  });

  it("a key containing a single quote is shq-safe in the dump and the encryption check", () => {
    const dest: DestinationSpec = { type: "LOCAL", encryption: { enabled: true, key: "a'b; rm -rf /" } };
    const s = buildDumpUploadScript("DUMP", "db1", "f.gz.gpg", dest);
    expect(s).toContain(`export TUGRA_GPG_KEY='a'\\''b; rm -rf /'`);
    const chk = buildEncryptionCheckScript("a'b; rm -rf /");
    expect(chk).toContain(`export TUGRA_GPG_KEY='a'\\''b; rm -rf /'`);
    expect(chk).toContain("TUGRA_ENC_OK");
    expect(chk).toContain("exit 5");
    expect(chk).toContain("exit 6");
  });

  it("golden: the encryption check creates the gpg home BEFORE its two concurrent gpg processes race for it", () => {
    // Lab-verified on the live agent image: without the prelude 1 of 6 fresh containers failed the canary with
    // `gpg: Fatal: can't create directory '/root/.gnupg': File exists`; with it 6/6 passed.
    expect(GPG_HOME_PRELUDE).toBe(`mkdir -p -m 700 "\${GNUPGHOME:-$HOME/.gnupg}" 2>/dev/null || true`);
    expect(buildEncryptionCheckScript("k")).toBe(
      [
        `command -v gpg >/dev/null 2>&1 || { echo TUGRA_GPG_MISSING; exit 5; }`,
        GPG_HOME_PRELUDE,
        `export TUGRA_GPG_KEY='k'`,
        `[ "$(printf %s tugra-canary | gzip | gpg --batch --yes --passphrase-fd 3 --symmetric --cipher-algo AES256 3<<<"\${TUGRA_GPG_KEY:?the backup passphrase is not set}" | gpg --batch --yes --passphrase-fd 3 --decrypt 3<<<"\${TUGRA_GPG_KEY:?the backup passphrase is not set}" | gunzip)" = tugra-canary ] && echo TUGRA_ENC_OK || { echo TUGRA_ENC_FAIL; exit 6; }`,
      ].join("\n"),
    );
  });

  it("single-gpg scripts (one gpg per pipeline) do not carry the prelude: unchanged bytes", () => {
    const enc: DestinationSpec = { type: "LOCAL", encryption: { enabled: true, key: "secretpass" } };
    for (const s of [buildDumpUploadScript("DUMP", "db1", "f.gz.gpg", enc), buildDumpUploadScript("DUMP", "db1", "f.gz.gpg", s3Encrypted), buildRestoreScript(spec("POSTGRES"), "f.dump.gz.gpg", enc)]) {
      expect(s).not.toContain(GPG_HOME_PRELUDE);
      expect(s).not.toContain(".gnupg");
    }
  });

  it("gpgMissingTail maps the marker (or exit 5 on an encrypted destination) to a one-line scrubbed message", () => {
    expect(gpgMissingTail("noise\nTUGRA_GPG_MISSING: gpg not found on this host (install gnupg)\n", 5, true)).toBe(
      "TUGRA_GPG_MISSING: gpg not found on this host (install gnupg)",
    );
    expect(gpgMissingTail("", 5, true)).toContain("TUGRA_GPG_MISSING");
    expect(gpgMissingTail("", 5, false)).toBeNull();
    expect(gpgMissingTail("some other failure", 1, true)).toBeNull();
    expect(gpgMissingTail("TUGRA_GPG_MISSING key=hunter22secret", 5, true, ["hunter22secret"])).not.toContain("hunter22secret");
  });
});

describe("collapseProgress — a meter's redraws never push out the failure line", () => {
  it("keeps what each line finally showed", () => {
    expect(collapseProgress("a\r b\r c\nd")).toBe(" c\nd");
    expect(collapseProgress("x\r\r\n")).toBe("x\n");
  });

  it("a long transfer that failed still shows why in the kept tail", () => {
    const redraws = Array.from({ length: 3000 }, (_, i) => ` ${(i / 1000).toFixed(2)} GiB / ?  7.05 MiB/s`).join("\r");
    const out = `${redraws}\npg_basebackup: error: could not get write-ahead log end position from server: ERROR:  requested WAL segment 00000001000002C80000002D has already been removed\n`;
    const kept = scrubRunOutput(out);
    expect(kept).toContain("requested WAL segment 00000001000002C80000002D has already been removed");
    expect(kept.length).toBeLessThan(400);
  });
});

describe("the stall watcher never outlives its script (6 Dec 2026: every Redis restore failed with 'WaitDelay expired')", () => {
  it("leaves within a second of the script's end, even when a later EXIT trap replaced the one that stops it", () => {
    const file = __join(__tmpdir(), `tugra-watch-${process.pid}.progress`);
    const script = [...stallWatchLines(file, 900, 15), "trap 'true' EXIT", "echo done"].join("\n");
    const t0 = Date.now();
    const r = __spawnSync("bash", ["-c", script], { encoding: "utf8" }); // returns only once every holder of stdout closed it
    expect(r.stdout).toContain("done");
    expect(Date.now() - t0).toBeLessThan(4000); // the agent cuts a run whose output stays open 5 s after it ended
  });

  it("r2 #10: the watcher judges bytes only while the stream runs; a long finalization after its end is not a stall", () => {
    const dir = mkdtempSync(__join(__tmpdir(), "tugra-xfer-"));
    try {
      // a dd that reports progress (the host's may not): `if=/dev/null` is the capability probe, anything else copies stdin and says so once
      writeFileSync(__join(dir, "dd"), '#!/bin/sh\ncase "$*" in *if=/dev/null*) exit 0;; esac\nprintf "%s\\n" "100 bytes copied" >&2\ncat\n', { mode: 0o755 });
      const file = __join(dir, "p.progress");
      const body = (stage: string, marked = false) => [...stallWatchLines(file, 3, 1), ...(marked ? [xferMark(file, "start")] : []), `printf data | ${stage} | cat >/dev/null`, "sleep 6", "echo finalized"].join("\n");
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
      // a restore: the stream ended, the engine then works for longer than the stall limit with no byte moving
      const restore = __spawnSync("bash", ["-c", body(xferStageRestore(file), true)], { encoding: "utf8", env });
      expect(restore.stderr).not.toContain("TUGRA_STALLED");
      expect(restore.stdout).toContain("finalized");
      // the same silence while the stream is still open (a dump's stage has not ended) is what the watcher is for
      // (the counting stage is still running and no byte moves: the stream has not ended, which is what the watcher judges; it is stopped after 3 s,
      // the 25 s only leave a busy machine the time to look)
      const dumpBody = [...stallWatchLines(file, 3, 1), xferMark(file, "start"), `{ printf data; sleep 25; } | $TUGRA_XFER 2>>${file} | cat >/dev/null`, "echo finalized"].join("\n");
      const dump = __spawnSync("bash", ["-c", dumpBody], { encoding: "utf8", env });
      expect(dump.stderr).toContain("TUGRA_STALLED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("the Redis restore's own EXIT trap stops the watcher too", () => {
    const s = buildRestoreScript({ id: "r1", engine: "REDIS", image: "redis:7", port: 6379, credentials: { username: "default", password: "pw", database: "0" } } as DbSpec, "t.rdb.gz", LOCAL_DEST);
    const traps = s.split("\n").filter((l) => /^\s*trap '/.test(l) && l.includes("EXIT"));
    expect(traps.length).toBeGreaterThan(1);
    expect(traps.at(-1)).toContain('kill "${TUGRA_WATCH:-}"'); // the last trap set is the one that runs
  });
});
