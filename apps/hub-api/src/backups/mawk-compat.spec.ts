import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { BOUND_FN } from "./bounded-run";
import { stallWatchLines } from "./backup-script";
import { LOCAL_DEST } from "./destination";
import { pgClusterRestorePreflightLines } from "./pg-cluster";

/**
 * The agent image is debian:bookworm-slim, whose awk is mawk 1.3.4: no interval expressions (`{64}` matches nothing), no gawk extensions. macOS awk and gawk
 * accept both, so a script that only ever ran on a developer machine can be rejected on the real agent (the strict manifest check was: every valid cluster
 * manifest failed `$3 ~ /^[0-9a-f]{64}$/`). These specs run the generated shell inside that very image, with no mounts and no volumes (the script builds its own
 * files in the container's own filesystem), so the awk that runs is the awk that ships.
 */
const IMAGE = "debian:bookworm-slim";
const dockerUp = ((): boolean => {
  const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 20_000 });
  return r.status === 0 && r.stdout.trim() !== "";
})();
const inImage = dockerUp ? it : it.skip;

function runInImage(script: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], { input: script, encoding: "utf8", timeout: 100_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function manifest(dbs: string[], tamper?: (m: string) => string): string {
  const body = `${["tugra-cluster-backup 1", ...dbs.map((d) => `db ${d}`), "globals"].join("\n")}\n`;
  const m = `${body}end ${dbs.length} ${createHash("sha256").update(body).digest("hex")}\n`;
  return tamper ? tamper(m) : m;
}

/** A script that builds a LOCAL backup folder in the container (`/etc/tugra/backups/src/t.dump.gz*`), then runs `after`. */
function folderScript(files: Record<string, string>, after: string): string {
  const lines = ["set -e", "mkdir -p /etc/tugra/backups/src/t.dump.gz.d"];
  for (const [name, text] of Object.entries(files)) lines.push(`printf '%s' '${text.replaceAll("'", "'\\''")}' > ${name}`);
  return [...lines, after].join("\n");
}

describe("the generated shell runs on the agent's own awk (mawk 1.3.4 in debian:bookworm-slim)", () => {
  inImage("the image's awk really is mawk, and really has no interval expressions (the premise of this spec)", () => {
    const r = runInImage(`awk -W version 2>&1 | head -n 1; echo "db aaaa" | awk '/^db [a-f0-9]{4}$/{print "MATCHED"}'; echo DONE`);
    expect(r.stdout).toContain("mawk");
    expect(r.stdout).not.toContain("MATCHED");
    expect(r.stdout).toContain("DONE");
  });

  inImage("a complete cluster manifest passes the strict restore check, and a truncated one is still refused", () => {
    const base = "/etc/tugra/backups/src";
    const files = { [`${base}/t.dump.gz`]: "x", [`${base}/t.dump.gz.d/other1.dump.gz`]: "x", [`${base}/t.dump.gz.d/other2.dump.gz`]: "x", [`${base}/t.dump.gz.d/globals.sql.gz`]: "x" };
    const check = [...pgClusterRestorePreflightLines("src", "t.dump.gz", LOCAL_DEST, 1), `echo "MDBS=$(echo $__mdbs)"`].join("\n");
    const ok = runInImage(folderScript({ ...files, [`${base}/t.dump.gz.manifest`]: manifest(["other1", "other2"]) }, check));
    expect(ok.stderr).toBe("");
    expect(ok.stdout).toContain("MDBS=other1 other2");
    expect(ok.status).toBe(0);
    const cut = runInImage(folderScript({ ...files, [`${base}/t.dump.gz.manifest`]: manifest(["other1", "other2"], (m) => m.split("end ")[0]) }, check));
    expect(cut.status).toBe(4);
    expect(cut.stderr).toContain("no terminal record");
    const bad = runInImage(folderScript({ ...files, [`${base}/t.dump.gz.manifest`]: manifest(["other1", "other2"], (m) => m.replace(/ [0-9a-f]{64}\n$/, ` ${"0".repeat(64)}\n`)) }, check));
    expect(bad.status).toBe(4);
    expect(bad.stderr).toContain("does not match its own checksum");
    const short = runInImage(folderScript({ ...files, [`${base}/t.dump.gz.manifest`]: manifest(["other1", "other2"], (m) => m.replace(/ [0-9a-f]{64}\n$/, " abc\n")) }, check));
    expect(short.status).toBe(4); // a terminal record whose hash is not 64 hex characters is not a terminal record
  });

  inImage("a legacy folder's listing, the bounded stderr collector and the watcher's progress parser all work on it", () => {
    const base = "/etc/tugra/backups/src";
    const legacy = [...pgClusterRestorePreflightLines("src", "t.dump.gz", LOCAL_DEST, null), `echo "MDBS=$(echo $__mdbs)"`].join("\n");
    const folder = { [`${base}/t.dump.gz.d/other1.dump.gz`]: "x", [`${base}/t.dump.gz.d/globals.sql.gz`]: "x", [`${base}/t.dump.gz`]: "x" };
    const l = runInImage(folderScript(folder, legacy));
    expect(l.status).toBe(0);
    expect(l.stdout).toContain("MDBS=other1");

    // the collector: 100 lines with the PITR start point in the omitted middle; the excerpt is on stderr, the key lines on stdout
    const lines = Array.from({ length: 100 }, (_, i) => (i === 50 ? "pg_basebackup: write-ahead log start point: 0/4000028 on timeline 1" : `noise ${i}`)).join("\n");
    const bound = runInImage([BOUND_FN, `printf '%s\\n' '${lines}' | __tugra_bound 2>/tmp/err >/tmp/out`, `echo "OUT: $(cat /tmp/out)"`, `echo "ERR: $(grep -c . /tmp/err) $(grep -c 'lines omitted' /tmp/err)"`].join("\n"));
    expect(bound.status).toBe(0);
    expect(bound.stdout).toContain("OUT: pg_basebackup: write-ahead log start point: 0/4000028 on timeline 1");
    expect(bound.stdout).toMatch(/ERR: 61 1/); // 30 + the notice + 30

    // the watcher's progress parser: objects started, objects ended, the last count of the current one (a big count must stay an integer)
    const parser = stallWatchLines("/tmp/x.progress", 900, 1, { firstByteSec: 60 }).find((l) => l.includes("read -r __ns __ne __cur"))!;
    const w = runInImage(["printf '@start\\n140000 bytes copied\\n@end\\n@start\\n 5000000000 bytes (5.0 GB) copied\\r' > /tmp/x.progress", parser.trim(), `echo "$__ns $__ne $__cur"`].join("\n"));
    expect(w.stdout.trim()).toBe("2 1 5000000000");
  });
});
