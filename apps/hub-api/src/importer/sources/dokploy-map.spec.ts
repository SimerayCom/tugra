import { foreignAppToCreateInput } from "../apply-map";
import {
  buildDokployFleet,
  dokployBuildPack,
  dokployEngine,
  dokployGit,
  mapApplication,
  composeDataPaths,
  mapCompose,
  mapDatabase,
  commandLooksSecret,
  mapCommand,
  mapDomain,
  mapEnvBlob,
  mapLimits,
  mapMount,
  mapPublishedPorts,
  parseDotenv,
  type DokployApplication,
  type DokployDatabase,
  type DokployFleetInput,
} from "./dokploy-map";

const baseApp = (over: Partial<DokployApplication> = {}): DokployApplication => ({ applicationId: "app-id-1", appName: "web-a1b2c3", name: "web", sourceType: "github", buildType: "nixpacks", ...over });

describe("dokploy-map — build pack + source", () => {
  it("maps buildType → Tugra buildPack (heroku/paketo → herokuish/paketo)", () => {
    expect(dokployBuildPack(baseApp({ buildType: "nixpacks" }))).toEqual({ kind: "git", buildPack: "nixpacks" });
    expect(dokployBuildPack(baseApp({ buildType: "railpack" }))).toEqual({ kind: "git", buildPack: "railpack" });
    expect(dokployBuildPack(baseApp({ buildType: "dockerfile" }))).toEqual({ kind: "git", buildPack: "dockerfile" });
    expect(dokployBuildPack(baseApp({ buildType: "static" }))).toEqual({ kind: "git", buildPack: "static" });
    expect(dokployBuildPack(baseApp({ buildType: "heroku_buildpacks" }))).toEqual({ kind: "git", buildPack: "herokuish" });
    expect(dokployBuildPack(baseApp({ buildType: "paketo_buildpacks" }))).toEqual({ kind: "git", buildPack: "paketo" });
  });
  it("a docker source is an image app regardless of buildType", () => {
    expect(dokployBuildPack(baseApp({ sourceType: "docker", buildType: "nixpacks" }))).toEqual({ kind: "image", buildPack: "image" });
  });
});

describe("dokploy-map — git URL derivation per provider", () => {
  it("github → https clone URL + provider github + branch/subdir/dockerfile", () => {
    expect(dokployGit(baseApp({ sourceType: "github", owner: "acme", repository: "api", branch: "main", buildPath: "/svc", dockerfile: "Dockerfile.prod" }))).toEqual({
      url: "https://github.com/acme/api.git",
      branch: "main",
      baseDirectory: "/svc",
      dockerfilePath: "Dockerfile.prod",
      provider: "github",
    });
  });
  it("gitlab uses the path namespace; bitbucket prefers the slug; raw git passes the custom URL", () => {
    expect(dokployGit(baseApp({ sourceType: "gitlab", gitlabPathNamespace: "grp/sub/proj", gitlabBranch: "dev" }))).toMatchObject({ url: "https://gitlab.com/grp/sub/proj.git", branch: "dev", provider: "gitlab" });
    expect(dokployGit(baseApp({ sourceType: "bitbucket", bitbucketOwner: "team", bitbucketRepository: "Repo", bitbucketRepositorySlug: "repo-slug" }))).toMatchObject({ url: "https://bitbucket.org/team/repo-slug.git", provider: "bitbucket" });
    expect(dokployGit(baseApp({ sourceType: "git", customGitUrl: "git@example.com:o/r.git", customGitBranch: "x" }))).toMatchObject({ url: "git@example.com:o/r.git", branch: "x", provider: "git" });
  });
  it("takes the address of a self-hosted GitLab or Gitea from the linked provider, and marks the public host as assumed without one", () => {
    const gl = (gitlab?: { gitlabUrl?: string | null } | null) => dokployGit(baseApp({ sourceType: "gitlab", gitlabPathNamespace: "grp/proj", gitlab }));
    expect(gl({ gitlabUrl: "https://git.example.com" })).toMatchObject({ url: "https://git.example.com/grp/proj.git" });
    expect(gl({ gitlabUrl: "https://user:secret@git.example.com:8443/gitlab/" })).toMatchObject({ url: "https://git.example.com:8443/gitlab/grp/proj.git" });
    expect(gl({ gitlabUrl: "https://gitlab.com" })).not.toHaveProperty("hostAssumed");
    for (const none of [undefined, null, {}, { gitlabUrl: "git.example.com" }, { gitlabUrl: "file:///etc" }]) expect(gl(none)).toMatchObject({ url: "https://gitlab.com/grp/proj.git", hostAssumed: true });
    const gt = (gitea?: { giteaUrl?: string | null }) => dokployGit(baseApp({ sourceType: "gitea", giteaOwner: "o", giteaRepository: "r", gitea }));
    expect(gt({ giteaUrl: "http://10.0.0.5:3000/" })).toMatchObject({ url: "http://10.0.0.5:3000/o/r.git", provider: "gitea" });
    expect(gt()).toMatchObject({ url: "https://gitea.com/o/r.git", hostAssumed: true });
  });
  it("returns undefined when the git columns are missing", () => {
    expect(dokployGit(baseApp({ sourceType: "github", owner: null, repository: null }))).toBeUndefined();
    expect(dokployGit(baseApp({ sourceType: "drop" }))).toBeUndefined();
  });
  it("strips embedded credentials from a custom git URL (never leak a token into the fleet)", () => {
    const g = dokployGit(baseApp({ sourceType: "git", customGitUrl: "https://oauth2:ghp_SECRETTOKEN@github.com/o/r.git" }));
    expect(g?.url).toBe("https://github.com/o/r.git");
    expect(JSON.stringify(g)).not.toContain("ghp_SECRETTOKEN");
    // an scp-style SSH URL keeps its git@ user (not a secret)
    expect(dokployGit(baseApp({ sourceType: "git", customGitUrl: "git@github.com:o/r.git" }))?.url).toBe("git@github.com:o/r.git");
  });
});

