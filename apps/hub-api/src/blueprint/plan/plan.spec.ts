import { parse, stringify } from "yaml";
import { blueprintOf, blueprintYaml, type ExportInput, type Obj } from "../export/blueprint";
import { app, database, environment, input, NAMES, project, sealed, type Row } from "../export/testing/fixture";
import { APP_KIND } from "./app-steps";
import { DATABASE_KIND } from "./database-steps";
import { planOf, type Plan, type Planned, type TeamNames } from "./plan";
import { BlueprintFileError, readBlueprint } from "./read";
import type { Made, Services } from "./settle";

const none: TeamNames = { server: [], cluster: [], gitSource: [], registry: [], destination: [], secretStore: [], testProfile: [] };
const team = (over: Partial<TeamNames> = {}): TeamNames => ({ ...none, server: [{ id: "s1", name: "fra-1" }], ...over });

/** An app as it is stored when nothing was changed on it. */
const plain = (over: Row = {}): Row => ({
  source: "IMAGE", image: "nginx:1", serverId: "s1", buildType: "NIXPACKS", deployStrategy: "ROLLING", exposeMode: "none", domainKind: "none", certType: "http", volumeBackupQuiesce: "none", sourceCommitMode: "RUNTIME", ...over,
});
const db = (over: Row = {}): Row => ({ engine: "POSTGRES", version: "16", image: "postgres:16", serverId: "s1", ...over });

const here = (apps: Row[] = [plain()], databases: Row[] = [], names = NAMES): ExportInput =>
  input(project({ environments: [environment({ applications: apps.map((a, i) => app({ id: `a${i + 1}`, ...a })), databases: databases.map((d, i) => database({ id: `d${i + 1}`, ...d })) })] }), names);

/** The file of `from`, with `edit` made to it, against what is there now. */
function planFile(now: ExportInput, edit: (file: any) => void = () => undefined, o: { names?: TeamNames; serverId?: string; from?: ExportInput; imageScanOff?: boolean } = {}): Plan { // eslint-disable-line @typescript-eslint/no-explicit-any
  const file = structuredClone(blueprintOf(o.from ?? now)) as Obj;
  edit(file);
  return planOf(readBlueprint(stringify(file)), now, o.names ?? team(), { serverId: o.serverId, imageScanOff: o.imageScanOff });
}
const itemOf = (plan: Plan, kind: string, name: string): Planned => plan.items.find((i) => i.kind === kind && i.name === name)!;
const firstApp = (f: any) => f.environments[0].apps[0]; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Runs the writes of a resource against services that only take notes. */
async function written(item: Planned, made: Made = { databaseId: () => undefined }): Promise<unknown[][]> {
  const calls: unknown[][] = [];
  const recorder = (service: string) => new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => void calls.push([`${service}.${method}`, ...args]) });
  const services = Object.fromEntries(["apps", "databases", "backups", "volumeBackups", "gates", "checks", "reports", "tasks", "links"].map((s) => [s, recorder(s)])) as unknown as Services;
  for (const w of item.work) await w.run(services, "u1", item.id ?? "new", made);
  return calls;
}

describe("what a file can set", () => {
  it.each([
    ["app", APP_KIND],
    ["database", DATABASE_KIND],
  ])("every setting of an %s is written by one step or has a reason why it is not", (_name, kind) => {
    const written = new Map<string, number[]>();
    kind.steps.forEach((s, i) => s.paths.forEach((p) => written.set(p, [...(written.get(p) ?? []), i])));
    const special = new Set(["name", "secrets", "notIncluded"]);
    const uncovered = [...kind.leaves].filter((p) => !special.has(p) && !written.has(p) && !kind.notWritten[p]);
    expect(uncovered).toEqual([]);
    expect([...written.keys(), ...Object.keys(kind.notWritten), ...Object.keys(kind.spelling), ...kind.madeWith].filter((p) => !kind.leaves.has(p))).toEqual([]);
    expect([...written.keys()].filter((p) => kind.notWritten[p])).toEqual([]);
    // two steps for one setting: only for different kinds of app
    for (const steps of written.values()) {
      const kinds = steps.flatMap((i) => kind.steps[i]!.only ?? ["any"]);
      if (steps.length > 1) expect([kinds.includes("any"), new Set(kinds).size]).toEqual([false, kinds.length]);
    }
  });
});

