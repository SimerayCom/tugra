import { DokploySource, toForeignGitProvider, type DokployClient } from "./dokploy.source";

/** GitHub App credentials seeded into the fake `github.one` — none may ever surface in discover(). */
const GH_SECRETS = {
  privateKey: "-----BEGIN RSA PRIVATE KEY-----\nMIIEsentinelPRIVATEKEYbody123\n-----END RSA PRIVATE KEY-----",
  clientSecret: "CLIENTSECRET_sentinel_9f8e",
  webhookSecret: "WEBHOOKSECRET_sentinel_7d6c",
  clientId: "Iv1.sentinelclientid",
};

/** A fake Dokploy client whose GETs resolve from a route map (missing → throws, like a 404). An Error value
 *  in the map is thrown (to simulate a per-endpoint 403). */
const ROUTES: Record<string, unknown> = {
  "/project.all": [
    {
      projectId: "p1",
      name: "proj",
      env: "SHARED=1",
      environments: [
        {
          environmentId: "e1",
          name: "production",
          env: "ENV_K=2",
          applications: [{ applicationId: "app-1" }],
          compose: [],
          postgres: [{ postgresId: "pg-1" }],
          mysql: [],
          mariadb: [],
          mongo: [],
          redis: [],
          libsql: [],
        },
      ],
    },
  ],
  "/application.one?applicationId=app-1": {
    applicationId: "app-1",
    appName: "web-a1b2c3",
    name: "web",
    sourceType: "github",
    buildType: "nixpacks",
    githubId: "gh-1",
    autoDeploy: true,
    watchPaths: ["src/**"],
    memoryLimit: "536870912",
    owner: "acme",
    repository: "web",
    branch: "main",
    env: "DATABASE_URL=postgresql://u:PWD@db-pg1:5432/orders\nPORT=3000\nSHARED_REF=${{project.SHARED}}",
    domains: [{ host: "web.example.com", certificateType: "letsencrypt" }],
    mounts: [],
  },
  "/postgres.one?postgresId=pg-1": {
    postgresId: "pg-1",
    appName: "db-pg1",
    name: "orders",
    databaseUser: "u",
    databaseName: "orders",
    databasePassword: "PWD",
    dockerImage: "postgres:16",
  },
  "/server.all": [{ serverId: "srv-1", name: "box", ipAddress: "1.2.3.4" }],
  "/gitProvider.getAll": [
    { gitProviderId: "gp-1", name: "diesdigital-app", providerType: "github", github: { githubId: "gh-1" } },
    { gitProviderId: "gp-2", name: "a-gitlab", providerType: "gitlab", gitlab: { gitlabId: "gl-1" } },
  ],
  "/github.one?githubId=gh-1": {
    githubId: "gh-1",
    gitProviderId: "gp-1",
    githubAppName: "diesdigital-tugra",
    githubAppId: 4242,
    githubInstallationId: "99001",
    githubClientId: GH_SECRETS.clientId,
    githubClientSecret: GH_SECRETS.clientSecret,
    githubPrivateKey: GH_SECRETS.privateKey,
    githubWebhookSecret: GH_SECRETS.webhookSecret,
  },
};

const makeClient = (over: Record<string, unknown> = {}): { get: jest.Mock } => {
  const table = { ...ROUTES, ...over };
  return {
    get: jest.fn(async (p: string) => {
      if (p in table) {
        const v = table[p];
        if (v instanceof Error) throw v;
        return v;
      }
      throw new Error(`404 ${p}`);
    }),
  };
};
const source = (over?: Record<string, unknown>) => new DokploySource(makeClient(over) as unknown as DokployClient);

describe("DokploySource.verify", () => {
  it("passes when project.all returns an array", async () => {
    expect(await source().verify()).toEqual({ ok: true });
  });
  it("fails with a helpful message when the endpoint errors or is not a Dokploy root", async () => {
    const bad = new DokploySource({ get: jest.fn().mockRejectedValue(new Error("Dokploy API error 401 (check the API key…)")) } as unknown as DokployClient);
    expect((await bad.verify()).ok).toBe(false);
    const html = new DokploySource({ get: jest.fn().mockResolvedValue("<html>") } as unknown as DokployClient);
    expect((await html.verify()).ok).toBe(false);
    expect((await html.verify()).detail).toBe("unexpected response: use the Dokploy panel address (the /api path is added for you)");
  });
});

