import { spawnSync } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Two REAL docker hosts on one machine, for the image specs: "s1" is this machine's own daemon, "s2" a throwaway docker-in-docker daemon
 * (`docker:dind`, `--rm`, privileged, its API published on 127.0.0.1 only, no volume) that has none of s1's images. The hub's own scripts run
 * under real bash against the daemon of the server they are sent to (`DOCKER_HOST` for s2); their staging path `/etc/tugra/app-moves` is mapped
 * into a temp directory per server. Only what is the hub's own is a stand-in: the agent socket (this class's `sendCommand`) and the relay that
 * moves a part between the two staging directories (size and sha256 checked, as the relay's two ends do).
 *
 * Every image or container this creates is named `tugra-test-*` (or carries that in its tag) and is removed by {@link DockerHostsLab.stop}.
 */
export const DIND_IMAGE = "docker:dind";
export const haveDocker = (): boolean => spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
export const haveDind = (): boolean => haveDocker() && spawnSync("docker", ["image", "inspect", DIND_IMAGE], { encoding: "utf8" }).status === 0;

const free = (): number => Number(spawnSync(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8" }).stdout.trim());

export const docker = (host: string | null, args: string[], input?: string) =>
  spawnSync("docker", args, { encoding: "utf8", input, env: { ...process.env, ...(host ? { DOCKER_HOST: host } : {}) }, maxBuffer: 1 << 28 });

export class DockerHostsLab {
  readonly root = mkdtempSync(join(tmpdir(), "tugra-test-hosts-"));
  readonly dindName = `tugra-test-dind-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  readonly dindPort = free();
  readonly dindHost = `tcp://127.0.0.1:${this.dindPort}`;
  /** Tags created on s1 (removed at stop). */
  readonly madeTags = new Set<string>();
  readonly scripts: Array<{ server: string; script: string }> = [];

  /** The path the hub's scripts see as `/etc/tugra/app-moves`, for a server. */
  staging(server: string): string {
    return join(this.root, server, "app-moves");
  }

  async start(): Promise<void> {
    mkdirSync(this.staging("s1"), { recursive: true });
    mkdirSync(this.staging("s2"), { recursive: true });
    // macOS has no sha256sum and a split without GNU's options on some versions: the shims below make the scripts run as they do on a Linux agent
    const bin = join(this.root, "bin");
    mkdirSync(bin, { recursive: true });
    const shim = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    shim("sha256sum", `exec shasum -a 256 "$@"`);
    shim("stat", `if [ "$1" = "-c" ] && [ "$2" = "%s" ]; then wc -c < "$3" | tr -d ' '; else exec /usr/bin/stat "$@"; fi`);
    // the same kind of image store as this machine's daemon (classic overlay2): another kind (the containerd snapshotter) names the same image by
    // another id, which the carry rightly refuses as an id mismatch
    const r = docker(null, ["run", "-d", "--rm", "--privileged", "--name", this.dindName, "-e", "DOCKER_TLS_CERTDIR=", "-p", `127.0.0.1:${this.dindPort}:2375`, DIND_IMAGE, "--feature", "containerd-snapshotter=false", "--storage-driver", "overlay2"]);
    if (r.status !== 0) throw new Error(`dind did not start: ${r.stderr}`);
    for (let i = 0; i < 90; i++) {
      if (docker(this.dindHost, ["info"]).status === 0) return;
      await new Promise((res) => setTimeout(res, 1000));
    }
    throw new Error("the dind daemon did not answer");
  }

  hostOf(server: string): string | null {
    return server === "s2" ? this.dindHost : null;
  }

  /** The agent: the script runs in a real bash against the server's own daemon and staging directory. */
  sendCommand = async (server: string, script: string): Promise<{ exitCode: number; output: string }> => {
    this.scripts.push({ server, script });
    const r = spawnSync("bash", ["-s"], {
      input: script.replaceAll("/etc/tugra/app-moves", this.staging(server)),
      encoding: "utf8",
      maxBuffer: 1 << 28,
      env: { ...process.env, PATH: `${join(this.root, "bin")}:${process.env.PATH}`, ...(this.hostOf(server) ? { DOCKER_HOST: this.hostOf(server)! } : {}) },
    });
    return { exitCode: r.status ?? 1, output: `${r.stdout}${r.stderr}` };
  };

  /** The relay's two ends, as one copy: the part leaves s1's staging directory, is checked, and lands in s2's. */
  transfers = {
    transfer: async (req: { moveId: string; idx: number; part: number; size: number; sha256: string }) => {
      const name = `p.${String(req.part).padStart(5, "0")}`;
      const from = join(this.staging("s1"), req.moveId, String(req.idx), name);
      const toDir = join(this.staging("s2"), req.moveId, String(req.idx));
      mkdirSync(toDir, { recursive: true });
      const h = createHash("sha256");
      await new Promise<void>((res, rej) => createReadStream(from).on("data", (d) => h.update(d)).on("end", () => res()).on("error", rej));
      if (statSync(from).size !== req.size) return { ok: false, sendExit: 0, recvExit: 65, detail: "size" };
      if (h.digest("hex") !== req.sha256) return { ok: false, sendExit: 0, recvExit: 66, detail: "sha256" };
      copyFileSync(from, join(toDir, name));
      return { ok: true, bytes: req.size };
    },
  };

  /** Build a throwaway image on s1 (a base that is already local, one layer that says `marker`); returns its id. */
  build(tag: string, marker: string): string {
    if (!tag.includes("tugra-test")) throw new Error("test images are named tugra-test-*");
    const r = docker(null, ["build", "-q", "-t", tag, "-"], `FROM alpine\nRUN echo ${marker} > /marker && head -c 300000 /dev/urandom > /blob\n`);
    if (r.status !== 0) throw new Error(`build failed: ${r.stderr}`);
    this.madeTags.add(tag);
    return this.idOf(null, tag)!;
  }

  idOf(host: string | null, ref: string): string | null {
    const r = docker(host, ["image", "inspect", "--format", "{{.Id}}", ref]);
    return r.status === 0 ? r.stdout.trim() : null;
  }

  tag(host: string | null, from: string, to: string): void {
    if (!to.includes("tugra-test") && !to.startsWith("localhost/tugra-exact/")) throw new Error("test tags are named tugra-test-*");
    const r = docker(host, ["tag", from, to]);
    if (r.status !== 0) throw new Error(`tag failed: ${r.stderr}`);
    if (!host) this.madeTags.add(to);
  }

  /** `docker save | docker load` of an s1 image into s2 (to put an image there that the hub did not carry). */
  loadIntoS2(ref: string): void {
    const save = spawnSync("docker", ["save", ref], { maxBuffer: 1 << 28 });
    const load = spawnSync("docker", ["load"], { input: save.stdout, env: { ...process.env, DOCKER_HOST: this.dindHost }, maxBuffer: 1 << 28 });
    if (save.status !== 0 || load.status !== 0) throw new Error("could not load the image into s2");
  }

  stagingFiles(server: string, moveId: string): string[] {
    const d = join(this.staging(server), moveId);
    return existsSync(d) ? readdirSync(d) : [];
  }

  stop(): void {
    spawnSync("docker", ["rm", "-f", this.dindName]);
    for (const t of this.madeTags) spawnSync("docker", ["rmi", "-f", t]);
    rmSync(this.root, { recursive: true, force: true });
  }
}
