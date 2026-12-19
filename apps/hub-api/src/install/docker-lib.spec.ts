import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../../../..");
const LIB = join(REPO_ROOT, "scripts/lib/docker.sh");
const INSTALL_SH = join(REPO_ROOT, "scripts/install.sh");
const GOOD_FPR = "9DC858229FC7DD38854AE2D88D81803C0EBFCD88";

/** A fake host: /etc under `root`, and shims for every tool the library calls (each logs its arguments). */
function host(osRelease: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "docker-lib-"));
  const root = join(dir, "root");
  const bin = join(dir, "bin");
  mkdirSync(join(root, "etc"), { recursive: true });
  mkdirSync(bin);
  if (osRelease !== null) writeFileSync(join(root, "etc/os-release"), osRelease);
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const shim = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$SHIM_LOG"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  shim("apt-get", 'case "$*" in *docker-ce=*) [ -n "$SHIM_APT_FAIL" ] && exit 100; : > "$SHIM_LOG.installed" ;; esac; exit 0');
  shim("dpkg", 'echo "${SHIM_ARCH:-amd64}"');
  shim("curl", 'out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done; if [ -n "$out" ]; then echo "KEY" > "$out"; else echo "echo get-docker-script-ran >> \\"$SHIM_LOG\\""; fi; exit 0');
  shim("gpg", 'printf "pub:-:4096\\nfpr:::::::::%s:\\n" "${SHIM_FPR}"');
  shim("systemctl", "exit 0");
  shim("docker", '[ -e "$SHIM_LOG.installed" ] || [ -n "$SHIM_DOCKER_AFTER_SCRIPT" ] && exit 0; exit 1');
  const run = (fn: string, env: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["-c", `. "${LIB}"; ${fn} "${join(dir, "install.log")}"; rc=$?; echo "rc=$rc how=\${TUGRA_DOCKER_HOW:-}"`], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: log, TUGRA_DOCKER_ROOT: root, SHIM_FPR: GOOD_FPR, ...env },
    });
    const m = /rc=(\d+) how=(\w*)/.exec(r.stdout);
    return { rc: m ? Number(m[1]) : -1, how: m?.[2] ?? "", calls: readFileSync(log, "utf8"), root };
  };
  return { run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const UBUNTU_2404 = 'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n';
const DEBIAN_12 = 'ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n';
const FEDORA = 'ID=fedora\nVERSION_ID="41"\n';

describe("scripts/lib/docker.sh: Docker from Docker's apt repository at pinned versions", () => {
  it("Ubuntu 24.04: checks the key, trusts only that key file for the repository, and installs exactly the pinned versions", () => {
    const h = host(UBUNTU_2404);
    try {
      const r = h.run("tugra_docker_install");
      expect(r).toMatchObject({ rc: 0, how: "pinned" });
      expect(r.calls).toContain(
        "apt-get install -y -q --no-install-recommends docker-ce=5:29.10.2-1~ubuntu.24.04~noble docker-ce-cli=5:29.10.2-1~ubuntu.24.04~noble containerd.io=2.4.3-1~ubuntu.24.04~noble docker-compose-plugin=5.8.1-1~ubuntu.24.04~noble docker-buildx-plugin=0.39.1-1~ubuntu.24.04~noble",
      );
      expect(r.calls).toContain("https://download.docker.com/linux/ubuntu/gpg");
      expect(readFileSync(join(r.root, "etc/apt/sources.list.d/docker.list"), "utf8")).toBe(
        "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable\n",
      );
      expect(existsSync(join(r.root, "etc/apt/keyrings/docker.asc"))).toBe(true);
      expect(r.calls).not.toContain("get-docker-script-ran");
    } finally {
      h.cleanup();
    }
  });

  it("Debian 12 on arm64 gets its own pins and repository", () => {
    const h = host(DEBIAN_12);
    try {
      const r = h.run("tugra_docker_install", { SHIM_ARCH: "arm64" });
      expect(r.rc).toBe(0);
      expect(r.calls).toContain("docker-ce=5:29.10.2-1~debian.12~bookworm");
      expect(readFileSync(join(r.root, "etc/apt/sources.list.d/docker.list"), "utf8")).toContain("[arch=arm64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable");
    } finally {
      h.cleanup();
    }
  });

  it("a signing key with another fingerprint stops everything: no key file, no repository, no install, and never get.docker.com", () => {
    const h = host(UBUNTU_2404);
    try {
      const r = h.run("tugra_docker_install", { SHIM_FPR: "0000000000000000000000000000000000000000" });
      expect(r.rc).toBe(4);
      expect(existsSync(join(r.root, "etc/apt/keyrings/docker.asc"))).toBe(false);
      expect(existsSync(join(r.root, "etc/apt/sources.list.d/docker.list"))).toBe(false);
      expect(r.calls).not.toContain("docker-ce=");
      expect(r.calls).not.toContain("get-docker-script-ran");
    } finally {
      h.cleanup();
    }
  });

  it("a failed pinned install is a failure, never a fall back to get.docker.com", () => {
    const h = host(UBUNTU_2404);
    try {
      const r = h.run("tugra_docker_install", { SHIM_APT_FAIL: "1" });
      expect(r.rc).toBe(5);
      expect(r.calls).not.toContain("get-docker-script-ran");
    } finally {
      h.cleanup();
    }
  });

  it("an OS without pins uses get.docker.com as before, or is refused with TUGRA_DOCKER_PINNED_ONLY=1", () => {
    const h = host(FEDORA);
    try {
      const r = h.run("tugra_docker_install", { SHIM_DOCKER_AFTER_SCRIPT: "1" });
      expect(r).toMatchObject({ rc: 0, how: "script" });
      expect(r.calls).toContain("get-docker-script-ran");
      expect(r.calls).not.toContain("apt-get");
      const strict = host(FEDORA);
      try {
        const s = strict.run("tugra_docker_install", { TUGRA_DOCKER_PINNED_ONLY: "1" });
        expect(s.rc).toBe(3);
        expect(s.calls).not.toContain("get-docker-script-ran");
      } finally {
        strict.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });

  it("an Ubuntu release without pins (20.04) and an odd architecture are treated as 'no pins'", () => {
    const old = host('ID=ubuntu\nVERSION_ID="20.04"\nVERSION_CODENAME=focal\n');
    const odd = host(UBUNTU_2404);
    try {
      expect(old.run("tugra_docker_install_pinned").rc).toBe(3);
      expect(odd.run("tugra_docker_install_pinned", { SHIM_ARCH: "ppc64el" }).rc).toBe(3);
    } finally {
      old.cleanup();
      odd.cleanup();
    }
  });

  it("install.sh installs Docker through the library, never by piping get.docker.com itself", () => {
    const sh = readFileSync(INSTALL_SH, "utf8");
    expect(sh).toContain('. "$SCRIPT_DIR/lib/docker.sh"');
    expect(sh).toMatch(/tugra_docker_install "\$LOGDIR\/docker-install\.log"/);
    expect(sh).not.toMatch(/curl -fsSL https:\/\/get\.docker\.com \| sh/);
  });
});