describe("DokploySource.discover", () => {
  it("walks project.all → *.one and maps a secret-free fleet (appName as sourceRef, DB link, shared env)", async () => {
    const fleet = await source().discover();
    expect(fleet.apps.map((a) => a.sourceRef)).toEqual(["web-a1b2c3"]);
    const web = fleet.apps[0];
    expect(web).toMatchObject({ kind: "git", buildPack: "nixpacks", internalHost: "web-a1b2c3", git: { url: "https://github.com/acme/web.git", provider: "github" } });
    expect(web.links).toEqual([{ kind: "database", ref: "db-pg1", envKey: "DATABASE_URL", internalHost: "db-pg1" }]);
    expect(fleet.databases).toEqual([expect.objectContaining({ sourceRef: "db-pg1", engine: "POSTGRES", version: "16", hostInternal: "db-pg1" })]);
    expect(fleet.servers).toEqual([{ ref: "srv-1", name: "box", ip: "1.2.3.4" }]);
    expect(fleet.sharedEnv.map((e) => `${e.scope}:${e.key}`)).toEqual(["project:SHARED", "environment:ENV_K"]);
  });

  it("NEVER carries a secret value (env values / DB password) in the discovered fleet", async () => {
    const json = JSON.stringify(await source().discover());
    for (const secret of ["PWD", "3000"]) expect(json).not.toContain(secret);
    expect(json).toContain("DATABASE_URL"); // the KEY is carried; the value is not
  });

  it("discovers git providers as secret-free identity and links the app to its GitHub App", async () => {
    const fleet = await source().discover();
    expect(fleet.gitProviders).toEqual([
      { ref: "gh-1", kind: "github", appSlug: "diesdigital-tugra", appId: "4242", installationId: "99001", htmlUrl: "https://github.com/apps/diesdigital-tugra", appName: "diesdigital-app" },
    ]);
    expect(fleet.apps[0]).toMatchObject({ gitProviderRef: "gh-1", autoDeploy: true, watchPaths: ["src/**"], limits: { memoryMb: 512 } });
    expect(fleet.warnings.some((w) => /GitHub App that could not be read/.test(w))).toBe(false);
  });

  it("SENTINEL: no GitHub App credential (private key / client secret / webhook secret / client id) ever appears in the discovered fleet", async () => {
    const json = JSON.stringify(await source().discover());
    expect(json).toContain("diesdigital-tugra"); // identity is carried
    for (const secret of [GH_SECRETS.privateKey, "MIIEsentinelPRIVATEKEYbody123", "BEGIN RSA PRIVATE KEY", GH_SECRETS.clientSecret, GH_SECRETS.webhookSecret, GH_SECRETS.clientId]) {
      expect(json).not.toContain(secret);
    }
    // the shape itself has no secret-named key
    for (const p of (await source().discover()).gitProviders ?? []) {
      expect(Object.keys(p).filter((k) => /key|secret|token|password/i.test(k))).toEqual([]);
    }
  });

  it("toForeignGitProvider is a whitelist: a row full of credentials yields identity only", () => {
    const p = toForeignGitProvider("gh-9", { githubAppName: "bad slug!", githubAppId: "1", githubInstallationId: "2", githubPrivateKey: "PK", githubClientSecret: "CS", githubWebhookSecret: "WS", extra: "X" }, null);
    expect(p).toEqual({ ref: "gh-9", kind: "github", appSlug: undefined, appId: "1", installationId: "2", htmlUrl: undefined, appName: undefined });
    expect(JSON.stringify(p)).not.toMatch(/PK|CS|WS|"X"/);
  });

  it("degrades an unreadable gitProvider.getAll / github.one to a warning and keeps the rest of the fleet", async () => {
    const a = await source({ "/gitProvider.getAll": new Error("403") }).discover();
    expect(a.gitProviders).toEqual([]);
    expect(a.warnings.some((w) => /could not read git providers/.test(w))).toBe(true);
    expect(a.apps.length).toBe(1);
    const b = await source({ "/github.one?githubId=gh-1": new Error("500") }).discover();
    expect(b.gitProviders).toEqual([]);
    expect(b.warnings.some((w) => /could not read GitHub App gh-1/.test(w))).toBe(true);
    expect(b.warnings.some((w) => /GitHub App that could not be read/.test(w))).toBe(true); // the app that needs it is flagged
  });

  it("degrades a failed server.all to a warning and still returns the fleet", async () => {
    const fleet = await source({ "/server.all": new Error("403") }).discover();
    expect(fleet.servers).toEqual([]);
    expect(fleet.warnings.some((w) => /could not read servers/i.test(w))).toBe(true);
    expect(fleet.apps.length).toBe(1); // the rest of discover still ran
  });

  it("degrades a failed application.one to a warning (that app is dropped, others survive)", async () => {
    const fleet = await source({ "/application.one?applicationId=app-1": new Error("500") }).discover();
    expect(fleet.apps).toEqual([]);
    expect(fleet.databases.length).toBe(1);
    expect(fleet.warnings.some((w) => /could not read application app-1/i.test(w))).toBe(true);
  });
});

