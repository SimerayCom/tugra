import { Fields, PlatformFileError, type Notes } from "./fields";
import { MAX_APPS, MAX_VARIABLES, newApp, type FileApp, type FileDatabase, type FileEngine, type FileFleet, type ReadContext } from "./model";
import { setMissing, setValue } from "./render";

const HEROKU_PORT = 5000;

const ADDONS: Record<string, { engine: FileEngine; key: string }> = {
  "heroku-postgresql": { engine: "POSTGRES", key: "DATABASE_URL" },
  "heroku-redis": { engine: "REDIS", key: "REDIS_URL" },
};

/** A Procfile: `web: node server.js`, one process a line. */
export function parseProcfile(text: string): Array<{ type: string; command: string }> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r\n|\r|\n/)) {
    const m = /^([A-Za-z0-9_-]{1,60}):[ \t]*(\S.*)$/.exec(line.trim());
    if (m) out.set(m[1], m[2].trimEnd());
  }
  return [...out].map(([type, command]) => ({ type, command }));
}

/** Heroku's `app.json` and Procfile: one app for each process type. */
export function readHeroku(root: Fields, ctx: ReadContext): FileFleet {
  const notes: Notes = root.notes;
  const title = root.text("name") ?? "app";
  const repository = root.text("repository");
  const databases: FileDatabase[] = [];
  const links: Array<{ key: string; ref: string }> = [];
  const variables: Array<(app: FileApp) => void> = [];

  const env = root.child("env");
  if ((env?.names().length ?? 0) > MAX_VARIABLES) throw new PlatformFileError("file_too_large");
  for (const key of env?.names() ?? []) {
    const plain = env!.exact(key);
    if (plain !== undefined) {
      variables.push((app) => setValue(app, key, plain));
      continue;
    }
    const f = env!.child(key);
    if (!f) continue;
    const value = f.exact("value");
    const optional = f.flag("required") === false;
    if (f.text("generator") === "secret") variables.push((app) => setValue(app, key, ctx.secret(`env/${key}`), [`env/${key}`]));
    else if (value !== undefined && value !== "") variables.push((app) => setValue(app, key, value));
    else if (!optional) variables.push((app) => setMissing(app, key, "no_value"));
    f.ignore("description");
    f.done();
  }

  const addons = root.raw("addons");
  (Array.isArray(addons) ? addons : []).forEach((row, i) => {
    const f = Fields.of(row, `addons[${i}]`, notes);
    const plan = typeof row === "string" ? row : f?.text("plan");
    const kind = ADDONS[(plan ?? "").split(":")[0]];
    if (!kind) notes.add(`addons[${i}]`, "not_carried");
    else {
      const as = f?.text("as");
      const ref = `addon:${i}`;
      databases.push({ ref, name: `${title}-${kind.engine === "REDIS" ? "redis" : "db"}${databases.length ? `-${databases.length + 1}` : ""}`, engine: kind.engine });
      links.push({ key: as ? `${as.toUpperCase()}_URL` : kind.key, ref });
    }
    f?.skip("not_carried", "options");
    f?.done();
  });

  const formation = root.child("formation");
  const processes = parseProcfile(ctx.companion ?? "");
  const release = processes.find((p) => p.type === "release")?.command;
  const types = [...new Set([...processes.map((p) => p.type), ...(formation?.names() ?? [])])].filter((t) => t !== "release");
  if (types.length > MAX_APPS) throw new PlatformFileError("file_too_large");
  const apps = (types.length ? types : ["web"]).map((type) => {
    const app = newApp(`process:${type}`, type === "web" ? title : `${title}-${type}`, type === "web" ? "web" : "worker");
    app.repository = repository;
    app.build = "HEROKU";
    if (type !== "web") app.process = type; // the image starts its web process by itself
    const size = formation?.child(type);
    if ((size?.number("quantity") ?? 1) > 1) notes.add(`formation.${type}.quantity`, "replicas");
    size?.skip("platform_only", "size");
    size?.done();
    for (const set of variables) set(app);
    app.databases.push(...links);
    if (type === "web") {
      const port = Number(app.variables.get("PORT")?.value);
      app.port = Number.isInteger(port) && port > 0 ? port : HEROKU_PORT;
      if (!app.variables.has("PORT")) setValue(app, "PORT", String(app.port));
    }
    return app;
  });
  const main = apps.find((a) => a.role === "web") ?? apps[0];
  if (release) main.releaseCommand = release;
  const scripts = root.child("scripts");
  scripts?.skip("not_carried", "postdeploy", "pr-predestroy");
  scripts?.done();
  root.skip("buildpacks", "buildpacks");
  root.skip("environment_overrides", "environments");
  root.skip("platform_only", "stack");
  root.skip("not_carried", "image");
  root.ignore("$schema", "description", "keywords", "logo", "website", "success_url");
  root.done();
  return { apps, databases };
}
