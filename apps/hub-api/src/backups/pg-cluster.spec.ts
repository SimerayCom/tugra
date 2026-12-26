import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBackupScript, buildDeleteBackupScript, buildRestoreScript } from "./backup-script";
import { parseSize } from "./backup-runner.service";
import { checkSummary } from "./drill-steps";
import { clusterDir, mysqlCompareLines, pgClusterCompareLines } from "./pg-cluster";
import { LOCAL_DEST, type DestinationSpec } from "./destination";
import type { DbSpec } from "../databases/database-script";

const spec = (id: string, database: string): DbSpec =>
  ({ id, engine: "POSTGRES", image: "postgres:17", port: 5432, credentials: { username: "postgres", password: "pw", database } }) as DbSpec;
const s3: DestinationSpec = {
  type: "S3",
  s3: { endpoint: "https://s3.example.com", bucket: "bk", region: "r", accessKey: "a", secretKey: "s", prefix: "tugra" } as never,
  encryption: { enabled: true, key: "k3y" },
};

describe("a Postgres backup covers the whole cluster", () => {
  it("dumps every other database and the roles beside the main object, refuses a name it cannot carry, and reports one total size", () => {
    const s = buildBackupScript(spec("db1", "postgres"), "t.dump.gz.gpg", s3);
    expect(s).toContain(`select datname from pg_database where not datistemplate and datname <> '\\''postgres'\\'' order by 1`);
    expect(s).toContain(`case "$__d" in ''|*[!A-Za-z0-9_.-]*) echo "TUGRA: a database name the backup cannot carry: $__d" >&2; exit 4;; esac`);
    expect(s).toContain(`mc --quiet pipe tdest/bk/tugra/db1/t.dump.gz.gpg.d/"$__d".dump.gz.gpg`);
    expect(s).toContain("pg_dumpall -g -U ");
    expect(s).toContain("mc --quiet pipe tdest/bk/tugra/db1/t.dump.gz.gpg.d/globals.sql.gz.gpg");
    expect(s).toContain("TUGRA_BACKUP_SIZE");
    // the other databases go through the same stall watcher and the passphrase never rides as an argument
    expect(s).toContain(`"$__d" | $TUGRA_XFER 2>>"$__xf" | gzip`);
    expect(s).not.toContain("--passphrase 'k3y'");
    expect(s).toContain("export TUGRA_GPG_KEY='k3y'");
  });

  it("another engine's backup is unchanged", () => {
    // (MySQL / MariaDB and Redis / KeyDB store a small companion object beside theirs: see mysql-move.ts, redis-move.ts)
    const s = buildBackupScript({ ...spec("db1", "app"), engine: "MONGO" } as DbSpec, "t.archive.gz", LOCAL_DEST);
    expect(s).not.toContain(".d/");
    expect(s).not.toContain("find "); // no folder beside the main object to count
    expect(s.trim().split("\n").pop()).toContain("TUGRA_BACKUP_SIZE=%s"); // the main object's size, on a line of its own
  });

  it("the size is the total the script reports, else the main object's", () => {
    expect(parseSize('{"size": 529}\nTUGRA_BACKUP_SIZE 139000000\n')).toBe(139000000n);
    expect(parseSize("\nTUGRA_BACKUP_SIZE=529\nTUGRA_BACKUP_SIZE=139000000\n")).toBe(139000000n); // the last one wins
    expect(parseSize('{"status":"success","size":529}')).toBe(529n);
  });

  it("a restore loads every database its manifest lists, creating a missing one, and never applies the roles", () => {
    const s = buildRestoreScript(spec("db2", "verifydb"), "t.dump.gz.gpg", s3, "db1", { format: 1 });
    expect(s).toContain("mc cat tdest/bk/tugra/db1/t.dump.gz.gpg.manifest.gpg");
    expect(s).toContain("mc ls tdest/bk/tugra/db1/t.dump.gz.gpg.d/");
    expect(s).toContain("for __d in $__mdbs; do");
    expect(s).toContain(`__f="$__d.dump.gz.gpg"`);
    expect(s).toContain(`CREATE DATABASE \\"$__d\\"`);
    expect(s).toContain(`pg_restore --no-owner --clean --if-exists --single-transaction -U 'postgres' -d "$__d"`);
    expect(s).not.toContain("globals.sql.gz.gpg | gunzip"); // the roles are checked to be there, never loaded
    expect(s).not.toContain("TUGRA_VERIFY_MISMATCH"); // only the drill compares
  });

  it("a record without a format (every backup from before manifests) is restored as found, and says so", () => {
    const s = buildRestoreScript(spec("db2", "verifydb"), "t.dump.gz.gpg", s3, "db1");
    expect(s).not.toContain("tugra-cluster-backup 1");
    expect(s).toContain("TUGRA_RESTORE_MODE legacy-unverified databases=");
    expect(s).toContain("for __d in $__mdbs; do");
    expect(s.indexOf("mc ls tdest/bk/tugra/db1/t.dump.gz.gpg.d/")).toBeLessThan(s.indexOf("pg_restore --no-owner --clean --if-exists --single-transaction -U 'postgres' -d 'verifydb'")); // listed (and checked) before the main restore
  });

  it("the manifest and the folder are checked BEFORE the main restore touches the target", () => {
    const s = buildRestoreScript(spec("db2", "verifydb"), "t.dump.gz.gpg", s3, "db1", { format: 1 });
    const check = s.indexOf("tugra-cluster-backup 1");
    const main = s.indexOf("pg_restore --no-owner --clean --if-exists --single-transaction -U 'postgres' -d 'verifydb'");
    expect(check).toBeGreaterThan(0);
    expect(main).toBeGreaterThan(check);
  });

  it("deleting a backup removes what is stored beside it too", () => {
    expect(buildDeleteBackupScript("db1", "t.dump.gz.gpg", s3)).toContain(`mc rm --recursive --force tdest/bk/tugra/db1/${clusterDir("t.dump.gz.gpg")}/`);
    expect(buildDeleteBackupScript("db1", "t.dump.gz.gpg", s3)).toContain("mc rm tdest/bk/tugra/db1/t.dump.gz.gpg.manifest.gpg");
    expect(buildDeleteBackupScript("db1", "t.dump.gz", LOCAL_DEST)).toContain("rm -rf /etc/tugra/backups/db1/t.dump.gz.d");
    expect(buildDeleteBackupScript("db1", "t.dump.gz", LOCAL_DEST)).toContain("/etc/tugra/backups/db1/t.dump.gz.manifest");
  });
});

