/**
 * Matrix rows 49 and 50, run for real: the script ApplicationsService.moveBuildScript hands the agent is executed by bash against a REAL git
 * repository (a monorepo whose app lives in a subfolder). Only the programs that need a Docker daemon or the network are stubs that record
 * how they were called (docker, nixpacks, railpack, pack); git, mkdir, cd, pwd -P, case, awk, base64 are the real ones.
 *
 * Row 49: the build context and the Dockerfile are the app's subfolder, not the repository root, and a base directory that is a symlink out
 * of the clone is refused. Row 50: whichever builder the app deploys with (Dockerfile, Nixpacks, Railpack, Heroku buildpacks, static), the
 * move builds with that same builder and the same command as the normal deploy.
 *
 * The script writes under /etc/tugra, which here is a directory of the test's own (so no root is needed, and a real server's builds are never
 * touched); what the stubs recorded is read back with the path the script was written with. A CI runner that cannot run this fails, it never skips.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationsService } from "../applications/applications.service";
import { buildRunScript } from "../deploy/deploy-script";

const sh = (cmd: string, args: string[], cwd?: string) => spawnSync(cmd, args, { cwd, encoding: "utf8" });
const canRun = process.platform === "linux" && sh("git", ["--version"]).status === 0 && sh("bash", ["-c", "true"]).status === 0;
const d = canRun || process.env.CI ? describe : describe.skip;
// eslint-disable-next-line no-console
if (!canRun && !process.env.CI) console.warn("[move-build] needs Linux with git and bash: skipped on this machine (CI runs it)");

d("the move's build, run for real (rows 49, 50)", () => {
  let dir: string;
  let repo: string;
  let sha: string;
  let escapeSha: string;
  let bin: string;
  let log: string;
  const URL = "https://git.example.com/acme/monorepo.git"; // a deploy clones a remote address only; git is told that `repo` answers for it
  let etc: string; // what /etc/tugra is for the scripts run here

  const git = (...a: string[]) => {
    const r = sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...a], repo);
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mvbuild-"));
    repo = join(dir, "repo");
    etc = join(dir, "etc-tugra");
    mkdirSync(join(repo, "apps/api/docker"), { recursive: true });
    mkdirSync(join(repo, "apps/web"), { recursive: true });
    writeFileSync(join(repo, "Dockerfile"), "FROM scratch\n# ROOT\n");
    writeFileSync(join(repo, "apps/api/Dockerfile"), "FROM scratch\n# API\n");
    writeFileSync(join(repo, "apps/api/docker/Dockerfile.prod"), "FROM scratch\n# API-PROD\n");
    writeFileSync(join(repo, "apps/api/package.json"), "{}\n");
    writeFileSync(join(repo, "apps/web/Dockerfile"), "FROM scratch AS production\n# WEB\n");
    writeFileSync(join(repo, "apps/web/package.json"), "{}\n");
    writeFileSync(join(repo, "package.json"), "{}\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "monorepo");
    sha = git("rev-parse", "HEAD");
    // on its own branch: Nixpacks, Railpack and pack refuse a whole repository that has such a link, whatever the base directory is
    git("checkout", "-q", "-b", "escape");
    symlinkSync("/etc", join(repo, "escape"));
    git("add", "-A");
    git("commit", "-q", "-m", "a folder that is a link out of the clone");
    escapeSha = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, ".gitconfig"), `[url "file://${repo}"]\n\tinsteadOf = ${URL}\n`); // HOME of the scripts
    bin = join(dir, "bin");
    mkdirSync(bin);
    log = join(dir, "calls.log");
    // Each stub writes one line: its name, its arguments, the working directory it was started in, and what it can see at the paths it was given.
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    const note = `echo "$(basename "$0") $* @cwd=$PWD" >> "$LOG"`;
    stub(
      "docker",
      [
        note,
        'case "$1" in',
        "  run) echo 'TUGRA_HOST_UNAVAILABLE reason=test' ;;",
        "  build) f=; ctx=; prev=; for a in \"$@\"; do [ \"$prev\" = -f ] && f=$a; prev=$a; ctx=$a; done",
        '         echo "DOCKERFILE_FIRSTLINES=$(tail -n 1 "$f" 2>/dev/null) CONTEXT=$ctx CONTEXT_HAS=$(ls "$ctx" 2>/dev/null | tr \'\\n\' , )" >> "$LOG" ;;',
        "  image) [ \"$2\" = inspect ] && { echo 1000; exit 0; } ;;",
        "esac",
        "exit 0",
      ].join("\n"),
    );
    for (const b of ["nixpacks", "railpack", "pack"]) stub(b, `${note}\n[ "$1" = plan ] && echo '{}'\nexit 0`);
    stub("curl", "exit 0");
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const SHA_ = () => sha;
  const appRow = (over: Record<string, unknown> = {}) => ({
    id: "mvapp1",
    teamId: "t1",
    environmentId: "e1",
    serverId: "s1",
    name: "api",
    source: "GIT",
    gitUrl: URL,
    gitBranch: "main",
    gitCommit: null,
    gitSubmodules: false,
    gitLfs: false,
    gitShallowClone: true,
    buildType: "DOCKERFILE",
    dockerfilePath: null,
    baseDirectory: null,
    buildServerId: null,
    clusterId: null,
    gitSourceId: null,
    disableBuildCache: false,
    injectEnvAsBuildArgs: false,
    env: {},
    containerPort: 3000,
    hostPort: null,
    networks: [],
    networkAliases: [],
    extraDomains: [],
    ipAllowlist: [],
    ...over,
  });

  /** The real ApplicationsService.moveBuildScript / toSpec; only what needs a database or a vault is replaced. */
  const service = () => {
    const svc = Object.create(ApplicationsService.prototype) as unknown as Record<string, unknown>;
    svc.crypto = { encrypt: (s: string) => s, decrypt: (s: string) => s, hmac: (s: string) => `hmac of ${s}` };
    svc.gitSources = { cloneToken: async () => null };
    // no app of another project has a registry login of its own (loadForeignRepos)
    svc.prisma = { application: { findMany: async () => [] }, privateImage: { findMany: async () => [] }, sharedVariable: { findMany: async () => [] }, appRunSecrets: { findUnique: async () => null, upsert: async () => undefined } };
    svc.logger = { warn: () => undefined };
    svc.attachResolvedEnv = async (_a: unknown, spec: { env?: Record<string, string> }) => {
      spec.env = {};
      return { autoMultiline: [] };
    };
    svc.logAutoMultiline = () => undefined;
    svc.appBuildSecrets = () => ({});
    svc.deployTimeoutMs = () => 60_000;
    return svc as unknown as ApplicationsService;
  };

  const run = (script: string) => {
    writeFileSync(log, "");
    rmSync(etc, { recursive: true, force: true });
    const asWritten = (s: string) => s.replaceAll(etc, "/etc/tugra");
    const r = spawnSync("bash", ["-c", script.replaceAll("/etc/tugra", etc)], { env: { PATH: `${bin}:${process.env.PATH}`, LOG: log, HOME: dir, TUGRA_AGENT_IMAGE: "agent:test" }, encoding: "utf8" });
    return { code: r.status, out: asWritten(`${r.stdout}${r.stderr}`), calls: asWritten(readFileSync(log, "utf8")).split("\n").filter(Boolean) };
  };
  const moveScript = async (over: Record<string, unknown> = {}, pin = SHA_()) => (await service().moveBuildScript(appRow(over) as never, "mv9", { sha: pin, message: null })).script;

  describe("row 49: a monorepo app keeps its subfolder", () => {
    it("builds from apps/api with the app's Dockerfile inside it, and the repository root is not the context", async () => {
      const r = run(await moveScript({ baseDirectory: "apps/api", dockerfilePath: "docker/Dockerfile.prod" }));
      expect(r.code).toBe(0);
      const build = r.calls.find((c) => c.startsWith("docker build "))!;
      expect(build).toMatch(/ -t tugra_mvapp1:mvmv9 /);
      expect(build).toMatch(/ -f \/etc\/tugra\/builds\/mvapp1-[0-9a-f]{12}\/apps\/api\/docker\/Dockerfile\.prod /);
      expect(build).toMatch(/ \/etc\/tugra\/builds\/mvapp1-[0-9a-f]{12}\/apps\/api @cwd=/);
      // what the Docker daemon would have read: the monorepo's api Dockerfile and the api folder, not the root
      const seen = r.calls.find((c) => c.startsWith("DOCKERFILE_FIRSTLINES="))!;
      expect(seen).toContain("DOCKERFILE_FIRSTLINES=# API-PROD");
      expect(seen).toContain("CONTEXT_HAS=Dockerfile,docker,package.json,");
      expect(seen).not.toContain("apps,");
    });

    it("defaults to the Dockerfile in that folder, and without a base directory builds the repository root as before", async () => {
      const sub = run(await moveScript({ baseDirectory: "apps/api" }));
      expect(sub.calls.find((c) => c.startsWith("DOCKERFILE_FIRSTLINES="))).toContain("DOCKERFILE_FIRSTLINES=# API ");
      const root = run(await moveScript());
      expect(root.code).toBe(0);
      expect(root.calls.find((c) => c.startsWith("DOCKERFILE_FIRSTLINES="))).toContain("DOCKERFILE_FIRSTLINES=# ROOT ");
      expect(root.calls.find((c) => c.startsWith("DOCKERFILE_FIRSTLINES="))).toContain("CONTEXT_HAS=Dockerfile,apps,");
    });

    it("builds the pinned commit: a later commit on the branch never reaches the build", async () => {
      writeFileSync(join(repo, "apps/api/Dockerfile"), "FROM scratch\n# API-LATER\n");
      git("commit", "-q", "-am", "later");
      const r = run(await moveScript({ baseDirectory: "apps/api" }));
      expect(r.calls.find((c) => c.startsWith("DOCKERFILE_FIRSTLINES="))).toContain("DOCKERFILE_FIRSTLINES=# API ");
      expect(r.out).toContain(`TUGRA_COMMIT=${sha}`);
    });

    it("a base directory that is missing, or a symlink out of the clone, stops the build before docker is called", async () => {
      const missing = run(await moveScript({ baseDirectory: "apps/nope" }));
      expect(missing.code).not.toBe(0);
      expect(missing.out).toContain("base directory not found in the repository");
      expect(missing.calls.some((c) => c.startsWith("docker build"))).toBe(false);
      const escape = run(await moveScript({ baseDirectory: "escape", gitBranch: "escape" }, escapeSha));
      expect(escape.code).not.toBe(0);
      expect(escape.out).toContain("base directory resolves outside the repository");
      expect(escape.calls.some((c) => c.startsWith("docker build"))).toBe(false);
    });
  });

  describe("row 50: the move builds with the builder the app deploys with", () => {
    /** The builder invocation of a run, with the build's directory (a move's build has its own nonce-named one) and the image version blanked so two runs compare. */
    const builder = (calls: string[], tool: string) => {
      const c = calls.find((x) => x.startsWith(`${tool} build `));
      return c?.replace(/tugra_mvapp1:\S+/g, "<tag>").replace(/mvapp1(-[0-9a-f]{12})?/g, "<build>").replace(/@cwd=.*$/, "").trim();
    };
    const table: Array<[string, string, Record<string, unknown>]> = [
      ["DOCKERFILE", "docker", { dockerBuildTarget: "production" }],
      ["NIXPACKS", "nixpacks", { nixpacksStartCmd: "node dist/main.js" }],
      ["RAILPACK", "railpack", {}],
      ["HEROKU", "pack", {}],
      ["STATIC", "docker", { buildCommand: "npm run build", outputDir: "dist" }],
    ];

    it.each(table)("%s: the move runs `%s build` on the app's base directory, exactly the command a normal deploy runs", async (buildType, tool, extra) => {
      const over = { buildType, baseDirectory: "apps/web", ...extra };
      const moved = run(await moveScript(over));
      expect(moved.code).toBe(0);
      const others = ["docker", "nixpacks", "railpack", "pack"].filter((t) => t !== tool);
      for (const o of others) {
        // docker build is also what the static builder and the Dockerfile builder share; only the buildpack tools must not appear
        if (o !== "docker") expect(moved.calls.some((c) => c.startsWith(`${o} build `))).toBe(false);
      }
      if (buildType !== "STATIC" && buildType !== "DOCKERFILE") expect(moved.calls.some((c) => c.startsWith("docker build "))).toBe(false);
      // the same app, deployed normally (the real deploy script, same stubs): the same builder command
      const svc = service() as unknown as { toSpec: (a: unknown) => Record<string, unknown>; buildCacheSalt: (id: string) => string };
      const spec = svc.toSpec(appRow(over));
      spec.env = {};
      spec.buildCacheSalt = svc.buildCacheSalt("mvapp1"); // as every deploy sets it: the two builds share the app's cache mounts
      const normal = run(buildRunScript({ ...spec, gitCommit: sha } as never, "dep1"));
      expect(builder(moved.calls, tool)).toBeTruthy();
      expect(builder(moved.calls, tool)).toBe(builder(normal.calls, tool));
      expect(builder(moved.calls, tool)).toContain("/apps/web");
      if (buildType === "NIXPACKS") expect(moved.calls.find((c) => c.startsWith("nixpacks plan"))).toBeTruthy();
    });

    it("the image the move builds carries the move's tag and nothing runs: no container is started, nothing is pushed", async () => {
      const r = run(await moveScript({ buildType: "RAILPACK", baseDirectory: "apps/web" }));
      expect(r.calls.some((c) => /^docker (run -d|push|rm -f|stop|start)/.test(c))).toBe(false);
      expect(builder(r.calls, "railpack")).toContain("--name <tag>");
      expect(r.calls.find((c) => c.startsWith("railpack build "))).toContain("--name tugra_mvapp1:mvmv9");
      expect(existsSync(join(etc, "builds"))).toBe(true);
    });
  });
});
