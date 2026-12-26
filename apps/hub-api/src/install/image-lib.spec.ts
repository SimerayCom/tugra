import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../../../..");
const VERSION = "0.2.0";
const PROXY = `traefik:v3.7.16@sha256:${"a".repeat(64)}`;
const HUB = `ghcr.io/simeraycom/tugra-hub:${VERSION}`;

/**
 * A build server: the checkout of a release (a real git repository, so `git status` is real), the paths the script touches under
 * `root`, and shims for the commands of the host. install.sh is a stand-in that writes a .env the way the real one does.
 */
function host() {
  const dir = mkdtempSync(join(tmpdir(), "tugra-image-"));
  const repo = join(dir, "tugra");
  const root = join(dir, "root");
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  const put = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, mode);
  };
  writeFileSync(calls, "");
  mkdirSync(join(repo, "scripts/lib"), { recursive: true });
  for (const f of ["image.sh", "docker.sh"]) copyFileSync(join(REPO_ROOT, "scripts/lib", f), join(repo, "scripts/lib", f));
  put(join(repo, ".gitignore"), ".env\n.env.*\n/backups/\n");
  put(join(repo, "deploy/docker-compose.yml"), "services: {}\n");
  put(
    join(repo, "scripts/install.sh"),
    `#!/bin/bash
echo "install.sh version=$TUGRA_VERSION args=$*" >> "${calls}"
E="$(cd "$(dirname "$0")/.." && pwd)/.env"
echo "install.sh sees $(grep -cE '^(HUB|WEB)_PUBLIC_URL=' "$E" 2>/dev/null || true) addresses" >> "${calls}"
[ -f "$E" ] || (umask 077; printf 'PANEL_IP_ROUTE=1\\nTUGRA_VERSION=%s\\nSETUP_CODE=%s\\n' "$TUGRA_VERSION" "$(openssl rand -hex 16)" > "$E")
grep -q '^HUB_PUBLIC_URL=' "$E" || printf 'HUB_PUBLIC_URL=http://203.0.113.7\\nWEB_PUBLIC_URL=http://203.0.113.7\\n' >> "$E"
echo "SAVE THIS: $(grep '^SETUP_CODE=' "$E" | cut -d= -f2)"
exit "\${SHIM_INSTALL_RC:-0}"
`,
    0o755,
  );
  const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/SimerayCom/tugra.git");
  git("add", "-A");
  git("commit", "-qm", "release");

  put(join(root, "etc/os-release"), 'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n');
  put(join(root, "etc/shadow"), "root:*:20000:0:99999:7:::\nubuntu:!:20000:0:99999:7:::\n");
  put(join(root, "etc/machine-id"), "0123456789abcdef0123456789abcdef\n");
  mkdirSync(join(root, "root"), { recursive: true });
  mkdirSync(join(root, "home/ubuntu"), { recursive: true });

  const shim = (name: string, body: string) => put(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`, 0o755);
  shim("apt-get", 'exit "${SHIM_APT_RC:-0}"');
  shim("cloud-init", "exit 0");
  shim("ufw", "exit 0");
  shim("sshd", 'echo "port ${SHIM_SSH_PORT:-22}"');
  shim("systemctl", 'case "$1" in is-failed) exit "${SHIM_IS_FAILED:-1}" ;; esac; exit 0');
  shim("ip", 'echo "${SHIM_ROUTE-default via 203.0.113.1 dev eth0}"');
  shim("sleep", "exit 0");
  shim("curl", 'printf "%s" "${SHIM_STATUS:-}"; [ -n "${SHIM_STATUS:-}" ]');
  shim(
    "docker",
    `case "$*" in
  "ps -aq") printf '%s' "\${SHIM_CONTAINERS:-}" ;;
  *"config --images"*) printf 'postgres:16-alpine\\nghcr.io/simeraycom/tugra-hub:%s\\n' "$TUGRA_VERSION" ;;
  run*print-proxy-setup*) printf 'docker run -d --name tugra-proxy ${PROXY}\\n' ;;
  pull*) [ "$2" != "\${SHIM_PULL_FAIL:-}" ] ;;
