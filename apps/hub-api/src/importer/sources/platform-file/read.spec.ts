import { PlatformFileError } from "./fields";
import { readPlatformFiles, type PlatformRead } from "./read";
import type { SettledApp } from "./settle";

const secret = (id: string) => `made(${id})`;
const read = (...files: Array<[string, string]>): PlatformRead => readPlatformFiles(files.map(([name, text]) => ({ name, text })), secret);
const app = (r: PlatformRead, name: string): SettledApp => {
  const a = r.apps.find((x) => x.name === name);
  if (!a) throw new Error(`no app ${name} in ${r.apps.map((x) => x.name).join(", ")}`);
  return a;
};
const env = (a: SettledApp) => Object.fromEntries([...a.variables].map(([k, v]) => [k, v.value]));
const missing = (a: SettledApp) => Object.fromEntries(a.missing);
const notes = (r: PlatformRead) => r.notes.map((n) => `${n.code} ${n.field}`);
const codeOf = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return e instanceof PlatformFileError ? [e.code, e.line, e.message] : e;
  }
  return "read";
};

const RENDER = `
services:
  - type: web
    name: shop
    runtime: node
    repo: https://github.com/acme/shop
    branch: main
    rootDir: web
    plan: starter
    region: frankfurt
    buildCommand: |
      npm ci
      npm run build
    startCommand: npm start
    preDeployCommand: npm run migrate
    healthCheckPath: /healthz
    autoDeploy: false
    maxShutdownDelaySeconds: 60
    numInstances: 3
    domains: [shop.example.com]
    buildFilter:
      paths: [web/**]
      ignoredPaths: ["**/*.md"]
    disk: { name: Uploads, mountPath: /var/data, sizeGB: 10 }
    shinyNewThing: 1
    envVars:
      - key: VERSION
        value: 1.10
      - key: DATABASE_URL
        fromDatabase: { name: shop-db, property: connectionString }
      - key: DB_HOST
        fromDatabase: { name: shop-db, property: host }
      - key: REDIS_URL
        fromService: { type: keyvalue, name: cache, property: connectionString }
      - key: SESSION_SECRET
        generateValue: true
      - key: STRIPE_KEY
        sync: false
      - key: API_HOST
        fromService: { type: pserv, name: api, property: hostport }
      - fromGroup: common
  - type: pserv
    name: api
    runtime: docker
    repo: https://github.com/acme/shop
    dockerfilePath: ./api/Dockerfile
    rootDir: api
    dockerCommand: node api.js --port 4000
    envVars:
      - key: SESSION_SECRET
        fromService: { type: web, name: shop, envVarKey: SESSION_SECRET }
      - fromGroup: common
  - type: static
    name: docs
    repo: https://github.com/acme/shop
    buildCommand: npm run docs
    staticPublishPath: ./docs/dist
    headers: [{ path: /*, name: X, value: y }]
  - type: cron
    name: nightly
    runtime: node
    repo: https://github.com/acme/shop
    rootDir: web
    schedule: "0 3 * * *"
    startCommand: npm run nightly
    envVars:
      - { key: LOG_LEVEL, value: info }
      - { key: NIGHTLY_KEY, sync: false }
  - type: cron
    name: lonely
    runtime: python
    repo: https://github.com/acme/other
    schedule: "0 4 * * *"
    startCommand: python x.py
  - type: keyvalue
    name: cache
    ipAllowList: []
databases:
  - name: shop-db
    postgresMajorVersion: "16"
    plan: basic
envVarGroups:
  - name: common
    envVars:
      - key: LOG_LEVEL
        value: info
      - key: SHARED_KEY
        generateValue: true
`;