describe("the restore-verify drill compares the copy with the source cluster", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pgcmp-"));
    // a fake `docker`: per container a file of `<database> <tables> <rows>`; answers the list and the count queries
    writeFileSync(
      join(dir, "docker"),
      [
        "#!/bin/bash",
        'ctr=""; db=""; prev=""',
        'for a in "$@"; do case "$a" in tugra_db_*) ctr="$a";; esac; [ "$prev" = "-d" ] && db="$a"; prev="$a"; done',
        'f="$FAKE/$ctr"',
        'case "$*" in',
        '  *"select datname from pg_database"*) cut -d" " -f1 "$f";;',
        "  *ANALYZE*) ;;",
        '  *"select count(*)"*) grep "^$db " "$f" | cut -d" " -f2-;;',
        "esac",
      ].join("\n"),
    );
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const drill = (source: string, copy: string) => {
    writeFileSync(join(dir, "tugra_db_src"), source);
    writeFileSync(join(dir, "tugra_db_eph"), copy);
    const script = ["set -e", "set -o pipefail", ...pgClusterCompareLines(spec("src", "postgres"), spec("eph", "verifydb"))].join("\n");
    return spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, FAKE: dir } });
  };

  it("passes when every database with data came back (the copy's main database stands for the source's)", () => {
    const r = drill("postgres 0 0\nsytrase 83 182676\n", "postgres 0 0\nsytrase 83 182000\nverifydb 0 0\n");
    expect(r.stderr).not.toContain("TUGRA_VERIFY_MISMATCH");
    expect(r.status).toBe(0);
  });

  it("fails when a database with data is missing from the copy: an empty dump never passes", () => {
    const r = drill("postgres 0 0\nsytrase 83 182676\n", "postgres 0 0\nverifydb 0 0\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_VERIFY_MISMATCH sytrase: source 83 tables / 182676 rows, copy 0 / 0");
  });

  it("a live server that cannot be read is no word about the backup: nothing is compared, and nothing is claimed", () => {
    writeFileSync(join(dir, "docker"), '#!/bin/bash\ncase "$*" in *tugra_db_src*) echo "is not running" >&2; exit 1;; esac\necho "verifydb 1 1"');
    const r = drill("", "");
    expect(r.status).toBe(0);
    expect(checkSummary(r.stdout).compared).toBe(false);
  });

  it("fails when under half of a large database's rows came back, but not on a small database's churn", () => {
    expect(drill("app 10 100000\n", "verifydb 0 0\napp 10 40000\n").status).not.toBe(0);
    expect(drill("postgres 3 500\n", "verifydb 3 100\n").status).toBe(0);
  });
});