esac`,
  );
  const run = (cmd: string, env: Record<string, string> = {}) => {
    const r = spawnSync("bash", [join(repo, "scripts/lib/image.sh"), ...cmd.split(" ")], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TUGRA_IMAGE_ROOT: root, TUGRA_IMAGE_IP_TRIES: "2", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };
  return {
    repo,
    root,
    run,
    put,
    calls: () => readFileSync(calls, "utf8"),
    at: (p: string) => join(root, p),
    env: () => readFileSync(join(repo, ".env"), "utf8"),
    prepare: () => run("prepare", { TUGRA_VERSION: VERSION }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
type Host = ReturnType<typeof host>;

/** What a build server has of its own after an operator worked on it. */
function used(h: Host): void {
  h.put(h.at("etc/ssh/ssh_host_ed25519_key"), "HOST KEY");
  h.put(h.at("etc/ssh/ssh_host_ed25519_key.pub"), "ssh-ed25519 AAAA");
  h.put(h.at("root/.ssh/authorized_keys"), "ssh-ed25519 AAAA operator");
  h.put(h.at("home/ubuntu/.ssh/authorized_keys"), "ssh-ed25519 AAAA operator");
  h.put(h.at("root/.bash_history"), "export TOKEN=abc\n");
  h.put(h.at("var/lib/docker/engine-id"), "11111111-2222");
  h.put(h.at("var/lib/systemd/random-seed"), "seed");
  h.put(h.at("var/lib/cloud/instances/i-1/user-data.txt"), "password: x");
  h.put(h.at("var/lib/cloud/scripts/per-instance/010-provider"), "#!/bin/sh\n", 0o755);
  h.put(h.at("var/log/auth.log"), "sign in from 198.51.100.9\n");
  h.put(h.at("var/log/auth.log.1"), "older\n");
  h.put(h.at("tmp/notes"), "x");
}

describe("scripts/lib/image.sh: a server image with Tugra on it", () => {
  let h: Host;
  beforeEach(() => {
    h = host();
  });
  afterEach(() => h.cleanup());

  describe("prepare", () => {
    it("pulls this release's images and the proxy's, opens SSH, 80 and 443, and enables the first start, without installing Tugra", () => {
      const r = h.prepare();
      expect(r.out).toContain("Ready.");
      expect(r.code).toBe(0);
      const calls = h.calls();
      for (const ref of ["postgres:16-alpine", HUB, PROXY]) expect(calls).toContain(`docker pull ${ref}\n`);
      for (const p of [22, 80, 443]) expect(calls).toContain(`ufw allow ${p}/tcp\n`);
      expect(calls).toContain("ufw --force enable\n");
      expect(calls).toContain("systemctl enable tugra-first-boot.service\n");
      expect(calls).not.toContain("install.sh");
      expect(existsSync(join(h.repo, ".env"))).toBe(false);
      expect(readFileSync(h.at("var/lib/tugra/image-version"), "utf8")).toBe(`${VERSION}\n`);
      const unit = readFileSync(h.at("etc/systemd/system/tugra-first-boot.service"), "utf8");
      expect(unit).toContain(`ExecStart=/usr/bin/env bash "${h.repo}/scripts/lib/image.sh" first-boot`);
      expect(unit).toContain("Type=exec\n"); // oneshot would hold back multi-user.target, and cloud-init's last stage with it
      expect(unit).toContain("ConditionPathExists=!/var/lib/tugra/first-boot.done");
      expect(statSync(h.at("etc/update-motd.d/99-tugra")).mode & 0o777).toBe(0o755);
    });

    it("keeps SSH open on the port sshd really listens on", () => {
      h.run("prepare", { TUGRA_VERSION: VERSION, SHIM_SSH_PORT: "2222" });
      expect(h.calls()).toContain("ufw allow 2222/tcp\n");
    });

    it("refuses anything that is not a release, and a server that already ran something, before it changes anything", () => {
      expect(h.run("prepare").out).toContain("made from a release");
      expect(h.run("prepare", { TUGRA_VERSION: "main" }).code).toBe(1);
      h.put(join(h.repo, ".env"), "SETUP_CODE=x\n");
      expect(h.prepare().out).toContain("Its secrets would be in every server");
      rmSync(join(h.repo, ".env"));
      mkdirSync(h.at("var/lib/docker/volumes/tugra_tugra_pg"), { recursive: true });
      expect(h.prepare().out).toContain("already has containers or volumes");
      rmSync(h.at("var/lib/docker"), { recursive: true });
      expect(h.run("prepare", { TUGRA_VERSION: VERSION, SHIM_CONTAINERS: "f00d" }).out).toContain("already has containers or volumes");
      h.put(h.at("etc/tugra/host-facts.json"), "{}");
      expect(h.prepare().out).toContain("was installed on this server");
      rmSync(h.at("etc/tugra"), { recursive: true });
      h.put(h.at("etc/os-release"), 'ID=fedora\nVERSION_ID="41"\n');
      expect(h.prepare().code).toBe(1);
      expect(h.calls()).not.toMatch(/apt-get|docker pull|ufw|systemctl/);
      expect(existsSync(h.at("etc/systemd/system/tugra-first-boot.service"))).toBe(false);
    });

    it("stops when an image cannot be pulled: the service is not enabled", () => {
      expect(h.run("prepare", { TUGRA_VERSION: VERSION, SHIM_PULL_FAIL: HUB }).out).toContain(`could not pull ${HUB}`);
      expect(h.calls()).not.toContain("systemctl enable");
    });
  });

  describe("seal and check", () => {
    it("removes what is the build server's own, keeps the provider's scripts, and the check then passes", () => {
      h.prepare();
      used(h);
      expect(h.run("check").code).toBe(1);
      const r = h.run("seal --yes");
      expect(r.out).toContain("Nothing of the build server is left in the image.");
      expect(r.code).toBe(0);
      expect(readdirSync(h.at("etc/ssh"))).toEqual([]);
      for (const gone of ["root/.ssh/authorized_keys", "home/ubuntu/.ssh/authorized_keys", "root/.bash_history", "var/lib/docker/engine-id", "var/lib/systemd/random-seed", "var/lib/cloud/instances/i-1", "var/log/auth.log.1", "tmp/notes"]) {
        expect({ gone, there: existsSync(h.at(gone)) }).toEqual({ gone, there: false });
      }
      expect(readFileSync(h.at("etc/machine-id"), "utf8")).toBe("");
      expect(readFileSync(h.at("var/log/auth.log"), "utf8")).toBe("");
      expect(existsSync(h.at("var/lib/cloud/scripts/per-instance/010-provider"))).toBe(true);
      expect(h.calls()).toContain("systemctl stop docker.socket docker.service");
      expect(h.run("check").code).toBe(0);
    });

    it("without --yes and without a terminal it changes nothing", () => {
      h.prepare();
      used(h);
      const r = h.run("seal");
      expect(r.code).toBe(1);
      expect(existsSync(h.at("root/.ssh/authorized_keys"))).toBe(true);
      expect(existsSync(h.at("etc/ssh/ssh_host_ed25519_key"))).toBe(true);
    });

    // Each of these would be the same on every server made from the image.
    const shared: [string, (x: Host) => void, string][] = [
      ["a .env", (x) => x.put(join(x.repo, ".env"), "POSTGRES_PASSWORD=x\n"), ".env"],
      ["a copy of a .env", (x) => x.put(join(x.repo, ".env.bak"), "POSTGRES_PASSWORD=x\n"), ".env.bak"],
      ["a database dump", (x) => x.put(join(x.repo, "backups/hub.dump"), "x"), "backups/"],
      ["an edited script", (x) => x.put(join(x.repo, "scripts/install.sh"), "echo\n"), "scripts/install.sh"],
      ["a token in the git address", (x) => void spawnSync("git", ["-C", x.repo, "remote", "set-url", "origin", "https://me:tok@example.com/t.git"]), "git address"],
      ["a Docker volume", (x) => void mkdirSync(x.at("var/lib/docker/volumes/db"), { recursive: true }), "containers or volumes"],
      ["a private key", (x) => x.put(x.at("root/.ssh/id_ed25519"), "KEY"), "/root/.ssh/id_ed25519"],
      ["a registry sign-in", (x) => x.put(x.at("root/.docker/config.json"), "{}"), "/root/.docker/config.json"],
      ["a root password", (x) => x.put(x.at("etc/shadow"), "root:$6$salt$hash:20000::::::\n"), "for: root "],
      ["the password of a locked account", (x) => x.put(x.at("etc/shadow"), "root:*:1::::::\nubuntu:!$6$salt$hash:1::::::\n"), "for: ubuntu "],
      ["an account that asks for no password", (x) => x.put(x.at("etc/shadow"), "root:*:1::::::\nubuntu::1::::::\n"), "for: ubuntu "],
      ["the marker of a first start", (x) => x.put(x.at("var/lib/tugra/first-boot.started"), ""), "first-boot.started"],
    ];
    it.each(shared)("%s: the check fails and names it, and seal does not go ahead", (_name, add, says) => {
      h.prepare();
      h.put(h.at("root/.ssh/authorized_keys"), "ssh-ed25519 AAAA operator");
      add(h);
      const check = h.run("check");
      expect(check.code).toBe(1);
      expect(check.out).toContain(says);
      expect(check.out).not.toMatch(/tok@|\$6\$|POSTGRES_PASSWORD/);
      expect(h.run("seal --yes").code).toBe(1);
      expect(existsSync(h.at("root/.ssh/authorized_keys"))).toBe(true);
    });

    it("never touches a server where Tugra runs", () => {
      h.prepare();
      used(h);
      expect(h.run("first-boot").code).toBe(0);
      const r = h.run("seal --yes");
      expect(r.out).toContain("not a build server");
      expect(existsSync(h.at("root/.ssh/authorized_keys"))).toBe(true);
      expect(h.calls()).not.toContain("systemctl stop");
    });
  });

  describe("first start", () => {
    beforeEach(() => {
      h.prepare();
      h.run("seal --yes");
    });

    it("installs the release of the image once, and leaves the secrets to the installer of each server", () => {
      expect(h.run("first-boot").code).toBe(0);
      expect(h.calls()).toContain(`install.sh version=${VERSION} args=\n`);
      expect(h.run("first-boot").out).toContain("already installed");
      expect(h.calls().match(/install\.sh version/g)).toHaveLength(1);
      const other = host();
      try {
        other.prepare();
        other.run("first-boot");
        expect(other.env()).toMatch(/SETUP_CODE=[0-9a-f]{32}/);
        expect(other.env()).not.toBe(h.env());
      } finally {
        other.cleanup();
      }
    });

    it("refuses a .env that came with the image and starts nothing", () => {
      h.put(join(h.repo, ".env"), "SETUP_CODE=shared\n");
      const r = h.run("first-boot");
      expect(r.code).toBe(1);
      expect(r.out).toContain("already in the image");
      expect(h.calls()).not.toContain("install.sh");
    });

    it("a failed run is tried again: the secrets stay, the plain address is decided again", () => {
      expect(h.run("first-boot", { SHIM_INSTALL_RC: "1" }).code).toBe(1);
      expect(existsSync(h.at("var/lib/tugra/first-boot.done"))).toBe(false);
      const secret = /SETUP_CODE=\w+/.exec(h.env())![0];
      h.put(join(h.repo, ".env"), h.env().replace(/203\.0\.113\.7/g, "172.17.0.1"), 0o600);
      expect(h.run("first-boot").code).toBe(0);
      expect(h.calls().match(/install\.sh sees \S* addresses/g)).toEqual(["install.sh sees  addresses", "install.sh sees 0 addresses"]);
      expect(h.env()).toContain(secret);
      expect(h.env()).toContain("HUB_PUBLIC_URL=http://203.0.113.7\n");
      expect(statSync(join(h.repo, ".env")).mode & 0o777).toBe(0o600);
    });

    it("a second run keeps a domain set by hand and never goes back to the image's release", () => {
      h.run("first-boot", { SHIM_INSTALL_RC: "1" });
      h.put(join(h.repo, ".env"), "PANEL_IP_ROUTE=0\nHUB_PUBLIC_URL=https://panel.example.com\nWEB_PUBLIC_URL=https://panel.example.com\nTUGRA_VERSION=0.3.1\nSETUP_CODE=abc\n");
      expect(h.run("first-boot").code).toBe(0);
      expect(h.calls()).toContain("install.sh version=0.3.1 args=\n");
      expect(h.calls()).toContain("install.sh sees 2 addresses");
      expect(h.env()).toContain("HUB_PUBLIC_URL=https://panel.example.com\n");
    });

    it("waits for the network instead of installing with the address of Docker's bridge, and says so in the log", () => {
      const r = h.run("first-boot", { SHIM_ROUTE: "" });
      expect(r.code).toBe(1);
      expect(readFileSync(h.at("var/log/tugra-first-boot.log"), "utf8")).toContain("no IPv4 route yet");
      expect(h.calls()).not.toContain("install.sh");
    });

    it("the setup code is only in .env: not in the log, the service's output or the login message", () => {
      const r = h.run("first-boot");
      const code = /SETUP_CODE=(\w+)/.exec(h.env())![1];
      const log = h.at("var/log/tugra-first-boot.log");
      expect(readFileSync(log, "utf8")).toContain("SAVE THIS: (run: image.sh info)");
      expect(statSync(log).mode & 0o777).toBe(0o600);
      const motd = h.run("motd");
      expect(motd.out).toContain("Tugra panel: http://203.0.113.7");
      expect(motd.out).toContain("image.sh info");
      for (const text of [r.out, readFileSync(log, "utf8"), motd.out]) expect(text).not.toContain(code);
      expect(h.run("info").out).toContain(`Setup code:  ${code}`);
    });

    it("the login message says when it is still installing, when it failed, and drops the code once there is an owner", () => {
      expect(h.run("motd").out).toContain("is being installed");
      expect(h.run("motd", { SHIM_IS_FAILED: "0" }).out).toContain("Try again: systemctl reset-failed tugra-first-boot.service");
      h.run("first-boot");
      expect(h.run("info", { SHIM_STATUS: '{"initialized":true}' }).out).not.toContain("Setup code");
      expect(h.calls()).toContain("http://127.0.0.1:3000/api/v1/instance/status");
    });
  });
});

describe("install.sh --prepare-image", () => {
  it("takes no other flag: a domain given here would never reach the new servers", () => {
    for (const args of [["--prepare-image", "--domain", "panel.example.com"], ["--domain", "panel.example.com", "--prepare-image"]]) {
      const r = spawnSync("bash", [join(REPO_ROOT, "scripts/install.sh"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--prepare-image takes no other flag");
    }
  });

  it("hands over to the image script, which asks for a release first", () => {
    const r = spawnSync("bash", [join(REPO_ROOT, "scripts/install.sh"), "--prepare-image"], { encoding: "utf8", env: { PATH: process.env.PATH, TUGRA_IMAGE_ROOT: join(tmpdir(), "no-such-image-root") } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("made from a release");
  });
});
