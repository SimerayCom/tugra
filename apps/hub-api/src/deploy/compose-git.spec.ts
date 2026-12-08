import { createHash } from "node:crypto";
import {
  buildComposeGitRenderScript,
  buildComposeGitUpScript,
  parseRenderedCompose,
  composeGitCloneDir,
  composeGitDir,
  COMPOSE_RENDERED_MARKER,
  COMPOSE_SHA_MARKER,
} from "./compose-git";
import type { AppSpec } from "./deploy-script";
import { composeEnv } from "./compose-env";

const base: AppSpec = {
  id: "abc",
  source: "COMPOSE",
  composePath: "docker-compose.yml",
  gitUrl: "https://github.com/u/r.git",
  gitBranch: "main",
  env: {},
  hostPort: null,
  containerPort: null,
};

const CLONE = "/etc/tugra/compose-git/abc/src";

describe("compose-git — paths", () => {
  it("clones under a per-app dir and keeps .env OUTSIDE the clone root", () => {
    expect(composeGitDir(base)).toBe("/etc/tugra/compose-git/abc");
    expect(composeGitCloneDir(base)).toBe(CLONE);
    // the env file sibling is NOT under the clone (a bind inside the clone can never read it)
    expect(`${composeGitDir(base)}/.env`.startsWith(`${CLONE}/`)).toBe(false);
  });
});

describe("buildComposeGitRenderScript", () => {
  const s = buildComposeGitRenderScript(base);

  it("clones the repo, runs the symlink guard, and renders with `docker compose config`", () => {
    expect(s).toContain("set -e");
    expect(s).toContain(`CLONE=${CLONE}`);
    expect(s).toContain(`git clone --depth 1 --branch 'main' -- 'https://github.com/u/r.git' ${CLONE}`);
    expect(s).toContain("find \"$CLONE\" -type l"); // symlink-escape guard present
    expect(s).toContain("refusing to deploy a git compose stack");
    // rendered from the compose file's own directory, with an explicit project directory (the same one `up` derives) and
    // a scrubbed environment (no agent secrets reach the interpolation)
    expect(s).toContain(`cd '${CLONE}' && ${composeEnv()}docker compose --project-directory '${CLONE}' -p tugra_abc -f '${CLONE}/docker-compose.yml' config 2>/dev/null`);
    expect(s).toContain("tugra_render_guard"); // the static include / env_file pre-check runs before the render
    expect(s.indexOf("tugra_render_guard \"$CLONE\"")).toBeLessThan(s.indexOf("docker compose --project-directory"));
  });

  it("emits the rendered-compose and sha markers", () => {
    expect(s).toContain(COMPOSE_RENDERED_MARKER);
    expect(s).toContain(COMPOSE_SHA_MARKER);
    expect(s).toContain("base64 | tr -d '\\n'");
    expect(s).toContain("sha256sum | cut -d' ' -f1");
  });

  it("renders from the repo-relative composePath (nested paths are joined + shell-quoted)", () => {
    const nested = buildComposeGitRenderScript({ ...base, composePath: "deploy/stack.yaml" });
    expect(nested).toContain(`-f '${CLONE}/deploy/stack.yaml' config`);
  });

  it("writes a resolved .env (outside the clone) and passes --env-file only when the app has env", () => {
    expect(s).not.toContain("--env-file"); // no env
    const withEnv = buildComposeGitRenderScript({ ...base, env: { API: "x" } });
    expect(withEnv).toContain("/etc/tugra/compose-git/abc/.env");
    expect(withEnv).toContain("--env-file /etc/tugra/compose-git/abc/.env config");
  });
});

