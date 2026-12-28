import { Fields, PlatformFileError } from "./fields";
import { MAX_APPS, newApp, type FileApp, type FileDatabase, type FileFleet, type ReadContext } from "./model";

const MAX_ROWS = 20_000; // variables read for one file, those of a shared group counted for every service that uses it
const RENDER_PORT = 10_000; // the port Render sets in PORT when the service does not name one

/** A service that names no branch is built from the default one of its repository. The file does not say which that is: any but the usual names is taken for another. */
function sameBranch(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  const named = a ?? b;
  return (!a || !b) && (named === "main" || named === "master");
}

/** The services, databases and groups of a blueprint, also when they are written inside projects and environments. */
function scopes(root: Fields): Fields[] {
  const out = [root];
  for (const project of root.children("projects")) {
    project.ignore("name");
    for (const env of project.children("environments")) {
      env.ignore("name");
      env.skip("platform_only", "networking", "permissions");
      out.push(env);
    }
    project.done();
  }
  const loose = root.child("ungrouped");
  if (loose) out.push(loose);
  return out;
}

/** Render's blueprint, `render.yaml`. */
export function readRender(root: Fields, ctx: ReadContext): FileFleet {
  root.ignore("version");
  root.skip("platform_only", "previews", "previewsEnabled", "previewsExpireAfterDays");
  const databases: FileDatabase[] = [];
  const groups = new Map<string, Fields[]>();
  const services: Array<{ f: Fields; type: string; name: string }> = [];
  for (const scope of scopes(root)) {
    for (const db of scope.children("databases")) {
      const name = db.text("name") ?? `database-${databases.length + 1}`;
      databases.push({ ref: `db:${name}`, name, engine: "POSTGRES", version: db.text("postgresMajorVersion") });
      db.skip("platform_only", "plan", "region", "previewPlan", "previewDiskSizeGB", "diskSizeGB", "storageAutoscalingEnabled");
      db.skip("not_carried", "databaseName", "user", "ipAllowList", "readReplicas", "highAvailability", "parameterOverrides", "connectionPooling");
      db.done();
    }
    for (const g of scope.children("envVarGroups")) {
      const name = g.text("name");
      if (name) groups.set(name, g.children("envVars"));
      g.done();
    }
    for (const f of scope.children("services")) {
      const type = f.text("type") ?? "web";
      const name = f.text("name") ?? `service-${services.length + 1}`;
      if (type === "redis" || type === "keyvalue") {
        databases.push({ ref: `kv:${name}`, name, engine: "REDIS" });
        f.skip("platform_only", "plan", "region", "previewPlan", "previews");
        f.skip("not_carried", "ipAllowList", "maxmemoryPolicy");
        f.done();
      } else services.push({ f, type, name });
    }
    if (scope !== root) scope.done();
  }

  if (services.length > MAX_APPS) throw new PlatformFileError("file_too_large");
  const apps: FileApp[] = [];
  const jobs: Array<{ f: Fields; name: string; app: FileApp; schedule?: string }> = [];
  for (const { f, type, name } of services) {
    const app = readService(f, type, name);
    if (type === "cron") jobs.push({ f, name, app, schedule: f.text("schedule") });
    else apps.push(app);
  }
  const byName = new Map(services.map((s) => [s.name, s.f]));
  const runtimeOf = (f: Fields | undefined) => f?.text("runtime") ?? f?.text("env");
  // a scheduled job runs in the container of the app that is built from the same code
  const hosted: Array<{ f: Fields; host: FileApp }> = [];
  for (const job of jobs) {
    const host = apps.find((a) => a.role !== "static" && runtimeOf(byName.get(a.name)) === runtimeOf(job.f) && sameBranch(a.branch, job.app.branch) && a.repository === job.app.repository && a.baseDirectory === job.app.baseDirectory && a.build === job.app.build && a.image === job.app.image);
    if (host && job.schedule && job.app.startCommand) {
      host.tasks.push({ name: job.name, schedule: job.schedule, command: job.app.startCommand });
      hosted.push({ f: job.f, host });
    } else job.f.notes.add(job.f.path || job.name, "cron_alone");
    job.f.ignore("envVars");
    job.f.done();
  }
  const variables = new Map<string, Map<string, Fields>>(); // of each service, by name: other services refer to them
  for (const { f, name } of services) variables.set(name, new Map(f.children("envVars").map((r) => [r.text("key") ?? "", r])));
  const refs: Refs = { ctx, groups, variables, databases, budget: { left: MAX_ROWS } };
  for (const { f, type, name } of services) {
    const app = apps.find((a) => a.ref === `service:${name}` && type !== "cron");
    if (!app) continue;
    for (const row of f.children("envVars")) readVariable(app, row, name, refs);
    // Render tells a web service its port in PORT; the start commands of such apps rely on it
    if (app.role === "web") {
      const named = Number(app.variables.get("PORT")?.value);
      app.port = Number.isInteger(named) && named > 0 ? named : RENDER_PORT;
      if (!app.variables.has("PORT")) app.variables.set("PORT", { value: String(app.port) });
    }
    f.done();
  }
  // the job sees the variables of its app and no others
  for (const { f, host } of hosted) {
    for (const row of f.children("envVars")) {
      const group = row.text("fromGroup");
      const keys = group ? (groups.get(group) ?? []).map((r) => r.text("key")) : [row.text("key")];
      for (const key of keys) {
        if ((refs.budget.left -= 1) < 0) throw new PlatformFileError("file_too_large");
        if (key && !host.variables.has(key) && !host.missing.has(key) && !host.databases.some((d) => d.key === key)) f.notes.add(`${f.path}.envVars.${key}`, "task_variable");
      }
    }
  }
  root.done();
  return { apps, databases };
}

