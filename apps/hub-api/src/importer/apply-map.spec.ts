import { importAliasOf, foreignAppToCreateInput, foreignAppToIngressPlan, foreignAppToPostCreateConfig, foreignAppToVolumes, mapCustomLabels } from "./apply-map";
import type { SourceAppExtras } from "./import-source";
import { CreateAppSchema, SetVolumesSchema } from "../applications/dto";
import type { ForeignApp, ForeignVolume } from "./foreign-fleet";
import { mapApplication } from "./sources/coolify-map";
import { traefikLabels } from "../deploy/deploy-script";

const base = (over: Partial<ForeignApp>): ForeignApp => ({ sourceRef: "a", name: "app", kind: "git", buildPack: "nixpacks", ...over });
const vol = (over: Partial<ForeignVolume>): ForeignVolume => ({ mountPath: "/data", type: "named", ...over });
const appWith = (volumes: ForeignVolume[], over: Partial<ForeignApp> = {}): ForeignApp => base({ kind: "git", buildPack: "nixpacks", git: { url: "g" }, volumes, ...over });
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;

describe("foreignAppToCreateInput", () => {
  it("maps a git app (buildType, repo, server, env, deploy:false, imported tag)", () => {
    const input = foreignAppToCreateInput(
      base({ name: "web", kind: "git", buildPack: "nixpacks", git: { url: "https://git/x", branch: "main" }, ports: [3000], domains: [{ host: "a.com", https: true, primary: true }] }),
      { KEY: "val" },
      { serverId: "t-srv", environmentId: "env1", sourceTag: "coolify" },
    );
    expect(input).toMatchObject({
      name: "web",
      serverId: "t-srv",
      environmentId: "env1",
      source: "GIT",
      buildType: "NIXPACKS",
      gitUrl: "https://git/x",
      gitBranch: "main",
      env: { KEY: "val" },
      deploy: false,
      tags: ["imported", "coolify"],
      containerPort: 3000,
      domain: "a.com",
      https: true,
      exposeMode: "custom",
    });
    expect(input.image).toBeUndefined();
    expect(input.composeFile).toBeUndefined();
  });

  it("maps an image app and uses exposeMode none when there is no domain", () => {
    const input = foreignAppToCreateInput(base({ kind: "image", buildPack: "image", image: "redis:7" }), {}, { serverId: "t-srv" });
    expect(input).toMatchObject({ source: "IMAGE", image: "redis:7", exposeMode: "none", tags: ["imported"] });
    expect(input.gitUrl).toBeUndefined();
    expect(input.domain).toBeUndefined();
  });

  it("maps a compose app carrying its compose file (when resolved)", () => {
    const input = foreignAppToCreateInput(base({ kind: "compose", buildPack: "dockercompose", composeFile: "services: {}" }), {}, { serverId: "t-srv" });
    expect(input).toMatchObject({ source: "COMPOSE", composeFile: "services: {}" });
  });

  it("maps a git-sourced compose to COMPOSE + gitUrl + composePath (no baseDirectory, no composeFile) and links gitSourceId", () => {
    const input = foreignAppToCreateInput(
      base({ kind: "compose", buildPack: "dockercompose", git: { url: "https://github.com/acme/playtolk.git", branch: "main", composePath: "./docker-compose.prod.yml", provider: "github" } }),
      {},
      { serverId: "t-srv", gitSourceId: "gs-1" },
    );
    expect(input).toMatchObject({ source: "COMPOSE", gitUrl: "https://github.com/acme/playtolk.git", gitBranch: "main", composePath: "docker-compose.prod.yml", gitSourceId: "gs-1" });
    expect(input.composeFile).toBeUndefined();
    expect(input.baseDirectory).toBeUndefined();
    expect(CreateAppSchema.safeParse(input).success).toBe(true); // satisfies the dto refine (composePath only for COMPOSE+gitUrl, never both)
  });

  it("a compose with a stored composeFile never also gets a git source (dto: never both)", () => {
    const input = foreignAppToCreateInput(base({ kind: "compose", buildPack: "dockercompose", composeFile: "services: {}", git: { url: "https://x/y.git", composePath: "c.yml" } }), {}, { serverId: "t-srv", gitSourceId: "gs-1" });
    expect(input.composeFile).toBe("services: {}");
    expect(input.gitUrl).toBeUndefined();
    expect(input.composePath).toBeUndefined();
    expect(input.gitSourceId).toBeUndefined();
  });

  it("coerces empty-string optional fields to undefined (Coolify stores '') so the schema accepts them", () => {
    const input = foreignAppToCreateInput(
      base({ kind: "git", buildPack: "nixpacks", git: { url: "g" }, buildCommand: "", publishDirectory: "" }),
      {},
      { serverId: "t-srv" },
    );
    expect(input.buildCommand).toBeUndefined();
    expect(input.outputDir).toBeUndefined();
  });

  it("carries a static build's output directory + dockerfile path, normalized to Tugra's relative form", () => {
    const input = foreignAppToCreateInput(
      base({ kind: "git", buildPack: "static", git: { url: "g", dockerfilePath: "/Dockerfile" }, publishDirectory: "/dist" }),
      {},
      { serverId: "t-srv" },
    );
    // Coolify stores these absolute (leading slash); the importer strips it so the stored value matches a
    // manual create (REPO_PATH is relative-only, and the importer bypasses that DTO).
    expect(input).toMatchObject({ source: "GIT", buildType: "STATIC", outputDir: "dist", dockerfilePath: "Dockerfile" });
  });

  it("wires + normalizes the monorepo base directory (was dropped before), and treats the repo root as none", () => {
    const sub = foreignAppToCreateInput(
      base({ kind: "git", buildPack: "nixpacks", git: { url: "g", baseDirectory: "/apps/api/" } }),
      {},
      { serverId: "t-srv" },
    );
    expect(sub.baseDirectory).toBe("apps/api");
    // Coolify's default base_directory is "/" (repo root) → Tugra represents that as no base directory.
    for (const root of ["/", "", "."]) {
      const r = foreignAppToCreateInput(base({ kind: "git", buildPack: "nixpacks", git: { url: "g", baseDirectory: root } }), {}, { serverId: "t-srv" });
      expect(r.baseDirectory).toBeUndefined();
    }
  });

  it("links a git import to a resolved GitSource when opts.gitSourceId is given, and omits it otherwise", () => {
    const withLink = foreignAppToCreateInput(
      base({ kind: "git", buildPack: "nixpacks", git: { url: "https://github.com/o/r.git", provider: "github" } }),
      {},
      { serverId: "t-srv", gitSourceId: "gs-1" },
    );
    expect(withLink.gitSourceId).toBe("gs-1");
    const noLink = foreignAppToCreateInput(base({ kind: "git", buildPack: "nixpacks", git: { url: "https://github.com/o/r.git" } }), {}, { serverId: "t-srv" });
    expect(noLink.gitSourceId).toBeUndefined();
  });

  it("never attaches gitSourceId to a non-git import", () => {
    const img = foreignAppToCreateInput(base({ kind: "image", buildPack: "image", image: "redis:7" }), {}, { serverId: "t-srv", gitSourceId: "gs-1" });
    expect(img.gitSourceId).toBeUndefined();
  });
});

