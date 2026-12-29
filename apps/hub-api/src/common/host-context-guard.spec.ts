import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Lint-style guard over the script builders (the same bug class has been hit four times: the web terminal, the in-place probes, the
 * dark probe, the cleanup scan).
 *
 * A hub script sent through the agent runs as `bash -c` INSIDE the agent's container: 127.0.0.1 / localhost there is the agent, the
 * proxy's bridge is isolated, and the host's files, processes and tools (/data/coolify, /var/lib/docker, /etc/logrotate.d,
 * /proc/net, systemctl, apt-get ...) are not visible. So a source file that builds a script AND names one of those things must say
 * how the script gets to the host. This spec fails for a file that is not in {@link REVIEWED}, with what to do; and for every
 * reviewed file it checks that the way it names is really there (the helper's name in the file or in the named callers).
 *
 * How a script reaches the host (`how`):
 *  - "host-namespaces": `onHostNamespaces` / `hostNamespaces: true` / `wrapHostExec` (nsenter into PID 1): host files, processes, tools
 *  - "host-network":    `onHostNetwork` / `hostNetwork: true`: the box's own :443 and the proxy's bridge address
 *  - "helper":          the script itself starts a throwaway container (`--network host`, `--mount type=bind`, `--privileged`) of the agent's image
 *  - "daemon":          only docker commands; the path/host names are resolved by the DAEMON (a `-v`/`--mount` source, `docker volume create`, a label)
 *  - "inside":          the name is something inside another container (`docker exec ... mysql -h127.0.0.1`), or the agent's own mount (/etc/tugra)
 *  - "operator":        not run by the agent's shell: the operator's host, an ssh session, a migrator container, or the hub itself
 */
type How = "host-namespaces" | "host-network" | "helper" | "daemon" | "inside" | "operator";
interface Reviewed {
  how: How;
  /** For host-namespaces / host-network: the files that send the script (they must name the wrapper). Default: the file itself. */
  via?: string[];
  why: string;
}

const REVIEWED: Record<string, Reviewed> = {
  "backups/binlog.ts": { how: "inside", why: "127.0.0.1 is the database server's own container (docker exec); /etc/tugra is the agent's own mount" },
  "backups/oplog.ts": { how: "inside", why: "/proc/1/comm is the first process of the database's own container (docker exec)" },
  "deploy/compose-subnets.ts": { how: "helper", why: "its own --network host container of the agent image, which prints the server's /proc/net/route" },
  "deploy/private-images.ts": { how: "daemon", why: "docker commands and the engine API on the docker socket; `localhost` is only compared with the registry host in an image name" },
  "deploy/health-diagnosis.ts": { how: "inside", why: "/proc/net/tcp is the new version's own: a container on its network (`--network container:`) prints it; 127.0.0.1 is only in the text of the message" },
  "server-ops/ssh-kex-script.ts": { how: "host-namespaces", why: "sshd's configuration, systemctl and journalctl are the host's: all four commands go through wrapHostExec, so 127.0.0.1 is the server itself" },
  "server-ops/crypto-inventory-script.ts": { how: "host-namespaces", why: "sshd's configuration, its host keys and the proxy's ACME store are read on the host through wrapHostExec" },
  "server-ops/patch-script.ts": { how: "host-namespaces", why: "wrapHostExec: the package manager runs on the host through nsenter" },
  "server-ops/reboot-script.ts": { how: "helper", why: "its own --network host helper container of the agent image, then systemd-run on the host" },
  "server-ops/reboot.service.ts": { how: "inside", why: "message text only" },
  "applications/applications.service.ts": { how: "inside", why: "message text only: the open compose port warning suggests a `127.0.0.1:` binding in the deploy log; nothing is run with it" },
  "server-ops/patch.service.ts": { how: "host-namespaces", why: "the guarded-service listing and restart (systemctl) go through wrapHostExec" },
  "server-ops/cleanup-script.ts": { how: "host-namespaces", via: ["server-ops/cleanup-runner.service.ts"], why: "buildJournalVacuumScript (journalctl) is sent through onHostNamespaces by the cleanup runner; the docker prune steps need only the socket" },
  "server-ops/proxy-ops.service.ts": { how: "inside", why: "docker commands and /etc/tugra (the agent's own mount)" },
  "install/migrator-install-script.ts": { how: "helper", why: "migrator.sh: runs on the source host, or in the agent's container where acme_ok asks the daemon (throwaway container, --mount bind)" },
  "install/host-facts-sh.ts": { how: "operator", why: "captured by the installer on the host, before the agent container starts (the agent only reports the file)" },
  "install/agent-install-script.ts": { how: "operator", why: "the installer runs on the host, as root, from the operator's shell" },
  "importer/safe-db-scripts.ts": { how: "inside", why: "clickhouse client inside the database container" },
  "migration-runs/steps/data/verify/db-stats.ts": { how: "inside", why: "`docker exec ... -h127.0.0.1` inside the database container" },
  "migration-runs/steps/data/source-control/host-loop-script.ts": { how: "operator", why: "the host loop is pasted by the operator / run over ssh; 127.0.0.1 only classifies a source address" },
  "migration-runs/steps/data/inventory/inventory-script.ts": { how: "operator", why: "`migrator.sh --inventory` over the host loop's ssh, never the agent's shell" },
  "deploy/build-cap.ts": { how: "host-namespaces", why: "the build cap reads /proc/meminfo and the slice's cgroup and runs systemctl on the host through onHostNamespaces" },
  "deploy/compose-adopt.ts": { how: "helper", why: "the compose is read in a helper container of the agent image; /data/coolify is a path rule, not a read" },
  "deploy/deploy-script.ts": { how: "daemon", why: "deploy scripts talk to docker; the access-log rotation is the agent's (traffic/rotate.go), the http probe runs in a --network host container" },
  "agent-gateway/agent-ws.server.ts": { how: "operator", why: "hub-side URL parsing" },
  "pm2-move/pm2-script.ts": { how: "helper", why: "the port and HTTP probes run in `--network host` containers" },
  "app-moves/app-move-scripts.ts": { how: "helper", why: "df / ports / host paths are measured in host-view containers (--mount bind, --network host, --entrypoint named)" },
  "common/host-exec.ts": { how: "host-namespaces", why: "the helper itself" },
  "app-moves/move-domain-cert.ts": { how: "host-network", why: "the served-certificate probe dials the box's own :443; it is sent through onHostNetwork" },
  "app-moves/move-preflight-probe.ts": { how: "helper", why: "the docker root and the staging root are measured in a throwaway container of the agent image with a read-only --mount bind of each path; without that image the agent's own df sees the docker root's backing disk" },
  "app-moves/move-preflight.service.ts": { how: "operator", why: "`localhost/` is matched hub-side on image names (a Tugra-local image is not asked of a registry), not an address" },
  "backups/mysql-move.ts": { how: "inside", why: "`docker exec ... mysql --protocol=TCP -h127.0.0.1` inside the database container" },
  "project-moves/db-consistency-mysql.ts": { how: "inside", why: "`docker exec ... mysql -h127.0.0.1` inside the database container" },
  "project-moves/db-fence-other.ts": { how: "inside", why: "the MySQL / MariaDB, MongoDB and Redis fences run through `docker exec` inside the database container" },
  "project-moves/db-move-preflight-other.ts": { how: "inside", why: "`docker exec ... -h127.0.0.1` inside the database container" },
  "project-moves/pg-fence-script.ts": { how: "inside", why: "the pg_hba fence and its check run through `docker exec` inside the PostgreSQL container (127.0.0.1 is the server's own listen address there)" },
  "cutover/cutover-scripts.ts": {
    how: "host-network",
    via: ["cutover/cutover.service.ts", "migration-runs/steps/cutover/swap-runtime.ts"],
    why: "the loopback probe dials the box's :443: both callers send it on the host network",
  },
  "image-carry/image-carry.service.ts": { how: "daemon", why: "`localhost/tugra-exact/...` is the name of Tugra's local image tags, not an address; the image is read and written with docker save / docker load through the daemon, its parts through the hub relay" },
  "object-migrations/obj-scripts.ts": { how: "helper", why: "mc runs in helper containers; the docker root is measured with a --mount bind" },
  "applications/panel-domain.service.ts": { how: "operator", why: "hub-side hostname check" },
  "applications/port-allocator.service.ts": { how: "host-network", why: "the listening-port probe reads the HOST's /proc/net/tcp on the host network" },
  "coolify-inplace/inplace-scripts.ts": {
    how: "host-network",
    via: ["coolify-inplace/coolify-inplace.service.ts", "coolify-inplace/inplace-world.service.ts"],
    why: "probes and certificate checks run on the host network; the fallback install reads Coolify's acme.json in the host namespaces",
  },
  "coolify-inplace/inplace-guard.ts": {
    how: "inside",
    why: "the live-client reads run with `docker exec` inside each database container (127.0.0.1 / localhost only leave its own sessions out); the census and the pins are docker commands; the guard is its own container with the docker socket",
  },
  "coolify-inplace/proxy-dynamic.ts": {
    how: "host-namespaces",
    via: ["coolify-inplace/coolify-inplace.service.ts"],
    why: "Coolify's proxy files (/data/coolify/proxy) are read and its catch-all file is written in the host namespaces",
  },
  "migration-runs/steps/cutover/stale-dns-forward.ts": {
    how: "host-namespaces",
    why: "the DNS forward (iptables / the host's own listener) is installed and removed in the host namespaces: `hostNamespaces: true` on both execs",
  },
  "coolify-inplace/inplace-service-scripts.ts": { how: "daemon", why: "host folders are tested through the daemon (tugra_host_test), volumes are created by it" },
  "coolify-cleanup/coolify-cleanup.service.ts": { how: "host-namespaces", why: "/data/coolify is listed, packed and removed through onHostNamespaces; only the upload of the packed file runs in the agent's own container (it carries the storage keys)" },
  "coolify-cleanup/remnant-scan.ts": { how: "host-namespaces", via: ["coolify-cleanup/coolify-cleanup.service.ts"], why: "/data/coolify is read in the host namespaces" },
  "coolify-cleanup/remnant-remove.ts": { how: "host-namespaces", via: ["coolify-cleanup/coolify-cleanup.service.ts"], why: "/data/coolify is removed in the host namespaces" },
  "coolify-cleanup/retire-key-scripts.ts": { how: "host-namespaces", via: ["coolify-cleanup/coolify-retire.service.ts"], why: "/root/.ssh/authorized_keys and sshd on the server, and Coolify's keys in /data/coolify on the Coolify host, are the hosts' own" },
  "coolify-cleanup/retire-scripts.ts": { how: "host-namespaces", via: ["coolify-cleanup/coolify-retire.service.ts"], why: "Coolify's database container and /data/coolify are read, backed up and archived in the host namespaces" },
  "backups/drill-room.ts": { how: "helper", why: "the docker root and each mount of the database are measured in throwaway containers with a read-only --mount bind; without an image for them the agent's own df sees the docker root's backing disk, and /proc/meminfo is the server's in every container" },
  "backups/backup-script.ts": { how: "inside", why: "`docker exec` into the database container" },
  "server-ops/cleanup-preview.ts": {
    how: "host-namespaces",
    via: ["server-ops/cleanup-runner.service.ts"],
    why: "the journal's size (journalctl) is read in the host namespaces; the rest of the preview is docker commands",
  },
  "image-scan/packages.ts": { how: "daemon", why: "/etc/os-release is the image's own file: it is copied out of the container with docker cp, never read from the host" },
  "migration-runs/steps/cutover/dark-probe.ts": {
    how: "host-network",
    via: ["migration-runs/steps/cutover/tls-preissue.handler.ts"],
    why: "the proxy's bridge address is reachable from the host network only",
  },
};

const HOST_ONLY =
  /127\.0\.0\.1|\blocalhost\b|\/data\/coolify|\/var\/lib\/docker\b|\/etc\/logrotate\.d|\/proc\/(?:net|1)\b|\/etc\/os-release|\bsystemctl\b|\bjournalctl\b|\bufw\b|\biptables\b|\bapt-get\b|\bss -ltn/;
const BUILDS_SCRIPT = /sendCommand\(|\bbuild\w*Script\b|\bdocker (?:run|exec|inspect|ps)\b|\bcommand -v\b/;
const WRAPPER: Record<"host-namespaces" | "host-network", RegExp> = {
  "host-namespaces": /onHostNamespaces|hostNamespaces:\s*true|wrapHostExec|nsenter -t 1/,
  "host-network": /onHostNetwork|hostNetwork:\s*true|withHostContext|--network host/,
};

const SRC = join(__dirname, "..");

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "testing" || name === "node_modules") continue;
      sources(p, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".spec.ts") && !name.endsWith(".d.ts") && !/-box\.ts$/.test(name)) out.push(p);
  }
  return out;
}