function readService(f: Fields, type: string, name: string): FileApp {
  const runtime = f.text("runtime") ?? f.text("env");
  const isStatic = type === "static" || runtime === "static";
  const app = newApp(`service:${name}`, name, isStatic ? "static" : type === "web" ? "web" : type === "pserv" ? "private" : "worker");
  if (!["web", "pserv", "worker", "cron", "static"].includes(type)) f.notes.add(f.at("type"), "invalid_value");
  app.repository = f.text("repo");
  app.branch = f.text("branch");
  app.baseDirectory = plainPath(f.text("rootDir"));
  app.build = isStatic ? "STATIC" : runtime === "docker" || runtime === "image" ? "DOCKERFILE" : "NIXPACKS";
  const image = f.child("image");
  if (image) {
    app.image = image.text("url");
    image.skip("registry_login", "creds");
    image.done();
  }
  const dockerfile = plainPath(f.text("dockerfilePath"));
  // Render writes the path from the repository root, Tugra from the build directory
  app.dockerfilePath = dockerfile && app.baseDirectory && dockerfile.startsWith(`${app.baseDirectory}/`) ? dockerfile.slice(app.baseDirectory.length + 1) : dockerfile;
  const context = plainPath(f.text("dockerContext"));
  if (context && context !== app.baseDirectory) f.notes.add(f.at("dockerContext"), "not_carried");
  app.buildCommand = f.text("buildCommand");
  const docker = f.text("dockerCommand");
  app.startCommand = docker ?? f.text("startCommand");
  app.startAs = "command";
  const publish = f.text("staticPublishPath");
  app.outputDir = plainPath(publish) ?? (publish ? "." : undefined);
  app.releaseCommand = f.text("preDeployCommand");
  const path = f.text("healthCheckPath");
  if (path) app.health = { path };
  const auto = f.flag("autoDeploy");
  const trigger = f.text("autoDeployTrigger");
  if (auto === false || trigger === "off") app.autoDeploy = false;
  if (trigger === "checksPass") f.notes.add(f.at("autoDeployTrigger"), "not_carried");
  app.stopGraceSec = f.number("maxShutdownDelaySeconds");
  app.domains = [...f.texts("domains"), ...f.texts("domain")];
  if (app.domains.length) f.notes.add(f.at("domains"), "domain_later");
  const disk = f.child("disk");
  if (disk) {
    const mount = disk.text("mountPath");
    if (mount) app.volumes.push({ name: disk.text("name") ?? "data", path: mount });
    disk.skip("platform_only", "sizeGB");
    disk.done();
    f.notes.add(f.at("disk"), "volume_data");
  }
  const filter = f.child("buildFilter");
  if (filter) {
    app.watchPaths = [...filter.texts("paths"), ...filter.texts("ignoredPaths").map((p) => `!${p}`)];
    filter.done();
  }
  if ((f.number("numInstances") ?? 1) > 1) f.notes.add(f.at("numInstances"), "replicas");
  f.skip("replicas", "scaling");
  f.skip("registry_login", "registryCredential");
  f.skip("not_carried", "headers", "routes", "initialDeployHook", "ipAllowList", "maintenanceMode", "renderSubdomainPolicy");
  f.skip("platform_only", "plan", "region", "pullRequestPreviewsEnabled", "previews", "previewPlan");
  return app;
}