describe("foreignAppToVolumes", () => {
  it("maps a named volume to an empty AppVolume, deriving the name from the path (source name ignored)", () => {
    const m = foreignAppToVolumes(appWith([vol({ name: "7f3e_Data", mountPath: "/data", type: "named" })]));
    expect(m.volumes).toEqual([{ name: "data", path: "/data" }]);
    expect(m.skipped).toEqual([]);
  });

  it("maps a bind mount to an empty named volume at the same container path, never reflecting the source host path", () => {
    const m = foreignAppToVolumes(appWith([vol({ hostPath: "/srv/media", mountPath: "/media", type: "bind" })]));
    expect(m.volumes).toEqual([{ name: "media", path: "/media" }]);
    expect(JSON.stringify(m)).not.toContain("srv"); // the source host path must not leak into the mapping
  });

  it("skips empty / root mount paths as no-mount-path", () => {
    const m = foreignAppToVolumes(appWith([vol({ mountPath: "" }), vol({ mountPath: "/" }), vol({ mountPath: "//" })]));
    expect(m.volumes).toEqual([]);
    expect(m.skipped.map((s) => s.reason)).toEqual(["no-mount-path", "no-mount-path", "no-mount-path"]);
  });

  it("skips paths that break the deploy-shell grammar as invalid-path", () => {
    const bad = ["/a/../etc", "/x y", "/x;rm", "/x:ro", "/x,y", "/x=y", "/x$HOME", "/.", `/${"a".repeat(600)}`];
    const m = foreignAppToVolumes(appWith(bad.map((p) => vol({ mountPath: p }))));
    expect(m.volumes).toEqual([]);
    expect(m.skipped).toHaveLength(bad.length);
    expect(m.skipped.every((s) => s.reason === "invalid-path")).toBe(true);
  });

  it("dedupes mounts that canonicalize to the same path (first wins)", () => {
    const m = foreignAppToVolumes(appWith([vol({ mountPath: "/data" }), vol({ mountPath: "/data/" }), vol({ mountPath: "/data//" })]));
    expect(m.volumes).toEqual([{ name: "data", path: "/data" }]);
    expect(m.skipped.map((s) => s.reason)).toEqual(["duplicate-path", "duplicate-path"]);
  });

  it("resolves name collisions between distinct paths that slug the same", () => {
    const m = foreignAppToVolumes(appWith([vol({ mountPath: "/a/b" }), vol({ mountPath: "/a-b" })]));
    expect(m.volumes.map((v) => v.name).sort()).toEqual(["a-b", "a-b-2"]);
    expect(new Set(m.volumes.map((v) => v.name)).size).toBe(2); // unique
    expect(m.volumes.map((v) => v.path).sort()).toEqual(["/a-b", "/a/b"]);
  });

  it("caps at 20 volumes and reports the rest as over-limit", () => {
    const m = foreignAppToVolumes(appWith(Array.from({ length: 25 }, (_, i) => vol({ mountPath: `/m${i}` }))));
    expect(m.volumes).toHaveLength(20);
    expect(m.skipped.filter((s) => s.reason === "over-limit")).toHaveLength(5);
  });

  it("skips file mounts (config-file content is out of scope)", () => {
    const m = foreignAppToVolumes(appWith([vol({ mountPath: "/etc/app.conf", type: "file" }), vol({ mountPath: "/data", type: "named" })]));
    expect(m.volumes).toEqual([{ name: "data", path: "/data" }]);
    expect(m.skipped).toEqual([{ mountPath: "/etc/app.conf", reason: "file-mount" }]);
  });

  it("declares nothing for a compose app (its volumes live in the compose file)", () => {
    const m = foreignAppToVolumes(appWith([vol({ mountPath: "/data" }), vol({ mountPath: "/x" })], { kind: "compose", buildPack: "dockercompose", composeFile: "services: {}" }));
    expect(m.volumes).toEqual([]);
    expect(m.skipped.map((s) => s.reason)).toEqual(["compose-managed", "compose-managed"]);
  });

  it("returns empty for an app with no volumes (undefined or [])", () => {
    expect(foreignAppToVolumes(appWith([]))).toEqual({ volumes: [], skipped: [] });
    expect(foreignAppToVolumes(base({ git: { url: "g" } }))).toEqual({ volumes: [], skipped: [] });
  });

  it("is deterministic and independent of discovery order", () => {
    const vols = [vol({ mountPath: "/c" }), vol({ mountPath: "/a" }), vol({ mountPath: "/b" })];
    const forward = foreignAppToVolumes(appWith([...vols]));
    const reversed = foreignAppToVolumes(appWith([...vols].reverse()));
    expect(forward).toEqual(reversed);
    expect(forward.volumes.map((v) => v.path)).toEqual(["/a", "/b", "/c"]);
  });

  it("truncates a long slug to a schema-valid name", () => {
    const longPath = `/${"abcdefghij".repeat(6)}`; // 61-char path, well under the 512 limit
    const m = foreignAppToVolumes(appWith([vol({ mountPath: longPath })]));
    expect(m.volumes).toHaveLength(1);
    expect(m.volumes[0].name.length).toBeLessThanOrEqual(41);
    expect(NAME_RE.test(m.volumes[0].name)).toBe(true);
  });

  it("every produced volume satisfies SetVolumesSchema and the name regex (property check)", () => {
    const fixtures: ForeignApp[] = [
      appWith([vol({ name: "7f3e_Data", mountPath: "/data" }), vol({ hostPath: "/srv/x", mountPath: "/media", type: "bind" })]),
      appWith([vol({ mountPath: "/a/b" }), vol({ mountPath: "/a-b" })]),
      appWith(Array.from({ length: 25 }, (_, i) => vol({ mountPath: `/m${i}` }))),
      appWith([vol({ mountPath: `/${"abcdefghij".repeat(6)}` })]),
    ];
    for (const app of fixtures) {
      const { volumes } = foreignAppToVolumes(app);
      expect(SetVolumesSchema.safeParse({ volumes }).success).toBe(true);
      for (const v of volumes) expect(NAME_RE.test(v.name)).toBe(true);
    }
  });
});