describe("buildComposeGitUpScript", () => {
  const sha = "a".repeat(64);
  const s = buildComposeGitUpScript(base, sha);

  it("re-clones, re-renders and refuses to run unless the sha matches (TOCTOU lock)", () => {
    expect(s).toContain(`git clone --depth 1 --branch 'main'`);
    expect(s).toContain("TUGRA_SHA=$(printf %s \"$TUGRA_RENDERED\" | sha256sum | cut -d' ' -f1)");
    expect(s).toContain(`[ "$TUGRA_SHA" = '${sha}' ] ||`);
    expect(s).toContain("compose digest mismatch");
  });

  it("brings the stack up building from the clone, recreating, removing orphans", () => {
    expect(s).toContain(`docker compose --progress plain -p tugra_abc -f '${CLONE}/docker-compose.yml' up -d --build --force-recreate --remove-orphans`);
    expect(s).toContain(`-p tugra_abc -f '${CLONE}/docker-compose.yml'`);
    expect(s).toContain("ps");
  });

  it("force (noCache) adds --pull always --no-cache", () => {
    const forced = buildComposeGitUpScript(base, sha, true);
    expect(forced).toContain("up -d --build $TUGRA_PULL --no-cache --force-recreate --remove-orphans");
    expect(forced).toContain('TUGRA_PULL="--pull always"');
    expect(s).not.toContain("--no-cache");
  });

  it("writes NO routing override when there are no per-service domains", () => {
    expect(s).not.toContain("override.yml");
    expect(s).not.toContain("traefik");
  });

  it("layers a per-service routing override when the app has service domains", () => {
    const routed = buildComposeGitUpScript(
      { ...base, serviceDomains: [{ service: "web", hostname: "svc.example.com", port: 8080 }] },
      sha,
    );
    expect(routed).toContain("/etc/tugra/compose-git/abc/override.yml");
    expect(routed).toContain("-f /etc/tugra/compose-git/abc/override.yml up -d --build");
    // the override content is base64-encoded in the script; decode it and confirm it routes the service
    // (the raw script never contains the literal label text).
    const m = routed.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose-git\/abc\/override\.yml/);
    expect(m).toBeTruthy();
    const override = Buffer.from(m![1], "base64").toString();
    expect(override).toContain("web:");
    expect(override).toContain("svc.example.com");
    expect(override).toContain("traefik");
  });
});

describe("parseRenderedCompose", () => {
  const compose = "services:\n  web:\n    image: nginx\n";
  const sha = createHash("sha256").update(compose, "utf8").digest("hex");
  const good = `TUGRA_COMMIT=deadbeef\n${COMPOSE_RENDERED_MARKER}${Buffer.from(compose).toString("base64")}\n${COMPOSE_SHA_MARKER}${sha}\n`;

  it("decodes the rendered compose and its sha from the agent output", () => {
    expect(parseRenderedCompose(good)).toEqual({ compose, sha });
  });

  it("returns null when a marker is missing", () => {
    expect(parseRenderedCompose(`${COMPOSE_RENDERED_MARKER}${Buffer.from(compose).toString("base64")}\n`)).toBeNull();
    expect(parseRenderedCompose(`${COMPOSE_SHA_MARKER}${sha}\n`)).toBeNull();
    expect(parseRenderedCompose("no markers here")).toBeNull();
  });

  it("returns null when the sha is malformed or the base64 does not hash to it (tamper/truncation)", () => {
    expect(parseRenderedCompose(`${COMPOSE_RENDERED_MARKER}${Buffer.from(compose).toString("base64")}\n${COMPOSE_SHA_MARKER}not-a-sha\n`)).toBeNull();
    // right shape, wrong content → sha mismatch → rejected
    const tampered = `${COMPOSE_RENDERED_MARKER}${Buffer.from("services: {}\n").toString("base64")}\n${COMPOSE_SHA_MARKER}${sha}\n`;
    expect(parseRenderedCompose(tampered)).toBeNull();
  });
});

describe("compose-git — git/build toggles (raw specs only)", () => {
  it("propagate through the shared clone steps when a spec carries them (toSpec never sets them for COMPOSE)", () => {
    const s = buildComposeGitRenderScript({ ...base, gitShallowClone: false, gitSubmodules: true, gitLfs: false });
    expect(s).toContain(`git clone --branch 'main' -- 'https://github.com/u/r.git' ${CLONE}`);
    expect(s).toContain("submodule update --init --recursive");
    expect(s).toContain("export GIT_LFS_SKIP_SMUDGE=1");
  });
});