describe("DokploySource.discover — project/environment tree (L5)", () => {
  const TREE: Record<string, unknown> = {
    "/project.all": [
      {
        projectId: "p-dies", name: "DiesDigital", description: "agency sites", projectTags: [{ tag: { name: "client" } }, "web", { name: "web" }],
        environments: [
          { environmentId: "e-dies-prod", name: "production", isDefault: true, applications: [{ applicationId: "app-1" }], mysql: [{ mysqlId: "my-1" }] },
          { environmentId: "e-dies-stg", name: "staging", isDefault: false, applications: [], compose: [] },
        ],
      },
      {
        projectId: "p-play", name: "PlayTolk",
        environments: [{ environmentId: "e-play-prod", name: "production", isDefault: true, compose: [{ composeId: "cmp-1" }] }],
      },
    ],
    "/mysql.one?mysqlId=my-1": { mysqlId: "my-1", appName: "dies-mysql", name: "dies-db", dockerImage: "mysql:8" },
    "/compose.one?composeId=cmp-1": { composeId: "cmp-1", appName: "play-compose", name: "playtolk", sourceType: "raw", composeFile: "services: {}" },
  };

  it("carries fleet.projects[] (name, description, tag names, environments) and tags EVERY app/compose/db with projectRef+environmentRef", async () => {
    const fleet = await source(TREE).discover();
    expect(fleet.projects).toEqual([
      { ref: "p-dies", name: "DiesDigital", description: "agency sites", tags: ["client", "web"], environments: [{ ref: "e-dies-prod", name: "production", isDefault: true }, { ref: "e-dies-stg", name: "staging", isDefault: false }] },
      { ref: "p-play", name: "PlayTolk", description: undefined, tags: [], environments: [{ ref: "e-play-prod", name: "production", isDefault: true }] },
    ]);
    expect(fleet.apps.find((a) => a.sourceRef === "web-a1b2c3")).toMatchObject({ projectRef: "p-dies", environmentRef: "e-dies-prod" });
    expect(fleet.apps.find((a) => a.sourceRef === "play-compose")).toMatchObject({ projectRef: "p-play", environmentRef: "e-play-prod" });
    expect(fleet.databases.find((d) => d.sourceRef === "dies-mysql")).toMatchObject({ projectRef: "p-dies", environmentRef: "e-dies-prod" });
  });

  it("an older Dokploy (services on the project node, no environments) gets a synthetic default 'production' environment", async () => {
    const fleet = await source({
      "/project.all": [{ projectId: "p-old", name: "legacy", applications: [{ applicationId: "app-1" }] }],
    }).discover();
    expect(fleet.projects).toEqual([{ ref: "p-old", name: "legacy", description: undefined, tags: [], environments: [{ ref: "p-old#production", name: "production", isDefault: true }] }]);
    expect(fleet.apps[0]).toMatchObject({ projectRef: "p-old", environmentRef: "p-old#production" });
  });

  it("a real environment node wins over a project node that also lists the same resource (no synthetic env invented)", async () => {
    const fleet = await source({
      "/project.all": [{ projectId: "p1", name: "proj", applications: [{ applicationId: "app-1" }], environments: [{ environmentId: "e1", name: "production", isDefault: true, applications: [{ applicationId: "app-1" }] }] }],
    }).discover();
    expect(fleet.apps[0]).toMatchObject({ projectRef: "p1", environmentRef: "e1" });
    expect(fleet.projects![0].environments).toEqual([{ ref: "e1", name: "production", isDefault: true }]);
  });

  it("an app and a compose that share an (editable) appName keep SEPARATE project trees — no cross-wire", async () => {
    const fleet = await source({
      "/project.all": [
        { projectId: "p-app", name: "AppProj", environments: [{ environmentId: "e-app", name: "production", isDefault: true, applications: [{ applicationId: "app-1" }] }] },
        { projectId: "p-cmp", name: "CmpProj", environments: [{ environmentId: "e-cmp", name: "production", isDefault: true, compose: [{ composeId: "cmp-x" }] }] },
      ],
      "/compose.one?composeId=cmp-x": { composeId: "cmp-x", appName: "web-a1b2c3", name: "clash", sourceType: "raw", composeFile: "services: {}" },
    }).discover();
    const asApp = fleet.apps.find((a) => a.sourceRef === "web-a1b2c3" && a.kind !== "compose");
    const asCompose = fleet.apps.find((a) => a.sourceRef === "web-a1b2c3" && a.kind === "compose");
    expect(asApp).toMatchObject({ projectRef: "p-app", environmentRef: "e-app" }); // the application keeps its own tree
    expect(asCompose).toMatchObject({ projectRef: "p-cmp", environmentRef: "e-cmp" }); // the compose keeps its own
  });
});