describe("dokploy-map — database engine + credentials", () => {
  it("engine is the table; a redis row with a keydb/dragonfly image sniffs through", () => {
    expect(dokployEngine("postgres")).toBe("POSTGRES");
    expect(dokployEngine("libsql")).toBe("LIBSQL");
    expect(dokployEngine("redis", "redis:7")).toBe("REDIS");
    expect(dokployEngine("redis", "eqalpha/keydb:latest")).toBe("KEYDB");
    expect(dokployEngine("redis", "docker.dragonflydb.io/dragonflydb/dragonfly")).toBe("DRAGONFLY");
  });
  it("maps credentials (redis user defaults to 'default'), version from image, sourceRef = appName = hostInternal, no password", () => {
    const pg = mapDatabase({ appName: "pg-x1", name: "orders", databaseUser: "u", databaseName: "orders", dockerImage: "postgres:16-alpine", externalPort: 5433 } as DokployDatabase, "POSTGRES", "srv-1");
    expect(pg).toMatchObject({ sourceRef: "pg-x1", hostInternal: "pg-x1", engine: "POSTGRES", version: "16", externalPort: 5433, credentials: { username: "u", database: "orders", secretRef: "pg-x1" }, serverRef: "srv-1" });
    const redis = mapDatabase({ appName: "redis-y2", databaseUser: null } as DokployDatabase, "REDIS");
    expect(redis.credentials).toMatchObject({ username: "default", secretRef: "redis-y2" });
    expect(Object.keys(pg.credentials ?? {}).sort()).toEqual(["database", "secretRef", "username"]); // only non-secret identity; no password
  });
});

describe("dokploy-map — domains + mounts", () => {
  it("maps cert type, skips preview + disabled, first is primary", () => {
    expect(mapDomain({ host: "a.com", https: true, port: 8080, certificateType: "letsencrypt" })).toMatchObject({ host: "a.com", https: true, port: 8080, certType: "le-http" });
    expect(mapDomain({ host: "b.com", certificateType: "none" })).toMatchObject({ certType: "none" });
    expect(mapDomain({ host: "p.com", domainType: "preview" })).toBeUndefined();
    expect(mapDomain({ host: "d.com", enabled: false })).toBeUndefined();
    expect(mapDomain({ host: null })).toBeUndefined();
  });
  it("maps mount types; a file mount carries no content, a bind keeps a stable name", () => {
    expect(mapMount({ type: "volume", volumeName: "data-vol", mountPath: "/data" }, "own")).toEqual({ name: "data-vol", mountPath: "/data", type: "named", ownerRef: "own" });
    expect(mapMount({ type: "bind", hostPath: "/srv/x", mountPath: "/x" }, "own")).toEqual({ hostPath: "/srv/x", mountPath: "/x", type: "bind", ownerRef: "own" });
    const file = mapMount({ type: "file", filePath: "app.conf", mountPath: "/etc/app.conf" }, "own");
    expect(file).toEqual({ name: "app.conf", mountPath: "/etc/app.conf", type: "file", ownerRef: "own" });
    expect(JSON.stringify(file)).not.toContain("content");
    expect(mapMount({ type: "volume", mountPath: "" }, "own")).toBeUndefined();
  });
});

describe("dokploy-map — env (keys only, refs classified)", () => {
  it("parses dotenv keys, applies the secret heuristic, classifies ${{...}} / vault / enc refs, drops values", () => {
    const blob = ["PORT=3000", "API_SECRET=s3cr3t", "LINK=${{project.DB_URL}}", "VAULT_V=${{vault.hashicorp.path : TOKEN}}", "OLD=enc:v1:abcd", "# comment", "export NAME=hi"].join("\n");
    const env = mapEnvBlob(blob);
    expect(env.find((e) => e.key === "PORT")).toEqual({ key: "PORT" });
    expect(env.find((e) => e.key === "API_SECRET")).toMatchObject({ secret: true });
    expect(env.find((e) => e.key === "LINK")).toMatchObject({ ref: { type: "shared" } });
    expect(env.find((e) => e.key === "VAULT_V")).toMatchObject({ ref: { type: "vault" } });
    expect(env.find((e) => e.key === "OLD")).toMatchObject({ ref: { type: "encrypted" } });
    expect(env.find((e) => e.key === "NAME")).toEqual({ key: "NAME" });
    expect(JSON.stringify(env)).not.toContain("s3cr3t"); // values never carried
    expect(JSON.stringify(env)).not.toContain("3000");
  });
  it("buildSecrets are build-time AND secret", () => {
    expect(mapEnvBlob("TOKEN=x", { buildTime: true, forceSecret: true })[0]).toMatchObject({ buildTime: true, secret: true });
  });
  it("parseDotenv ignores blanks, comments and malformed lines", () => {
    expect(parseDotenv("\n# c\nK=v\nbad line\n=noKey\n").map((e) => e.key)).toEqual(["K"]);
  });
  it("swallows a multi-line quoted value so a PEM/JSON body never leaks as a bogus key (secret-free)", () => {
    const blob = ['PK="-----BEGIN PRIVATE KEY-----', "MIIEabc123", "zzQQ11==", '-----END PRIVATE KEY-----"', "A=1"].join("\n");
    const entries = parseDotenv(blob);
    expect(entries.map((e) => e.key)).toEqual(["PK", "A"]); // NOT ["PK","zzQQ11","A"]
    expect(entries[0].value).toContain("MIIEabc123"); // the whole value is one entry
    const env = mapEnvBlob(blob);
    expect(env.map((e) => e.key)).toEqual(["PK", "A"]);
    expect(JSON.stringify(env)).not.toContain("MIIEabc123"); // and the value is still dropped in the fleet
  });
});