describe("comparing a file with its project", () => {
  it("the file of a project changes nothing in it", () => {
    const now = here(
      [
        plain({
          tags: ["b", "a"].sort(), envEnc: sealed({ DB_PASSWORD: "sup3r-s3cret-pw" }), containerCommand: ["serve", "--password", "sup3r-s3cret-pw"], hostMounts: [{ hostPath: "/srv/media", containerPath: "/media", readOnly: true }], volumes: [{ name: "data", path: "/data" }],
          domain: "shop.example.com", domainKind: "custom", exposeMode: "magic", extraDomains: ["b.example.com"], deployGate: { approval: true, testProfileId: null, testWaitMin: 60, whenUnknown: "stop", freezes: [] }, extraPorts: [{ hostPort: 90, containerPort: 90, protocol: "tcp" }],
          scheduledTasks: [{ id: "t1", name: "nightly", schedule: "0 3 * * *", command: "clean --token sup3r-s3cret-pw", enabled: true, createdAt: new Date(0) }],
          volumeBackupPolicies: [{ volumeName: "data", enabled: true, intervalHours: 6 }],
        }),
        plain({ name: "stack", source: "COMPOSE", image: null, composeFile: "services:\n  web:\n    environment:\n      API_TOKEN: aB3dE5fG7hJ9kL1m\n" }),
      ],
      [db({ tags: ["x"], networkAliases: ["old-name"], volumes: [{ name: "extra", path: "/extra" }], backupEnabled: true, backupCron: "0 1 * * *" })],
    );
    const plan = planOf(readBlueprint(blueprintYaml(now)), now, team());
    expect(plan.items.flatMap((i) => [...i.changes, ...i.notes, ...i.needs])).toEqual([]);
    expect(plan.items.every((i) => i.action === "none" && !i.work.length)).toBe(true);
    expect(plan.onlyHere).toEqual([]);
  });

  it("writes a changed setting, through the service that owns it, and nothing else", async () => {
    const item = itemOf(planFile(here(), (f) => Object.assign(firstApp(f), { limits: { memoryMb: 512 } })), "app", "web");
    expect(item).toMatchObject({ action: "change", ref: "app:a1", changes: [{ path: "limits.memoryMb", from: null, to: "512" }], notes: [] });
    expect(await written(item)).toEqual([["apps.setLimits", "u1", "a1", { memoryMb: 512 }]]);
  });

  it("a setting the file does not name stays, one it empties is taken away", async () => {
    const now = here([plain({ memoryMb: 512, cpus: 2 })]);
    const dropped = itemOf(planFile(now, (f) => delete firstApp(f).limits), "app", "web");
    expect([dropped.action, dropped.kept]).toEqual(["none", expect.arrayContaining(["limits.memoryMb", "limits.cpus"])]);
    const emptied = itemOf(planFile(now, (f) => (firstApp(f).limits.memoryMb = null)), "app", "web");
    expect(await written(emptied)).toEqual([["apps.setLimits", "u1", "a1", { memoryMb: null }]]);
  });

  it("sends the settings along that a write would clear", async () => {
    const now = here([plain({ source: "GIT", image: null, gitUrl: "https://git.example.com/a/b", buildType: "DOCKERFILE", dockerfilePath: "deploy/Dockerfile", baseDirectory: "web" })], [db({ healthCmd: "pg_isready", cpus: 1 })]);
    const plan = planFile(now, (f) => {
      firstApp(f).build.target = "runner";
      f.environments[0].databases[0].limits.memoryMb = 1024;
    });
    expect(await written(itemOf(plan, "app", "web"))).toEqual([["apps.setBuild", "u1", "a1", { buildType: "DOCKERFILE", dockerfilePath: "deploy/Dockerfile", baseDirectory: "web", dockerBuildTarget: "runner" }]]);
    expect(await written(itemOf(plan, "database", "main"))).toEqual([["databases.setLimits", "u1", "d1", { healthCmd: "pg_isready", memoryMb: 1024, cpus: 1 }]]);
  });

  it("reads another spelling of the same setting as no change", () => {
    const now = here([plain({ tags: ["my-app"], hostMounts: [{ hostPath: "/mnt/media", containerPath: "/x", readOnly: true }], domain: "a.example.com", domainKind: "custom", exposeMode: "custom", extraDomains: ["b.example.com"] })], [db({ volumes: [{ name: "extra", path: "/extra" }] })]);
    const plan = planFile(now, (f) => {
      Object.assign(firstApp(f), { tags: ["My App"] });
      firstApp(f).run.serverFolders = [{ hostPath: "/mnt/media", containerPath: "/x" }];
      firstApp(f).domains.more = ["B.example.com."];
      Object.assign(f.environments[0].databases[0], { version: 16, volumes: [{ name: "extra", path: "/extra/" }] });
    });
    expect(plan.items.flatMap((i) => [...i.changes, ...i.notes])).toEqual([]);
  });

  it("keeps volumes, folders and files the file does not name", async () => {
    const now = here([plain({ volumes: [{ name: "data", path: "/data" }] })]);
    const item = itemOf(planFile(now, (f) => (firstApp(f).run.volumes = [{ name: "cache", path: "/cache" }])), "app", "web");
    expect(item.kept).toContain("run.volumes: data");
    expect(await written(item)).toEqual([["apps.setVolumes", "u1", "a1", [{ name: "data", path: "/data" }, { name: "cache", path: "/cache" }]]]);
  });

  it("does not write a text a secret is missing in, and never shows a secret", () => {
    const secret = "sup3r-s3cret-pw";
    const now = here([plain({ envEnc: sealed({ DB_PASSWORD: secret }), preDeployCommand: `migrate --with ${secret}`, postDeployCommand: `notify ${secret}` })]);
    const plan = planFile(now, (f) => {
      firstApp(f).deploy.before = `${firstApp(f).deploy.before} --verbose`;
      firstApp(f).deploy.after = "notify";
      firstApp(f).description = `it is ${secret}`;
    });
    const item = itemOf(plan, "app", "web");
    expect(item.notes).toEqual([{ code: "hidden", path: "deploy.before" }]);
    expect(item.changes.map((c) => c.path).sort()).toEqual(["deploy.after", "description"]);
    expect(JSON.stringify({ items: plan.items, onlyHere: plan.onlyHere })).not.toContain(secret);
  });

  it("accepts the secret itself in place of the word that hides it", () => {
    const now = here([plain({ envEnc: sealed({ DB_PASSWORD: "sup3r-s3cret-pw" }), preDeployCommand: "migrate --with sup3r-s3cret-pw" })]);
    expect(itemOf(planFile(now, (f) => (firstApp(f).deploy.before = "migrate --with sup3r-s3cret-pw")), "app", "web").action).toBe("none");
  });

  it("says what it cannot change instead of leaving it out", () => {
    const item = itemOf(
      planFile(here(), (f) => {
        Object.assign(firstApp(f), { server: "ams-1", colour: "red", replicas: 3 });
        firstApp(f).limits = { memoryMb: "a lot" };
        firstApp(f).compose = { networks: [{ network: "x", service: "y", aliases: [] }] };
        firstApp(f).build.registry = "nowhere";
      }),
      "app",
      "web",
    );
    expect(item.work).toEqual([]);
    expect(Object.fromEntries(item.notes.map((n) => [n.path, n.code]))).toEqual({ server: "fixed", colour: "unknown", replicas: "fixed", "limits.memoryMb": "invalid", "compose.networks": "not_for_this", "build.registry": "name_not_found" });
    expect(JSON.stringify(item.notes)).not.toContain("a lot");
  });

  it("a name two things of the team have is no answer", () => {
    const two = team({ registry: [{ id: "r1", name: "ghcr" }, { id: "r2", name: "ghcr" }] });
    expect(itemOf(planFile(here(), (f) => (firstApp(f).build.registry = "ghcr"), { names: two }), "app", "web").notes).toEqual([{ code: "name_ambiguous", path: "build.registry" }]);
  });

  it("names the values that have to be entered, and only those that are not there", () => {
    const now = here([plain({ envEnc: sealed({ A: "1" }) })]);
    expect(itemOf(planFile(now, (f) => (firstApp(f).variables = [{ name: "A" }, { name: "B" }])), "app", "web").needs).toEqual([{ kind: "variable", name: "B" }]);
  });

  it("a name that stands twice is not guessed at", () => {
    const twice = planFile(here(), (f) => f.environments[0].apps.push(firstApp(f)));
    expect(twice.items.filter((i) => i.kind === "app").map((i) => [i.action, i.notes[0]!.code])).toEqual([["blocked", "duplicate"], ["blocked", "duplicate"]]);
    const stored = here([plain(), plain()]);
    expect(planFile(stored, (f) => f.environments[0].apps.pop()).items.filter((i) => i.kind === "app").map((i) => i.action)).toEqual(["blocked"]);
  });

  it("of two environments with one name neither is taken, and nothing of it is offered for deletion", () => {
    const plan = planFile(here([plain(), plain({ name: "api" })]), (f) => {
      const [web, api] = f.environments[0].apps;
      f.environments = [{ name: "production", apps: [web] }, { name: "production", apps: [api] }];
    });
    expect(plan.items.filter((i) => i.kind !== "project").map((i) => [i.kind, i.action])).toEqual([["environment", "blocked"], ["environment", "blocked"]]);
    expect(plan.onlyHere).toEqual([]);
  });

  it("finds a name with spaces around it, as it would be stored", () => {
    const plan = planFile(here(), (f) => (firstApp(f).name = " web "));
    expect([itemOf(plan, "app", "web").action, plan.onlyHere]).toEqual(["none", []]);
  });

  it("does not touch the address of an app with an uploaded certificate: the certificate would go with it", () => {
    const now = here([plain({ domain: "a.example.com", domainKind: "custom", exposeMode: "custom", certType: "custom" })]);
    const item = itemOf(planFile(now, (f) => (firstApp(f).domains.host = "b.example.com")), "app", "web");
    expect([item.action, item.notes]).toEqual(["none", [{ code: "by_hand", path: "domains.host" }]]);
  });

  it("another way to reach an app with an address of its own needs the address to be taken away", async () => {
    const now = here([plain({ domain: "a.example.com", domainKind: "custom", exposeMode: "custom" })]);
    const silent = itemOf(planFile(now, (f) => (firstApp(f).domains = { expose: "port" })), "app", "web");
    expect([silent.action, silent.notes]).toEqual(["none", [expect.objectContaining({ code: "invalid", path: "domains.expose" })]]);
    const said = itemOf(planFile(now, (f) => (firstApp(f).domains = { expose: "port", host: null })), "app", "web");
    expect(await written(said)).toEqual([["apps.expose", "u1", "a1", { mode: "port" }]]);
  });

  it("does not leave the Dockerfile build when that drops build secrets or a Dockerfile that is only here", () => {
    const git = { source: "GIT", image: null, gitUrl: "https://git.example.com/a/b", buildType: "DOCKERFILE" };
    for (const over of [{ buildSecretsEnc: sealed({ NPM_TOKEN: "npm-s3cret-value" }) }, { inlineDockerfile: "FROM scratch" }]) {
      const item = itemOf(planFile(here([plain({ ...git, ...over })]), (f) => (firstApp(f).build = { type: "NIXPACKS" })), "app", "web");
      expect([item.action, item.notes]).toEqual(["none", [{ code: "by_hand", path: "build.type" }]]);
    }
  });

  it("a health command goes only with a check that runs one, and empties with it", async () => {
    const http = here([plain({ healthCheckType: "HTTP", healthCmd: "old" })]);
    expect(itemOf(planFile(http, (f) => (firstApp(f).health = { type: "HTTP", command: "curl localhost" })), "app", "web")).toMatchObject({ action: "none", notes: [] });
    expect(itemOf(planFile(http, (f) => (firstApp(f).health = { command: "curl localhost" })), "app", "web").notes).toEqual([{ code: "not_for_this", path: "health.command" }]);
    const auto = itemOf(planFile(here([plain({ healthCmd: "old" })]), (f) => (firstApp(f).health = { command: null })), "app", "web");
    expect(await written(auto)).toEqual([["apps.setHealthCheck", "u1", "a1", { type: null }]]);
  });

  it("a look into the image at the gate is written with its defaults, and reads back the same", async () => {
    const ignore = [{ id: "CVE-2026-1", until: "2027-01-01T00:00:00.000Z" }];
    const gate = { approval: false, testProfileId: null, testWaitMin: 60, whenUnknown: "stop", freezes: [], scan: { from: "critical", onlyFixable: false, whenUnknown: "stop", ignore } };
    const item = itemOf(planFile(here(), (f) => (firstApp(f).deploy = { ...firstApp(f).deploy, gate: { scan: { ignore } } })), "app", "web");
    expect(await written(item)).toEqual([["gates.set", "u1", "a1", gate]]);
    expect(itemOf(planFile(here([plain({ deployGate: gate })])), "app", "web")).toMatchObject({ action: "none", notes: [] });
    const misnamed = itemOf(planFile(here(), (f) => (firstApp(f).deploy = { ...firstApp(f).deploy, gate: { scan: { whenUnknown: "pass" } } })), "app", "web");
    expect([misnamed.notes, misnamed.work]).toEqual([[expect.objectContaining({ code: "unknown", path: "deploy.gate" })], []]);
  });

  it("where no image can be looked at, only the rule for it stays out of the gate", async () => {
    const freezes = [{ repeat: "weekly", weekdays: [5], startTime: "18:00", durationMin: 600, timezone: "UTC" }];
    const withGate = (gate: object) => (f: unknown) => (firstApp(f).deploy = { ...firstApp(f).deploy, gate });
    const wanted = { approval: true, testProfileId: null, testWaitMin: 60, whenUnknown: "stop", freezes, scan: null };
    const off = itemOf(planFile(here(), withGate({ approval: true, freezes, scan: { from: "high" } }), { imageScanOff: true }), "app", "web");
    expect([off.action, off.notes]).toEqual(["change", [{ code: "scan_off", path: "deploy.gate.scan" }]]);
    expect(off.changes[0]!.to).not.toContain("scan");
    expect(await written(off)).toEqual([["gates.set", "u1", "a1", wanted]]);

    // the second time only the note is left
    const applied = here([plain({ deployGate: wanted })]);
    expect(itemOf(planFile(applied, withGate({ approval: true, freezes, scan: { from: "high" } }), { imageScanOff: true }), "app", "web")).toMatchObject({ action: "none", notes: [{ code: "scan_off" }] });
    // and with scanning on, the rule goes in
    expect(await written(itemOf(planFile(applied, withGate({ approval: true, freezes, scan: { from: "high" } })), "app", "web"))).toEqual([["gates.set", "u1", "a1", expect.objectContaining({ scan: expect.objectContaining({ from: "high" }) })]]);

    // a stack has no single image, whatever the instance does
    const stack = here([plain({ source: "COMPOSE", image: null, composeFile: "services:\n  web: {}\n" })]);
    const compose = itemOf(planFile(stack, withGate({ approval: true, scan: { from: "critical" } })), "app", "web");
    expect(compose.notes).toEqual(expect.arrayContaining([{ code: "not_for_this", path: "deploy.gate.scan" }]));
    expect(await written(compose)).toEqual([["gates.set", "u1", "a1", { ...wanted, freezes: [] }]]);

    // a cluster that is not here does not make it an app on a cluster
    const onCluster = (cluster: string) => (f: any) => Object.assign(firstApp(f), { name: "new", cluster, deploy: { gate: { approval: true, scan: { from: "high" } } } }); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(itemOf(planFile(here(), onCluster("nowhere")), "app", "new").notes).not.toContainEqual({ code: "not_for_this", path: "deploy.gate.scan" });

    // with nothing but the rule in the file, the approval that is set stays
    expect(itemOf(planFile(applied, withGate({ scan: { from: "high" } }), { imageScanOff: true }), "app", "web")).toMatchObject({ action: "none", notes: [{ code: "scan_off" }], changes: [] });

    // a rule that is set stays and may change; a mistake in one is named, not left out
    const set = here([plain({ deployGate: { ...wanted, scan: { from: "critical", onlyFixable: false, whenUnknown: "stop", ignore: [] } } })]);
    expect(itemOf(planFile(set, withGate({ approval: true, freezes, scan: { from: "low" } }), { imageScanOff: true }), "app", "web")).toMatchObject({ action: "change", notes: [] });
    expect(itemOf(planFile(here(), withGate({ scan: { from: "sometimes" } }), { imageScanOff: true }), "app", "web")).toMatchObject({ action: "none", notes: [{ code: "invalid", path: "deploy.gate" }] });
  });

  it("a service for commands needs a command", () => {
    const stack = here([plain({ source: "COMPOSE", image: null, composeFile: "services:\n  web: {}\n" })]);
    expect(itemOf(planFile(stack, (f) => (firstApp(f).compose.hookService = "web")), "app", "web").notes).toEqual([{ code: "not_for_this", path: "compose.hookService" }]);
  });
});

