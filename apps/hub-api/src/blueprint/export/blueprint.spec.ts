import { parse } from "yaml";
import { blueprintOf, blueprintYaml, type ExportNames } from "./blueprint";
import * as fields from "./fields";
import type { Rule } from "./fields";
import { app, columns, database, emptyRow as base, environment, input, LOGIN, model, NAMES, otherValue, project, sealed, type Row } from "./testing/fixture";

/** The file with one row of the model in it. */
const PLACES: Record<string, { rules: Record<string, Rule>; file: (row: Row) => string }> = {
  Project: { rules: fields.PROJECT_FIELDS, file: (r) => blueprintYaml(input(project(r))) },
  Environment: { rules: fields.ENVIRONMENT_FIELDS, file: (r) => blueprintYaml(input(project({ environments: [environment(r)] }))) },
  ProjectVariable: { rules: fields.PROJECT_VARIABLE_FIELDS, file: (r) => blueprintYaml(input(project({ variables: [{ ...base("ProjectVariable"), valueEnc: sealed("v"), ...r }] }))) },
  EnvironmentVariable: { rules: fields.ENVIRONMENT_VARIABLE_FIELDS, file: (r) => inEnv({ variables: [{ ...base("EnvironmentVariable"), valueEnc: sealed("v"), ...r }] }) },
  Application: { rules: fields.APP_FIELDS, file: (r) => inEnv({ applications: [app(r)] }) },
  Database: { rules: fields.DATABASE_FIELDS, file: (r) => inEnv({ databases: [database(r)] }) },
  ScheduledTask: { rules: fields.TASK_FIELDS, file: (r) => inApp({ scheduledTasks: [{ ...base("ScheduledTask"), ...r }] }) },
  AppServiceDomain: { rules: fields.SERVICE_DOMAIN_FIELDS, file: (r) => inApp({ serviceDomains: [{ ...base("AppServiceDomain"), ...r }] }) },
  AppDatabaseLink: { rules: fields.DATABASE_LINK_FIELDS, file: (r) => inApp({ databaseLinks: [{ ...base("AppDatabaseLink"), database: { name: "main", environmentId: "e1", credentials: LOGIN }, ...r }] }) },
  SecretRef: { rules: fields.SECRET_REF_FIELDS, file: (r) => inApp({ secretRefs: [{ ...base("SecretRef"), ...r }] }) },
  VolumeBackupPolicy: { rules: fields.VOLUME_POLICY_FIELDS, file: (r) => inApp({ volumeBackupPolicies: [{ ...base("VolumeBackupPolicy"), ...r }] }) },
};
function inEnv(over: Row): string {
  return blueprintYaml(input(project({ environments: [environment(over)] })));
}
const inApp = (over: Row): string => inEnv({ applications: [app(over)] });

/** Columns that hold more than a plain text, or mean something only next to another one: [before, after]. */
const PAIRS: Record<string, [Row, Row]> = {
  "Application.env": [{}, { env: { CHANGED: "v" } }],
  "Application.envEnc": [{}, { envEnc: sealed({ CHANGED: "v" }) }],
  "Application.envMetaEnc": [{ env: { K: "v" } }, { env: { K: "v" }, envMetaEnc: sealed({ v: 1, flags: { K: { literal: true } } }) }],
  "Application.writeOnlyEnv": [{ env: { K: "v" } }, { env: { K: "v" }, writeOnlyEnv: ["K"] }],
  "Application.buildArgsEnc": [{}, { buildArgsEnc: sealed({ CHANGED: "v" }) }],
  "Application.buildSecretsEnc": [{}, { buildSecretsEnc: sealed({ CHANGED: "v" }) }],
  "Application.registryAuthEnc": [{}, { registryAuthEnc: sealed({ user: "u", token: "t" }) }],
  "Application.gitUrl": [{}, { gitUrl: "https://git.example.com/shop.git" }],
  "Application.forwardAuth": [{}, { forwardAuth: "https://auth.example.com/verify" }],
  "Application.basicAuthUsers": [{}, { basicAuthUsers: [{ user: "ada", hash: "$2y$05$abcdefghijklmnopqrstuv" }] }],
  "Application.deployGate": [{}, { deployGate: { testProfileId: null, whenUnknown: "stop", testWaitMin: 60, approval: true, freezes: [] } }],
  "Application.domainKind": [{ domainKind: "custom", domain: "shop.example.com" }, { domainKind: "magic", domain: "shop.example.com" }],
  "Database.credentials": [{}, { credentials: sealed({ username: "other", password: "p", database: "shop" }) }],
  "Database.envEnc": [{}, { envEnc: sealed({ CHANGED: "v" }) }],
  "SecretRef.pathPrefix": [{ envVar: "K" }, { envVar: "K", pathPrefix: "shop/" }],
};
/** Decided by what stands next to it: tests of their own below. */
const ELSEWHERE = new Set(["AppDatabaseLink.databaseId", "Application.isPreview", "Database.temporary"]);