describe("DokploySource.fetchSecrets", () => {
  it("expands a ${{project.X}} reference and reports a missing one as unresolved", async () => {
    const src = source();
    await src.discover(); // populate the appName→id index
    const { values, unresolved } = await src.fetchSecrets("web-a1b2c3");
    expect(values.PORT).toBe("3000");
    expect(values.DATABASE_URL).toContain("db-pg1");
    expect(values.SHARED_REF).toBe("1"); // project.env, from the tree walk: this detail response has no `environment`
    expect(unresolved).toEqual([]);
    const app = ROUTES["/application.one?applicationId=app-1"] as object;
    const missing = source({ "/application.one?applicationId=app-1": { ...app, env: "A=${{project.NOPE}}\nB=${{environment.ENV_K}}", environment: { env: "ENV_K=own", project: { env: "" } } } });
    const fleet = await missing.discover();
    expect(fleet.apps[0].envReport?.unresolved).toEqual([{ key: "A", reason: "SHARED_UNEXPANDED" }]); // the plan already says it
    const r = await missing.fetchSecrets("web-a1b2c3");
    expect(r.values).toEqual({ B: "own" }); // the detail response's own scopes win over the tree walk
    expect(r.unresolved).toEqual([{ key: "A", secret: true, reason: "SHARED_UNEXPANDED", ref: { type: "shared" } }]);
  });

  it('returns the GitHub App credentials ONLY via the namespaced "gitProvider:<id>" ref', async () => {
    const src = source();
    const { values, unresolved } = await src.fetchSecrets("gitProvider:gh-1");
    expect(values).toEqual(GH_SECRETS);
    expect(unresolved).toEqual([]);
    // an unknown / unreadable provider degrades to empty, never throws
    expect((await src.fetchSecrets("gitProvider:nope")).values).toEqual({});
    expect((await source({ "/github.one?githubId=gh-1": new Error("500") }).fetchSecrets("gitProvider:gh-1")).values).toEqual({});
    // and it does not need a prior discover (no index dependency)
    expect(Object.keys((await source().fetchSecrets("gitProvider:gh-1")).values).sort()).toEqual(["clientId", "clientSecret", "privateKey", "webhookSecret"]);
  });

  it("rebuilds the index on a cold call (no prior discover)", async () => {
    const { values } = await source().fetchSecrets("web-a1b2c3");
    expect(values.PORT).toBe("3000");
  });

  it("throws a fixed message for an unknown ref or a failed read: an empty answer would create the app without its variables", async () => {
    const src = source();
    await src.discover();
    await expect(src.fetchSecrets("does-not-exist")).rejects.toThrow("the variables could not be read from Dokploy");
    const client = makeClient();
    const broken = new DokploySource(client as unknown as DokployClient);
    await broken.discover();
    client.get.mockRejectedValue(new Error('500 {"env":"PW=SENTINEL"}'));
    const err = await broken.fetchSecrets("web-a1b2c3").catch((e: Error) => e);
    expect((err as Error).message).toBe("the variables could not be read from Dokploy");
  });
});