describe("buildDokployFleet — assembly, links, secret-free", () => {
  const input = (): DokployFleetInput => ({
    servers: [{ serverId: "srv-1", name: "box", ipAddress: "1.2.3.4" }, { serverId: "srv-build", serverType: "build" }],
    apps: [
      {
        detail: baseApp({
          appName: "web-a1b2c3",
          sourceType: "github",
          owner: "acme",
          repository: "web",
          env: "DATABASE_URL=postgresql://u:PWD@pg-x1:5432/orders\nPORT=3000",
          domains: [{ host: "web.example.com", certificateType: "letsencrypt" }],
          mounts: [{ type: "volume", volumeName: "media", mountPath: "/media" }],
        }),
        serverRef: "srv-1",
      },
    ],
    composes: [{ detail: { composeId: "c1", appName: "stack-z9", sourceType: "raw", composeType: "stack", composeFile: "services: {}" }, serverRef: "srv-1" }],
    databases: [{ detail: { appName: "pg-x1", name: "orders", databaseUser: "u", databaseName: "orders", databasePassword: "PWD", dockerImage: "postgres:16" } as DokployDatabase, engineTable: "postgres", serverRef: "srv-1" }],
    sharedEnvBlobs: [{ scope: "project", blob: "SHARED=1\nSHARED_SECRET=zzz" }, { scope: "environment", blob: "ENV_K=2" }],
  });

  it("assembles apps+compose+dbs, drops the build server, keeps sourceRef=appName, and links an app to a DB it references", () => {
    const fleet = buildDokployFleet(input());
    expect(fleet.servers.map((s) => s.ref)).toEqual(["srv-1"]); // build server excluded
    expect(fleet.apps.map((a) => a.sourceRef).sort()).toEqual(["stack-z9", "web-a1b2c3"]);
    expect(fleet.databases[0]).toMatchObject({ sourceRef: "pg-x1", engine: "POSTGRES", hostInternal: "pg-x1" });
    const web = fleet.apps.find((a) => a.sourceRef === "web-a1b2c3")!;
    expect(web.internalHost).toBe("web-a1b2c3");
    expect(web.links).toEqual([{ kind: "database", ref: "pg-x1", envKey: "DATABASE_URL", internalHost: "pg-x1" }]);
    expect(fleet.sharedEnv.map((e) => `${e.scope}:${e.key}`)).toEqual(["project:SHARED", "project:SHARED_SECRET", "environment:ENV_K"]);
    expect(fleet.warnings.some((w) => /stack/i.test(w))).toBe(true);
  });

  it("NEVER carries a secret value anywhere in the serialized fleet", () => {
    const fleet = buildDokployFleet(input());
    const json = JSON.stringify(fleet);
    for (const secret of ["PWD", "zzz", "3000"]) expect(json).not.toContain(secret);
  });

  it("does not over-link on a shared slug prefix (boundary-safe token match)", () => {
    const f = input();
    f.databases = [{ detail: { appName: "db", databaseUser: "u", dockerImage: "postgres:16" } as DokployDatabase, engineTable: "postgres" }];
    f.apps[0].detail.env = "X=postgresql://u:p@db-replica:5432/x"; // "db" must NOT match "db-replica"
    const web = buildDokployFleet(f).apps.find((a) => a.sourceRef === "web-a1b2c3")!;
    expect(web.links ?? []).toEqual([]);
  });
});