describe("foreignAppToPostCreateConfig", () => {
  it("is empty for an app with none of the L1 fields", () => {
    expect(foreignAppToPostCreateConfig(base({}))).toEqual({ unmapped: [] });
  });

  it("carries autoDeploy, watchPaths, limits, exec-form command to their setter inputs", () => {
    const cfg = foreignAppToPostCreateConfig(
      base({
        autoDeploy: false,
        watchPaths: ["src/**", "!docs/**"],
        limits: { memoryMb: 512, cpus: 1.5, reserveMemoryMb: 256, reserveCpus: 0.5 },
        containerEntrypoint: ["node"],
        containerCommand: ["server.js", "--port=3000"],
        replicas: 3,
      }),
    );
    expect(cfg.autoDeploy).toBe(false);
    expect(cfg.watchPaths).toEqual(["src/**", "!docs/**"]);
    expect(cfg.limits).toEqual({ memoryMb: 512, cpus: 1.5, reserveMemoryMb: 256, reserveCpus: 0.5 });
    expect(cfg.containerCommand).toEqual({ containerEntrypoint: ["node"], containerCommand: ["server.js", "--port=3000"] });
    expect(cfg.replicas).toBe(3);
    expect(cfg.unmapped).toEqual([]);
  });

  it("a Dockerfile build target becomes a schema-valid setBuild input carrying the create-time build fields", () => {
    const cfg = foreignAppToPostCreateConfig(base({ buildPack: "dockerfile", dockerBuildTarget: "prod", git: { url: "g", dockerfilePath: "/docker/Dockerfile", baseDirectory: "/apps/api" } }));
    expect(cfg.build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", dockerBuildTarget: "prod", baseDirectory: "apps/api" });
    // a target on a non-Dockerfile build is reported, not applied
    const nix = foreignAppToPostCreateConfig(base({ buildPack: "nixpacks", dockerBuildTarget: "prod" }));
    expect(nix.build).toBeUndefined();
    expect(nix.unmapped.map((u) => u.field)).toEqual(["dockerBuildTarget"]);
  });

  it("git submodules are turned on through setBuild without losing a build field the create carried", () => {
    const on = (over: Partial<ForeignApp>) => foreignAppToPostCreateConfig(base({ gitSubmodules: true, ...over }));
    expect(on({ buildPack: "nixpacks", git: { url: "g", baseDirectory: "/apps/api" } })).toEqual({ build: { buildType: "NIXPACKS", baseDirectory: "apps/api", gitSubmodules: true }, unmapped: [] });
    expect(on({ buildPack: "dockerfile", git: { url: "g", dockerfilePath: "/docker/Dockerfile" } }).build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", baseDirectory: null, gitSubmodules: true });
    expect(on({ buildPack: "static", git: { url: "g" }, buildCommand: "npm run build", publishDirectory: "/out" }).build).toEqual({ buildType: "STATIC", buildCommand: "npm run build", outputDir: "out", baseDirectory: null, gitSubmodules: true });
    // together with a build target it stays ONE setBuild input
    expect(on({ buildPack: "dockerfile", dockerBuildTarget: "prod", git: { url: "g" } }).build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: null, dockerBuildTarget: "prod", baseDirectory: null, gitSubmodules: true });
  });

  it("the commands a Nixpacks app runs in place of the detected ones go to its build settings", () => {
    const at = (o: Partial<ForeignApp>) => foreignAppToPostCreateConfig(base({ buildPack: "nixpacks", git: { url: "g" }, ownCommands: true, ...o }));
    expect(at({ installCommand: "npm ci", buildCommand: "npm run build:prod", startCommand: " npm run start:prod " })).toEqual({
      build: { buildType: "NIXPACKS", baseDirectory: null, nixpacksInstallCmd: "npm ci", nixpacksBuildCmd: "npm run build:prod", nixpacksStartCmd: "npm run start:prod" },
      unmapped: [],
    });
    expect(at({ startCommand: "node a.js", gitSubmodules: true }).build).toEqual({ buildType: "NIXPACKS", baseDirectory: null, nixpacksStartCmd: "node a.js", gitSubmodules: true });
    expect(at({ startCommand: "" }).build).toBeUndefined();
    // a start command that is not the builder's (Dokploy's is the container's own) stays where it was
    expect(foreignAppToPostCreateConfig(base({ buildPack: "nixpacks", git: { url: "g" }, startCommand: "node a.js" })).build).toBeUndefined();
  });

  it("a command that cannot be carried is said, and does not take the others with it", () => {
    const one = foreignAppToPostCreateConfig(base({ buildPack: "nixpacks", git: { url: "g" }, ownCommands: true, buildCommand: "a\nb", startCommand: "node a.js" }));
    expect(one.build).toMatchObject({ nixpacksStartCmd: "node a.js" });
    expect(one.build).not.toHaveProperty("nixpacksBuildCmd");
    expect(one.unmapped.map((u) => [u.field, u.reasonCode])).toEqual([["buildCommands", "build_commands"]]);
  });

  it("the commands of a Railpack app go to the variables Railpack reads them from", () => {
    const at = (o: Partial<ForeignApp>) => foreignAppToPostCreateConfig(base({ buildPack: "railpack", git: { url: "g" }, ownCommands: true, ...o }));
    expect(at({ installCommand: "npm ci", buildCommand: "npm run b", startCommand: "node a.js" })).toEqual({
      buildArgs: { RAILPACK_INSTALL_CMD: "npm ci", RAILPACK_BUILD_CMD: "npm run b", RAILPACK_START_CMD: "node a.js" },
      unmapped: [],
    });
    const bad = at({ buildCommand: "a\nb", startCommand: "node a.js" });
    expect(bad.buildArgs).toEqual({ RAILPACK_START_CMD: "node a.js" });
    expect(bad.unmapped.map((u) => [u.field, u.reasonCode])).toEqual([["buildCommands", "build_commands"]]);
  });

  it("Git LFS goes to the build settings too, alone or with the submodules", () => {
    const at = (o: Partial<ForeignApp>) => foreignAppToPostCreateConfig(base({ buildPack: "nixpacks", git: { url: "g" }, ...o }));
    expect(at({ gitLfs: true }).build).toEqual({ buildType: "NIXPACKS", baseDirectory: null, gitLfs: true });
    expect(at({ gitLfs: true, gitSubmodules: true }).build).toEqual({ buildType: "NIXPACKS", baseDirectory: null, gitLfs: true, gitSubmodules: true });
    const bad = foreignAppToPostCreateConfig(base({ gitLfs: true, gitSubmodules: true, buildPack: "static", buildCommand: "a\nb", git: { url: "g" } }));
    expect(bad.unmapped.map((u) => [u.field, u.reasonCode])).toEqual([["gitSubmodules", "dokploy_submodules"], ["gitLfs", "git_lfs"]]);
  });

  it("a refused build target does not take the git submodules setting with it", () => {
    const cfg = foreignAppToPostCreateConfig(base({ gitSubmodules: true, buildPack: "dockerfile", dockerBuildTarget: "bad target!", git: { url: "g" } }));
    expect(cfg.build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: null, baseDirectory: null, gitSubmodules: true });
    expect(cfg.unmapped.map((u) => u.field)).toEqual(["dockerBuildTarget"]);
  });

  it("says so when the git submodules setting cannot be applied, and never sets it on a compose or image app", () => {
    const bad = foreignAppToPostCreateConfig(base({ gitSubmodules: true, buildPack: "static", buildCommand: "a\nb", git: { url: "g" } }));
    expect(bad.build).toBeUndefined();
    expect(bad.unmapped.map((u) => [u.field, u.reasonCode])).toEqual([["gitSubmodules", "dokploy_submodules"]]);
    // a compose app has no build settings: the setting goes to its repository source, and a pasted file has none
    expect(foreignAppToPostCreateConfig(base({ gitSubmodules: true, kind: "compose", buildPack: "dockercompose", git: { url: "g" } }))).toEqual({ composeSubmodules: true, unmapped: [] });
    for (const over of [{ kind: "compose", buildPack: "dockercompose", composeFile: "services: {}" }, { kind: "image", buildPack: "image", image: "nginx:1" }] as Array<Partial<ForeignApp>>) {
      expect(foreignAppToPostCreateConfig(base({ gitSubmodules: true, ...over }))).toEqual({ unmapped: [] });
    }
  });

  it("a tag trigger turns auto-deploy OFF (never push-to-deploy by accident) and is reported", () => {
    const cfg = foreignAppToPostCreateConfig(base({ autoDeploy: true, triggerType: "tag" }));
    expect(cfg.autoDeploy).toBe(false);
    expect(cfg.unmapped.map((u) => u.field)).toEqual(["triggerType"]);
    expect(foreignAppToPostCreateConfig(base({ autoDeploy: true, triggerType: "push" })).autoDeploy).toBe(true);
  });

  it("reports (never silently drops) invalid watch paths / out-of-range limits / no-target fields", () => {
    const cfg = foreignAppToPostCreateConfig(base({ watchPaths: ["has space"], limits: { memoryMb: 4 }, dockerContextPath: "./svc", staticSpa: false }));
    expect(cfg.watchPaths).toBeUndefined();
    expect(cfg.limits).toBeUndefined();
    expect(cfg.unmapped.map((u) => u.field).sort()).toEqual(["dockerContextPath", "limits", "staticSpa", "watchPaths"]);
  });

  it("does not apply a container command to a compose app (its YAML owns it)", () => {
    const cfg = foreignAppToPostCreateConfig(base({ kind: "compose", buildPack: "dockercompose", containerCommand: ["x"] }));
    expect(cfg.containerCommand).toBeUndefined();
    expect(cfg.unmapped.map((u) => u.field)).toEqual(["containerCommand"]);
  });
});

