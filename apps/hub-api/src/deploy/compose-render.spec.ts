import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeGitRenderScript } from "./compose-git";
import { buildComposePreviewScript, classifyPreviewError, parsePreviewError } from "./compose-preview";
import { COMPOSE_BYTES_MARKER, COMPOSE_RENDERED_MARKER, COMPOSE_SHA_MARKER, MAX_RENDERED_COMPOSE_BYTES, RenderedComposeReader } from "./compose-render";
import type { AppSpec } from "./deploy-script";

const app: AppSpec = { id: "abc", source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null };

/** A stack of about this many bytes. Every service differs, so a lost or repeated part cannot go unseen. */
function stack(bytes: number): string {
  let s = "name: tugra_abc\nservices:\n";
  for (let i = 0; s.length < bytes; i++) s += `  svc${i}:\n    image: registry.example/team/service-${i}:1.0.${i}\n    environment:\n      NAME: ünal-${i}\n      SECRET: value-${i}\n`;
  return s.trimEnd();
}

// What the agent does (agent/internal/exec/exec.go): the finished output keeps the first 64 KiB and a note, the live chunks are the pipe's reads.
const AGENT_CAP = 64 * 1024;
const finished = (out: string): string => (Buffer.byteLength(out) > AGENT_CAP ? `${Buffer.from(out).subarray(0, AGENT_CAP).toString("latin1")}\n…(truncated)` : out);
const chunksOf = (out: string, size = 32 * 1024): string[] => Array.from({ length: Math.ceil(out.length / size) }, (_, i) => out.slice(i * size, (i + 1) * size));
const payload = (yaml: string): string =>
  `${COMPOSE_BYTES_MARKER}${Buffer.byteLength(yaml)}\n${COMPOSE_RENDERED_MARKER}${Buffer.from(yaml).toString("base64")}\n${COMPOSE_SHA_MARKER}${createHash("sha256").update(yaml).digest("hex")}\n`;

function read(chunks: string[], final: string) {
  const r = new RenderedComposeReader();
  for (const c of chunks) r.onChunk(c);
  return r.read(final);
}

describe("reading a rendered stack from an agent command", () => {
  it.each([1_000, 47_000, 49_500, 70_000, 400_000, 520_000])("takes a stack of %i bytes in whole, though the finished output is cut at 64 KiB", (bytes) => {
    const yaml = stack(bytes);
    const out = `Cloning into 'src'...\n${payload(yaml)}`;
    expect(read(chunksOf(out), finished(out))).toEqual({ compose: yaml, sha: createHash("sha256").update(yaml).digest("hex") });
  });

  it("takes it from the finished output when no chunk came", () => {
    const yaml = stack(2_000);
    expect(read([], payload(yaml))).toMatchObject({ compose: yaml });
  });

  it("takes it from the finished output when a chunk of a small stack was lost", () => {
    const yaml = stack(20_000);
    const chunks = chunksOf(payload(yaml), 4_096);
    expect(read(chunks.filter((_, i) => i !== 2), payload(yaml))).toMatchObject({ compose: yaml });
  });

  it("says how much of it arrived when only a part did, and shows none of it", () => {
    const yaml = stack(100_000);
    const out = payload(yaml);
    const kb = Math.ceil(Buffer.byteLength(yaml) / 1024);
    for (const chunks of [[], chunksOf(out).slice(0, 2)]) {
      const r = read(chunks, finished(out));
      expect(r.problem).toMatch(new RegExp(`^the rendered compose is ${kb} KB, but only 4\\d KB of it arrived`));
      expect(r.problem).not.toContain(Buffer.from(yaml).toString("base64").slice(0, 16));
    }
  });

  it("refuses what is not the stack the agent computed the digest of", () => {
    const yaml = stack(100_000);
    const out = payload(yaml);
    const at = out.indexOf(COMPOSE_RENDERED_MARKER) + 50_000;
    const changed = `${out.slice(0, at)}${out[at] === "A" ? "B" : "A"}${out.slice(at + 1)}`;
    expect(read(chunksOf(changed), finished(changed)).problem).toMatch(/arrived damaged/);
    // Two chunks in the wrong place, or one twice, are no better.
    const c = chunksOf(out);
    expect(read([c[0]!, c[2]!, c[1]!, ...c.slice(3)], finished(out)).problem).toBeDefined();
    expect(read([c[0]!, c[1]!, c[1]!, ...c.slice(2)], finished(out)).problem).toBeDefined();
  });

  it("says to check the path when nothing was rendered", () => {
    for (const out of ["", "Cloning into 'src'...\n", `${COMPOSE_BYTES_MARKER}lots\n`]) expect(read([out], out).problem).toMatch(/returned no rendered compose; check the compose path/);
  });

  it("stops collecting when a command does not stop talking", () => {
    const r = new RenderedComposeReader();
    const mb = "x".repeat(1024 * 1024);
    for (let i = 0; i < 64; i++) r.onChunk(mb);
    expect((r as unknown as { parts: string[] }).parts.length).toBeLessThanOrEqual(5);
    expect(r.read("").problem).toBeDefined();
  });
});

