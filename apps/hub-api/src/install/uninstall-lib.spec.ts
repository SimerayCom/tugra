import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../../../..");
const LIB = join(REPO_ROOT, "scripts/lib/uninstall.sh");
const INSTALL_SH = join(REPO_ROOT, "scripts/install.sh");

/**
 * A host with a Tugra stack, its proxy, an app Tugra deployed and a container of the owner's own. The docker shim keeps
 * containers ("name|project"), volumes ("name|project") and networks in files, and removes from them as asked.
 */
function host() {
  const dir = mkdtempSync(join(tmpdir(), "uninstall-"));
  const bin = join(dir, "bin");
  const root = join(dir, "root");
  mkdirSync(bin);
  mkdirSync(join(root, "etc/tugra"), { recursive: true });
  writeFileSync(join(root, "etc/tugra/host-facts.json"), "{}");
  const st = (f: string) => join(dir, f);
  writeFileSync(st("containers"), ["tugra-hub-api-1|tugra", "tugra-postgres-1|tugra", "tugra-agent-1|tugra", "tugra-proxy|", "tugra-error-page|", "tugra_app1|", "owners-own-db|"].join("\n") + "\n");
  writeFileSync(st("volumes"), ["tugra_tugra_pg|tugra", "tugra_tugra_redis|tugra", "app1-data|"].join("\n") + "\n");
  writeFileSync(st("networks"), "tugra-panel\nbridge\n");
  writeFileSync(st("calls"), "");
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "POSTGRES_PASSWORD=secret\n");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
D="${dir}"
echo "docker $*" >> "$D/calls"
case "$1" in
  info) exit 0 ;;
  ps) f="$*"
      case "$f" in
        *"label=com.docker.compose.project=tugra"*) awk -F'|' '$2=="tugra"{print $1}' "$D/containers" ;;
        *"name=^/tugra-proxy\\$"*"name=^/tugra-error-page\\$"*) awk -F'|' '$1=="tugra-proxy" || $1=="tugra-error-page"{print $1}' "$D/containers" ;;
        *"name=^/tugra-proxy\\$"*) awk -F'|' '$1=="tugra-proxy"{print $1}' "$D/containers" ;;
        *) cat "$D/containers" ;;
      esac; exit 0 ;;
  volume) case "$2" in
      ls) awk -F'|' '$2=="tugra"{print $1}' "$D/volumes" ;;
      rm) awk -F'|' -v n="$3" '$1!=n' "$D/volumes" > "$D/v.n"; mv "$D/v.n" "$D/volumes" ;;
    esac; exit 0 ;;
  network) case "$2" in
      ls) grep -x tugra-panel "$D/networks" || true ;;
      rm) grep -vx "$3" "$D/networks" > "$D/n.n"; mv "$D/n.n" "$D/networks" ;;
    esac; exit 0 ;;
  rm) shift; [ "$1" = "-f" ] && shift; awk -F'|' -v n="$1" '$1!=n' "$D/containers" > "$D/c.n"; mv "$D/c.n" "$D/containers"; exit 0 ;;
  compose) case "$*" in *" down"*) awk -F'|' '$2!="tugra"' "$D/containers" > "$D/c.n"; mv "$D/c.n" "$D/containers" ;; esac; exit 0 ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, UNINSTALL_FS_ROOT: root };
  const lib = (args: string, extra: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["-c", `. "${LIB}"; ENV_FILE="${envFile}"; COMPOSE_FILE="${join(REPO_ROOT, "deploy/docker-compose.yml")}"; tugra_uninstall ${args}`], {
      encoding: "utf8",
      env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };
  const names = (f: string) => readFileSync(st(f), "utf8").split("\n").filter(Boolean).map((l) => l.split("|")[0]);
  return { dir, root, envFile, env, lib, names, calls: () => readFileSync(st("calls"), "utf8"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("scripts/lib/uninstall.sh: install.sh --uninstall", () => {
  it("the plan names what goes and what stays; a dry run changes nothing", () => {
    const h = host();
    try {
      const r = h.lib("0 1");
      expect(r.code).toBe(0);
      for (const c of ["tugra-hub-api-1", "tugra-postgres-1", "tugra-agent-1", "tugra-proxy", "tugra-error-page"]) expect(r.out).toContain(`remove   container ${c}`);
      expect(r.out).toContain("remove   network   tugra-panel");
      expect(r.out).toContain("keep     volume    tugra_tugra_pg");
      expect(r.out).toContain(`keep     file      ${h.envFile}`);
      expect(r.out).toContain("keep     2 other container(s)");
      expect(h.calls()).not.toMatch(/docker (rm|volume rm|network rm|compose)/);
      expect(existsSync(join(h.root, "etc/tugra"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("with --yes: the stack, the proxy, the panel network and /etc/tugra go; the volumes, .env and every other container stay", () => {
    const h = host();
    try {
      const r = h.lib("0 0", { ASSUME_YES: "1" });
      expect(r.code).toBe(0);
      expect(h.names("containers").sort()).toEqual(["owners-own-db", "tugra_app1"]);
      expect(h.names("volumes").sort()).toEqual(["app1-data", "tugra_tugra_pg", "tugra_tugra_redis"]);
      expect(h.names("networks")).toEqual(["bridge"]);
      expect(existsSync(join(h.root, "etc/tugra"))).toBe(false);
      expect(existsSync(h.envFile)).toBe(true);
      expect(h.calls()).not.toMatch(/docker volume rm/);
      expect(h.calls()).not.toMatch(/docker rm( -f)? (tugra_app1|owners-own-db)/);
    } finally {
      h.cleanup();
    }
  });

  it("on a server made from an image: an unfinished first start does not install Tugra again", () => {
    const h = host();
    try {
      const state = join(h.root, "var/lib/tugra");
      mkdirSync(state, { recursive: true });
      h.lib("0 0", { ASSUME_YES: "1" });
      expect(existsSync(join(state, "first-boot.done"))).toBe(false);
      writeFileSync(join(state, "first-boot.started"), "");
      expect(h.lib("0 0", { ASSUME_YES: "1" }).code).toBe(0);
      expect(existsSync(join(state, "first-boot.done"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("with --delete-data --yes: the stack's volumes and .env go too, never another volume", () => {
    const h = host();
    try {
      const r = h.lib("1 0", { ASSUME_YES: "1" });
      expect(r.code).toBe(0);
      expect(h.names("volumes")).toEqual(["app1-data"]);
      expect(existsSync(h.envFile)).toBe(false);
      expect(h.names("containers").sort()).toEqual(["owners-own-db", "tugra_app1"]);
    } finally {
      h.cleanup();
    }
  });

  it("without --yes and without a terminal to ask on, nothing is changed", () => {
    const h = host();
    try {
      const r = h.lib("1 0");
      expect(r.code).toBe(1);
      expect(r.out).toContain("Nothing was changed: run again with --yes");
      expect(h.names("containers")).toHaveLength(7);
      expect(h.names("volumes")).toHaveLength(3);
      expect(existsSync(h.envFile)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("install.sh: --uninstall --yes removes the stack and touches nothing else the installer would (no banner, no .env write)", () => {
    const h = host();
    try {
      const before = readFileSync(h.envFile, "utf8");
      const r = spawnSync("bash", [INSTALL_SH, "--env-file", h.envFile, "--uninstall", "--yes"], { encoding: "utf8", env: { ...h.env, TUGRA_CHECKOUT_SYNC: "0" } });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Tugra was removed from this host.");
      expect(h.names("containers").sort()).toEqual(["owners-own-db", "tugra_app1"]);
      expect(readFileSync(h.envFile, "utf8")).toBe(before);
      expect(r.stdout).not.toContain("Checking requirements");
    } finally {
      h.cleanup();
    }
  });

  it("install.sh: --uninstall --dry-run prints the plan and changes nothing; --delete-data alone is refused", () => {
    const h = host();
    try {
      const r = spawnSync("bash", [INSTALL_SH, "--env-file", h.envFile, "--uninstall", "--dry-run"], { encoding: "utf8", env: h.env });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Tugra uninstall plan for this host:");
      expect(h.calls()).not.toMatch(/docker (rm|volume rm|network rm|compose)/);
      const bad = spawnSync("bash", [INSTALL_SH, "--env-file", h.envFile, "--delete-data"], { encoding: "utf8", env: h.env });
      expect(bad.status).toBe(1);
      expect(`${bad.stdout}${bad.stderr}`).toContain("--delete-data only goes with --uninstall");
    } finally {
      h.cleanup();
    }
  });
});