describe("foreignAppToIngressPlan", () => {
  const d = (host: string, over: Partial<NonNullable<ForeignApp["domains"]>[number]> = {}) => ({ host, https: true, port: 3000, certType: "le-http" as const, ...over });

  it("is empty for an app with no domains / ports", () => {
    expect(foreignAppToIngressPlan(base({}))).toEqual({ extraDomains: [], serviceDomains: [], extraPorts: [], unmapped: [] });
    expect(foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true })], ports: [3000] }))).toEqual({ extraDomains: [], serviceDomains: [], extraPorts: [], unmapped: [] });
  });

  it("a classic multi-domain app carries every non-primary host as an extra domain (normalized, deduped)", () => {
    const plan = foreignAppToIngressPlan(base({ ports: [3000], domains: [d("a.com", { primary: true }), d("B.Example.com"), d("b.example.com"), d("c.example.com")] }));
    expect(plan).toEqual({ extraDomains: ["b.example.com", "c.example.com"], serviceDomains: [], extraPorts: [], unmapped: [] });
  });

  it("never re-adds the primary's www/bare counterpart (Tugra serves it, the setter rejects it) — reported", () => {
    const plan = foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true }), d("www.a.com")] }));
    expect(plan.extraDomains).toEqual([]);
    expect(plan.unmapped.map((u) => u.field)).toEqual(["domain:www.a.com alias"]);
  });

  it("a compose app routes serviceRef domains to per-service domains; the rest become extra domains", () => {
    const plan = foreignAppToIngressPlan(
      base({
        kind: "compose",
        buildPack: "dockercompose",
        domains: [d("a.com", { primary: true, serviceRef: "web", port: 80 }), d("api.a.com", { serviceRef: "api", port: 8080 }), d("misc.a.com")],
      }),
    );
    expect(plan.serviceDomains).toEqual([{ service: "api", hostname: "api.a.com", port: 8080 }]);
    expect(plan.extraDomains).toEqual(["misc.a.com"]);
    // the compose primary keeps create-time (inferred web service) routing — reported, not dropped
    expect(plan.unmapped.map((u) => u.field)).toEqual(["domain:a.com serviceRef"]);
  });

  it("a service domain with no routing port or with a path is reported, not applied", () => {
    const plan = foreignAppToIngressPlan(
      base({ kind: "compose", buildPack: "dockercompose", domains: [d("a.com", { primary: true }), d("x.a.com", { serviceRef: "x", port: undefined }), d("y.a.com", { serviceRef: "y", port: 81, path: "/p" })] }),
    );
    expect(plan.serviceDomains).toEqual([]);
    expect(plan.unmapped.map((u) => u.field).sort()).toEqual(["domain:x.a.com port", "domain:y.a.com path"]);
  });

  it("the primary domain's path becomes pathPrefix + stripPrefix (strip is FALSE when the source is silent — Dokploy strips only when set — and honors stripPath)", () => {
    expect(foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true, path: "/api/" })] })).domainOptions).toEqual({ pathPrefix: "/api", stripPrefix: false });
    expect(foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true, path: "/v1", stripPath: true })] })).domainOptions).toEqual({ pathPrefix: "/v1", stripPrefix: true });
    expect(foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true, path: "/v1", stripPath: false })] })).domainOptions).toEqual({ pathPrefix: "/v1", stripPrefix: false });
    const bad = foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true, path: "/has space" })] }));
    expect(bad.domainOptions).toBeUndefined();
    expect(bad.unmapped.map((u) => u.field)).toEqual(["domain:a.com path"]);
  });

  it("the source's www / bare redirect becomes Tugra's canonical-host redirect on the primary domain, next to a path prefix", () => {
    const apex = foreignAppToIngressPlan(base({ domainRedirect: "www", domains: [d("example.com", { primary: true }), d("www.example.com")] }));
    expect(apex.domainOptions).toEqual({ domainRedirect: "www" });
    expect(apex.unmapped.map((u) => u.field)).not.toContain("redirectMode");
    expect(foreignAppToIngressPlan(base({ domainRedirect: "root", domains: [d("www.example.com", { primary: true })] })).domainOptions).toEqual({ domainRedirect: "root" });
    expect(foreignAppToIngressPlan(base({ domainRedirect: "root", domains: [d("example.com", { primary: true, path: "/app", stripPath: true })] })).domainOptions).toEqual({ pathPrefix: "/app", stripPrefix: true, domainRedirect: "root" });
    expect(foreignAppToIngressPlan(base({ domains: [d("example.com", { primary: true })] })).domainOptions).toBeUndefined();
  });

  it("`both` is carried as the domain redirect, and the www/bare counterpart is then skipped as a served alias", () => {
    const plan = foreignAppToIngressPlan(base({ domainRedirect: "both", domains: [d("pixrapp.com", { primary: true }), d("www.pixrapp.com")] }));
    expect(plan.domainOptions).toEqual({ domainRedirect: "both" });
    expect(plan.extraDomains).toEqual([]);
    expect(plan.unmapped).toContainEqual(expect.objectContaining({ field: "domain:www.pixrapp.com alias", reasonCode: "domain_alias" }));
    const labels = traefikLabels({ id: "abc", containerPort: 80, domain: "pixrapp.com", ...plan.domainOptions }).join("\n");
    expect(labels).toContain("Host(`pixrapp.com`) || Host(`www.pixrapp.com`)");
    expect(labels).not.toContain("-canon");
  });

  it("a counterpart host with no domain redirect carried is NOT reported as served", () => {
    const plan = foreignAppToIngressPlan(base({ domains: [d("pixrapp.com", { primary: true }), d("www.pixrapp.com")] }));
    expect(plan.domainOptions).toBeUndefined();
    expect(plan.extraDomains).toEqual([]);
    expect(plan.unmapped).toContainEqual(expect.objectContaining({ field: "domain:www.pixrapp.com alias", reasonCode: "domain_alias_unserved" }));
    expect(plan.unmapped.map((u) => u.reasonCode)).not.toContain("domain_alias");
    // a redirect that could not be carried (generated primary host) leaves the counterpart unserved too, and a `both` that
    // could not be carried says so
    const gen = foreignAppToIngressPlan(base({ domainRedirect: "both", domains: [d("app-abcdefghijklmnopqrstuvwx.example.com", { primary: true })] }));
    expect(gen.unmapped).toContainEqual(expect.objectContaining({ field: "redirectMode", reasonCode: "domain_both_mode" }));
  });

  it("a Coolify sub-domain on `non-www` with gzip on routes as one Host() with a compress middleware, as Coolify's own labels do", () => {
    const row = { uuid: "a", name: "api", build_pack: "dockerimage", docker_registry_image_name: "nginx", fqdn: "https://api.example.com", redirect: "non-www", settings: { is_gzip_enabled: true } };
    const mapped = mapApplication(row as never, { envs: [], volumes: [] });
    const plan = foreignAppToIngressPlan(mapped);
    expect(plan.domainOptions).toEqual({ gzip: true });
    const labels = traefikLabels({ id: "abc", containerPort: 80, domain: "api.example.com", ...plan.domainOptions }).join("\n");
    expect(labels).toContain("Host(`api.example.com`)");
    expect(labels).not.toContain("www.api.example.com");
    expect(labels).toContain("-compress.compress=true");
  });

  it("a redirect that cannot be carried is reported with a fixed reason; an app with no domain says nothing", () => {
    for (const host of ["app-abcdefghijklmnopqrstuvwx.example.com", "203.0.113.7", "localhost"]) {
      const plan = foreignAppToIngressPlan(base({ domainRedirect: "www", domains: [d(host, { primary: true })] }));
      expect(plan.domainOptions).toBeUndefined();
      expect(plan.unmapped).toContainEqual(expect.objectContaining({ field: "redirectMode", reasonCode: "domain_redirect_mode", reasonParams: { target: "www" } }));
    }
    const compose = foreignAppToIngressPlan(base({ kind: "compose", buildPack: "dockercompose", domainRedirect: "root", domains: [d("example.com", { primary: true, serviceRef: "web", port: 80 })] }));
    expect(compose.domainOptions).toBeUndefined();
    expect(compose.unmapped).toContainEqual(expect.objectContaining({ field: "redirectMode", reasonParams: { target: "bare" } }));
    expect(foreignAppToIngressPlan(base({ domainRedirect: "www", domains: [] })).unmapped).toEqual([]);
  });

  it("an alias on a different port or path than the primary is reported (Tugra has one port + an app-wide path)", () => {
    const plan = foreignAppToIngressPlan(base({ ports: [3000], domains: [d("a.com", { primary: true }), d("p.a.com", { port: 9000 }), d("q.a.com", { path: "/q" }), d("ok.a.com")] }));
    expect(plan.extraDomains).toEqual(["ok.a.com"]);
    expect(plan.unmapped.map((u) => u.field).sort()).toEqual(["domain:p.a.com port", "domain:q.a.com path"]);
  });

  it("publishedPorts become extraPorts minus the HTTP ingress port (reported); a domain-less app keeps all of them", () => {
    const pub = [
      { hostPort: 8080, containerPort: 3000, protocol: "tcp" as const },
      { hostPort: 2222, containerPort: 22, protocol: "tcp" as const },
      { hostPort: 5353, containerPort: 53, protocol: "udp" as const },
    ];
    const withDomain = foreignAppToIngressPlan(base({ ports: [3000], domains: [d("a.com", { primary: true })], publishedPorts: pub }));
    expect(withDomain).toMatchObject({
      extraDomains: [],
      serviceDomains: [],
      extraPorts: [pub[1], pub[2]],
      unmapped: [{ field: "port:8080/tcp", reason: expect.stringContaining("HTTP ingress port"), reasonCode: "port_is_ingress", reasonParams: { port: 3000 } }],
    });
    const noDomain = foreignAppToIngressPlan(base({ ports: [3000], publishedPorts: pub }));
    expect(noDomain.extraPorts).toEqual(pub);
  });

  it("a compose app's published ports are reported (declared in its compose file)", () => {
    const plan = foreignAppToIngressPlan(base({ kind: "compose", buildPack: "dockercompose", publishedPorts: [{ hostPort: 1, containerPort: 2, protocol: "tcp" }] }));
    expect(plan.extraPorts).toEqual([]);
    expect(plan.unmapped.map((u) => u.field)).toEqual(["ports"]);
  });

  it("reports le-dns / custom-cert / https-off / redirect / non-compose serviceRef honestly (carry, never drop)", () => {
    const plan = foreignAppToIngressPlan(
      base({
        ports: [3000],
        domains: [d("a.com", { primary: true, certType: "le-dns" }), d("b.com", { certType: "custom" }), d("c.com", { https: false, certType: "none" }), d("e.com", { redirectTo: "a.com" }), d("f.com", { serviceRef: "svc" })],
      }),
    );
    expect(plan.unmapped.map((u) => u.field).sort()).toEqual(
      ["domain:a.com dns-01", "domain:b.com custom-cert", "domain:c.com https", "domain:e.com redirect", "domain:f.com serviceRef"].sort(),
    );
    const dns01 = plan.unmapped.find((u) => u.field === "domain:a.com dns-01")!;
    expect(dns01.reason).toBe("uses a DNS-01 certificate. Tugra imports it as HTTP-01; enable per-host DNS-01 on the app (Domain options) after binding a DNS credential to the server");
    expect(plan.unmapped.find((u) => u.field === "domain:b.com custom-cert")!.reason).toMatch(/upload it in Tugra/);
    // the hosts themselves are still carried as aliases where Tugra can route them
    expect(plan.extraDomains).toEqual(["b.com", "c.com", "e.com", "f.com"]);
  });

  it("corrects the container port when the primary's routing port differs from the create-time guess (classic only)", () => {
    expect(foreignAppToIngressPlan(base({ ports: [8080], domains: [d("a.com", { primary: true, port: 3000 })] })).containerPort).toBe(3000);
    expect(foreignAppToIngressPlan(base({ ports: [3000], domains: [d("a.com", { primary: true, port: 3000 })] })).containerPort).toBeUndefined();
    expect(foreignAppToIngressPlan(base({ kind: "compose", buildPack: "dockercompose", ports: [8080], domains: [d("a.com", { primary: true, port: 3000 })] })).containerPort).toBeUndefined();
  });

  it("enforces Tugra's caps (10 extra domains, 20 extra ports) by reporting the overflow", () => {
    const many = Array.from({ length: 12 }, (_, i) => d(`h${i}.a.com`));
    const plan = foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true }), ...many] }));
    expect(plan.extraDomains).toHaveLength(10);
    expect(plan.unmapped.filter((u) => u.field.endsWith(" limit"))).toHaveLength(2);
    const ports = Array.from({ length: 22 }, (_, i) => ({ hostPort: 3000 + i, containerPort: 4000 + i, protocol: "tcp" as const }));
    const pp = foreignAppToIngressPlan(base({ publishedPorts: ports }));
    expect(pp.extraPorts).toHaveLength(20);
    expect(pp.unmapped).toHaveLength(2);
  });

  it("a UDP mapping on the same container number as the TCP ingress port is CARRIED (HTTP ingress is TCP only)", () => {
    const plan = foreignAppToIngressPlan(base({ ports: [3000], domains: [d("a.com", { primary: true })], publishedPorts: [{ hostPort: 3000, containerPort: 3000, protocol: "udp" }, { hostPort: 8080, containerPort: 3000, protocol: "tcp" }] }));
    expect(plan.extraPorts).toEqual([{ hostPort: 3000, containerPort: 3000, protocol: "udp" }]);
    expect(plan.unmapped.map((u) => u.field)).toEqual(["port:8080/tcp"]);
  });

  it("a second row for the same host with a different path/port is REPORTED (dup), a true duplicate is dropped silently", () => {
    const plan = foreignAppToIngressPlan(
      base({
        ports: [3000],
        domains: [d("a.com", { primary: true }), d("x.a.com"), d("X.a.com"), d("x.a.com", { port: 9000 }), d("x.a.com", { path: "/p" }), d("a.com", { path: "/other" })],
      }),
    );
    expect(plan.extraDomains).toEqual(["x.a.com"]);
    expect(plan.unmapped.map((u) => u.field)).toEqual(["domain:x.a.com dup", "domain:x.a.com dup", "domain:a.com dup"]);
    expect(plan.unmapped[0].reason).toMatch(/different path\/port\/service/);
  });

  it("redirects pass through to the plan (validated, capped at 20); an invalid rule is reported and does not cost the valid ones", () => {
    const r = { regex: "^http://a/(.*)", replacement: "https://a/$1", permanent: true };
    expect(foreignAppToIngressPlan(base({ redirects: [r] }))).toEqual({ extraDomains: [], serviceDomains: [], extraPorts: [], redirects: [r], unmapped: [] });
    const mixed = foreignAppToIngressPlan(base({ redirects: [r, { regex: "multi\nline", replacement: "x", permanent: false }] }));
    expect(mixed.redirects).toEqual([r]);
    expect(mixed.unmapped.map((u) => u.field)).toEqual(["redirects"]);
    const many = foreignAppToIngressPlan(base({ redirects: Array.from({ length: 22 }, (_, i) => ({ ...r, regex: `^/${i}` })) }));
    expect(many.redirects).toHaveLength(20);
    expect(many.unmapped.map((u) => u.field)).toEqual(["redirects limit"]);
    expect(foreignAppToIngressPlan(base({})).redirects).toBeUndefined();
  });

  it("bounds a source-supplied host interpolated into a persisted unmapped field/reason to 200 chars", () => {
    const long = `${"h".repeat(300)}.example.com`;
    const plan = foreignAppToIngressPlan(base({ domains: [d("a.com", { primary: true }), d(long, { certType: "custom" })] }));
    const u = plan.unmapped.find((x) => x.field.endsWith("custom-cert"))!;
    expect(u.field.length).toBeLessThanOrEqual("domain: custom-cert".length + 200);
  });
});