describe("the render scripts, run by a real shell", () => {
  let tmp: string;
  let bin: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tugra-render-"));
    bin = join(tmp, "bin");
    mkdirSync(bin);
    mkdirSync(join(tmp, "fixture"));
    writeFileSync(join(tmp, "fixture", "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    const sh = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    sh("git", `if [ "$1" = clone ]; then dest="\${@: -1}"; cp -R -P "${tmp}/fixture/." "$dest"; exit 0; fi\necho ${"deadbeef".repeat(5)}`);
    sh("sha256sum", `exec shasum -a 256 "$@"`);
    sh("docker", `if [ "$1 $2 $3" = "compose config --help" ]; then echo "      --no-interpolate"; exit 0; fi\ncat "${tmp}/rendered.yml"`);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function run(script: string, yaml: string) {
    writeFileSync(join(tmp, "rendered.yml"), `${yaml}\n`);
    writeFileSync(join(tmp, "script.sh"), script.replaceAll("/etc/tugra", join(tmp, "etc-tugra")));
    return spawnSync("/bin/bash", [join(tmp, "script.sh")], { env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: tmp, TUGRA_AGENT_IMAGE: "agent:test" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  }

  it.each([["deploy", buildComposeGitRenderScript], ["preview", buildComposePreviewScript]] as const)("%s: a 300 KB stack arrives whole through an agent that cuts its finished output", (_name, build) => {
    const yaml = stack(300_000);
    const r = run(build(app), yaml);
    expect(r.status).toBe(0);
    expect(finished(r.stdout)).not.toContain(COMPOSE_SHA_MARKER);
    expect(read(chunksOf(r.stdout), finished(r.stdout))).toMatchObject({ compose: yaml });
  });

  it("a stack above the limit is refused on the server, by size, before any of it is sent", () => {
    const yaml = stack(MAX_RENDERED_COMPOSE_BYTES + 1);
    const why = `the rendered compose is ${Buffer.byteLength(yaml)} bytes, above the limit of ${MAX_RENDERED_COMPOSE_BYTES} bytes`;
    const deploy = run(buildComposeGitRenderScript(app), yaml);
    expect(deploy.status).toBe(1);
    expect(deploy.stdout).toContain(`TUGRA: ${why}`);
    expect(deploy.stdout).not.toContain(COMPOSE_RENDERED_MARKER);

    const preview = run(buildComposePreviewScript(app), yaml);
    expect(preview.status).toBe(1);
    expect(preview.stdout).not.toContain(COMPOSE_RENDERED_MARKER);
    expect(classifyPreviewError(parsePreviewError(preview.stdout)!)).toBe(why);
  });

  it("only that exact sentence passes for the size message: an error text that holds it inside something else does not", () => {
    expect(classifyPreviewError("SECRET=1 TUGRA: the rendered compose is 5 bytes, above the limit of 4 bytes")).not.toContain("SECRET");
    expect(classifyPreviewError("TUGRA: the rendered compose is 5 bytes, above the limit of 4 bytes of SECRET")).not.toContain("SECRET");
  });

  it("the agent still cuts where this spec says it does", () => {
    const go = readFileSync(join(__dirname, "../../../../agent/internal/exec/exec.go"), "utf8");
    expect(go).toMatch(/const maxOutput = 64 \* 1024\n/);
  });
});
