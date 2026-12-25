import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeUpScript } from "./compose-script";
import { buildRecreateDeployScript, buildRollingDeployScript, buildRunScript, type AppSpec } from "./deploy-script";
import { composeRefreshSteps } from "./image-fallback";
import { composeImagesSteps, imageLabelSteps } from "./image-label-guard";

// The real text in a real shell, with a `docker` that keeps its images as files: <images>/<name> holds the label keys, one per line.
let d: string;
let images: string;
beforeEach(() => {
  d = mkdtempSync(join(tmpdir(), "imglabels-"));
  images = join(d, "images");
  mkdirSync(images);
  mkdirSync(join(d, "registry"));
  mkdirSync(join(d, "bin"));
  writeFileSync(
    join(d, "bin/docker"),
    [
      "#!/bin/bash",
      `f() { printf '%s' "$1" | tr '/:' '__'; }`,
      `echo "$*" >> "${d}/log"`,
      `if [ "$1 $2" = "image inspect" ]; then [ -f "${images}/$(f "\${@: -1}")" ] || exit 1; cat "${images}/$(f "\${@: -1}")"; exit 0; fi`,
      // a registry whose answer is another image each time it is asked would be caught by the log: \`up\` must not ask
      `if [ "$1" = pull ]; then n=$(f "\${@: -1}"); [ -f "${d}/registry/$n" ] || exit 1; cp "${d}/registry/$n" "${images}/$n"; exit 0; fi`,
      `if [ "$1" = compose ]; then case " $* " in`,
      `  *" config --images "*) sed -n 's/^    image: //p' "${d}/stack"; [ ! -f "${d}/built" ] || echo p-api;;`,
      `  *" config "*) cat "${d}/stack";;`,
      `  *" build "*) cp "${d}/built" "${images}/p-api";;`,
      `  *" pull "*) a="$*"; for s in \${a##* pull }; do i=$(awk -v s="  $s:" '$0==s{f=1;next} f&&/image:/{print $2;exit}' "${d}/stack"); n=$(f "$i"); [ -f "${d}/registry/$n" ] || exit 1; cp "${d}/registry/$n" "${images}/$n"; done;;`,
      "esac; fi",
      "exit 0",
    ].join("\n"),
  );
  chmodSync(join(d, "bin/docker"), 0o755);
});
afterEach(() => rmSync(d, { recursive: true, force: true }));

