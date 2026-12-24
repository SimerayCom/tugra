import { spawnSync } from "node:child_process";
import type { DbSpec } from "../databases/database-script";
import { buildVolumeBackupScript, buildVolumeDeleteScript } from "../volume-backups/volume-backup-script";
import { mainObjectSizeLines, parseMainSize } from "../project-moves/xfer-progress";
import { backupFilename, buildBackupScript, buildDeleteBackupScript, buildDumpUploadScript, buildRestoreScript, decodeChain, gpgKeyExport, storedObjectSourceCmd } from "./backup-script";
import { newSizeNonce, parseSize } from "./backup-size";
import type { DestinationSpec, SftpConfig } from "./destination";
import { parseSftpHostKey, parseSftpSwept, sftpHostKeyScript, sftpSweepScript, sftpTestScript } from "./sftp-script";

/**
 * The SFTP destination against a REAL sshd, with the curl the agent image ships (both containers are debian:bookworm-slim, its base). The
 * generated scripts run by bash in the client container; only the database containers are a stand-in (`docker` there is a small fake).
 * Runs only where TUGRA_REAL_SFTP=1 and a docker daemon answers; throwaway containers on their own network, removed at the end.
 */
const have = process.env.TUGRA_REAL_SFTP === "1" && spawnSync("docker", ["info"]).status === 0;

const FAKE_DOCKER = `#!/bin/bash
case "$*" in
  *pg_dumpall*) echo "-- globals" ;;
  *"pg_dump "*) if [ -e /tmp/slow-dump ]; then head -c 8000000 /dev/urandom; sleep 600; fi
    if [ -e /tmp/fail-dump ]; then echo partial; echo "boom" >&2; exit 1; fi; echo "dump of \${@: -1}" ;;
  *pg_restore*) cat > "/tmp/restored.\${@: -1}" ;;
  *"datname <>"*) echo other ;;
  *"count(*) from pg_database"*) echo 2 ;;
  *"select 1 from pg_database"*) echo 1 ;;
  "run "*) echo "volume bytes" ;;
esac
exit 0
`;

