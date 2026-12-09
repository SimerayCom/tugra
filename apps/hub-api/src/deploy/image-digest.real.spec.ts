import { spawnSync } from "node:child_process";
import { buildBuildOnlyScript, parseImageDigest, type AppSpec } from "./deploy-script";
import { moveImagePull } from "../applications/move-image-pin";

/**
 * Row 41 of the project-move matrix against a REAL registry and this machine's real docker daemon: an IMAGE app's tag moves in the registry
 * between its last good deploy and its move; the move pulls the digest the deploy recorded, not what the tag names now.
 *
 * A throwaway `registry:2` container (`--rm`, no volume, published on 127.0.0.1 only; docker treats a loopback registry as insecure by itself)
 * holds two versions pushed under ONE tag. The hub's own IMAGE deploy script (`buildBuildOnlyScript`: pull, record `TUGRA_DIGEST`, tag locally)
 * runs under real bash, then `moveImagePull` decides what the moved app pulls and the same script runs with that ref. Only throwaway images
 * named `tugra-test-*` are created, and all are removed afterwards. Skipped where docker or `registry:2` is missing.
 */
const have = (image: string) => spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" }).status === 0;
const docker = (args: string[], input?: string) => spawnSync("docker", args, { encoding: "utf8", input });

(spawnSync("docker", ["info"]).status === 0 && have("registry:2") && have("alpine:latest") ? describe : describe.skip)("a moved IMAGE app pulls the digest its last good deploy recorded", () => {
  const name = `tugra-test-registry-${process.pid}`;
  const port = Number(spawnSync(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8" }).stdout.trim());
  const repo = `127.0.0.1:${port}/tugra-test-app`;
  const tag = `${repo}:1`;
  const made = new Set<string>([tag]);
  const appSpec = (extra: Record<string, unknown> = {}) => ({ id: "tugra-test-41", source: "IMAGE", image: tag, env: {}, ...extra }) as unknown as AppSpec;
  const run = (script: string) => {
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", timeout: 120_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  /** Build a version, push it under the (moving) tag, and drop the local copies so the next pull has to come from the registry. */
  const publish = (marker: string): void => {
    expect(docker(["build", "-q", "-t", tag, "-"], `FROM alpine\nRUN echo ${marker} > /v\n`).status).toBe(0);
    expect(docker(["push", "-q", tag]).status).toBe(0);
    forget();
  };
  const forget = () => {
    for (const t of [tag, "tugra_tugra-test-41:v1", "tugra_tugra-test-41:mv1"]) docker(["rmi", "-f", t]);
    for (const d of docker(["images", "--digests", "--format", "{{.Repository}}@{{.Digest}}", repo]).stdout.split("\n").filter((x) => x.includes("@sha256"))) docker(["rmi", "-f", d]);
  };
  const marker = (ref: string) => docker(["run", "--rm", "--entrypoint", "cat", ref, "/v"]).stdout.trim();

  beforeAll(() => {
    const r = docker(["run", "-d", "--rm", "--name", name, "-p", `127.0.0.1:${port}:5000`, "registry:2"]);
    if (r.status !== 0) throw new Error(`registry did not start: ${r.stderr}`);
    for (let i = 0; i < 40 && spawnSync("curl", ["-sf", `http://127.0.0.1:${port}/v2/`]).status !== 0; i++) spawnSync("sleep", ["0.5"]);
  }, 60_000);
  afterAll(() => {
    forget();
    docker(["rm", "-f", name]);
  });

  it("the deploy records the digest of the version it pulled; after the tag moves to another version the move pulls the RECORDED one (and a plain pull of the tag would not)", () => {
    publish("version-one");
    // the app's last good deploy: a real pull by the tag, a real recorded digest
    const deploy = run(buildBuildOnlyScript(appSpec(), "v1"));
    expect(deploy.status).toBe(0);
    const recorded = parseImageDigest(deploy.out);
    expect(recorded).toMatch(new RegExp(`^${repo.replace(/[.]/g, "\\.")}@sha256:[0-9a-f]{64}$`));
    expect(marker("tugra_tugra-test-41:v1")).toBe("version-one");

    // the tag now names another version
    publish("version-two");
    expect(docker(["pull", "-q", tag]).status).toBe(0);
    expect(marker(tag)).toBe("version-two");
    forget();

    // the move: what does the target pull?
    const pull = moveImagePull({ source: "IMAGE", image: tag, clusterId: null }, { imageDigest: recorded, image: tag });
    expect(pull).toBe(recorded);
    const moved = run(buildBuildOnlyScript(appSpec({ registryPull: { ref: pull } }), "mv1"));
    expect(moved.status).toBe(0);
    expect(parseImageDigest(moved.out)).toBe(recorded); // the new deployment row keeps the digest
    expect(marker("tugra_tugra-test-41:mv1")).toBe("version-one"); // not the moved tag's version
    // control: pulling the tag as it is today (what a move without the pin would do) gives the other version
    forget();
    const unpinned = run(buildBuildOnlyScript(appSpec(), "v1"));
    expect(unpinned.status).toBe(0);
    expect(marker("tugra_tugra-test-41:v1")).toBe("version-two");
  }, 240_000);

  it("an app that never recorded a digest, or whose image was edited since, is pulled as configured (nothing to pin)", () => {
    expect(moveImagePull({ source: "IMAGE", image: tag, clusterId: null }, { imageDigest: null, image: tag })).toBeNull();
    expect(moveImagePull({ source: "IMAGE", image: `${repo}:2`, clusterId: null }, { imageDigest: `${repo}@sha256:${"a".repeat(64)}`, image: tag })).toBeNull();
  });
});