describe("dokploy-map — L1 widened fields", () => {
  it("a static app with no publish directory is served from its build path, as Dokploy does", () => {
    const at = (o: object) => foreignAppToCreateInput(mapApplication(baseApp({ buildType: "static", owner: "o", repository: "r", ...o })), {}, { serverId: "s" }).outputDir;
    for (const none of [undefined, null, "", "/", "."]) expect(at({ publishDirectory: none })).toBe(".");
    expect(at({ publishDirectory: "public" })).toBe("public");
  });

  it("a domain behind Dokploy's login gate marks the app; middlewares, an own entrypoint and an added path are named", () => {
    const domains = [
      { host: "in.example.com", https: true, forwardAuthEnabled: true },
      { host: "a.example.com", middlewares: ["ip-allow@file", "redirect-to-https@file"], customEntrypoint: "tailnet", internalPath: "/app" },
      { host: "off.example.com", enabled: false, forwardAuthEnabled: true, middlewares: ["x"] },
      { host: "b.example.com", internalPath: "/", middlewares: [] },
    ];
    for (const a of [mapApplication(baseApp({ domains })), mapCompose({ composeId: "c", appName: "stack-1", composeFile: "services: {}", sourceType: "raw", domains } as never)]) {
      expect(a.accessGate).toEqual(["in.example.com"]);
      const said = Object.fromEntries((a.notCarried ?? []).map((n) => [n.reasonCode, [n.level, n.reasonParams]]));
      expect(said).toMatchObject({
        dokploy_middlewares: ["warn", { names: "ip-allow@file" }],
        access_control_closed: ["warn", undefined],
        dokploy_entrypoint: ["warn", { hosts: "a.example.com" }],
        dokploy_internal_path: ["warn", { hosts: "a.example.com" }],
      });
    }
    // rows in another order say the same; a compose app gets a path equal to its own, an application does not
    const same = mapApplication(baseApp({ domains: [{ host: "z.example.com", middlewares: ["b"], forwardAuthEnabled: true }, { host: "y.example.com", middlewares: ["a"], forwardAuthEnabled: true }] }));
    expect([same.accessGate, same.notCarried![0].reasonParams]).toEqual([["y.example.com", "z.example.com"], { names: "a, b" }]);
    const eq = [{ host: "e.example.com", path: "/v1", internalPath: "/v1" }];
    expect(mapApplication(baseApp({ domains: eq })).notCarried).toBeUndefined();
    expect(mapCompose({ composeId: "c", appName: "stack-1", composeFile: "services: {}", sourceType: "raw", domains: eq } as never).notCarried).toHaveLength(1);
    const plain = mapApplication(baseApp({ domains: [{ host: "b.example.com" }] }));
    expect([plain.accessGate, plain.notCarried]).toEqual([undefined, undefined]);
  });

  it("only a middleware whose name says that it limits visitors marks the app, and the plan does not say closed when a password moves along", () => {
    const at = (o: object) => mapApplication(baseApp({ domains: [{ host: "a.example.com", middlewares: ["Office-VPN@file"] }], ...o }));
    const codes = (a: ReturnType<typeof at>) => (a.notCarried ?? []).map((n) => n.reasonCode);
    expect([at({}).gateMiddleware, codes(at({}))]).toEqual([true, ["dokploy_middlewares", "access_control_closed"]]);
    const pw = at({ security: [{ username: "u", password: "p" }] });
    expect([pw.gateMiddleware, codes(pw)]).toEqual([true, ["dokploy_middlewares"]]);
    for (const middlewares of [["compress@file"], ["cors@file"], ["redirect-to-https@file"], []]) expect(at({ domains: [{ host: "a.example.com", middlewares }] }).gateMiddleware).toBeUndefined();
    for (const name of ["cors-auth@file", "ip-allowlist-cors@file", "allow-cors@file"]) expect(at({ domains: [{ host: "a.example.com", middlewares: [name] }] }).gateMiddleware).toBe(true);
    // a switched-off domain is not carried, so its middleware limits nothing here
    expect(at({ domains: [{ host: "a.example.com", enabled: false, middlewares: ["sso@file"] }] }).gateMiddleware).toBeUndefined();
  });

  it("a database says what stays behind: a MongoDB replica set, its variables (names only) and its Swarm settings", () => {
    const m = mapDatabase({ appName: "m1", dockerImage: "mongo:8", replicaSets: true, env: "TZ=UTC\nMONGO_X=s3cret", ulimitsSwarm: [{ Name: "nofile" }] }, "MONGO");
    expect((m.notCarried ?? []).map((n) => [n.field, n.level, n.reasonCode, n.reasonParams])).toEqual([
      ["replicaSet", "warn", "dokploy_db_replica_set", undefined],
      ["environment", "warn", "dokploy_db_env", { names: "TZ, MONGO_X" }],
      ["swarmSettings", "warn", "dokploy_swarm_settings", { fields: "ulimits" }],
    ]);
    expect(JSON.stringify(m)).not.toContain("s3cret");
    expect(mapDatabase({ appName: "p1", dockerImage: "postgres:17", env: "" }, "POSTGRES").notCarried).toBeUndefined();
  });

  it("Swarm settings that are set are named, never their values; empty ones are not", () => {
    const a = mapApplication(baseApp({ healthCheckSwarm: { Test: ["CMD", "curl", "http://u:pw@h"] }, restartPolicySwarm: {}, placementSwarm: null, ulimitsSwarm: [{ Name: "nofile" }] } as never));
    expect(a.notCarried).toEqual([expect.objectContaining({ field: "swarmSettings", level: "warn", reasonCode: "dokploy_swarm_settings", reasonParams: { fields: "health check, ulimits" } })]);
    expect(JSON.stringify(a)).not.toContain("u:pw");
  });

  it("a Nixpacks app with a publish directory is a built static site: Dokploy builds it, then serves that folder with nginx", () => {
    const at = (o: object) => mapApplication(baseApp({ buildType: "nixpacks", owner: "o", repository: "r", ...o }));
    const a = at({ publishDirectory: "dist", isStaticSpa: false });
    expect(a).toMatchObject({ kind: "git", buildPack: "static", publishDirectory: "dist", staticSpa: false, staticBuildUnknown: true });
    expect(foreignAppToCreateInput(a, {}, { serverId: "s" })).toMatchObject({ buildType: "STATIC", outputDir: "dist", buildCommand: expect.stringMatching(/npm run build --if-present; fi$/) });
    for (const none of [undefined, null, "", " "]) expect(at({ publishDirectory: none }).buildPack).toBe("nixpacks");
    expect(at({ buildType: "railpack", publishDirectory: "dist" }).buildPack).toBe("railpack"); // Dokploy reads the folder only for Nixpacks and static
    // the commands its variables name are Nixpacks' own way to say them
    const own = at({ publishDirectory: "dist", env: "NIXPACKS_BUILD_CMD=npm run site\nNIXPACKS_INSTALL_CMD=npm ci --force" });
    expect(own.buildCommand).toBe("npm ci --force && npm run site");
    expect("staticBuildUnknown" in own).toBe(false);
    // a command that is a reference is not known here: the usual one is used, and the plan says so
    const ref = at({ publishDirectory: "dist", env: "NIXPACKS_BUILD_CMD=${{project.CMD}}" });
    expect(ref.buildCommand).toMatch(/npm run build --if-present; fi$/);
    expect(ref.staticBuildUnknown).toBe(true);
    // neither is one that carries a credential (a build command is stored and shown as text) or spans lines
    expect(at({ publishDirectory: "dist", env: "NIXPACKS_BUILD_CMD=NODE_ENV=production NPM_TOKEN=$T npm run site" }).buildCommand).toMatch(/NPM_TOKEN=\$T npm run site$/);
    for (const v of ["NPM_TOKEN=npm_abcdefghijklmnop1234 npm run site", '"npm ci\nnpm run site"']) {
      const s = at({ publishDirectory: "dist", env: `NIXPACKS_BUILD_CMD=${v}` });
      expect([v, s.buildCommand!.includes("npm run site"), s.staticBuildUnknown]).toEqual([v, false, true]);
    }
  });

  it("carries autoDeploy, watchPaths, dockerBuildStage (dockerfile only), publishDirectory, buildPath, isStaticSpa (static only), triggerType, dockerContextPath", () => {
    const a = mapApplication(
      baseApp({ buildType: "dockerfile", owner: "o", repository: "r", buildPath: "/svc", autoDeploy: false, watchPaths: ["src/**", " "], dockerBuildStage: "prod", dockerContextPath: "./ctx", triggerType: "tag", isStaticSpa: true, publishDirectory: "dist" }),
    );
    expect(a).toMatchObject({ autoDeploy: false, watchPaths: ["src/**"], dockerBuildTarget: "prod", dockerContextPath: "./ctx", triggerType: "tag", publishDirectory: "dist" });
    expect(a.git?.baseDirectory).toBe("/svc");
    expect(a.staticSpa).toBeUndefined(); // not a static build
    const st = mapApplication(baseApp({ buildType: "static", isStaticSpa: true, dockerBuildStage: "x" }));
    expect(st.staticSpa).toBe(true);
    expect(st.dockerBuildTarget).toBeUndefined(); // build stage only for dockerfile builds
  });

  it("splits command → ENTRYPOINT argv and args → CMD argv (and keeps the legacy startCommand)", () => {
    expect(mapCommand("node  server.js", ["--port", "3000"])).toEqual({ startCommand: "node server.js --port 3000", containerEntrypoint: ["node", "server.js"], containerCommand: ["--port", "3000"], withheld: false });
    expect(mapCommand(null, ["a"])).toMatchObject({ containerEntrypoint: undefined, containerCommand: ["a"] });
    expect(mapCommand("", [])).toEqual({ withheld: false });
  });

  it("WITHHOLDS a command/args that looks credential-bearing (never a secret in the fleet)", () => {
    for (const [c, args] of [["redis-server --requirepass hunter2", []], ["run", ["--token=abc123"]], ["app", ["postgres://u:pw@db/x"]]] as Array<[string, string[]]>) {
      const m = mapCommand(c, args);
      expect(m.withheld).toBe(true);
      expect(JSON.stringify(m)).not.toMatch(/hunter2|abc123|u:pw/);
    }
    expect(commandLooksSecret(["--port=3000"])).toBe(false);
    const a = mapApplication(baseApp({ command: "redis-server --requirepass hunter2" }));
    expect(JSON.stringify(a)).not.toContain("hunter2");
    expect(a.startCommand).toBeUndefined();
    // a benign flag NAME that merely contains "password"/"auth" is carried, not withheld
    expect(commandLooksSecret(["--mysql-native-password=ON"])).toBe(false);
    expect(commandLooksSecret(["node", "auth-server.js"])).toBe(false);
    expect(commandLooksSecret(["--author"])).toBe(false);
    expect(mapCommand("mysqld", ["--mysql-native-password=ON"])).toMatchObject({ containerCommand: ["--mysql-native-password=ON"], withheld: false });
  });

  it("converts Swarm bytes/NanoCPUs → MB/CPUs; ignores unset/zero/garbage", () => {
    expect(mapLimits({ memoryLimit: "536870912", cpuLimit: "1500000000", memoryReservation: "268435456", cpuReservation: "500000000" })).toEqual({ memoryMb: 512, cpus: 1.5, reserveMemoryMb: 256, reserveCpus: 0.5 });
    expect(mapLimits({ memoryLimit: 1073741824 })).toEqual({ memoryMb: 1024 });
    expect(mapLimits({ memoryLimit: "", cpuLimit: null, memoryReservation: "0", cpuReservation: "abc" })).toBeUndefined();
  });

  it("app limits + a DB's hard limits carry (a DB reservation has no Tugra column and is warned, not carried)", () => {
    expect(mapApplication(baseApp({ memoryLimit: "536870912" })).limits).toEqual({ memoryMb: 512 });
    const db = mapDatabase({ appName: "m", memoryLimit: "1073741824", cpuLimit: "2000000000", memoryReservation: "536870912" } as DokployDatabase, "MYSQL");
    expect(db.limits).toEqual({ memoryMb: 1024, cpus: 2 });
  });

  it("a git-sourced compose (composeFile empty) carries git {url, branch, composePath} and NO baseDirectory; a raw compose keeps composeFile", () => {
    const g = mapCompose({ composeId: "c", appName: "playtolk", sourceType: "github", owner: "acme", repository: "playtolk", branch: "main", composeFile: "", composePath: "./docker-compose.prod.yml", githubId: "gh-1" });
    expect(g.git).toEqual({ url: "https://github.com/acme/playtolk.git", branch: "main", composePath: "docker-compose.prod.yml", provider: "github" });
    expect(g.git).not.toHaveProperty("baseDirectory");
    expect(g.composeFile).toBeUndefined();
    expect(g.gitProviderRef).toBe("gh-1");
    const raw = mapCompose({ composeId: "r", appName: "stk", sourceType: "raw", composeFile: "services: {}", composePath: "./docker-compose.yml" });
    expect(raw.composeFile).toBe("services: {}");
    expect(raw.git).toBeUndefined();
  });

  it("a compose project reads the git columns of its CURRENT source type, not those an earlier provider left behind", () => {
    const row = { composeId: "c", appName: "stk", composeFile: "", composePath: "./docker-compose.yml", owner: "acme", repository: "old", branch: "main", customGitUrl: "https://git.example.com/stale/repo.git", customGitBranch: "stale" };
    expect(mapCompose({ ...row, sourceType: "github" }).git).toMatchObject({ url: "https://github.com/acme/old.git", branch: "main", provider: "github" });
    expect(mapCompose({ ...row, sourceType: "git" }).git).toMatchObject({ url: "https://git.example.com/stale/repo.git", branch: "stale", provider: "git" });
    expect(mapCompose({ ...row, sourceType: "gitlab", gitlabPathNamespace: "grp/sub/p", gitlabBranch: "dev", gitlab: { gitlabUrl: "https://gl.example.com" } }).git).toEqual({ url: "https://gl.example.com/grp/sub/p.git", branch: "dev", composePath: "docker-compose.yml", provider: "gitlab" });
    expect(mapCompose({ ...row, sourceType: "gitea", giteaOwner: "o", giteaRepository: "r", giteaBranch: "b" }).git).toMatchObject({ url: "https://gitea.com/o/r.git", hostAssumed: true, branch: "b", provider: "gitea" });
    expect(mapCompose({ ...row, sourceType: "bitbucket", bitbucketOwner: "t", bitbucketRepository: "R", bitbucketRepositorySlug: "r-slug", bitbucketBranch: "b" }).git).toMatchObject({ url: "https://bitbucket.org/t/r-slug.git", branch: "b", provider: "bitbucket" });
    const token = mapCompose({ ...row, sourceType: "git", customGitUrl: "https://oauth2:s3cr3t@git.example.com/o/r.git" });
    expect(token.git?.url).toBe("https://git.example.com/o/r.git");
    expect(JSON.stringify(token)).not.toContain("s3cr3t");
    // the current source has no repository yet: nothing is guessed from the old columns
    expect(mapCompose({ ...row, sourceType: "gitlab" }).git).toBeUndefined();
  });

  it("says that a compose project's own command is not carried, without its text, and carries its git submodules setting", () => {
    const c = mapCompose({ composeId: "c", appName: "stk", sourceType: "github", owner: "o", repository: "r", command: "compose -f a.yml -f b.yml up -d --token s3cr3t", enableSubmodules: true });
    expect(c.notCarried?.map((n) => [n.field, n.level, n.reasonCode])).toEqual([["composeCommand", "warn", "dokploy_compose_command"]]);
    expect(c.gitSubmodules).toBe(true);
    expect(JSON.stringify(c)).not.toContain("s3cr3t");
    expect(mapCompose({ composeId: "c", appName: "stk", sourceType: "raw", composeFile: "services: {}", command: " ", enableSubmodules: true })).not.toHaveProperty("gitSubmodules"); // no repository
  });

  it("carries the git submodules setting of an application; an image app and an app without it stay as they were", () => {
    const git = { sourceType: "github" as const, owner: "o", repository: "r" };
    const on = mapApplication(baseApp({ ...git, enableSubmodules: true }));
    expect(on.gitSubmodules).toBe(true);
    expect(on.notCarried).toBeUndefined();
    expect(mapApplication(baseApp({ ...git, enableSubmodules: false }))).not.toHaveProperty("gitSubmodules");
    expect(mapApplication(baseApp({ sourceType: "docker", dockerImage: "nginx:1", enableSubmodules: true }))).not.toHaveProperty("gitSubmodules");
  });

  it("names a Swarm stack and a randomized project on the project itself; a plain one stays quiet", () => {
    const codes = (over: object) => mapCompose({ composeId: "c", appName: "stk", sourceType: "raw", composeFile: "services: {}", ...over }).notCarried?.map((n) => n.reasonCode);
    expect(codes({ composeType: "stack" })).toEqual(["dokploy_compose_stack"]);
    expect(codes({ composeType: "docker-compose", randomize: true, suffix: "x1" })).toEqual(["dokploy_compose_randomize"]);
    expect(codes({ randomize: true, suffix: "" })).toBeUndefined();
    expect(codes({ randomize: true, suffix: "x1", isolatedDeployment: true })).toBeUndefined();
    expect(codes({ composeType: "docker-compose", randomize: false, isolatedDeployment: true })).toBeUndefined();
  });

  it("an app/compose links to its GitHub App by githubId (github source only); other sources carry no ref", () => {
    expect(mapApplication(baseApp({ sourceType: "github", owner: "o", repository: "r", githubId: "gh-1" })).gitProviderRef).toBe("gh-1");
    expect(mapApplication(baseApp({ sourceType: "github", owner: "o", repository: "r", github: { githubId: "gh-2", gitProviderId: "gp-2" } })).gitProviderRef).toBe("gh-2");
    expect(mapApplication(baseApp({ sourceType: "gitlab", gitlabPathNamespace: "g/p", githubId: "gh-1" })).gitProviderRef).toBeUndefined();
    const c = mapCompose({ composeId: "c", appName: "stk", sourceType: "github", owner: "o", repository: "r", githubId: "gh-3", autoDeploy: true, watchPaths: ["a/**"], triggerType: "push" });
    expect(c).toMatchObject({ gitProviderRef: "gh-3", autoDeploy: true, watchPaths: ["a/**"], triggerType: "push" });
  });

  it("warns (never silently drops) for tag triggers, build context, non-SPA static, DB command/args + reservation, unreadable GitHub App, withheld command", () => {
    const f: DokployFleetInput = {
      servers: [],
      apps: [
        { detail: baseApp({ appName: "a1", triggerType: "tag", dockerContextPath: "./svc", githubId: "gh-missing", owner: "o", repository: "r" }) },
        { detail: baseApp({ appName: "a2", buildType: "static", isStaticSpa: false, command: "x --password y", memoryLimit: "12abc" }) },
        { detail: baseApp({ appName: "a3", buildType: "paketo_buildpacks" }) },
      ],
      composes: [],
      databases: [{ detail: { appName: "m", args: ["--mysql-native-password=ON"], memoryReservation: "536870912" } as DokployDatabase, engineTable: "mysql" }],
      sharedEnvBlobs: [],
      gitProviders: [],
    };
    const w = buildDokployFleet(f).warnings.join("\n");
    for (const re of [/deploy on git TAGS/, /docker build context/, /disable SPA fallback/, /credential-bearing/, /could not be parsed/, /override the container command\/args/, /RESERVATION/, /GitHub App that could not be read/, /Paketo buildpacks/]) expect(w).toMatch(re);
    expect(w).toMatch(/NOT carried\): m\b/); // DB command/args warning names the database
  });

  it("passes secret-free gitProviders through to the fleet", () => {
    const f: DokployFleetInput = { servers: [], apps: [], composes: [], databases: [], sharedEnvBlobs: [], gitProviders: [{ ref: "gh-1", kind: "github", appSlug: "s" }] };
    expect(buildDokployFleet(f).gitProviders).toEqual([{ ref: "gh-1", kind: "github", appSlug: "s" }]);
  });
});