describe("foreignAppToCreateInput — env flags", () => {
  const git = base({ kind: "git", buildPack: "nixpacks", git: { url: "https://git/x" } });
  it("passes the source flags through as envFlags and the result satisfies CreateAppSchema", () => {
    const input = foreignAppToCreateInput(git, { A: "1", PEM: "x\ny" }, { serverId: "s" }, { A: { buildTime: true, runtime: false } });
    expect(input.envFlags).toEqual({ A: { buildTime: true, runtime: false }, PEM: { multiline: true } });
    expect(CreateAppSchema.safeParse(input).success).toBe(true);
  });
  it("an unflagged import keeps its exact input shape (no envFlags key)", () => {
    expect("envFlags" in foreignAppToCreateInput(git, { A: "1" }, { serverId: "s" })).toBe(false);
  });
  it("flags Tugra cannot carry for the mapped source are dropped, so create() never rejects the import", () => {
    const img = base({ kind: "image", buildPack: "image", image: "redis:7" });
    const input = foreignAppToCreateInput(img, { A: "1" }, { serverId: "s" }, { A: { buildTime: true } });
    expect(input.envFlags).toBeUndefined();
    expect(CreateAppSchema.safeParse(input).success).toBe(true);
  });
  it("a line break on an unflaggable name fails loudly instead of corrupting the env file", () => {
    expect(() => foreignAppToCreateInput(git, { LD_PRELOAD: "a\nb" }, { serverId: "s" })).toThrow(/cannot be a multiline variable/);
  });
});