describe("render.yaml", () => {
  const r = read(["render.yaml", RENDER]);

  it("a service becomes an app with its build, start, release command, health check and disk", () => {
    const shop = app(r, "shop");
    expect(shop).toMatchObject({
      role: "web",
      repository: "https://github.com/acme/shop",
      needsRepository: false,
      create: { source: "GIT", gitUrl: "https://github.com/acme/shop", gitBranch: "main", baseDirectory: "web", buildType: "NIXPACKS", containerPort: 10000, exposeMode: "magic" },
      build: { nixpacksBuildCmd: "npm ci && npm run build", nixpacksStartCmd: "npm start", baseDirectory: "web" },
      hooks: { preDeployCommand: "npm run migrate" },
      health: { type: "HTTP", path: "/healthz" },
      deploy: { stopGracePeriodSec: 60 },
      volumes: [{ name: "uploads", path: "/var/data" }],
      watchPaths: ["web/**", "!**/*.md"],
      autoDeployOff: true,
      domains: ["shop.example.com"],
    });
    expect(shop.create).not.toHaveProperty("serverId");
  });

  it("values stay as written, generated ones are shared where the file shares them, and the rest is missing by name with its reason", () => {
    expect(env(app(r, "shop"))).toEqual({ VERSION: "1.10", SESSION_SECRET: "made(shop/SESSION_SECRET)", LOG_LEVEL: "info", SHARED_KEY: "made(group/common/SHARED_KEY)", PORT: "10000" });
    expect(missing(app(r, "shop"))).toEqual({ DB_HOST: "database_part", STRIPE_KEY: "no_value", API_HOST: "service_reference" });
    expect(app(r, "shop").databases).toEqual([{ key: "DATABASE_URL", ref: "db:shop-db" }, { key: "REDIS_URL", ref: "kv:cache" }]);
    expect(env(app(r, "api"))).toEqual({ SESSION_SECRET: "made(shop/SESSION_SECRET)", LOG_LEVEL: "info", SHARED_KEY: "made(group/common/SHARED_KEY)" });
    expect(app(r, "api").variables.get("SHARED_KEY")?.secrets).toEqual(["group/common/SHARED_KEY"]);
  });

  it("private, static and scheduled services find their form; a job with no app of its own code is reported", () => {
    expect(app(r, "api")).toMatchObject({ role: "private", create: { buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", exposeMode: "none" }, command: { containerEntrypoint: null, containerCommand: ["node", "api.js", "--port", "4000"] } });
    expect(app(r, "docs")).toMatchObject({ role: "static", create: { buildType: "STATIC", buildCommand: "npm run docs", outputDir: "docs/dist" } });
    expect(app(r, "shop").tasks).toEqual([{ name: "nightly", schedule: "0 3 * * *", command: "npm run nightly" }]);
    expect(r.apps.map((a) => a.name)).toEqual(["shop", "api", "docs"]);
    expect(r.databases).toEqual([
      { ref: "db:shop-db", name: "shop-db", engine: "POSTGRES", version: "16" },
      { ref: "kv:cache", name: "cache", engine: "REDIS" },
    ]);
  });

  it("every setting that is left out is listed: unknown, without a counterpart, or meaningful only there", () => {
    expect(notes(r)).toEqual(
      expect.arrayContaining([
        "unknown_field services[0].shinyNewThing",
        "replicas services[0].numInstances",
        "volume_data services[0].disk",
        "domain_later services[0].domains",
        "platform_only services[0].plan",
        "not_carried services[2].headers",
        "cron_alone services[4]",
        "task_variable services[3].envVars.NIGHTLY_KEY",
        "platform_only databases[0].plan",
      ]),
    );
  });

  it("a job of another runtime finds no app to run in; an image service listens on PORT too; the root can be published", () => {
    const p = read(["render.yaml", "services:\n  - { type: web, name: a, runtime: image, image: { url: x/y } }\n  - { type: web, name: b, runtime: node }\n  - { type: static, name: c, staticPublishPath: ./ }\n  - { type: cron, name: d, runtime: python, schedule: '0 1 * * *', startCommand: python d.py }"]);
    expect(app(p, "a").create.containerPort).toBe(10000);
    expect(env(app(p, "a"))).toEqual({ PORT: "10000" });
    expect(app(p, "c").create.outputDir).toBe(".");
    expect(app(p, "b").tasks).toEqual([]);
    expect(notes(p)).toContain("cron_alone services[3]");
  });

  it("a job runs in the app of the same branch; one that names none is on the default branch", () => {
    const tasks = (appBranch: string, jobBranch: string) => {
      const of = (branch: string) => (branch ? `, branch: ${branch}` : "");
      const p = read(["render.yaml", `services:\n  - { type: web, name: a, runtime: node, repo: "https://github.com/acme/shop"${of(appBranch)} }\n  - { type: cron, name: nightly, runtime: node, repo: "https://github.com/acme/shop"${of(jobBranch)}, schedule: "0 3 * * *", startCommand: npm run nightly }`]);
      return [app(p, "a").tasks.length, notes(p).includes("cron_alone services[1]")];
    };
    for (const [a, j] of [["main", ""], ["", "master"], ["", ""], ["staging", "staging"]]) expect(tasks(a, j)).toEqual([1, false]);
    for (const [a, j] of [["staging", ""], ["", "staging"], ["main", "staging"], ["main", "master"]]) expect(tasks(a, j)).toEqual([0, true]);
  });

  it("services inside projects are found too", () => {
    const p = read(["render.yaml", "projects:\n  - name: p\n    environments:\n      - name: production\n        services:\n          - { type: worker, name: jobs, runtime: ruby, startCommand: bin/jobs }"]);
    expect(app(p, "jobs")).toMatchObject({ role: "worker", needsRepository: true, repository: null });
  });
});

describe("fly.toml", () => {
  const FLY = `
app = "chat"
primary_region = "ams"
kill_timeout = "30s"
[build]
  dockerfile = "deploy/Dockerfile"
  build-target = "prod"
[deploy]
  release_command = "bin/rails db:migrate"
[env]
  RAILS_ENV = "production"
  THREADS = 5
[processes]
  app = "bin/rails server"
  worker = "bundle exec sidekiq && true"
[http_service]
  internal_port = 3000
  force_https = true
  processes = ["app"]
  [[http_service.checks]]
    grace_period = "10s"
    interval = "15s"
    method = "get"
    path = "/up"
    timeout = "2s"
[[mounts]]
  source = "chat_data"
  destination = "/data"
  processes = ["app"]
[[vm]]
  size = "shared-cpu-2x"
  memory = "1gb"
[[statics]]
  guest_path = "/app/public"
  url_prefix = "/static"
`;

  it("one app for each process group, with what belongs to it", () => {
    const r = read(["fly.toml", FLY]);
    expect(r.apps.map((a) => [a.name, a.role])).toEqual([["chat", "web"], ["chat-worker", "worker"]]);
    expect(app(r, "chat")).toMatchObject({
      needsRepository: true,
      create: { source: "GIT", buildType: "DOCKERFILE", dockerfilePath: "deploy/Dockerfile", containerPort: 3000 },
      build: { dockerBuildTarget: "prod", dockerfilePath: "deploy/Dockerfile" },
      command: { containerCommand: ["bin/rails", "server"], containerEntrypoint: null },
      hooks: { preDeployCommand: "bin/rails db:migrate" },
      health: { type: "HTTP", path: "/up", method: "GET", interval: 15, timeout: 2, startPeriod: 10 },
      limits: { memoryMb: 1024, cpus: 2 },
      deploy: { stopGracePeriodSec: 30 },
      volumes: [{ name: "chat_data", path: "/data" }],
    });
    expect(app(r, "chat").create).not.toHaveProperty("gitUrl");
    expect(app(r, "chat-worker")).toMatchObject({ volumes: [], create: { exposeMode: "none" }, command: { containerCommand: ["sh", "-c", "bundle exec sidekiq && true"] } });
    expect(app(r, "chat-worker").hooks).toBeUndefined();
    expect(env(app(r, "chat-worker"))).toEqual({ RAILS_ENV: "production", THREADS: "5" });
    expect(notes(r)).toEqual(expect.arrayContaining(["not_carried statics", "volume_data mounts[0]", "secrets_elsewhere secrets", "platform_only primary_region"]));
  });

  it("an image app, and the older services table", () => {
    const r = read(["fly.toml", 'app = "x"\n[build]\nimage = "ghcr.io/acme/x:1"\n[[services]]\ninternal_port = 8080\nprotocol = "tcp"\n[[services.ports]]\nport = 443\nhandlers = ["tls", "http"]\n[[services]]\ninternal_port = 9000\n[[services.ports]]\nport = 9000']);
    expect(app(r, "x")).toMatchObject({ role: "web", needsRepository: false, usable: true, create: { source: "IMAGE", image: "ghcr.io/acme/x:1", containerPort: 8080 } });
    expect(notes(r)).toContain("extra_port services[1].internal_port");
  });
});

describe("app.json and Procfile", () => {
  const APP = JSON.stringify({
    name: "Blog",
    repository: "https://github.com/acme/blog",
    env: { SECRET_TOKEN: { generator: "secret" }, LANG: "en", SENTRY: { description: "dsn" }, OPTIONAL: { required: false }, SET: { value: "1" } },
    formation: { web: { quantity: 2, size: "standard-1x" }, worker: { quantity: 1 } },
    addons: ["heroku-postgresql:mini", { plan: "heroku-redis", as: "CACHE" }, "papertrail"],
    buildpacks: [{ url: "heroku/nodejs" }],
    scripts: { postdeploy: "npm run seed" },
  });

  it("one app for each process, linked to the databases of the add-ons", () => {
    const r = read(["app.json", APP], ["Procfile", "release: npm run migrate -- --name 'x'\nweb: npm start\nworker: npm run jobs"]);
    expect(r.format).toBe("heroku");
    expect(r.apps.map((a) => [a.name, a.role, a.create.buildType])).toEqual([["Blog", "web", "HEROKU"], ["Blog-worker", "worker", "HEROKU"]]);
    expect(env(app(r, "Blog"))).toEqual({ SECRET_TOKEN: "made(env/SECRET_TOKEN)", LANG: "en", SET: "1", PORT: "5000" });
    expect(missing(app(r, "Blog"))).toEqual({ SENTRY: "no_value" });
    expect(app(r, "Blog").command).toBeUndefined();
    expect(app(r, "Blog").hooks?.preDeployCommand).toBe("/cnb/lifecycle/launcher 'npm run migrate -- --name '\\''x'\\'''");
    expect(app(r, "Blog-worker")).toMatchObject({ command: { containerEntrypoint: ["/cnb/process/worker"], containerCommand: null }, databases: [{ key: "DATABASE_URL", ref: "addon:0" }, { key: "CACHE_URL", ref: "addon:1" }] });
    expect(r.databases.map((d) => [d.name, d.engine])).toEqual([["Blog-db", "POSTGRES"], ["Blog-redis-2", "REDIS"]]);
    expect(notes(r)).toEqual(expect.arrayContaining(["not_carried addons[2]", "buildpacks buildpacks", "replicas formation.web.quantity", "not_carried scripts.postdeploy"]));
  });

  it("a Procfile alone is enough", () => {
    const r = read(["Procfile", "web: gunicorn app\nclock: python clock.py"]);
    expect(r.apps.map((a) => a.name)).toEqual(["app", "app-clock"]);
  });
});

describe("railway.json, railway.toml and railway.ts", () => {
  it("the settings of one service, in either spelling", () => {
    const settings = { build: { builder: "RAILPACK", watchPatterns: ["/api/**"] }, deploy: { startCommand: "npm start", preDeployCommand: ["npm run migrate"], healthcheckPath: "/ok", healthcheckTimeout: 100, restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 5, numReplicas: 2 } };
    const json = read(["railway.json", JSON.stringify({ $schema: "https://railway.com/railway.schema.json", ...settings })]);
    const toml = read(["railway.toml", '[build]\nbuilder = "RAILPACK"\nwatchPatterns = ["/api/**"]\n[deploy]\nstartCommand = "npm start"\npreDeployCommand = ["npm run migrate"]\nhealthcheckPath = "/ok"\nhealthcheckTimeout = 100\nrestartPolicyType = "ON_FAILURE"\nrestartPolicyMaxRetries = 5\nnumReplicas = 2']);
    expect(toml).toEqual(json);
    expect(json.apps[0]).toMatchObject({
      name: "app",
      needsRepository: true,
      create: { buildType: "RAILPACK", containerPort: 8080 },
      command: { containerEntrypoint: ["npm", "start"], containerCommand: null },
      hooks: { preDeployCommand: "npm run migrate" },
      health: { path: "/ok", startPeriod: 100 },
      restart: { restartPolicy: "on-failure", maxRetries: 5 },
      watchPaths: ["api/**"],
    });
    expect(notes(json)).toEqual(expect.arrayContaining(["replicas deploy.numReplicas", "secrets_elsewhere variables"]));
  });

  it("a job that runs on a schedule is no app", () => {
    const r = read(["railway.toml", '[deploy]\ncronSchedule = "0 1 * * *"\nstartCommand = "npm run job"']);
    expect([r.apps, notes(r)]).toEqual([[], expect.arrayContaining(["cron_alone deploy.cronSchedule"])]);
  });

  it("a program is never run: it is named, and nothing is made of it", () => {
    const r = read(["railway.ts", "throw new Error('ran')"]);
    expect([r.apps, notes(r)]).toEqual([[], ["code_file railway.ts"]]);
  });
});

describe("a Zeabur template", () => {
  const ZEABUR = `
apiVersion: zeabur.com/v1
kind: Template
metadata: { name: Notes }
spec:
  description: x
  variables:
    - { key: PUBLIC_DOMAIN, type: DOMAIN, name: Domain, description: d }
    - { key: ADMIN_EMAIL, type: STRING, name: Mail, description: d }
  services:
    - name: postgresql
      template: PREBUILT
      spec:
        source: { image: "postgres:16" }
        ports: [{ id: database, port: 5432, type: TCP }]
        volumes: [{ id: data, dir: /var/lib/postgresql/data }]
        env:
          POSTGRES_PASSWORD: { default: "\${PASSWORD}", expose: true }
          POSTGRES_USER: { default: root, expose: true }
          POSTGRES_HOST: { default: "\${CONTAINER_HOSTNAME}", expose: true }
          LOOP_A: { default: "\${LOOP_B}" }
          LOOP_B: { default: "\${LOOP_A}" }
    - name: notes
      template: PREBUILT
      domainKey: PUBLIC_DOMAIN
      spec:
        source: { image: "acme/notes:2", command: [node, "a b.js"] }
        ports: [{ id: web, port: 3000, type: HTTP }]
        healthCheck: { type: HTTP, port: web, http: { path: /ping } }
        configs: [{ path: /etc/x, template: "a" }]
        env:
          DB_LOGIN: { default: "\${POSTGRES_USER}:\${POSTGRES_PASSWORD}" }
          DB_HOST: { default: "\${POSTGRES_HOST}" }
          MAIL: { default: "\${ADMIN_EMAIL}" }
          PLAIN: { default: "yes" }
`;

  it("variables that refer to each other are put together; what only the platform knows is missing by name", () => {
    const r = read(["template.yaml", ZEABUR]);
    expect(r.format).toBe("zeabur");
    expect(app(r, "notes")).toMatchObject({ role: "web", create: { source: "IMAGE", image: "acme/notes:2", containerPort: 3000 }, health: { path: "/ping" }, command: { containerEntrypoint: ["node", "a b.js"] } });
    expect(env(app(r, "notes"))).toEqual({ DB_LOGIN: "root:made(postgresql/PASSWORD)", PLAIN: "yes" });
    expect(app(r, "notes").variables.get("DB_LOGIN")?.secrets).toEqual(["postgresql/PASSWORD"]);
    expect(missing(app(r, "notes"))).toEqual({ DB_HOST: "service_reference", MAIL: "no_value" });
    expect(app(r, "postgresql")).toMatchObject({ role: "private", create: { exposeMode: "none" }, volumes: [{ name: "data", path: "/var/lib/postgresql/data" }] });
    expect(missing(app(r, "postgresql"))).toMatchObject({ LOOP_A: "service_reference", LOOP_B: "service_reference" });
    expect(notes(r)).toEqual(expect.arrayContaining(["config_files spec.services[1].spec.configs", "domain_later spec.services[1].domainKey"]));
  });

  it("variables that multiply each other end", () => {
    const rows = Array.from({ length: 7 }, (_, i) => `          V${i}: { default: "${i === 6 ? "" : `\${V${i + 1}}`.repeat(50)}" }`).join("\n");
    const started = Date.now();
    const r = read(["t.yaml", `apiVersion: zeabur.com/v1\nspec:\n  services:\n    - name: a\n      spec:\n        source: { image: x }\n        env:\n${rows}`]);
    expect(app(r, "a").missing.size).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe(".env", () => {
  it("fills what the platform file leaves open, and is not spread over apps that do not name it", () => {
    const r = read(["render.yaml", RENDER], [".env", "STRIPE_KEY=sk_test\nDB_HOST=db.old\nDATABASE_URL=postgres://old\nLOG_LEVEL=debug\nNOBODY=1"]);
    expect(env(app(r, "shop"))).toMatchObject({ STRIPE_KEY: "sk_test", DB_HOST: "db.old", LOG_LEVEL: "debug" });
    expect(env(app(r, "shop"))).not.toHaveProperty("DATABASE_URL"); // the linked database gives it
    expect(missing(app(r, "shop"))).toEqual({ API_HOST: "service_reference" });
    expect(env(app(r, "api"))).not.toHaveProperty("STRIPE_KEY");
    expect(env(app(r, "api")).LOG_LEVEL).toBe("debug");
    expect(notes(r)).toContain("dotenv_unused NOBODY");
  });

  it("reaches every process of one app: their platforms keep the secrets for all of them", () => {
    for (const files of [[["Procfile", "web: a\nworker: b"]], [["fly.toml", 'app = "x"\n[processes]\napp = "a"\nworker = "b"']]] as Array<Array<[string, string]>>) {
      const r = read(...files, [".env", "SECRET_KEY=1"]);
      expect(r.apps.map((a) => env(a).SECRET_KEY)).toEqual(["1", "1"]);
      expect(notes(r)).not.toContain("dotenv_unused SECRET_KEY");
    }
  });

  it("alone it is one app with those variables, bad names aside", () => {
    const r = read([".env.production", "A=1\nBAD NAME=2\nPORT=4000"]);
    expect(r).toMatchObject({ format: "dotenv", databases: [] });
    expect(r.apps[0]).toMatchObject({ needsRepository: true });
    expect(env(r.apps[0])).toEqual({ A: "1", PORT: "4000" });
    expect(notes(r)).toEqual(["invalid_value .env.production:2"]);
  });
});

describe("files that cannot be read", () => {
  it("broken, unknown, mixed and huge ones are refused with the line, and without a word of the file", () => {
    expect(codeOf(() => read(["render.yaml", "services:\n  - name: a\n   key: hunter2: x"]))).toEqual(["file_broken", expect.any(Number), expect.not.stringContaining("hunter2")]);
    expect(codeOf(() => read(["app.json", '{"env": hunter2}']))).toEqual(["file_broken", undefined, expect.not.stringContaining("hunter2")]);
    expect(codeOf(() => read(["fly.toml", "app = hunter2"]))).toEqual(["file_broken", 1, expect.not.stringContaining("hunter2")]);
    expect(codeOf(() => read(["notes.txt", "x"]))).toEqual(["file_unknown", undefined, expect.any(String)]);
    expect(codeOf(() => read(["render.yaml", RENDER], ["fly.toml", 'app = "x"']))).toEqual(["mixed_platforms", undefined, "mixed_platforms"]);
    expect(codeOf(() => read(["render.yaml", "x".repeat(600_000)]))).toEqual(["file_too_large", undefined, expect.any(String)]);
    expect(codeOf(() => read(["render.yaml", `services:\n${"  - { type: web }\n".repeat(60)}`]))).toEqual(["file_too_large", undefined, expect.any(String)]);
  });

  it("a small file that unfolds into a huge one is refused", () => {
    const rows = ["a0: &a0 [x, x, x, x, x, x, x, x, x]", ...Array.from({ length: 9 }, (_, i) => `a${i + 1}: &a${i + 1} [${Array(9).fill(`*a${i}`).join(", ")}]`), "services: *a9"];
    expect(codeOf(() => read(["render.yaml", rows.join("\n")]))).toEqual(["file_too_large", undefined, expect.any(String)]);
  });

  it("files whose parts multiply are refused before they do", () => {
    const many = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join("\n");
    const tooLarge = ["file_too_large", undefined, expect.any(String)];
    expect(codeOf(() => read(["Procfile", many(5000, (i) => `p${i}: x`)]))).toEqual(tooLarge);
    expect(codeOf(() => read(["fly.toml", `app = "x"\n[processes]\n${many(5000, (i) => `p${i} = "x"`)}`]))).toEqual(tooLarge);
    expect(codeOf(() => read(["render.yaml", `envVarGroups:\n  - name: g\n    envVars:\n${many(5000, (i) => `      - { key: K${i}, value: x }`)}\nservices:\n${many(20, (i) => `  - { type: web, name: s${i}, envVars: [{ fromGroup: g }] }`)}`]))).toEqual(tooLarge);
  });

  it("settings Tugra does not take are left out one by one, the app stays", () => {
    const r = read(["render.yaml", 'services:\n  - type: web\n    name: x\n    runtime: node\n    repo: https://github.com/a/b\n    branch: "a b"\n    rootDir: ../up\n    healthCheckPath: "/x?y=1"\n    disk: { name: d, mountPath: "relative" }\n    buildCommand: "if true; then\\n x\\nfi"']);
    const x = app(r, "x");
    expect(x).toMatchObject({ usable: true, volumes: [], repository: "https://github.com/a/b" });
    expect([x.health, x.create.baseDirectory, x.create.gitBranch, x.build]).toEqual([undefined, undefined, undefined, undefined]);
    expect(r.notes.filter((n) => n.code === "invalid_value").map((n) => n.field).sort()).toEqual(["x.baseDirectory", "x.gitBranch", "x.healthCheck.path", "x.nixpacksBuildCmd", "x.volume relative"]);
  });

  it("an image that cannot be one leaves nothing to create; a login in a repository address is not shown", () => {
    const r = read(["render.yaml", 'services:\n  - { type: web, name: a, runtime: image, image: { url: "-x y" } }\n  - { type: web, name: b, runtime: node, repo: "https://u:tok@github.com/a/b" }']);
    expect(app(r, "a").usable).toBe(false);
    expect(app(r, "b").repository).toBe("https://github.com/a/b");
  });
});