describe("tasks, links and backup plans", () => {
  const task = { id: "t1", name: "nightly", schedule: "0 3 * * *", command: "clean", enabled: true, createdAt: new Date(0) };

  it("changes a task in place, adds a new one and leaves the others", async () => {
    const now = here([plain({ scheduledTasks: [task, { ...task, id: "t2", name: "weekly" }] })]);
    const plan = planFile(now, (f) => (firstApp(f).tasks = [{ name: "nightly", command: "clean --all" }, { name: "hourly", schedule: "0 * * * *", command: "ping" }]));
    expect(await written(itemOf(plan, "app", "web"))).toEqual([
      ["tasks.update", "u1", "a1", "t1", { command: "clean --all" }],
      ["tasks.create", "u1", "a1", { name: "hourly", schedule: "0 * * * *", command: "ping" }],
    ]);
    expect(plan.onlyHere).toEqual([{ ref: "task:t2", kind: "task", environment: "production", name: "weekly", app: "web" }]);
  });

  it("links a database by its name, also one the same file makes", async () => {
    const plan = planFile(here(), (f) => {
      firstApp(f).databaseLinks = [{ variable: "DATABASE_URL", database: "main" }];
      f.environments[0].databases = [{ name: "main", engine: "POSTGRES", server: "fra-1" }];
    });
    const databaseId = jest.fn((_env: string, _name: string) => "d9");
    const item = itemOf(plan, "app", "web");
    const create = jest.fn(async (..._args: unknown[]) => ({ linkId: "l1", envVar: "DATABASE_URL" }));
    for (const w of item.work) await w.run({ links: { create } } as unknown as Services, "u1", "a1", { databaseId });
    expect(databaseId).toHaveBeenCalledWith("production", "main");
    expect(create).toHaveBeenCalledWith("u1", "a1", { databaseId: "d9", envVar: "DATABASE_URL" });
  });

  it("does not put another database behind a variable that has one", () => {
    const now = here([plain({ databaseLinks: [{ id: "l1", envVar: "DATABASE_URL", dbIndex: null, database: { name: "main", environmentId: "e1", credentials: database().credentials } }] })], [db(), db({ name: "other" })]);
    const item = itemOf(planFile(now, (f) => (firstApp(f).databaseLinks[0].database = "other")), "app", "web");
    expect([item.work, item.notes]).toEqual([[], [{ code: "by_hand", path: "databaseLinks: DATABASE_URL" }]]);
  });

  it("a backup plan of a volume keeps the settings the file does not name", async () => {
    const now = here([plain({ volumes: [{ name: "data", path: "/data" }], volumeBackupPolicies: [{ volumeName: "data", enabled: true, intervalHours: 6, retention: 3 }] })]);
    const item = itemOf(planFile(now, (f) => (firstApp(f).volumeBackups.volumes = [{ volume: "data", keep: 9 }])), "app", "web");
    expect(await written(item)).toEqual([["volumeBackups.putPolicy", "u1", "a1", "data", { enabled: true, intervalHours: 6, retention: 9 }]]);
  });
});