describe("DokploySource.fetchDbCredentials (L4 secret path)", () => {
  it("reads databaseUser/databasePassword/databaseName from the engine .one endpoint, keyed by appName", async () => {
    const client = makeClient();
    const src = new DokploySource(client as unknown as DokployClient);
    await src.discover();
    client.get.mockClear();
    expect(await src.fetchDbCredentials("db-pg1")).toEqual({ user: "u", password: "PWD", rootPassword: undefined, database: "orders" });
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith("/postgres.one?postgresId=pg-1");
  });

  it("returns the MySQL root password separately", async () => {
    const tree = (ROUTES["/project.all"] as Array<{ environments: Array<Record<string, unknown>> }>)[0];
    const projects = [{ ...tree, environments: [{ ...tree.environments[0], postgres: [], mysql: [{ mysqlId: "my-1" }] }] }];
    const src = source({
      "/project.all": projects,
      "/mysql.one?mysqlId=my-1": { mysqlId: "my-1", appName: "db-my1", name: "shop", databaseUser: "shopper", databaseName: "shop", databasePassword: "USERPW", databaseRootPassword: "ROOTPW", dockerImage: "mysql:8" },
    });
    expect(await src.fetchDbCredentials("db-my1")).toEqual({ user: "shopper", password: "USERPW", rootPassword: "ROOTPW", database: "shop" });
  });

  it("works on a cold call (no prior discover) and never leaks into discover()", async () => {
    const src = source();
    expect((await src.fetchDbCredentials("db-pg1"))?.password).toBe("PWD");
    const fleetJson = JSON.stringify(await source().discover());
    expect(fleetJson).not.toContain("PWD");
  });

  it("is undefined for an unknown ref, an app ref, or a DB with no password (restricted key)", async () => {
    const src = source();
    await src.discover();
    expect(await src.fetchDbCredentials("nope")).toBeUndefined();
    expect(await src.fetchDbCredentials("web-a1b2c3")).toBeUndefined(); // an application, not a database
    const noPw = source({ "/postgres.one?postgresId=pg-1": { postgresId: "pg-1", appName: "db-pg1", name: "orders", databaseUser: "u", databaseName: "orders", databasePassword: null, dockerImage: "postgres:16" } });
    await noPw.discover();
    expect(await noPw.fetchDbCredentials("db-pg1")).toBeUndefined();
  });

  it("PROPAGATES a read failure (so the executor fails the task + retries, never mints a wrong fresh password)", async () => {
    const client = makeClient();
    const src = new DokploySource(client as unknown as DokployClient);
    await src.discover();
    client.get.mockRejectedValueOnce(new Error("403"));
    await expect(src.fetchDbCredentials("db-pg1")).rejects.toThrow(/403/);
  });
});