/** The code without comments (block, line and JSDoc lines): a mention in a comment is not a script. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
}

const files = sources(SRC).map((p) => ({ rel: relative(SRC, p), code: code(readFileSync(p, "utf8")) }));
const flagged = files.filter((f) => BUILDS_SCRIPT.test(f.code) && HOST_ONLY.test(f.code));

describe("host context guard: a script that names the host must reach the host", () => {
  it("every source file that builds a script and names 127.0.0.1/localhost or a host path is reviewed", () => {
    const unknown = flagged.filter((f) => !(f.rel in REVIEWED)).map((f) => f.rel);
    if (unknown.length > 0) {
      throw new Error(
        `These files build agent scripts and name 127.0.0.1 / localhost / a host path or tool, but are not reviewed:\n  ${unknown.join("\n  ")}\n` +
          "The agent runs scripts as `bash -c` INSIDE its container (default bridge, only /etc/tugra + the docker socket): there 127.0.0.1 is the agent, " +
          "other bridges are isolated and the host's files and processes are invisible. Send the script through common/host-exec " +
          "(onHostNetwork / onHostNamespaces, or the `hostNetwork` / `hostNamespaces` flag of the exec layer), or test through the daemon, " +
          "then add the file to REVIEWED in this spec with how and why.",
      );
    }
  });

  it("no reviewed entry is stale (the file still exists)", () => {
    const known = new Set(files.map((f) => f.rel));
    expect(Object.keys(REVIEWED).filter((rel) => !known.has(rel))).toEqual([]);
  });

  it("a file reviewed as host-network / host-namespaces really sends through the wrapper (the file itself or the callers it names)", () => {
    const byRel = new Map(files.map((f) => [f.rel, f.code]));
    const bad: string[] = [];
    for (const [rel, r] of Object.entries(REVIEWED)) {
      if (r.how !== "host-namespaces" && r.how !== "host-network") continue;
      for (const sender of r.via ?? [rel]) {
        const text = byRel.get(sender);
        if (text === undefined) bad.push(`${rel}: sender ${sender} does not exist`);
        else if (!WRAPPER[r.how].test(text)) bad.push(`${rel}: ${sender} does not use a ${r.how} wrapper`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("the helper-container entries really start a container of the agent's image with the host view they claim", () => {
    const byRel = new Map(files.map((f) => [f.rel, f.code]));
    const bad = Object.entries(REVIEWED)
      .filter(([, r]) => r.how === "helper")
      .filter(([rel]) => !/--network host|--mount|--privileged|--pid[= ]host|docker run/.test(byRel.get(rel) ?? ""))
      .map(([rel]) => rel);
    expect(bad).toEqual([]);
  });

  it("every agent-image helper run names its --entrypoint (the image's own entrypoint is tugra-agent)", () => {
    // Static form of the app-move bug: `docker run ... "$HI" sh -c` ran `tugra-agent sh -c`. A run of the agent image (the $HI / $IMG / $TUGRA_AGENT_IMAGE
    // variable) in the builders of the move probe must carry --entrypoint.
    const probe = readFileSync(join(SRC, "app-moves/app-move-scripts.ts"), "utf8");
    const runs = probe.split("\n").filter((l) => /docker run/.test(l) && /"\$HI"/.test(l));
    expect(runs.length).toBeGreaterThan(0);
    for (const l of runs) expect(l).toMatch(/--entrypoint/);
  });
});