describe("what is only in the file", () => {
  const empty = input(project({ environments: [environment()] }), NAMES);
  const from = (apps: Row[], databases: Row[] = []) => ({ from: here(apps, databases, { ...NAMES, server: new Map([["s1", "fra-1"]]) }) });

  it("is made on the server of that name, with its settings after it, and is not deployed", async () => {
    const plan = planFile(empty, undefined, from([plain({ memoryMb: 256, domain: "a.example.com", domainKind: "custom" })], [db({ hostPort: 5433 })]));
    const web = itemOf(plan, "app", "web");
    expect(web).toMatchObject({ action: "create", ref: null, make: { kind: "app", input: { name: "web", serverId: "s1", source: "IMAGE", image: "nginx:1", exposeMode: "none" } } });
    expect(await written(web)).toEqual(expect.arrayContaining([["apps.setLimits", "u1", "new", { memoryMb: 256 }], ["apps.expose", "u1", "new", { mode: "custom", domain: "a.example.com" }]]));
    const main = itemOf(plan, "database", "main");
    expect(main.make).toMatchObject({ kind: "database", database: "shop", input: { engine: "POSTGRES", version: "16", serverId: "s1" } });
    expect(await written(main)).toEqual(expect.arrayContaining([["databases.setPort", "u1", "new", 5433]]));
  });

  it("on another installation it needs a server from the caller", () => {
    const o = { ...from([plain()]), names: team({ server: [{ id: "s7", name: "home" }] }) };
    expect(itemOf(planFile(empty, undefined, o), "app", "web")).toMatchObject({ action: "blocked", notes: [{ code: "server_unknown", path: "server" }] });
    expect(itemOf(planFile(empty, undefined, { ...o, serverId: "s7" }), "app", "web")).toMatchObject({ action: "create", make: { input: { serverId: "s7" } } });
  });

  it("is not made while a secret is missing in the text it is made with", () => {
    const o = from([plain({ source: "COMPOSE", image: null, composeFile: "services:\n  web:\n    environment:\n      API_TOKEN: aB3dE5fG7hJ9kL1m\n" })]);
    expect(itemOf(planFile(empty, undefined, o), "app", "web")).toMatchObject({ action: "blocked", work: [], notes: [{ code: "hidden", path: "compose.file" }] });
  });

  it("an environment is made first", () => {
    const plan = planFile(empty, (f) => f.environments.push({ name: "staging", default: false, apps: [] }));
    expect(itemOf(plan, "environment", "staging")).toMatchObject({ action: "create", ref: null });
    expect(itemOf(plan, "environment", "production").action).toBe("none");
  });
});