describe("dokploy-map — L7 published ports (lossless host port + protocol)", () => {
  it("maps publishedPort→hostPort, targetPort→containerPort, normalizes the protocol (default tcp)", () => {
    expect(mapPublishedPorts([{ publishedPort: 8080, targetPort: 80, protocol: "tcp" }, { publishedPort: 5353, targetPort: 53, protocol: " UDP " }, { publishedPort: 22, targetPort: 22 }, { publishedPort: 9, targetPort: 9, protocol: "sctp" }])).toEqual([
      { hostPort: 8080, containerPort: 80, protocol: "tcp" },
      { hostPort: 5353, containerPort: 53, protocol: "udp" },
      { hostPort: 22, containerPort: 22, protocol: "tcp" },
      { hostPort: 9, containerPort: 9, protocol: "tcp" },
    ]);
  });
  it("skips rows missing/invalid on either side and collapses a repeated host port+protocol", () => {
    expect(
      mapPublishedPorts([
        { publishedPort: null, targetPort: 80 },
        { publishedPort: 80, targetPort: undefined },
        { publishedPort: 0, targetPort: 80 },
        { publishedPort: 70000, targetPort: 80 },
        { publishedPort: 8080, targetPort: 80 },
        { publishedPort: 8080, targetPort: 81 },
      ]),
    ).toEqual([{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]);
    expect(mapPublishedPorts(null)).toEqual([]);
  });
  it("mapApplication carries publishedPorts and keeps the container-only ports[] unchanged; omitted when none", () => {
    const fa = mapApplication(baseApp({ ports: [{ publishedPort: 8080, targetPort: 80, protocol: "tcp" }], domains: [{ host: "a.com", port: 3000 }] }));
    expect(fa.ports).toEqual([3000, 80]);
    expect(fa.publishedPorts).toEqual([{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]);
    expect(mapApplication(baseApp({})).publishedPorts).toBeUndefined();
  });
});

describe("dokploy-map — L7 stripPath / redirects / basic-auth carry", () => {
  it("mapDomain carries stripPath true / false and defaults an absent value to false (Dokploy default)", () => {
    expect(mapDomain({ host: "a.com", path: "/x", stripPath: true })!.stripPath).toBe(true);
    expect(mapDomain({ host: "a.com", path: "/x", stripPath: false })!.stripPath).toBe(false);
    expect(mapDomain({ host: "a.com", path: "/x" })!.stripPath).toBe(false);
    expect(mapDomain({ host: "a.com", stripPath: null })!.stripPath).toBe(false);
  });

  it("maps redirects losslessly, skipping rows missing a regex or replacement, permanent normalized to boolean", () => {
    const fa = mapApplication(
      baseApp({
        redirects: [
          { regex: "^http://a/(.*)", replacement: "https://a/$1", permanent: true },
          { regex: "^/old", replacement: "/new" },
          { regex: "", replacement: "/x", permanent: true },
          { regex: "^/y", replacement: null },
          { replacement: "/z" },
        ],
      }),
    );
    expect(fa.redirects).toEqual([
      { regex: "^http://a/(.*)", replacement: "https://a/$1", permanent: true },
      { regex: "^/old", replacement: "/new", permanent: false },
    ]);
    expect(mapApplication(baseApp({ redirects: [] })).redirects).toBeUndefined();
    expect(mapApplication(baseApp({})).redirects).toBeUndefined();
  });

  it("maps ENABLED security rows to basicAuth.users (usernames only) — the password is NEVER present anywhere in the mapped app", () => {
    const PW = "PLAINTEXT-PW-SENTINEL-31ab";
    const fa = mapApplication(
      baseApp({
        security: [
          { username: "admin", password: PW, enabled: true },
          { username: "ops", password: PW }, // enabled absent → enabled
          { username: "off", password: PW, enabled: false },
          { password: PW }, // no username
        ],
      }),
    );
    expect(fa.basicAuth).toEqual({ users: ["admin", "ops"] });
    expect(JSON.stringify(fa)).not.toContain(PW);
    expect(mapApplication(baseApp({ security: [] })).basicAuth).toBeUndefined();
    expect(mapApplication(baseApp({ security: [{ username: "x", enabled: false }] })).basicAuth).toBeUndefined();
    expect(mapApplication(baseApp({})).basicAuth).toBeUndefined();
  });

  it("the single-pass published-ports cleanup keeps the same shape (present when rows exist, omitted otherwise)", () => {
    expect(mapApplication(baseApp({ ports: [{ publishedPort: 1, targetPort: 2 }] })).publishedPorts).toEqual([{ hostPort: 1, containerPort: 2, protocol: "tcp" }]);
    expect(mapApplication(baseApp({ ports: [{ publishedPort: null, targetPort: 2 }] })).publishedPorts).toBeUndefined();
  });
});

// ── G3-C: presence-only coverage (notCarried); discover `warnings` stay untouched ──────────────────────────
describe("dokploy-map — notCarried (presence-only coverage)", () => {
  it("an app with none of the fields has no notCarried key at all", () => {
    expect("notCarried" in mapApplication(baseApp())).toBe(false);
  });

  it("an image app with a registry host reports registry (the credential is not read)", () => {
    const a = mapApplication(baseApp({ sourceType: "docker", dockerImage: "ghcr.io/acme/x:1", registryUrl: "ghcr.io" }));
    expect(a.notCarried).toMatchObject([{ field: "registry", level: "info", reason: "the registry credential is not carried; add the registry in Tugra before deploying a private image" }]);
  });

  it("buildSecrets keys are reported by presence; the values never appear", () => {
    const a = mapApplication(baseApp({ buildSecrets: "NPM_TOKEN=npm_SUPERSECRET\nOTHER=x" }));
    expect(a.notCarried).toMatchObject([{ field: "buildSecrets", level: "info", reason: "build secret values are not read; re-add them as Tugra build secrets" }]);
    expect(JSON.stringify(a.notCarried)).not.toContain("SUPERSECRET");
  });

  it("labelsSwarm (object or array) is reported as not carried; empty / absent is not", () => {
    const reason = "Dokploy Swarm service labels are not carried (Tugra custom labels are container labels)";
    expect(mapApplication(baseApp({ labelsSwarm: { "traefik.enable": "true" } })).notCarried).toMatchObject([{ field: "customLabels", level: "info", reason }]);
    expect(mapApplication(baseApp({ labelsSwarm: [{ name: "a", value: "b" }] })).notCarried).toMatchObject([{ field: "customLabels", level: "info", reason }]);
    for (const empty of [{}, [], null, undefined, "x"]) expect("notCarried" in mapApplication(baseApp({ labelsSwarm: empty }))).toBe(false);
  });

  it("a dropped preview or disabled domain is reported; a plain domain is not", () => {
    const withPreview = mapApplication(baseApp({ domains: [{ host: "a.example.com" }, { host: "pr-1.example.com", domainType: "preview" }] }));
    expect(withPreview.notCarried).toMatchObject([{ field: "domains", level: "info", reason: "preview or disabled domains are not carried" }]);
    expect(mapApplication(baseApp({ domains: [{ host: "x.com", enabled: false }] })).notCarried).toHaveLength(1);
    expect("notCarried" in mapApplication(baseApp({ domains: [{ host: "a.example.com" }] }))).toBe(false);
  });

  it("does not add discover warnings for any of it", () => {
    const input: DokployFleetInput = {
      servers: [],
      apps: [{ detail: baseApp({ buildSecrets: "A=b", labelsSwarm: { a: "b" } }) }],
      composes: [],
      databases: [],
      sharedEnvBlobs: [],
    };
    const fleet = buildDokployFleet(input);
    expect(fleet.warnings).toEqual([]);
    expect(fleet.apps[0].notCarried?.map((n) => n.field).sort()).toEqual(["buildSecrets", "customLabels"]);
  });
});

describe("composeDataPaths", () => {
  it("lists what every service mounts, in both forms, and leaves out the docker socket and tmpfs", () => {
    const yaml = `
services:
  db:
    image: postgres:16
    volumes: ["dbdata:/var/lib/postgresql/data", "\${DATA:-/srv/x}:/x:ro"]
  web:
    image: web:1
    volumes:
      - ../files/uploads:/app/uploads
      - /anon
      - /var/run/docker.sock:/var/run/docker.sock
      - { type: volume, source: cache, target: /cache }
      - { type: tmpfs, target: /tmp }
  job:
    image: job:1
volumes: { dbdata: {}, cache: {} }
`;
    expect(composeDataPaths(yaml)).toEqual(["db /var/lib/postgresql/data", "db /x", "web /anon", "web /app/uploads", "web /cache"]);
    expect(composeDataPaths("services: { a: { image: x } }")).toEqual([]);
  });
  it("says unknown instead of nothing when it cannot tell", () => {
    for (const y of [undefined, "", "services: [", "x: 1", "services: { a: { extends: { file: b.yml, service: a } } }", "services: { a: { volumes: { b: c } } }"]) expect(composeDataPaths(y)).toBe("unknown");
    expect(mapCompose({ composeId: "c", appName: "g", sourceType: "github", owner: "o", repository: "r", composeFile: "" }).composeData).toBe("unknown");
  });
});