describe("compose-git — per-variable env flags", () => {
  const flagged: AppSpec = { ...base, env: { PLAIN: "p", PW: "a$b", PEM: "x\ny" }, envMeta: { PW: { literal: true }, PEM: { multiline: true } } };
  const composeLines = (s: string) => s.split("\n").flatMap((l) => l.match(/(?:env (?:-i |\$\{[A-Z_]+:\+[A-Z_]+="\$[A-Z_]+"\} |\S+="[^"]*" )+)?docker compose [^\n]*/g) ?? []);

  it("flag-free: identical to no meta", () => {
    expect(buildComposeGitRenderScript({ ...base, env: { A: "1" }, envMeta: {} })).toBe(buildComposeGitRenderScript({ ...base, env: { A: "1" } }));
  });

  it("render and up carry the SAME prelude and every `docker compose` that took --env-file carries the prefix", () => {
    const render = buildComposeGitRenderScript(flagged);
    const up = buildComposeGitUpScript(flagged, "a".repeat(64));
    const prelude = (s: string) => s.split("\n").filter((l) => l.startsWith("TUGRA_ML_") || l.startsWith("echo 'TUGRA_ENV_ML"));
    expect(prelude(render)).toHaveLength(3);
    expect(prelude(up)).toEqual(prelude(render));
    const prefix = 'env PEM="$TUGRA_ML_0" PW="$TUGRA_ML_1" ';
    const scrubbed = `${composeEnv(prefix)}docker compose --project-directory '${CLONE}' -p tugra_abc`;
    expect(render).toContain(`$(cd '${CLONE}' && ${scrubbed}`);
    expect(up).toContain(`$(cd '${CLONE}' && ${scrubbed}`);
    expect(up).toContain(`${composeEnv(prefix)}docker compose --progress plain`);
    for (const s of [render, up]) {
      const withEnvFile = composeLines(s).filter((l) => l.includes("--env-file"));
      expect(withEnvFile.length).toBeGreaterThan(0);
      for (const l of withEnvFile) expect(l).toContain(prefix.trim().split(" ")[1]);
      expect(s).not.toContain("a$b");
    }
    const envBody = Buffer.from(up.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose-git\/abc\/\.env/)![1], "base64").toString();
    expect(envBody).toBe("PLAIN=p");
  });

  it("the trailing ps carries the prefix and the env file like up; flag-free ps is unchanged", () => {
    const up = buildComposeGitUpScript(flagged, "a".repeat(64));
    const ps = up.split("\n").filter((l) => l.includes(" ps") && l.includes("docker compose") && !l.includes("--progress"));
    expect(ps).toHaveLength(1);
    expect(ps[0]).toBe(`${composeEnv('env PEM="$TUGRA_ML_0" PW="$TUGRA_ML_1" ')}docker compose -p tugra_abc -f '${CLONE}/docker-compose.yml' --env-file /etc/tugra/compose-git/abc/.env ps`);
    const plain = buildComposeGitUpScript({ ...base, env: { A: "1" } }, "a".repeat(64));
    expect(plain).toContain(`docker compose -p tugra_abc -f '${CLONE}/docker-compose.yml' ps`);
  });

  it("when every variable moved out of .env the previous git-compose .env is removed", () => {
    const all = buildComposeGitUpScript({ ...base, env: { PEM: "x\ny" }, envMeta: { PEM: { multiline: true } } }, "a".repeat(64));
    expect(all).toContain("rm -f /etc/tugra/compose-git/abc/.env");
    expect(all).not.toContain("--env-file");
    expect(buildComposeGitUpScript({ ...base, env: {} }, "a".repeat(64))).not.toContain("rm -f /etc/tugra/compose-git/abc/.env");
  });

  it("preflight applies when multiline transport is used", () => {
    expect(() => buildComposeGitRenderScript({ ...base, env: { A: "y".repeat(130 * 1024), PEM: "x\ny" }, envMeta: { PEM: { multiline: true } } })).toThrow(/limit 122880/);
  });
});
