import { spawnSync } from "node:child_process";
import { DIND_IMAGE, docker, haveDind } from "../image-carry/testing/docker-hosts-lab";
import { buildMoveFenceApplyScript, buildMoveFenceReadScript, buildMoveVerifyStoppedScript, parseMoveFence } from "./app-move-scripts";

/**
 * The source's write fence against a REAL daemon that restarts (acceptance of 10 Dec 2026, E3): a compose service with its own
 * container_name has no tugra_<id> name, only the labels Compose stamps on it. The fence and the "stopped" check must still see it, or a
 * daemon restart brings it back (restart: always) and it keeps writing to the source after the copy.
 * The daemon is a throwaway docker-in-docker container (its API on 127.0.0.1 only); restarting that container restarts the daemon.
 */
const ALPINE = "alpine:3.21@sha256:48b0309ca019d89d40f670aa1bc06e426dc0931948452e8491e3d65087abc07d";
const ID = "ckfenceabcdefghijklmnopq";
const PROJECT = `tugra_${ID}`;
const WEB = `tugra_${ID}-web-1`;
const WORKER = "tugra-test-custom-worker"; // the service's own container_name
const OTHER = "tugra-test-other-app"; // another app's container on the same server

(haveDind() ? describe : describe.skip)("the source restart fence against a real daemon that restarts (custom container_name)", () => {
  const dind = `tugra-test-fence-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  let host = "";
  const sh = (script: string, dockerHost = host) => {
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { ...process.env, DOCKER_HOST: dockerHost } });
    return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
  };
  /** The daemon's API address (a restarted container gets a new published port). */
  const readHost = () => {
    host = `tcp://${docker(null, ["port", dind, "2375"]).stdout.trim().split("\n")[0]}`;
  };
  const running = (): string[] => docker(host, ["ps", "--format", "{{.Names}}"]).stdout.split("\n").filter(Boolean).sort();
  const waitDaemon = async (): Promise<void> => {
    for (let i = 0; i < 90; i++) {
      if (docker(host, ["info"]).status === 0) return;
      await new Promise((res) => setTimeout(res, 1000));
    }
    throw new Error("the dind daemon did not answer");
  };
  const run = (name: string, project: string, service: string) => {
    const r = docker(host, ["run", "-d", "--name", name, "--restart", "always", "-l", `com.docker.compose.project=${project}`, "-l", `com.docker.compose.service=${service}`, ALPINE, "sleep", "100000"]);
    if (r.status !== 0) throw new Error(`run ${name}: ${r.stderr}`);
  };

  beforeAll(async () => {
    const r = docker(null, ["run", "-d", "--privileged", "--name", dind, "-e", "DOCKER_TLS_CERTDIR=", "-p", "127.0.0.1::2375", DIND_IMAGE]);
    if (r.status !== 0) throw new Error(`dind did not start: ${r.stderr}`);
    readHost();
    await waitDaemon();
    const pull = docker(host, ["pull", "-q", ALPINE]);
    if (pull.status !== 0) throw new Error(`pull: ${pull.stderr}`);
    run(WEB, PROJECT, "web");
    run(WORKER, PROJECT, "worker");
    run(OTHER, "tugra_ckotherappabcdefghijklm", "web");
  }, 240_000);

  afterAll(() => {
    docker(null, ["rm", "-f", "-v", dind]);
  });

  it("the stopped check sees a custom-named service of the app that still runs", () => {
    expect(docker(host, ["stop", "-t", "1", WEB]).status).toBe(0);
    const r = sh(buildMoveVerifyStoppedScript(ID, PROJECT));
    expect(r.out).toContain("TUGRA_VX_RUNNING");
    expect(r.out).not.toContain("TUGRA_VX_QUIESCED");
    expect(r.code).not.toBe(0);
  }, 60_000);

  it("the fence covers it: after a daemon restart nothing of the app is back, and the check says so truthfully", async () => {
    expect(docker(host, ["stop", "-t", "1", WORKER]).status).toBe(0);
    expect(sh(buildMoveVerifyStoppedScript(ID, PROJECT)).out).toContain("TUGRA_VX_QUIESCED");
    const read = sh(buildMoveFenceReadScript(ID, PROJECT));
    expect(read.code).toBe(0);
    const entries = parseMoveFence(read.out);
    expect(entries?.map((e) => e.name).sort()).toEqual([WORKER, WEB].sort());
    expect(entries?.every((e) => e.policy === "always")).toBe(true);
    expect(sh(buildMoveFenceApplyScript(entries!)).out).toContain("TUGRA_VX_FENCE_DONE");

    expect(docker(null, ["restart", dind]).status).toBe(0);
    readHost();
    await waitDaemon();
    for (let i = 0; i < 20 && !running().includes(OTHER); i++) await new Promise((res) => setTimeout(res, 500));
    expect(running()).toContain(OTHER); // the daemon really restarted and brought back what has restart: always
    expect(running()).not.toContain(WORKER);
    expect(running()).not.toContain(WEB);
    expect(sh(buildMoveVerifyStoppedScript(ID, PROJECT)).out).toContain("TUGRA_VX_QUIESCED");
  }, 180_000);

  it("a daemon that cannot be asked is never read as 'stopped' or as 'nothing to fence'", () => {
    const dead = "tcp://127.0.0.1:1";
    const v = sh(buildMoveVerifyStoppedScript(ID, PROJECT), dead);
    expect(v.out).not.toContain("TUGRA_VX_QUIESCED");
    expect(v.code).not.toBe(0);
    const f = sh(buildMoveFenceReadScript(ID, PROJECT), dead);
    expect(f.code === 0 ? parseMoveFence(f.out) : null).toBeNull();
  }, 60_000);
});