// ── G3-C: custom labels + inline Dockerfile ─────────────────────────────────────────────────────────────

const kv = (key: string, value: string) => ({ key, value });
/** A typical Coolify-generated Traefik block (one app behind basic auth) plus the one label the user added. */
const coolifyTraefikBlock = [
  kv("traefik.enable", "true"),
  kv("traefik.http.middlewares.gzip.compress", "true"),
  kv("traefik.http.middlewares.redirect-to-https.redirectscheme.scheme", "https"),
  kv("traefik.http.middlewares.basic-auth-abc.basicauth.users", "admin:$2y$05$SECRETHASHVALUE"),
  kv("caddy_0", "abc.example.com"),
];

describe("mapCustomLabels", () => {
  it("drops a Traefik block (named, reserved), flags the dropped basic-auth middleware, keeps the user's own label", () => {
    const r = mapCustomLabels(coolifyTraefikBlock);
    expect(r.labels).toEqual({ caddy_0: "abc.example.com" });
    expect(r.dropped.map((d) => d.field)).toEqual([
      "customLabel:traefik.enable",
      "customLabel:traefik.http.middlewares.gzip.compress",
      "customLabel:traefik.http.middlewares.redirect-to-https.redirectscheme.scheme",
      "customLabel:traefik.http.middlewares.basic-auth-abc.basicauth.users",
    ]);
    expect(r.dropped[0].reason).toContain("reserved traefik.* namespace");
    expect(JSON.stringify(r)).not.toContain("SECRETHASHVALUE");
  });

  it("an all-Traefik block without access control yields empty labels", () => {
    const r = mapCustomLabels([kv("traefik.enable", "true"), kv("tugra.role", "x"), kv("com.docker.compose.project", "p")]);
    expect(r.labels).toEqual({});
    expect(r.dropped).toHaveLength(3);
  });

  it("an invalid key is reported JSON-quoted and truncated (never raw), without its value", () => {
    const r = mapCustomLabels([kv('bad key"\n', "VALUE-SHOULD-NOT-LEAK"), kv("-lead", "x"), kv("k".repeat(300), "x")]);
    expect(r.labels).toEqual({});
    expect(r.dropped[0]).toMatchObject({ field: `customLabel:${JSON.stringify('bad key"\n')}`, reason: "invalid label key" });
    expect(r.dropped[2].field).toBe(`customLabel:${JSON.stringify("k".repeat(40))}`);
    expect(JSON.stringify(r)).not.toContain("VALUE-SHOULD-NOT-LEAK");
  });

  it("a case-insensitive duplicate keeps the first", () => {
    const r = mapCustomLabels([kv("Team", "a"), kv("team", "b")]);
    expect(r.labels).toEqual({ Team: "a" });
    expect(r.dropped).toMatchObject([{ field: "customLabel:team", reason: "duplicate (label keys are case-insensitive)" }]);
  });

  it("drops a too-long value and a control-char value but keeps the valid labels around them", () => {
    const r = mapCustomLabels([kv("a", "ok"), kv("long", "x".repeat(1025)), kv("ctl", "a\u0007b"), kv("z", "ok2")]);
    expect(r.labels).toEqual({ a: "ok", z: "ok2" });
    expect(r.dropped.map((d) => d.field)).toEqual(["customLabel:long", "customLabel:ctl"]);
  });

  it("caps at 32 labels (the 33rd is dropped) and by total bytes", () => {
    const many = Array.from({ length: 33 }, (_, i) => kv(`k${i}`, "v"));
    const r = mapCustomLabels(many);
    expect(Object.keys(r.labels)).toHaveLength(32);
    expect(r.dropped).toMatchObject([{ field: "customLabel:k32", reason: "over the per-app label limit" }]);
    const fat = Array.from({ length: 20 }, (_, i) => kv(`k${i}`, "v".repeat(1000)));
    const r2 = mapCustomLabels(fat);
    expect(Object.keys(r2.labels).length).toBeLessThan(20);
    expect(r2.dropped.every((d) => d.reason === "over the per-app label limit")).toBe(true);
  });

  it("caps the dropped list at 20 entries plus one summary row", () => {
    const r = mapCustomLabels(Array.from({ length: 30 }, (_, i) => kv(`traefik.r${i}`, "v")));
    expect(r.dropped).toHaveLength(21);
    expect(r.dropped[20]).toMatchObject({ field: "customLabel:…", reason: "10 more not carried" });
  });

  it("is deterministic in source order, and its labels always satisfy SetCustomLabelsSchema", () => {
    const input = [kv("b", "1"), kv("traefik.x", "2"), kv("a", "3")];
    expect(mapCustomLabels(input)).toEqual(mapCustomLabels(input));
    expect(Object.keys(mapCustomLabels(input).labels)).toEqual(["b", "a"]);
  });
});