describe("what is only here", () => {
  it("is listed and not touched", () => {
    const plan = planFile(here([plain(), plain({ name: "old" })], [db()]), (f) => {
      f.environments[0].apps = f.environments[0].apps.filter((a: Obj) => a.name !== "old");
      delete f.environments[0].databases;
    });
    expect(plan.onlyHere).toEqual([
      { ref: "database:d1", kind: "database", environment: "production", name: "main", app: null },
      { ref: "app:a2", kind: "app", environment: "production", name: "old", app: null },
    ]);
    expect(plan.items.every((i) => !i.work.length)).toBe(true);
  });

  it("also when its whole environment is missing", () => {
    expect(planFile(here(), (f) => (f.environments = [])).onlyHere.map((o) => o.ref)).toEqual(["app:a1"]);
  });
});

describe("reading the file", () => {
  const codeOf = (text: string): string => {
    try {
      readBlueprint(text);
    } catch (e) {
      if (e instanceof BlueprintFileError) return e.code;
      throw e;
    }
    return "ok";
  };
  it.each([
    ["the file of a project", blueprintYaml(here()), "ok"],
    ["no YAML", "a: [1", "file_broken"],
    ["another file", "services:\n  web: {}\n", "file_unknown"],
    ["a list", "- 1\n", "file_unknown"],
    ["a later version", "version: 2\nenvironments: []\n", "file_version"],
    ["an app without a name", "version: 1\nenvironments:\n  - name: a\n    apps:\n      - source: {}\n", "name_missing"],
    ["apps that are no list", "version: 1\nenvironments:\n  - name: a\n    apps: {}\n", "file_unknown"],
    ["a file that grows when it is read", `a: &a [${"1,".repeat(100)}1]\n${Array.from({ length: 9 }, (_, i) => `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${`*${String.fromCharCode(97 + i)},`.repeat(20)}1]`).join("\n")}\nversion: 1\nenvironments: []\n`, "file_too_large"],
  ])("%s", (_name, text, code) => expect(codeOf(text)).toBe(code));

  it("does not quote a broken file", () => {
    expect(() => readBlueprint("password: 'geheim-123\nx: [")).toThrow(expect.objectContaining({ message: expect.not.stringContaining("geheim") }));
  });

  it("a name out of the file is only a name", () => {
    const file = parse(blueprintYaml(here())) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const text = stringify(file).replace("name: web", 'name: web\n        "__proto__":\n          polluted: true\n        constructor: 1');
    const item = itemOf(planOf(readBlueprint(text), here(), team()), "app", "web");
    expect(item.notes.map((n) => n.code)).toEqual(["unknown", "unknown"]);
    expect(({} as Obj).polluted).toBeUndefined();
  });
});