(have ? describe : describe.skip)("SFTP destination against a real sshd", () => {
  jest.setTimeout(900_000);
  const tag = `tugra-sftp-${process.pid}`;
  const server = `${tag}-server`;
  const client = `${tag}-client`;
  const PASSWORD = `p w"d\\$x'y:z`;
  const docker = (args: string[], input?: string) => spawnSync("docker", args, { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const must = (args: string[], input?: string) => {
    const r = docker(args, input);
    if (r.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  /** Run a generated script in the client, the way the agent does (bash). */
  const run = (script: string) => docker(["exec", "-i", client, "bash", "-s"], script);
  const onServer = (cmd: string) => must(["exec", "-i", server, "bash", "-s"], cmd);
  const files = () => onServer("cd /home/tugrabk && find . -type f -not -path './.ssh/*' -not -name '.*' | sort; find /srv/backups -type f | sort").split("\n").filter(Boolean);

  let hostKey = "";
  const keys: Record<string, string> = {};
  const sftp = (over: Partial<SftpConfig> = {}): SftpConfig => ({ host: server, port: 22, username: "tugrabk", password: PASSWORD, privateKey: "", path: "tugra/db", hostKey, ...over });
  const dest = (over: Partial<SftpConfig> = {}, encrypted = true): DestinationSpec => ({ type: "SFTP", sftp: sftp(over), encryption: { enabled: encrypted, key: encrypted ? "gpg-pass" : "" } });
  const pg: DbSpec = { id: "db1", engine: "POSTGRES", image: "postgres:17", port: 5432, hostPort: null, credentials: { username: "app", password: "dbpw", database: "app" } };

  beforeAll(() => {
    must(["build", "-t", tag, "-"], "FROM debian:bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends openssh-server openssh-client curl gnupg procps ca-certificates && mkdir -p /run/sshd\n");
    must(["network", "create", tag]);
    must(["run", "-d", "--rm", "--name", server, "--network", tag, tag, "bash", "-c", "ssh-keygen -A && exec /usr/sbin/sshd -D -e"]);
    must(["run", "-d", "--rm", "--name", client, "--network", tag, tag, "sleep", "3600"]);
    must(["exec", "-i", client, "bash", "-c", "cat > /usr/local/bin/docker && chmod +x /usr/local/bin/docker"], FAKE_DOCKER);
    for (const [name, args] of [["ed25519", "-t ed25519"], ["ecdsa", "-t ecdsa -m PEM"], ["rsa", "-t rsa -b 3072 -m PEM"]]) {
      must(["exec", client, "bash", "-c", `ssh-keygen -q -N '' ${args} -f /tmp/${name}`]);
      keys[name] = must(["exec", client, "cat", `/tmp/${name}`]);
    }
    const authorized = must(["exec", client, "bash", "-c", "cat /tmp/*.pub"]);
    onServer(`set -e
useradd -m tugrabk
printf '%s:%s\\n' tugrabk ${`'${PASSWORD.replaceAll("'", "'\\''")}'`} | chpasswd
mkdir -p /home/tugrabk/.ssh /srv/backups
printf '%s' '${authorized.trim()}' > /home/tugrabk/.ssh/authorized_keys
chown -R tugrabk:tugrabk /home/tugrabk/.ssh /srv/backups
chmod 700 /home/tugrabk/.ssh
chmod 600 /home/tugrabk/.ssh/authorized_keys
# a second listener that still takes the SHA-1 RSA signature (the agent's libssh2 1.10 has no other for an RSA key)
/usr/sbin/sshd -p 2222 -o PubkeyAcceptedAlgorithms=+ssh-rsa`);
    for (let i = 0; i < 60 && !hostKey; i++) {
      hostKey = parseSftpHostKey(run(sftpHostKeyScript(server, 22)).stdout) ?? "";
      if (!hostKey) spawnSync("sleep", ["1"]);
    }
  });

  afterAll(() => {
    docker(["rm", "-f", server, client]);
    docker(["network", "rm", tag]);
    docker(["rmi", tag]);
  });

  it("reads the host key the server really has, without logging in", () => {
    const real = onServer("for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done");
    expect(hostKey).toHaveLength(43);
    expect(real).toContain(`SHA256:${hostKey}`);
  });

  it.each([
    ["password, relative directory", () => ({})],
    ["ed25519 key", () => ({ password: "", privateKey: keys.ed25519 })],
    ["ECDSA PEM key", () => ({ password: "", privateKey: keys.ecdsa })],
    ["RSA PEM key, on a server that accepts ssh-rsa", () => ({ password: "", privateKey: keys.rsa, port: 2222 })],
    ["password, absolute directory", () => ({ path: "/srv/backups/tugra" })],
  ])("database round trip: %s", (_name, over) => {
    const d = dest(over());
    const filename = backupFilename("POSTGRES", `t${Math.floor(Math.random() * 1e9)}`, d);
    const nonce = newSizeNonce();
    const b = run(buildBackupScript(pg, filename, d, nonce));
    expect({ status: b.status, stderr: b.stderr }).toEqual({ status: 0, stderr: expect.any(String) });
    const stored = files().filter((f) => f.includes(filename.split(".")[0]));
    expect(stored.map((f) => f.slice(f.indexOf("db1/") + 4)).sort()).toEqual([filename, `${filename}.d/globals.sql.gz.gpg`, `${filename}.d/other.dump.gz.gpg`, `${filename}.manifest.gpg`].sort());
    const size = parseSize(b.stdout, nonce);
    expect(size).not.toBeNull();
    expect(Number(size)).toBeGreaterThan(0);
    expect(parseMainSize(run(mainObjectSizeLines(d, "db1", filename).join("\n")).stdout)).toBeGreaterThan(0);

    must(["exec", client, "bash", "-c", "rm -f /tmp/restored.*"]);
    const r = run(buildRestoreScript(pg, filename, d, "db1", { format: 1 }));
    expect({ status: r.status, stderr: r.status === 0 ? "" : r.stderr }).toEqual({ status: 0, stderr: "" });
    expect(must(["exec", client, "cat", "/tmp/restored.app"])).toBe("dump of app\n");
    expect(must(["exec", client, "cat", "/tmp/restored.other"])).toBe("dump of other\n");

    const del = run(buildDeleteBackupScript("db1", filename, d));
    expect(del.status).toBe(0);
    expect(files().filter((f) => f.includes(filename))).toEqual([]);
    expect(onServer(`find /home/tugrabk /srv/backups -name '${filename}.d'`)).toBe("");
    // no key file is left behind
    expect(must(["exec", client, "bash", "-c", "find /tmp -name 'tugra-sftp-key.*'"])).toBe("");
  });

  it("a failed dump leaves nothing at the final name", () => {
    const d = dest({}, false);
    must(["exec", client, "touch", "/tmp/fail-dump"]);
    try {
      const r = run(buildBackupScript(pg, "failed.dump.gz", d));
      expect(r.status).not.toBe(0);
      expect(files().filter((f) => f.includes("failed.dump"))).toEqual([]);
    } finally {
      must(["exec", client, "rm", "-f", "/tmp/fail-dump"]);
    }
  });

  it("a killed run's .part is left alone while it runs, and swept once it is dead", () => {
    const d = dest({}, false);
    const sweep = () => run(sftpSweepScript(d.sftp!, [{ key: "db1/killed.dump.gz", sidecars: true }]));
    const parts = () => files().filter((f) => f.includes("killed.dump.gz"));
    must(["exec", client, "touch", "/tmp/slow-dump"]);
    try {
      must(["exec", "-i", client, "bash", "-c", "cat > /tmp/killed.sh"], buildBackupScript(pg, "killed.dump.gz", d));
      // its own process group, killed the way the agent kills a command
      must(["exec", "-d", client, "bash", "-c", "setsid bash /tmp/killed.sh >/dev/null 2>&1 & echo $! > /tmp/killed.pid; wait"]);
      for (let i = 0; i < 60 && !parts().length; i++) spawnSync("sleep", ["1"]);
      expect(parts()).toEqual([expect.stringMatching(/killed\.dump\.gz\.part$/)]);
      expect(parseSftpSwept(sweep().stdout)).toEqual([]);
      expect(parts()).toHaveLength(1);
      must(["exec", client, "bash", "-c", "kill -KILL -- -$(cat /tmp/killed.pid)"]);
      spawnSync("sleep", ["1"]);
      expect(parts()).toHaveLength(1);
      expect(parseSftpSwept(sweep().stdout)).toEqual([0]);
      expect(parts()).toEqual([]);
    } finally {
      must(["exec", client, "rm", "-f", "/tmp/slow-dump"]);
    }
  });

  it("a wrong host key refuses before anything is sent", () => {
    const d = dest({ hostKey: "B".repeat(43) }, false);
    const r = run(buildDumpUploadScript("echo data", "db1", "nokey.gz", d));
    expect(r.status).toBe(60);
    expect(files().filter((f) => f.includes("nokey"))).toEqual([]);
    expect(run(sftpTestScript(d.sftp!, "n1")).status).toBe(60);
  });

  it("an RSA key is refused by a server with today's defaults", () => {
    expect(run(sftpTestScript(sftp({ password: "", privateKey: keys.rsa }), "n4")).status).toBe(67);
  });

  it("a wrong password fails", () => {
    expect(run(sftpTestScript(sftp({ password: "nope" }), "n2")).status).toBe(67);
  });

  it("the connection test passes and leaves nothing behind", () => {
    const r = run(sftpTestScript(sftp({ path: "fresh/dir" }), "n3"));
    expect({ status: r.status, stderr: r.status === 0 ? "" : r.stderr }).toEqual({ status: 0, stderr: "" });
    expect(onServer("find /home/tugrabk/fresh -type f")).toBe("");
  });

  it("volume backup: stored, read back, deleted", () => {
    const d = dest();
    const b = run(buildVolumeBackupScript("app1", "data", "vol", "v1.tar.gz.gpg", d, newSizeNonce()));
    expect({ status: b.status, stderr: b.status === 0 ? "" : b.stderr }).toEqual({ status: 0, stderr: "" });
    const read = run(["set -e", "set -o pipefail", gpgKeyExport(d)!, decodeChain(d, storedObjectSourceCmd(d, "app1/data", "v1.tar.gz.gpg"), { gzip: true })].join("\n"));
    expect(read.stdout).toBe("volume bytes\n");
    expect(run(buildVolumeDeleteScript("app1", "data", "v1.tar.gz.gpg", d)).status).toBe(0);
    expect(files().filter((f) => f.includes("v1.tar"))).toEqual([]);
  });
});