describe("DokploySource.fetchBasicAuthCredentials (L7 secret path)", () => {
  const PW = "BASICAUTH-PW-SENTINEL-5d2c";
  const withSecurity = (security: unknown) => ({ "/application.one?applicationId=app-1": { ...(ROUTES["/application.one?applicationId=app-1"] as object), security } });

  it("returns the ENABLED rows with username + plaintext password, read from application.one by sourceRef", async () => {
    const client = makeClient(withSecurity([{ username: "admin", password: PW, enabled: true }, { username: "off", password: PW, enabled: false }, { username: "nopw", password: null }, { password: PW }]));
    const src = new DokploySource(client as unknown as DokployClient);
    await src.discover();
    client.get.mockClear();
    expect(await src.fetchBasicAuthCredentials("web-a1b2c3")).toEqual([{ user: "admin", password: PW }]);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith("/application.one?applicationId=app-1");
  });

  it("never leaks the password into discover() (secret-free fleet) and carries usernames only", async () => {
    const fleet = await source(withSecurity([{ username: "admin", password: PW, enabled: true }])).discover();
    expect(JSON.stringify(fleet)).not.toContain(PW);
    expect(fleet.apps[0].basicAuth).toEqual({ users: ["admin"] });
  });

  it("is undefined for no security rows, an unknown ref or a database ref", async () => {
    expect(await source(withSecurity([])).fetchBasicAuthCredentials("web-a1b2c3")).toBeUndefined();
    expect(await source().fetchBasicAuthCredentials("web-a1b2c3")).toBeUndefined(); // no security key at all
    const src = source(withSecurity([{ username: "a", password: PW }]));
    await src.discover();
    expect(await src.fetchBasicAuthCredentials("nope")).toBeUndefined();
    expect(await src.fetchBasicAuthCredentials("db-pg1")).toBeUndefined();
  });

  it("PROPAGATES a read failure (the executor records basicAuth unmapped instead of importing public)", async () => {
    const client = makeClient();
    const src = new DokploySource(client as unknown as DokployClient);
    await src.discover();
    client.get.mockRejectedValueOnce(new Error("403"));
    await expect(src.fetchBasicAuthCredentials("web-a1b2c3")).rejects.toThrow(/403/);
  });
});

describe("DokploySource.fetchSecrets — build args carry the Build time flag", () => {
  it("a key from the build-args blob gets buildTime:true and stays a normal runtime value; no blob, no flags", async () => {
    const withArgs = source({
      "/application.one?applicationId=app-1": { ...(ROUTES["/application.one?applicationId=app-1"] as object), buildArgs: "NEXT_PUBLIC_URL=https://x\nAPI_TOKEN=t" },
    });
    await withArgs.discover();
    const r = await withArgs.fetchSecrets("web-a1b2c3");
    expect(r.values.NEXT_PUBLIC_URL).toBe("https://x");
    expect(r.flags).toEqual({ NEXT_PUBLIC_URL: { buildTime: true }, API_TOKEN: { buildTime: true } });
    expect(r.flags).not.toHaveProperty("PORT");
    const plain = source();
    await plain.discover();
    expect((await plain.fetchSecrets("web-a1b2c3")).flags).toBeUndefined();
  });

  it("every variable of a site Dokploy builds with Nixpacks and serves from a folder is there at build time, as Nixpacks has it", async () => {
    const at = async (o: object) => {
      const s = source({ "/application.one?applicationId=app-1": { ...(ROUTES["/application.one?applicationId=app-1"] as object), sourceType: "github", env: "VITE_API=https://x\nPORT=3000", ...o } });
      await s.discover();
      return (await s.fetchSecrets("web-a1b2c3")).flags;
    };
    expect(await at({ buildType: "nixpacks", publishDirectory: "dist" })).toEqual({ VITE_API: { buildTime: true }, PORT: { buildTime: true } });
    expect(await at({ buildType: "nixpacks", publishDirectory: "" })).toBeUndefined();
    expect(await at({ buildType: "static", publishDirectory: "dist" })).toBeUndefined();
    expect(await at({ buildType: "nixpacks", publishDirectory: "dist", sourceType: "docker" })).toBeUndefined();
  });
});
