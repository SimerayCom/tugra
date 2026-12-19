import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseComposeYaml } from "./compose-yaml";
import { buildAdoptEnvReadScript, carryEnv, envFileProblem, parseAdoptEnvRead, referenceCarriedEnv } from "./compose-adopt-env";

describe("converting an adopted stack: reading its values on the host (real sh)", () => {
  /** A project directory, and a docker that runs the helper's own inner script on it (what the sealed container would do). */
  function project(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "adopt-env-"));
    const wd = join(root, "srv", "shop");
    mkdirSync(wd, { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(wd, name), content);
    const bin = mkdtempSync(join(tmpdir(), "adopt-env-bin-"));
    writeFileSync(join(bin, "docker"), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "-c" ]; do shift; done\nshift\ninner=$1\nshift\nexec sh -c "$inner" "$@"\n');
    // macOS base64 has no -w; the helper image's (GNU) has: the shim makes both print one line
    writeFileSync(join(bin, "base64"), '#!/bin/sh\nif /usr/bin/base64 --help 2>&1 | grep -q -- "-w"; then exec /usr/bin/base64 -w0 "$2"; else /usr/bin/base64 < "$2" | tr -d "\\n"; fi\n');
    for (const f of ["docker", "base64"]) chmodSync(join(bin, f), 0o755);
    const adopt = { workingDir: wd, files: [{ path: join(wd, "docker-compose.yml"), sha256: "a".repeat(64), bytes: 1 }] };
    const run = (envFiles: string[]) =>
      execFileSync("bash", ["-c", buildAdoptEnvReadScript(adopt, envFiles)], { env: { PATH: `${bin}:/usr/bin:/bin`, TUGRA_AGENT_IMAGE: "tugra/agent:test" }, encoding: "utf8" });
    return { wd, adopt, run };
  }

  it("reads the project's .env and each env file whole, a missing one said so", () => {
    const p = project({ ".env": "TAG=1.27\nDB_PASSWORD='s3 cret'\n", "web.env": "API_KEY=k-123\n" });
    const out = p.run([join(p.wd, "web.env"), join(p.wd, "gone.env")]);
    const read = parseAdoptEnvRead(out, 3);
    expect(read[0]).toEqual({ state: "ok", content: "TAG=1.27\nDB_PASSWORD='s3 cret'\n" });
    expect(read[1]).toEqual({ state: "ok", content: "API_KEY=k-123\n" });
    expect(read[2]).toEqual({ state: "missing" });
    expect(out).not.toContain("k-123"); // values travel base64-wrapped only
  });

  it("a project without .env reads as missing there; an env file outside the project's directories is refused before anything runs", () => {
    const p = project({ "web.env": "A=1\n" });
    expect(parseAdoptEnvRead(p.run([]), 1)[0]).toEqual({ state: "missing" });
    expect(envFileProblem(p.adopt, join(p.wd, "web.env"))).toBeNull();
    expect(envFileProblem(p.adopt, "/etc/secrets/app.env")).toBe("outside");
    expect(envFileProblem(p.adopt, `${p.wd}/../x.env`)).toBe("path");
  });
});

describe("converting an adopted stack: the values as one app environment", () => {
  it("merges .env and the env files, records which keys each service loads, and names a key two sources disagree on", () => {
    const c = carryEnv("TAG=1.27\nSHARED=a\n", [
      { service: "web", content: "API_KEY=k1\nSHARED=a\n" },
      { service: "worker", content: "API_KEY=k2\nQUEUE=q\n" },
    ]);
    expect(c.env).toEqual({ TAG: "1.27", SHARED: "a", API_KEY: "k1", QUEUE: "q" });
    expect(c.byService).toEqual({ web: ["API_KEY", "SHARED"], worker: ["API_KEY", "QUEUE"] });
    expect(c.conflicts).toEqual(["API_KEY"]);
  });

  it("the stored file refers to each carried key from the environment, and never overrides a key the service sets itself", () => {
    const file = "services:\n  web:\n    image: x\n    environment:\n      MODE: prod\n      API_KEY: inline\n  worker:\n    image: y\n    environment:\n      - QUEUE\n";
    const doc = parseComposeYaml(referenceCarriedEnv(file, { web: ["API_KEY", "SHARED"], worker: ["QUEUE", "TOKEN"] })) as { services: Record<string, { environment: Record<string, unknown> }> };
    expect(doc.services.web.environment).toEqual({ MODE: "prod", API_KEY: "inline", SHARED: "${SHARED}" });
    expect(doc.services.worker.environment).toEqual({ QUEUE: null, TOKEN: "${TOKEN}" });
  });
});
