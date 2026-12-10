import { spawnSync } from "node:child_process";
import { BACKUP_HELPER_IMAGE } from "../volume-backups/volume-backup-script";
import { PORTS_END_MARKER, PORTS_INNER_SH, PROC_TCP_PORTS_AWK } from "../app-moves/app-move-scripts";
import { judgePorts } from "./db-move-ports";

/**
 * Matrix row 12 for real: a port something listens on at the target (unknown to Tugra) is a conflict. The listing the preflight runs on the target
 * (`PORTS_INNER_SH`, the helper image on the host network: BusyBox netstat) and the agent image's fallback (`/proc/net/tcp` with mawk) are run against a
 * REAL listener, and what they list decides the database's port. Runs where Docker is available; throwaway containers only (--rm), nothing published.
 */
const have = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const PORT = 47000 + (process.pid % 1000);
/** A public image whose default awk is mawk, like the agent image (Debian bookworm), so the fallback runs the same on CI. */
const MAWK_IMAGE = "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
const sh = (args: string[]) => spawnSync("docker", args, { encoding: "utf8" });

(have ? describe : describe.skip)("a port that something listens on at the target is a conflict (row 12, real listener)", () => {
  jest.setTimeout(120_000);
  const listener = `tugra-test-r12-${process.pid}`;
  beforeAll(() => {
    // a real TCP listener in the host network namespace (the one the probe reads), from the same helper image
    const r = sh(["run", "-d", "--rm", "--name", listener, "--network", "host", BACKUP_HELPER_IMAGE, "nc", "-lk", "-p", String(PORT), "-e", "cat"]);
    if (r.status !== 0) throw new Error(`listener failed: ${r.stderr}`);
    for (let i = 0; i < 30; i++) {
      if (sh(["run", "--rm", "--network", "host", BACKUP_HELPER_IMAGE, "sh", "-c", `netstat -tln | grep -q ":${PORT} "`]).status === 0) return;
      spawnSync("sleep", ["0.5"]);
    }
    throw new Error("the listener did not come up");
  });
  afterAll(() => sh(["rm", "-f", listener]));

  const portsOf = (out: string): number[] | null => (out.includes(PORTS_END_MARKER) ? out.split("\n").map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number) : null);

  it("the helper's listing (BusyBox netstat on the host network) names the port, and the database that wanted it gets a conflict and a free port", () => {
    const r = sh(["run", "--rm", "--network", "host", BACKUP_HELPER_IMAGE, "sh", "-c", PORTS_INNER_SH]);
    const ports = portsOf(r.stdout);
    expect(ports).not.toBeNull();
    expect(ports).toContain(PORT);
    const v = judgePorts({ dbs: [{ id: "d1", name: "main", hostPort: PORT }], taken: new Set(ports!), appPorts: new Set(), choices: {}, range: { min: 20000, max: 20100 } });
    expect(v.blockers).toEqual([{ code: "db_port_conflict", ref: "main", codes: [String(PORT)] }]);
    expect(v.infos[0]).toMatchObject({ conflict: true, suggestedPort: 20000 });
  });

  it("the agent image's fallback (no netstat: /proc/net/tcp read with mawk) names the same port", () => {
    const r = sh(["run", "--rm", "--network", "host", MAWK_IMAGE, "sh", "-c", `cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | mawk '${PROC_TCP_PORTS_AWK}'`]);
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").map(Number)).toContain(PORT);
  });

  it("a port nothing listens on is free: no conflict", () => {
    const ports = portsOf(sh(["run", "--rm", "--network", "host", BACKUP_HELPER_IMAGE, "sh", "-c", PORTS_INNER_SH]).stdout)!;
    const free = 46999 - (process.pid % 1000);
    expect(ports).not.toContain(free);
    expect(judgePorts({ dbs: [{ id: "d1", name: "main", hostPort: free }], taken: new Set(ports), appPorts: new Set(), choices: {}, range: { min: 20000, max: 20100 } }).blockers).toEqual([]);
  });
});