describe("every column is decided", () => {
  describe.each(Object.entries(PLACES))("%s", (name, { rules, file }) => {
    it("has a rule for each column, and no rule for one that is gone", () => {
      expect(Object.keys(rules).sort()).toEqual(columns(name).map((f) => f.name).sort());
    });

    it.each(columns(name).filter((f) => !ELSEWHERE.has(`${name}.${f.name}`)).map((f) => [f.name, f] as const))("%s: what the file shows of it is what the rule says", (column, f) => {
      const [before, after] = PAIRS[`${name}.${column}`] ?? [{}, { [column]: otherValue(f) }];
      const changes = file(before) !== file(after);
      expect({ column, changes }).toEqual({ column, changes: !("skip" in rules[column]!) });
    });
  });

  it.each(Object.entries(fields.RELATIONS))("%s: has a rule for each relation", (name, rules) => {
    expect(Object.keys(rules).sort()).toEqual(model(name).fields.filter((f) => f.kind === "object").map((f) => f.name).sort());
  });

  it("no two columns of a row are written at the same place", () => {
    for (const { rules } of Object.values(PLACES)) {
      const paths = Object.values(rules).flatMap((r) => ("to" in r ? [r.to] : []));
      expect(new Set(paths).size).toBe(paths.length);
      // and none is written inside another one
      for (const p of paths) expect(paths.filter((q) => q.startsWith(`${p}.`))).toEqual([]);
    }
  });
});