/** `./web/` and `web` are the same folder; the root is no folder. */
export function plainPath(p: string | undefined): string | undefined {
  const s = p?.trim().replace(/^(?:\.\/+)+/, "").replace(/^\/+/, "");
  let end = s?.length ?? 0;
  while (s && end > 0 && s[end - 1] === "/") end--;
  const out = s?.slice(0, end);
  return out && out !== "." ? out : undefined;
}

interface Refs {
  ctx: ReadContext;
  groups: Map<string, Fields[]>;
  variables: Map<string, Map<string, Fields>>;
  databases: FileDatabase[];
  budget: { left: number };
}

/** `scope` names the owner of a generated value: two apps that use one group get the same one. */
function readVariable(app: FileApp, row: Fields, scope: string, refs: Refs): void {
  if (--refs.budget.left < 0) throw new PlatformFileError("file_too_large");
  const group = row.text("fromGroup");
  if (group) {
    const rows = refs.groups.get(group);
    if (rows) for (const r of rows) readVariable(app, r, `group/${group}`, { ...refs, groups: new Map() });
    else row.notes.add(row.at("fromGroup"), "secrets_elsewhere");
    row.done();
    return;
  }
  const key = row.text("key");
  if (!key) {
    row.notes.add(row.path, "invalid_value");
    return;
  }
  const db = row.child("fromDatabase");
  const service = row.child("fromService");
  const value = row.exact("value");
  if (value !== undefined) setValue(app, key, value);
  else if (row.flag("generateValue")) {
    const id = `${scope}/${key}`;
    setValue(app, key, refs.ctx.secret(id), [id]);
  } else if (db) {
    const name = db.text("name");
    linkDatabase(app, key, refs.databases.find((d) => d.ref === `db:${name}`), db.text("property"));
    db.done();
  } else if (service) {
    const name = service.text("name");
    const property = service.text("property");
    const other = service.text("envVarKey");
    const store = refs.databases.find((d) => d.ref === `kv:${name}`);
    const source = other && name ? refs.variables.get(name)?.get(other) : undefined;
    if (store) linkDatabase(app, key, store, property);
    else if (source && name && source.exact("value") !== undefined) setValue(app, key, source.exact("value") as string);
    else if (source && name && source.flag("generateValue")) setValue(app, key, refs.ctx.secret(`${name}/${other}`), [`${name}/${other}`]);
    else setMissing(app, key, "service_reference");
    service.ignore("type");
    service.done();
  } else setMissing(app, key, "no_value");
  row.ignore("sync");
  row.skip("platform_only", "previewValue");
  row.done();
}

/** Only the whole address can come from a linked database; its parts are not handed out one by one. */
function linkDatabase(app: FileApp, key: string, db: FileDatabase | undefined, property: string | undefined): void {
  if (!db) setMissing(app, key, "service_reference");
  else if (property !== undefined && property !== "connectionString" && property !== "connectionPoolString") setMissing(app, key, "database_part");
  else if (app.databases.some((d) => d.ref === db.ref)) setMissing(app, key, "database_second");
  else app.databases.push({ key, ref: db.ref });
}

/** The last row with a name wins, as on the platforms: a value replaces a gap and the other way round. */
export function setValue(app: FileApp, key: string, value: string, secrets?: string[]): void {
  app.missing.delete(key);
  app.variables.set(key, secrets?.length ? { value, secrets } : { value });
}

export function setMissing(app: FileApp, key: string, reason: "no_value" | "database_part" | "database_second" | "service_reference"): void {
  app.variables.delete(key);
  app.missing.set(key, reason);
}
