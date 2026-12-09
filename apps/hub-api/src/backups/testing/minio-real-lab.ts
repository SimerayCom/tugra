import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { makeLab, type Lab } from "./db-lab";
import type { DestinationSpec } from "../destination";

/**
 * A REAL S3 server for the move specs: a throwaway MinIO container (`--rm`, a tmpfs for its data, no named volume, published on 127.0.0.1 only)
 * and the real `mc` the backup scripts call, run from the `mc` image through a shim on the lab's PATH (the host has no Linux mc binary; the
 * scripts' own `command -v mc` finds the shim, so the script text is the one the agents run).
 *
 * The official `minio/minio` image is no longer published (Docker Hub says "repository does not exist", quay.io refuses), so the image is the
 * community continuation the same `mc` image belongs to: `pgsty/minio` (same S3 API, same `mc quota` / `mc admin` surface).
 *
 * Between the scripts and MinIO sits a TCP relay the test controls: {@link MinioLab.cut} drops every open connection and then refuses new ones
 * (a link that dies half-way through an upload), {@link MinioLab.resume} lets traffic through again.
 */
export const MINIO_IMAGE = process.env.TUGRA_TEST_MINIO_IMAGE ?? "pgsty/minio:latest";
export const MC_IMAGE = process.env.TUGRA_TEST_MC_IMAGE ?? "pgsty/mc:RELEASE.2026-11-12T00-00-00Z";
export const BUCKET = "tugra-test-bucket";
const USER = "tugratest";
const PASS = "tugratest-secret-1";

const have = (image: string): boolean => spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" }).status === 0;
export const haveMinio = (): boolean => spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0 && have(MINIO_IMAGE) && have(MC_IMAGE);

function freePort(): number {
  const r = spawnSync(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8" });
  return Number(r.stdout.trim());
}

export class MinioLab {
  readonly lab: Lab = makeLab();
  readonly name = `tugra-test-minio-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  /** MinIO's own published port (127.0.0.1). */
  readonly port = freePort();
  /** The relay's port: what the scripts' endpoint names. */
  readonly relayPort = freePort();
  private relay: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly kids: ChildProcess[] = [];

  /** Start MinIO, the relay and the bucket. */
  async start(): Promise<void> {
    const r = spawnSync(
      "docker",
      ["run", "-d", "--rm", "--name", this.name, "--tmpfs", "/data", "-p", `127.0.0.1:${this.port}:9000`, "-e", `MINIO_ROOT_USER=${USER}`, "-e", `MINIO_ROOT_PASSWORD=${PASS}`, MINIO_IMAGE, "server", "/data"],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(`minio did not start: ${r.stderr}`);
    for (let i = 0; i < 60; i++) {
      if (spawnSync("curl", ["-sf", `http://127.0.0.1:${this.port}/minio/health/live`]).status === 0) break;
      await new Promise((res) => setTimeout(res, 500));
    }
    await this.resume();
    // a host whose dd cannot count (macOS) gets GNU dd when there is one: the pipe's byte-counting stage then works as it does on a server
    const gdd = spawnSync("sh", ["-c", "command -v gdd"], { encoding: "utf8" }).stdout.trim();
    if (gdd) this.lab.bin("dd", `exec "${gdd}" "$@"`);
    // (the lab's own PATH puts a FAKE docker first: the shim must call the real one by its path)
    const realDocker = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
    this.lab.bin(
      "mc",
      [
        // the endpoint the scripts name is 127.0.0.1; from inside the mc container the host is host.docker.internal
        `MC_HOST_tdest="\${MC_HOST_tdest//127.0.0.1/host.docker.internal}"`,
        // only `pipe` reads stdin: any other call must not swallow what the calling shell has not read yet
        `i=""; for a in "$@"; do [ "$a" = pipe ] && i="-i"; done`,
        `if [ -n "$i" ]; then exec ${realDocker} run --rm -i -e MC_HOST_tdest ${MC_IMAGE} "$@"; fi`,
        `exec ${realDocker} run --rm -e MC_HOST_tdest ${MC_IMAGE} "$@" </dev/null`,
      ].join("\n"),
    );
    // the bucket, through MinIO directly (not the relay)
    const made = this.mcDirect("mb", `tdest/${BUCKET}`);
    if (made.status !== 0) throw new Error(`bucket not created: ${made.stderr}`);
  }

  /** The real mc against MinIO itself, never through the relay. */
  mcDirect(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    return spawnSync("docker", ["run", "--rm", "-i", "-e", `MC_HOST_tdest=http://${USER}:${PASS}@host.docker.internal:${this.port}`, MC_IMAGE, ...args], { encoding: "utf8" });
  }

  /** The S3 destination of a database: through the relay. */
  dest(over: { endpoint?: string; bucket?: string } = {}): DestinationSpec {
    return {
      type: "S3",
      s3: { endpoint: over.endpoint ?? `http://127.0.0.1:${this.relayPort}`, bucket: over.bucket ?? BUCKET, region: "us-east-1", accessKey: USER, secretKey: PASS, prefix: null } as never,
      encryption: { enabled: false, key: "" },
    };
  }

  /** The bytes of an object, read straight from MinIO; null when there is none. */
  objectSize(key: string): number | null {
    const r = this.mcDirect("stat", "--json", `tdest/${BUCKET}/${key}`);
    const m = /"size":\s*(\d+)/.exec(r.stdout);
    return r.status === 0 && m ? Number(m[1]) : null;
  }

  /** Let traffic through (the relay listens). */
  async resume(): Promise<void> {
    if (this.relay) return;
    this.relay = createServer((c) => {
      const up = connect(this.port, "127.0.0.1");
      for (const s of [c, up]) {
        this.sockets.add(s);
        s.on("close", () => this.sockets.delete(s));
        s.on("error", () => s.destroy());
      }
      c.pipe(up);
      up.pipe(c);
    });
    await new Promise<void>((res, rej) => this.relay!.once("error", rej).listen(this.relayPort, "127.0.0.1", res));
  }

  /** The link dies: every open connection is dropped and new ones are refused until {@link resume}. */
  async cut(): Promise<void> {
    for (const s of [...this.sockets]) s.destroy();
    const r = this.relay;
    this.relay = null;
    await new Promise<void>((res) => (r ? r.close(() => res()) : res()));
  }

  /** Run a script of the hub in the lab (async: the relay lives in this process, so the event loop must stay free). */
  runScript(script: string, env: Record<string, string> = {}): { done: Promise<{ status: number | null; out: string }>; child: ChildProcess } {
    // the agent runs a script from a file of its own, never from the shell's stdin (a command that reads stdin would eat the rest of it)
    const file = `${this.lab.dir}/script-${this.kids.length}.sh`;
    writeFileSync(file, script.replaceAll("/etc/tugra/backups", `${this.lab.dir}/backups`).replaceAll("/tmp/tugra-xfer.", `${this.lab.dir}/xfer.`));
    const child = spawn("bash", [file], { env: { ...process.env, LAB: this.lab.dir, PATH: `${this.lab.dir}/bin:${process.env.PATH}`, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    this.kids.push(child);
    let out = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr!.on("data", (d: Buffer) => (out += d.toString()));
    child.stdin!.end();
    const done = new Promise<{ status: number | null; out: string }>((res) => child.on("close", (code) => res({ status: code, out })));
    return { done, child };
  }

  async stop(): Promise<void> {
    for (const k of this.kids) k.kill("SIGKILL");
    await this.cut();
    spawnSync("docker", ["rm", "-f", this.name]);
    this.lab.cleanup();
  }
}