describe("no secret is in the file", () => {
  const S = (n: string) => `zz-${n}-s3cr3t-Value9`;
  const whole = () =>
    project({
      variables: [{ ...base("ProjectVariable"), key: "SHARED_TOKEN", valueEnc: sealed(S("project")) }],
      environments: [
        environment({
          variables: [{ ...base("EnvironmentVariable"), key: "PLAIN_NAME", writeOnly: true, valueEnc: sealed("zz9environment8s3cr3tValue7") }],
          applications: [
            app({
              envEnc: sealed({ DB_PASSWORD: S("own"), LINK: `postgres://u:${S("url")}@db:5432/x`, MODE: "production", HIDDEN_ONE: "hush hush words" }),
              writeOnlyEnv: ["HIDDEN_ONE"],
              buildArgsEnc: sealed({ NPM_TOKEN: S("arg") }),
              buildSecretsEnc: sealed({ any: S("buildsecret") }),
              gitTokenEnc: sealed(S("git")),
              gitSshKeyEnc: sealed(`-----BEGIN OPENSSH PRIVATE KEY-----\n${S("key")}\n-----END OPENSSH PRIVATE KEY-----`),
              registryAuthEnc: sealed({ user: "bot", token: S("registry") }),
              certKeyEnc: sealed(S("certkey")),
              webhookToken: S("hooktoken"),
              webhookSecret: S("hooksecret"),
              gitUrl: `https://bot:${S("giturl")}@git.example.com/shop.git`,
              forwardAuth: `https://ada:${S("forward")}@auth.example.com/verify`,
              basicAuthUsers: [{ user: "ada", hash: `$2y$05$${S("hash")}` }],
              source: "COMPOSE",
              composeFile: [`services:`, `  a:`, `    image: x`, `    command: run --token ${S("own")} ${S("project")} zz9environment8s3cr3tValue7`, `    environment:`, `      API_KEY: ${S("typed")}`, `      MODE: production`, `      KEEP: \${DB_PASSWORD}`].join("\n"),
              preDeployCommand: `curl -H "Authorization: Bearer ${S("bearer")}" https://api.example.com`,
              postDeployCommand: `echo hush hush words`,
              containerCommand: `redis-server --requirepass ${S("redis")}`,
              customLabels: { "traefik.http.middlewares.a.basicauth.users": `ada:$$2y$$05$$${S("label")}`, "app.password": S("labelname") },
              configMounts: [{ path: "/etc/a.conf", content: `secret_key = ${S("file")}\nport = 80` }],
              composeDumps: [{ service: "a", command: `dump --password ${S("dump")}` }],
              healthCmd: `check ${S("arg")}`,
              scheduledTasks: [{ ...base("ScheduledTask"), command: `job ${S("buildsecret")} ${S("registry")}` }],
            }),
          ],
          databases: [
            database({
              credentials: sealed({ username: "shop", password: S("db"), rootPassword: S("dbroot"), database: "shop" }),
              envEnc: sealed({ EXTRA_PASSWORD: S("dbenv") }),
              configFileEnc: sealed(`requirepass ${S("dbconf")}`),
              runSpecEnc: sealed({ env: [S("runspec")] }),
              healthCmd: `redis-cli -a ${S("db")} ping ${S("dbroot")}`,
            }),
          ],
        }),
      ],
    });

  it("whichever column or text it stands in", () => {
    const file = blueprintYaml(input(whole()));
    expect(file).not.toMatch(/s3cr3t/i);
    expect(file).not.toContain("hush hush words");
    expect(file).not.toContain("sealed:");
  });

  it("of the team, of a write-only variable, of the database of another project, and of the app next to it", () => {
    const words = (n: string) => `Zebra#${n} Pass word`;
    const all = ["team", "project", "linked", "neighbour", "database"].map(words).join(" ");
    const file = blueprintYaml(
      input(
        project({
          description: `ask for ${words("database")}, or use redis://:url-pw@cache`,
          variables: [{ ...base("ProjectVariable"), key: "LICENSE", writeOnly: true, valueEnc: sealed(words("project")) }],
          environments: [
            environment({
              applications: [
                app({ containerCommand: `run ${all}`, databaseLinks: [{ ...base("AppDatabaseLink"), database: { name: "main", environmentId: "elsewhere", credentials: sealed({ username: "u", password: words("linked"), database: "d" }) } }] }),
                app({ id: "a2", name: "worker", env: { APP_SECRET: words("neighbour") } }),
              ],
              databases: [database({ credentials: sealed({ username: "u", password: words("database"), database: "d" }) })],
            }),
          ],
        }),
        NAMES,
        { teamVariables: [{ key: "MAIL_PASSWORD", valueEnc: sealed(words("team")) }] },
      ),
    );
    expect(file).not.toMatch(/Zebra|url-pw/);
    expect(file).not.toContain("MAIL_PASSWORD"); // a variable of the team is none of the project
  });

  it("in a field that is no free text, but a weak password does not hide the image of the same name", () => {
    const a = app({ env: { API_TOKEN: "abcDEF123456", DB_PASSWORD: "postgres" }, image: "postgres:18", gitBranch: "abcDEF123456", healthCheckPath: "/health?probe=abcDEF123456" });
    const out = (blueprintOf(input(project({ environments: [environment({ applications: [a] })] }))) as any).environments[0].apps[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect([out.source.image, out.source.branch, out.health.path]).toEqual(["postgres:18", "<hidden>", "/health?probe=<hidden>"]);
  });

  it("but the names are, and what is no secret stays as it was written", () => {
    const out = blueprintOf(input(whole())) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(out.variables).toEqual([{ name: "SHARED_TOKEN" }]);
    const [env] = out.environments;
    expect(env.variables).toEqual([{ name: "PLAIN_NAME", writeOnly: true }]);
    expect(env.apps[0].variables).toEqual([{ name: "DB_PASSWORD" }, { name: "HIDDEN_ONE", writeOnly: true }, { name: "LINK" }, { name: "MODE" }]);
    expect(env.apps[0].secrets).toEqual(["certificate", "gitDeployKey", "gitToken", "registryLogin"]);
    expect(env.apps[0].domains.passwordUsers).toEqual(["ada"]);
    expect(env.apps[0].source.repository).toBe("https://git.example.com/shop.git");
    expect(env.apps[0].compose.file).toContain("API_KEY: <hidden>");
    expect(env.apps[0].compose.file).toContain("MODE: production");
    expect(env.apps[0].compose.file).toContain("KEEP: ${DB_PASSWORD}");
    expect(env.databases[0].secrets).toEqual(["configFile", "password"]);
    expect(env.databases[0].login).toEqual({ user: "shop", database: "shop" });
  });

  it("a stored secret that cannot be opened stops the export", () => {
    expect(() => blueprintYaml(input(project({ environments: [environment({ applications: [app({ gitTokenEnc: "garbage" })] })] })))).toThrow("not sealed");
  });
});

describe("the same project is the same file", () => {
  const rows = (turn: <T>(x: T[]) => T[]) => {
    const task = (id: string, name: string) => ({ ...base("ScheduledTask"), id, name });
    const link = (envVar: string) => ({ ...base("AppDatabaseLink"), envVar, database: { name: "main", environmentId: "e1", credentials: LOGIN } });
    const labels = turn([["b", "2"], ["a", "1"]]);
    return project({
      variables: turn([{ ...base("ProjectVariable"), id: "1", key: "B", valueEnc: sealed("x") }, { ...base("ProjectVariable"), id: "2", key: "A", valueEnc: sealed("y") }]),
      environments: turn([
        environment({ id: "e2", name: "staging" }),
        environment({
          applications: turn([
            app({ id: "a2", name: "worker" }),
            app({ id: "a3", name: "web" }), // two with one name: the ids decide
            app({ env: Object.fromEntries(turn([["Z", "1"], ["Y", "2"]])), customLabels: Object.fromEntries(labels), scheduledTasks: turn([task("t1", "b"), task("t2", "a")]), databaseLinks: turn([link("Q"), link("P")]) }),
          ]),
          databases: turn([database(), database({ id: "d2", name: "cache" })]),
        }),
      ]),
    });
  };

  it("byte for byte, in whatever order the database answers", () => {
    const once = blueprintYaml(input(rows((x) => x)));
    expect(blueprintYaml(input(rows((x) => [...x].reverse())))).toBe(once);
    expect(blueprintYaml(input(rows((x) => x)))).toBe(once);
  });

  it("starts with the version, and holds no id and no time", () => {
    const file = blueprintYaml(input(rows((x) => x)));
    const data = parse(file);
    expect(Object.keys(data)).toEqual(["version", "project", "variables", "environments"]);
    expect(data.version).toBe(1);
    expect(file).not.toMatch(/2026-|\ba[123]\b|\bd[12]\b|\be[12]\b|\bp1\b/);
  });

  it("a text of several lines and a text that looks like another type come back as they were", () => {
    const file = inApp({ composeFile: "services:\n  a:\n    image: x\n", gitBranch: "1.0", description: "yes", source: "COMPOSE" });
    const a = parse(file).environments[0].apps[0];
    expect([a.compose.file, a.source.branch, a.description]).toEqual(["services:\n  a:\n    image: x\n", "1.0", "yes"]);
  });
});

describe("what is left out, and what stands for it", () => {
  const appOf = (over: Row, names: ExportNames = NAMES, others: Row[] = []) => (blueprintOf(input(project({ environments: [environment({ applications: [app(over)] }), ...others.map((o) => environment(o))] }), names)) as any).environments.find((e: any) => e.name === "production").apps[0]; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("an app that runs without the entrypoint of its image says so", () => {
    expect(appOf({ containerEntrypoint: [] }).run.entrypoint).toEqual([]);
    expect(appOf({ containerEntrypoint: null }).run?.entrypoint).toBeUndefined();
  });

  it("previews and the databases of restore tests are not in it", () => {
    const env = (blueprintOf(input(project({ environments: [environment({ applications: [app({ isPreview: true })], databases: [database({ temporary: true })] })] }))) as any).environments[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(env.apps).toBeUndefined();
    expect(env.databases).toBeUndefined();
  });

  it("names what it does not describe, and a reference whose target is gone", () => {
    const none = { ...NAMES, registry: new Map(), testProfile: new Map() };
    const a = appOf({ registryId: "r1", observe: { id: "o" }, _count: { objectBackupPolicies: 1, logDrains: 2 }, deployGate: { testProfileId: "x", whenUnknown: "stop", testWaitMin: 60, approval: true, freezes: [] } }, none);
    expect(a.notIncluded).toEqual(["build.registry", "deploy.gate.tests", "logDrains", "objectBackups", "observe"]);
    expect(a.deploy.gate).toEqual({ approval: true });
    expect(Object.keys(a).at(-1)).toBe("notIncluded");
  });

  it("says so when the project has test profiles of its own", () => {
    expect((blueprintOf(input(project(), NAMES, { testProfiles: 2 })) as { project: object }).project).toMatchObject({ notIncluded: ["testProfiles"] });
    expect((blueprintOf(input(project())) as { project: object }).project).not.toHaveProperty("notIncluded");
  });

  it("a linked database is named by where it is", () => {
    const link = (environmentId: string) => ({ databaseLinks: [{ ...base("AppDatabaseLink"), envVar: "DATABASE_URL", database: { name: "main", environmentId, credentials: LOGIN } }] });
    const staging = { id: "e2", name: "staging" };
    expect(appOf(link("e1")).databaseLinks[0].database).toBe("main");
    expect(appOf(link("e2"), NAMES, [staging]).databaseLinks[0].database).toEqual({ environment: "staging", name: "main" });
    expect(appOf(link("elsewhere")).databaseLinks[0].database).toEqual({ anotherProject: true, name: "main" });
  });
});