describe("foreignAppToPostCreateConfig — extras (labels + inline Dockerfile)", () => {
  const dockerApp = (over: Partial<ForeignApp> = {}) => base({ buildPack: "dockerfile", git: { url: "g", dockerfilePath: "/docker/Dockerfile", baseDirectory: "/apps/api" }, ...over });
  const DF = "FROM node:20\nRUN echo SECRET_BUILD_STEP\n";
  const extras = (over: Partial<SourceAppExtras> = {}): SourceAppExtras => ({ unmapped: [], ...over });

  it("merges inline text AND the build target into ONE setBuild input that keeps dockerfilePath/baseDirectory", () => {
    const cfg = foreignAppToPostCreateConfig(dockerApp({ dockerBuildTarget: "prod" }), extras({ dockerfile: DF }));
    expect(cfg.build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", dockerBuildTarget: "prod", baseDirectory: "apps/api", inlineDockerfile: DF });
  });

  it("inline text alone emits a build (no target key)", () => {
    const cfg = foreignAppToPostCreateConfig(dockerApp(), extras({ dockerfile: DF }));
    expect(cfg.build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", baseDirectory: "apps/api", inlineDockerfile: DF });
  });

  it("target-only output (no extras) is exactly the pre-change shape", () => {
    expect(foreignAppToPostCreateConfig(dockerApp({ dockerBuildTarget: "prod" })).build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", dockerBuildTarget: "prod", baseDirectory: "apps/api" });
    expect(foreignAppToPostCreateConfig(dockerApp({ dockerBuildTarget: "prod" }), extras()).build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", dockerBuildTarget: "prod", baseDirectory: "apps/api" });
  });

  it("an invalid Dockerfile is dropped with the FIXED validator message and the target-only build is kept", () => {
    const cfg = foreignAppToPostCreateConfig(dockerApp({ dockerBuildTarget: "prod" }), extras({ dockerfile: "RUN echo TOPSECRET-NOT-FROM" }));
    expect(cfg.build).toEqual({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile", dockerBuildTarget: "prod", baseDirectory: "apps/api" });
    expect(cfg.unmapped).toMatchObject([{ field: "inlineDockerfile", reason: "the first instruction of the Dockerfile must be FROM (only ARG may precede it)" }]);
    expect(JSON.stringify(cfg.unmapped)).not.toContain("TOPSECRET");
  });

  it("a Dockerfile over 48 KiB is dropped with a fixed reason", () => {
    const big = `FROM scratch\n# ${"x".repeat(49 * 1024)}\n`;
    const cfg = foreignAppToPostCreateConfig(dockerApp(), extras({ dockerfile: big }));
    expect(cfg.build).toBeUndefined();
    expect(cfg.unmapped).toMatchObject([{ field: "inlineDockerfile", reason: "the Dockerfile is larger than 48 KiB" }]);
  });

  it("inline text on a non-Dockerfile build or an IMAGE app is reported, never applied", () => {
    const nix = foreignAppToPostCreateConfig(base({ buildPack: "nixpacks", git: { url: "g" } }), extras({ dockerfile: DF }));
    expect(nix.build).toBeUndefined();
    expect(nix.unmapped).toMatchObject([{ field: "inlineDockerfile", reason: "inline Dockerfile applies only to Dockerfile builds" }]);
    const img = foreignAppToPostCreateConfig(base({ kind: "image", buildPack: "image", image: "x" }), extras({ dockerfile: DF }));
    expect(img.build).toBeUndefined();
    expect(img.unmapped.map((u) => u.field)).toEqual(["inlineDockerfile"]);
  });

  it("a gate made of labels is carried; one that cannot be closes the app until its owner decides, unless its password gate moves along", () => {
    const at = (mw: string, more: Record<string, string>, o: Partial<ForeignApp> = {}) =>
      foreignAppToPostCreateConfig(dockerApp(o), extras({ labels: Object.entries({ "traefik.http.routers.r.rule": "Host(`a.b`)", "traefik.http.routers.r.middlewares": mw, ...more }).map(([k, v]) => kv(k, v)) }));
    const said = (c: ReturnType<typeof at>) => c.unmapped.filter((u) => u.field === "accessControl").map((u) => u.reasonCode);
    const ip = at("o", { "traefik.http.middlewares.o.ipallowlist.sourcerange": "10.0.0.0/8" });
    expect([ip.accessControl, said(ip)]).toEqual([{ ipAllowlist: ["10.0.0.0/8"] }, []]);
    const fa = at("a", { "traefik.http.middlewares.a.forwardauth.address": "http://authelia:9091/verify" });
    expect([fa.accessControl, said(fa)]).toEqual([{ forwardAuth: "http://authelia:9091/verify" }, ["access_control_forward"]]);
    const lost = at("authelia@docker", {});
    expect([lost.accessControl, said(lost)]).toEqual([{ ipAllowlist: ["127.0.0.1/32"] }, ["access_control_closed"]]);
    // half a gate is not the gate: an open list next to a login that is lost
    const half = at("o,authelia@docker", { "traefik.http.middlewares.o.ipallowlist.sourcerange": "0.0.0.0/0" });
    expect([half.accessControl, said(half)]).toEqual([{ ipAllowlist: ["127.0.0.1/32"] }, ["access_control_closed"]]);
    const kept = at("authelia@docker", {}, { basicAuth: { users: ["a"] } });
    expect([kept.accessControl, said(kept)]).toEqual([undefined, ["access_control_dropped"]]);
    const unknown = at("headers@file", {});
    expect([unknown.accessControl, said(unknown)]).toEqual([undefined, ["access_control_elsewhere"]]);
    // Dokploy: a middleware added to a domain, for an application and for a compose app
    const none = (o: Partial<ForeignApp>) => foreignAppToPostCreateConfig(dockerApp({ gateMiddleware: true, ...o }));
    for (const c of [none({}), none({ kind: "compose", buildPack: "dockercompose", composeFile: "services: {}" })]) expect([c.accessControl, said(c)]).toEqual([{ ipAllowlist: ["127.0.0.1/32"] }, ["access_control_closed"]]);
    const pw = none({ basicAuth: { users: ["a"] } });
    expect([pw.accessControl, said(pw)]).toEqual([undefined, ["access_control_dropped"]]);
  });

  it("maps only the Tugra-safe labels, names the dropped ones and the dropped access control, and never echoes a value", () => {
    const cfg = foreignAppToPostCreateConfig(dockerApp(), extras({ labels: [...coolifyTraefikBlock, kv("traefik.http.routers.r.middlewares", "basic-auth-abc")] }));
    expect(cfg.customLabels).toEqual({ labels: { caddy_0: "abc.example.com" } });
    const fields = cfg.unmapped.map((u) => u.field);
    expect(fields).toContain("customLabel:traefik.enable");
    expect(fields).toContain("accessControl");
    const dump = JSON.stringify(cfg.unmapped);
    for (const leak of ["SECRETHASHVALUE", "abc.example.com"]) expect(dump).not.toContain(leak);
  });

  it("sets nothing when every label is dropped, and passes extras.unmapped through", () => {
    const cfg = foreignAppToPostCreateConfig(dockerApp(), extras({ labels: [kv("traefik.enable", "true")], unmapped: [{ field: "customLabels", reason: "the label block could not be parsed" }] }));
    expect(cfg.customLabels).toBeUndefined();
    expect(cfg.unmapped.map((u) => u.field)).toEqual(["customLabel:traefik.enable", "customLabels"]);
  });

  it("skips labels for a compose app", () => {
    const cfg = foreignAppToPostCreateConfig(base({ kind: "compose", buildPack: "dockercompose" }), extras({ labels: [kv("a", "b")] }));
    expect(cfg.customLabels).toBeUndefined();
    expect(cfg.unmapped).toMatchObject([{ field: "customLabels", reason: "compose apps declare labels in the compose file" }]);
  });

  it("LEAK: the whole unmapped list never contains any label value or Dockerfile text", () => {
    const cfg = foreignAppToPostCreateConfig(
      dockerApp({ dockerBuildTarget: "bad target!" }),
      extras({ dockerfile: DF + "RUN echo LEAKME-DOCKERFILE\n", labels: [kv("ok", "LEAKME-LABEL-VALUE"), kv("traefik.http.routers.x.rule", "Host(`LEAKME-HOST.com`)"), kv("bad key", "LEAKME-BADKEY-VALUE"), kv("ctl", "LEAKME\u0001")] }),
    );
    const dump = JSON.stringify(cfg.unmapped);
    expect(dump).not.toMatch(/LEAKME|SECRET_BUILD_STEP/);
  });
});

describe("service import flags (serviceImport / noPrimary / templateSlug)", () => {
  const composeApp = (domains: ForeignApp["domains"]): ForeignApp =>
    base({ name: "svc", kind: "compose", buildPack: "dockercompose", composeFile: "services:\n  web:\n    image: x:1\n", domains });
  const domains = [
    { host: "a.example.test", https: true, port: 8080, serviceRef: "web", primary: false },
    { host: "b.example.test", https: true, port: 4318, serviceRef: "otel", primary: false },
  ];

  it("with the flags absent the create input and the ingress plan are byte-identical to before", () => {
    const app = base({ name: "web", kind: "git", buildPack: "nixpacks", git: { url: "https://git/x" }, ports: [3000], domains: [{ host: "a.com", https: true, primary: true }, { host: "b.com", https: true, port: 3000 }] });
    const a = foreignAppToCreateInput(app, { K: "v" }, { serverId: "s" });
    expect(foreignAppToCreateInput(app, { K: "v" }, { serverId: "s", serviceImport: undefined, templateSlug: undefined })).toEqual(a);
    expect(JSON.stringify(a)).toBe(JSON.stringify(foreignAppToCreateInput(app, { K: "v" }, { serverId: "s", serviceImport: false })));
    expect(a).toMatchObject({ domain: "a.com", https: true, exposeMode: "custom" });
    expect(a).not.toHaveProperty("templateSlug");
    expect(foreignAppToIngressPlan(app)).toEqual(foreignAppToIngressPlan(app, {}));
    expect(foreignAppToIngressPlan(app)).toEqual(foreignAppToIngressPlan(app, { noPrimary: false }));
  });

  it("serviceImport leaves the domain unset and exposeMode none, even when the app has domains; passes the template link", () => {
    const input = foreignAppToCreateInput(composeApp(domains), { K: "v" }, { serverId: "s", serviceImport: true, templateSlug: "meilisearch" });
    expect(input).toMatchObject({ source: "COMPOSE", exposeMode: "none", deploy: false, templateSlug: "meilisearch" });
    expect(input.domain).toBeUndefined();
    expect(input.https).toBeUndefined();
    expect(CreateAppSchema.safeParse({ ...input, serverId: "s" }).success).toBe(true);
  });

  it("noPrimary turns every service-bound domain with a port into a service-domain row (nothing swallowed as a primary)", () => {
    const withPrimary = foreignAppToIngressPlan(composeApp(domains));
    expect(withPrimary.serviceDomains).toEqual([{ service: "otel", hostname: "b.example.test", port: 4318 }]); // the trap: the first is an unrouted primary
    const plan = foreignAppToIngressPlan(composeApp(domains), { noPrimary: true });
    expect(plan.serviceDomains).toEqual([
      { service: "web", hostname: "a.example.test", port: 8080 },
      { service: "otel", hostname: "b.example.test", port: 4318 },
    ]);
    expect(plan.extraDomains).toEqual([]);
  });

  it("noPrimary: a domain without a port is reported unmapped, not routed", () => {
    const plan = foreignAppToIngressPlan(composeApp([{ host: "c.example.test", https: true, serviceRef: "web", primary: false }]), { noPrimary: true });
    expect(plan.serviceDomains).toEqual([]);
    expect(plan.unmapped.map((u) => u.field)).toContain("domain:c.example.test port");
  });

  it("noPrimary keeps the 20-row cap and the service-name check", () => {
    const many = Array.from({ length: 22 }, (_, i) => ({ host: `h${i}.example.test`, https: true, port: 80, serviceRef: "web", primary: false }));
    expect(foreignAppToIngressPlan(composeApp(many), { noPrimary: true }).serviceDomains).toHaveLength(20);
    expect(foreignAppToIngressPlan(composeApp([{ host: "x.example.test", port: 80, serviceRef: "bad name", primary: false }]), { noPrimary: true }).serviceDomains).toEqual([]);
  });
});

describe("foreignAppToPostCreateConfig: network aliases (C17)", () => {
  it("a dotted source alias is published as it is, so no neighbour's connection string has to change", () => {
    const cfg = foreignAppToPostCreateConfig(base({ networkAliases: ["api.internal", "app.internal"] }));
    expect(cfg.networkAliases).toEqual([{ from: "api.internal", to: "api.internal" }, { from: "app.internal", to: "app.internal" }]);
    expect(cfg.unmapped.filter((u) => u.field === "networkAliases")).toEqual([]);
    expect(importAliasOf("Api.Internal")).toBe("api.internal");
    expect(importAliasOf("plain")).toBe("plain");
    for (const bad of ["", "a..b", "-a.b", "a-.b", "tugra-x", "tugra_db_1", "a b", `${"x".repeat(64)}.io`]) expect(importAliasOf(bad)).toBeUndefined();
  });
  it("the source's own host name (a Coolify uuid) is published too, first, once", () => {
    const uuid = "kzq3x1m9a0c8v7b6n5l4p2o1";
    const cfg = foreignAppToPostCreateConfig(base({ sourceRef: uuid, internalHost: uuid, networkAliases: ["api.internal", uuid] }));
    expect(cfg.networkAliases).toEqual([{ from: uuid, to: uuid }, { from: "api.internal", to: "api.internal" }]);
    // a source whose internal host is no resource uuid (its own service name) is left to the env remap
    expect(foreignAppToPostCreateConfig(base({ sourceRef: "a1", internalHost: "web" })).networkAliases).toBeUndefined();
  });
  it("one name Tugra refuses is reported and the others are still carried", () => {
    const cfg = foreignAppToPostCreateConfig(base({ networkAliases: ["good.internal", "tugra-bad"] }));
    expect(cfg.networkAliases).toEqual([{ from: "good.internal", to: "good.internal" }]);
    expect(cfg.unmapped).toContainEqual(expect.objectContaining({ field: "networkAliases", reasonCode: "setting_rejected" }));
  });
  it("an alias Tugra refuses (reserved prefix) is reported, never carried; a compose app carries none", () => {
    const bad = foreignAppToPostCreateConfig(base({ networkAliases: ["tugra-x.internal"] }));
    expect(bad.networkAliases).toBeUndefined();
    expect(bad.unmapped).toContainEqual(expect.objectContaining({ field: "networkAliases", reasonCode: "setting_rejected" }));
    const compose = foreignAppToPostCreateConfig(base({ kind: "compose", buildPack: "dockercompose", networkAliases: ["api.internal"] }));
    expect(compose.networkAliases).toBeUndefined();
    expect(compose.unmapped).toContainEqual(expect.objectContaining({ field: "networkAliases" }));
  });
  it("no aliases: the config is exactly what it was", () => {
    expect(foreignAppToPostCreateConfig(base({})).networkAliases).toBeUndefined();
  });
});

describe("in-repo paths as the source writes them", () => {
  const git = (baseDirectory: string, dockerfilePath = "Dockerfile"): ForeignApp => ({
    sourceRef: "api-x1", name: "api", kind: "git", buildPack: "dockerfile", git: { url: "https://github.com/acme/mono.git", branch: "main", baseDirectory, dockerfilePath, provider: "github" }, ports: [], domains: [], env: [], volumes: [],
  });
  it.each([
    ["./apps/api", "apps/api"],
    ["/./apps//api/", "apps/api"],
    ["apps/./api/.", "apps/api"],
    ["./", undefined],
    ["/", undefined],
    [".hidden/app", ".hidden/app"],
  ])("a build path of %s is the folder %s, and the app can be created with it", (path, want) => {
    const input = foreignAppToCreateInput(git(path, "./docker//Dockerfile"), {}, { serverId: "s1" });
    expect(input).toMatchObject({ dockerfilePath: "docker/Dockerfile" });
    expect(input.baseDirectory).toBe(want);
    expect(CreateAppSchema.safeParse(input).success).toBe(true);
  });
  it("a path that leaves the repository is still refused", () => {
    expect(CreateAppSchema.safeParse(foreignAppToCreateInput(git("./../other"), {}, { serverId: "s1" })).success).toBe(false);
  });
});

describe("a hostname the source holds that is not one", () => {
  const RULE = "a.example.com`) || Host(`panel.example.com";
  const d = (host: string, primary = false) => ({ host, https: true, port: 3000, certType: "le-http" as const, primary });
  const app = (...domains: ReturnType<typeof d>[]) => base({ name: "web", kind: "image", image: "nginx", ports: [3000], domains });

  it("never becomes the app's domain: the next real one does, and the refused one is named", () => {
    const a = app(d(RULE, true), d("ok.example.com"), d("b.example.com"));
    expect(foreignAppToCreateInput(a, {}, { serverId: "s" })).toMatchObject({ domain: "ok.example.com", exposeMode: "custom" });
    const plan = foreignAppToIngressPlan(a);
    expect(plan.extraDomains).toEqual(["b.example.com"]);
    expect(plan.unmapped).toEqual([expect.objectContaining({ field: `domain:${RULE} host`, reasonCode: "domain_host_invalid" })]);
  });
  it("with no other hostname the app comes without a domain", () => {
    const input = foreignAppToCreateInput(app(d(RULE, true)), {}, { serverId: "s" });
    expect(input.domain).toBeUndefined();
    expect(input.exposeMode).toBe("none");
    expect(foreignAppToIngressPlan(app(d(RULE, true))).unmapped).toHaveLength(1);
  });
  it("a trailing dot or a space around a real hostname is not a refusal", () => {
    expect(foreignAppToCreateInput(app(d(" web.example.com. ", true)), {}, { serverId: "s" }).domain).toBe("web.example.com");
  });
});