const file = (name: string) => name.replace(/[/:]/g, "_");
const has = (name: string, keys: string[] = []) => writeFileSync(join(images, file(name)), keys.map((k) => `${k}\n`).join(""));
const served = (name: string, keys: string[] = []) => writeFileSync(join(d, "registry", file(name)), keys.map((k) => `${k}\n`).join(""));
const run = (script: string) => {
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${join(d, "bin")}:${process.env.PATH}` } });
  return { status: r.status, out: r.stdout + r.stderr, log: existsSync(join(d, "log")) ? readFileSync(join(d, "log"), "utf8") : "" };
};

describe("imageLabelSteps", () => {
  const check = (keys: string[], opts?: { proxyLabels?: boolean }) => {
    has("img:1", keys);
    return run(["set -e", ...imageLabelSteps("'img:1'", opts), "echo GO"].join("\n"));
  };
  it("lets ordinary labels through and an image that is not here", () => {
    for (const keys of [[], ["maintainer", "org.opencontainers.image.title", "com.docker.compose.project", "x.traefik.y", "mytugra.z"]]) expect(check(keys).out).toBe("GO\n");
    expect(run(["set -e", ...imageLabelSteps("'none:1'"), "echo GO"].join("\n")).out).toBe("GO\n");
  });
  it("stops at a routing or bookkeeping label in any spelling the proxy reads the same", () => {
    for (const key of ["traefik.enable", "Traefik.HTTP.routers.x.rule", " traefik.enable", "tugra.role", "traefi\u212a.enable", "a\tb"]) {
      const r = check(["maintainer", key]);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(/TUGRA: the image img:1 carries the label .* refusing to run it/);
      expect(r.out).not.toContain("GO");
    }
  });
  it("the owner's grant for proxy labels lets traefik.* through, never tugra.*", () => {
    expect(check(["traefik.enable"], { proxyLabels: true }).status).toBe(0);
    expect(check(["traefik.enable", "tugra.app"], { proxyLabels: true }).status).toBe(1);
  });
});

describe("an app's image is checked before its running version is touched", () => {
  const app = { id: "abc", name: "a", source: "GIT", gitUrl: null, buildType: "DOCKERFILE", env: {}, exposeMode: "none", preDeployCommand: "migrate" } as unknown as AppSpec;
  const probe = { probe: { kind: "stableWait" as const }, retries: 1, intervalSec: 1 };
  it.each([
    ["a restart of a kept version", () => buildRunScript(app, "v1", false)],
    ["rolling", () => buildRollingDeployScript(app, "v1", { ...probe, build: false } as never)],
    ["recreate", () => buildRecreateDeployScript(app, "v1", { ...probe, prevVersion: "v0", build: false } as never)],
  ])("%s", (_n, script) => {
    has("tugra_abc:v1", ["traefik.http.routers.x.rule"]);
    const r = run(script());
    expect(r.status).toBe(1);
    expect(r.out).toContain("refusing to run it");
    expect(r.log).not.toMatch(/^(rm|stop|run) /m);
  });
  it("a build is checked before the pre-deploy command runs in its image", () => {
    const s = buildRunScript(app, "v1", true);
    expect(s.indexOf("refusing to run it")).toBeGreaterThan(0);
    expect(s.indexOf("refusing to run it")).toBeLessThan(s.indexOf("TUGRA_PREDEPLOY"));
  });
});

describe("composeImagesSteps", () => {
  const cmd = (g = "") => `docker compose ${g}-p p -f f `;
  const go = (o: { forced?: boolean; build?: boolean; proxyLabels?: boolean } = {}) =>
    run(["set -e", ...(o.forced ? composeRefreshSteps(`${cmd()}config`) : []), ...composeImagesSteps(cmd, { forced: !!o.forced, build: o.build ? { app: { id: "a1" }, policy: join(d, "policy.json"), cmd } : null, proxyLabels: o.proxyLabels }), `${cmd()}up -d --pull never`].join("\n"));
  const stack = (...svc: [string, string, string?][]) => writeFileSync(join(d, "stack"), `name: p\nservices:\n${svc.map(([n, i, p]) => `  ${n}:\n    image: ${i}\n${p ? `    pull_policy: ${p}\n` : ""}`).join("")}networks:\n  default: {}\n`);
  const pulls = (log: string) => log.split("\n").filter((l) => / pull /.test(` ${l}`) && !/ up /.test(l));

  it("pulls what is missing, once and together; what is here is not asked for", () => {
    stack(["a", "a:1"], ["b", "b:1"], ["c", "c:1"]);
    has("a:1");
    served("b:1");
    served("c:1");
    const r = go();
    expect(r.status).toBe(0);
    expect(pulls(r.log)).toEqual(["compose --progress plain -p p -f f pull b c"]);
    expect(r.log).toMatch(/up -d --pull never\n$/);
  });
  it("keeps each service's own pull policy", () => {
    stack(["a", "a:1", "always"], ["b", "b:1", "never"], ["c", "c:1", "missing"], ["e", "localhost/tugra-exact/app-abc:1"]);
    for (const i of ["a:1", "c:1"]) has(i);
    served("a:1");
    expect(pulls(go().log)).toEqual(["compose --progress plain -p p -f f pull a"]);
  });
  it("a label that came with the pull, or with an image already here, stops it before `up`", () => {
    stack(["a", "a:1"], ["b", "b:1"]);
    has("a:1");
    served("b:1", ["traefik.http.routers.x.rule"]);
    const r = go();
    expect(r.status).toBe(1);
    expect(r.out).toContain("the image b:1 carries the label traefik.http.routers.x.rule");
    expect(r.log).not.toContain(" up ");
    expect(go({ proxyLabels: true }).status).toBe(0);
  });
  it("what a repository builds is checked too, after the build", () => {
    stack(["a", "a:1"]);
    has("a:1");
    writeFileSync(join(d, "built"), "tugra.role\n");
    const r = go({ build: true });
    expect(r.status).toBe(1);
    expect(r.out).toContain("the image p-api carries the label tugra.role");
    expect(r.log).not.toContain(" up ");
  });
  it("an image another service of the stack builds is not asked of a registry, also for a hook and on a forced deploy", () => {
    const rest = (extra = "") => `  worker:\n    image: myapp\n${extra}  db:\n    image: b:1\n`;
    const web = "  web:\n    build:\n      context: /src\n    image: myapp\n";
    const steps = (forced: boolean, hook: { service: string; profiled: boolean } | null) =>
      run(["set -e", ...(forced ? composeRefreshSteps(`${cmd()}config`) : []), ...composeImagesSteps(cmd, { forced, build: { app: { id: "a1" }, policy: join(d, "policy.json"), cmd }, hook }), `${cmd()}up -d --pull never`].join("\n"));
    writeFileSync(join(d, "built"), "");
    served("b:1");
    for (const [stackText, forced, hook, want] of [
      [web + rest(), false, null, "db"],
      [rest() + web, false, null, "db"], // the builder may come after
      [web + rest("    pull_policy: always\n"), false, null, "db"],
      [web + rest(), false, { service: "worker", profiled: false }, "db"],
      [web + rest(), true, null, "db"],
    ] as const) {
      for (const i of ["b:1", "myapp"]) rmSync(join(images, file(i)), { force: true });
      rmSync(join(d, "log"), { force: true });
      writeFileSync(join(d, "stack"), `services:\n${stackText}`);
      const r = steps(forced, hook);
      expect(r.out).not.toMatch(/exit|refus/);
      expect(r.status).toBe(0);
      expect(pulls(r.log).filter((l) => l.startsWith("compose"))).toEqual([`compose --progress plain -p p -f f pull ${want}`]);
      expect(r.log).toMatch(/ build [\s\S]*up -d --pull never\n$/);
    }
  });
  it("a built image is the same image under every spelling of its name", () => {
    writeFileSync(join(d, "built"), "");
    for (const [builds, runs] of [
      ["myapp", "myapp:latest"],
      ["myapp:latest", "myapp"],
      ["myapp", "docker.io/library/myapp:latest"],
      ["index.docker.io/me/myapp", "me/myapp"],
      ["reg.example:5000/myapp", "reg.example:5000/myapp:latest"],
      ['"myapp"', "myapp:latest"],
    ]) {
      for (const forced of [false, true]) {
        for (const i of ["b_1", file(runs)]) rmSync(join(images, i), { force: true });
        rmSync(join(d, "log"), { force: true });
        served("b:1");
        writeFileSync(join(d, "stack"), `services:\n  web:\n    build:\n      context: /src\n    image: ${builds}\n  worker:\n    image: ${runs}\n  db:\n    image: b:1\n`);
        const r = go({ build: true, forced });
        expect({ runs, status: r.status, compose: pulls(r.log).filter((l) => l.startsWith("compose")) }).toEqual({ runs, status: 0, compose: ["compose --progress plain -p p -f f pull db"] });
        expect(r.log).not.toMatch(/^pull .*myapp/m);
      }
    }
  });
  it("another tag, repository or registry is another image", () => {
    writeFileSync(join(d, "built"), "");
    writeFileSync(join(d, "stack"), "services:\n  web:\n    build:\n      context: /src\n    image: myapp\n  a:\n    image: myapp:1\n  c:\n    image: library/x/myapp\n  e:\n    image: ghcr.io/myapp:latest\n");
    for (const i of ["myapp:1", "library/x/myapp", "ghcr.io/myapp:latest"]) served(i);
    expect(pulls(go({ build: true }).log)).toEqual(["compose --progress plain -p p -f f pull a c e"]);
  });
  it("an image that only looks like a built one is still pulled, and so is a shared one when nothing is built", () => {
    writeFileSync(join(d, "built"), "");
    writeFileSync(join(d, "stack"), "services:\n  web:\n    build:\n      context: /src\n    image: myapp\n  a:\n    image: myapp2\n  c:\n    image: x/myapp\n");
    served("myapp2");
    served("x/myapp");
    expect(pulls(go({ build: true }).log)).toEqual(["compose --progress plain -p p -f f pull a c"]);
    rmSync(join(d, "log"));
    served("myapp");
    writeFileSync(join(d, "stack"), "services:\n  web:\n    build:\n      context: /src\n    image: myapp\n  a:\n    image: myapp\n");
    expect(pulls(go().log)).toEqual(["compose --progress plain -p p -f f pull a"]);
  });
  it("a forced deploy pulls all again; an image its registry refuses is run from here; one that is nowhere is named", () => {
    stack(["a", "a:1"], ["b", "b:1"]);
    has("a:1");
    has("b:1");
    served("a:1");
    served("b:1");
    expect(pulls(go({ forced: true }).log)).toContain("compose --progress plain -p p -f f pull a b");
    rmSync(join(d, "registry", "b_1"));
    rmSync(join(d, "log"));
    const kept = go({ forced: true });
    expect(kept.status).toBe(0);
    expect(pulls(kept.log).some((l) => l.startsWith("compose"))).toBe(false);
    rmSync(join(images, "b_1"));
    const gone = go({ forced: true });
    expect(gone.status).not.toBe(0);
    expect(gone.out).toContain("TUGRA_IMAGE_UNAVAILABLE");
    expect(gone.out).toContain("b:1");
  });
  it("a pre-deploy hook starts what its service depends on: nothing of the stack runs before the check", () => {
    writeFileSync(join(d, "stack"), "services:\n  web:\n    image: a:1\n  side:\n    image: b:1\n");
    has("a:1");
    served("a:1");
    has("b:1", ["traefik.http.routers.x.rule"]);
    const app = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: a:1\n    depends_on: [side]\n  side:\n    image: b:1\n", env: {}, hostPort: null, containerPort: null, composeHookService: "web", preDeployCommand: "migrate" } as unknown as AppSpec;
    const script = buildComposeUpScript(app).replaceAll("/etc/tugra", join(d, "etc"));
    const r = run(script);
    expect(r.out).toContain("the image b:1 carries the label traefik.http.routers.x.rule");
    expect(r.status).toBe(1);
    expect(r.log).not.toMatch(/ (run|up) /);
    has("b:1");
    expect(run(script).log).toMatch(/ run --rm -T --pull never /);
  });
  it("the hook's service is pulled again on every deploy, and what came is checked; `never` and a kept local tag are left alone", () => {
    const hook = (policy?: string, image = "a:1") => {
      stack(["web", image, policy], ["b", "b:1"]);
      has(image);
      has("b:1");
      rmSync(join(d, "log"), { force: true });
      return run(["set -e", ...composeImagesSteps(cmd, { forced: false, build: null, hook: { service: "web", profiled: false } }), `${cmd()}up`].join("\n"));
    };
    served("a:1");
    expect(pulls(hook().log)).toEqual(["compose --progress plain -p p -f f pull web"]);
    for (const r of [hook("never"), hook(undefined, "localhost/tugra-exact/app-abc:1")]) {
      expect(r.status).toBe(0);
      expect(pulls(r.log)).toEqual([]);
    }
    served("a:1", ["traefik.enable"]);
    expect(hook().out).toContain("the image a:1 carries the label traefik.enable");
    expect(hook().log).not.toContain(" up");
  });
  it("a hook service that only a profile turns on is asked for by name, after the stack", () => {
    const NS = " --build-arg 'BUILDKIT_CACHE_MOUNT_NS=a1'";
    const s = composeImagesSteps(cmd, { forced: false, build: { app: { id: "a1" }, policy: "/p", cmd }, hook: { service: "job", profiled: true } }).join("\n");
    for (const part of ["config", "build", "config --images"]) expect(s.indexOf(`-f f ${part}${part === "build" ? `${NS} --with-dependencies` : ""} 'job'`)).toBeGreaterThan(s.indexOf(`-f f ${part}${part === "build" ? `${NS}\n` : ")"}`));
  });
});

describe("the compose identity of an image that `docker run` starts", () => {
  // the stand-in prints what the format asks for: keys, and the project line only when the check wants it
  const check = (project: string, hubProject?: string) => {
    has("img:1", ["com.docker.compose.project", "com.docker.compose.service", ...(hubProject ? [`com.docker.compose.project = ${project}`] : [])]);
    return run(["set -e", ...imageLabelSteps("'img:1'", { hubProject }), "echo GO"].join("\n"));
  };
  it("an image compose built for any project runs; one that names the hub's stack or an app's does not", () => {
    for (const p of ["shop", "tugra-site", "mytugra", "tugras"]) expect(check(p, "tugra").out).toBe("GO\n");
    for (const p of ["tugra", "tugra_abc"]) expect(check(p, "tugra").status).toBe(1);
    expect(check("panel", "panel").status).toBe(1);
  });
  it("compose sets these labels itself, so there they are not looked at", () => {
    expect(composeImagesSteps((g = "") => `docker compose ${g}`, { forced: false, build: { app: { id: "a1" }, policy: "/p", cmd: () => "docker compose " } }).join("\n")).not.toContain("com.docker.compose");
    expect(buildRunScript({ id: "abc", name: "a", source: "GIT", gitUrl: null, buildType: "DOCKERFILE", env: {}, exposeMode: "none" } as unknown as AppSpec, "v1", false)).toContain('"com.docker.compose.project"');
  });
  it("io.tugra.* is Tugra's too", () => {
    has("img:1", ["io.tugra.refresh"]);
    expect(run(["set -e", ...imageLabelSteps("'img:1'", { proxyLabels: true })].join("\n")).status).toBe(1);
  });
});