describe("the MySQL / MariaDB drill flags a schema the backup does not carry", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mycmp-"));
    // a fake `docker`: prints the container's file (`<schema>\t<tables>\t<rows>` lines), whatever the query; a container that is not there fails, as in docker
    writeFileSync(join(dir, "docker"), ["#!/bin/bash", 'for a in "$@"; do case "$a" in tugra_db_*) cat "$FAKE/$a" || exit 1;; esac; done'].join("\n"));
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const my = (id: string, database: string) => ({ ...spec(id, database), engine: "MARIADB" }) as DbSpec;
  const drill = (source: string, copy: string) => {
    writeFileSync(join(dir, "tugra_db_src"), source);
    writeFileSync(join(dir, "tugra_db_eph"), copy);
    const script = ["set -e", "set -o pipefail", ...mysqlCompareLines(my("src", "app"), my("eph", "verifydb"))].join("\n");
    return spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, FAKE: dir } });
  };

  it("passes when the server has only the backed-up schema and the copy holds it", () => {
    expect(drill("app\t55\t3311\n", "verifydb\t55\t3300\n").status).toBe(0);
  });

  it("a live server that cannot be read is no word about the backup", () => {
    const script = ["set -e", "set -o pipefail", ...mysqlCompareLines(my("gone", "app"), my("eph", "verifydb")), "echo after"].join("\n");
    writeFileSync(join(dir, "tugra_db_eph"), "verifydb\t55\t3300\n");
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, FAKE: dir } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("after");
    expect(checkSummary(r.stdout).compared).toBe(false);
  });

  it("fails when another schema with tables lives on the server", () => {
    const r = drill("app\t55\t3311\nshop\t12\t900\n", "verifydb\t55\t3300\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_VERIFY_MISMATCH shop: 12 tables on the server are not in the backup");
  });
});

describe("measuring a stored backup again", () => {
  it("adds the main object and what is stored beside it, and prints one total the runner reads", async () => {
    const { buildBackupSizeScript } = await import("./backup-script");
    const s = buildBackupSizeScript("db1", "t.dump.gz.gpg", s3, { cluster: true, nonce: "0123456789abcdef" });
    expect(s).toContain("mc stat --json tdest/bk/tugra/db1/t.dump.gz.gpg");
    expect(s).toContain("mc ls --json --recursive tdest/bk/tugra/db1/t.dump.gz.gpg.d/");
    expect(s).toContain("TUGRA_BACKUP_SIZE.0123456789abcdef=%s");
    expect(parseSize("TUGRA_BACKUP_SIZE 4500000000\n")).toBe(4500000000n);
  });

  it("counts the main object alone for every other kind of backup, so a sibling prefix can never add to it", async () => {
    const { buildBackupSizeScript } = await import("./backup-script");
    const s = buildBackupSizeScript("db1/base", "t.basebackup.tar.gz", s3, { cluster: false });
    expect(s).toContain("mc stat --json tdest/bk/tugra/db1/base/t.basebackup.tar.gz");
    expect(s).not.toContain("mc ls");
    expect(s).not.toContain(".d/");
  });
});
