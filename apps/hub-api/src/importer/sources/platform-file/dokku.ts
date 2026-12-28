import { mapDokkuApp, parseAppsList, parseReport, parseStorageList } from "../dokku-map";
import type { DotenvRow } from "./dotenv";
import { PlatformFileError, type Notes } from "./fields";
import { MAX_VARIABLES, newApp, type FileApp, type FileFleet } from "./model";
import { plainPath, setMissing, setValue } from "./render";

/**
 * Dokku has no project file and no API. The screen gives a command to run on the Dokku server; it asks Dokku about every app and writes
 * the answers one after the other, each as `$ dokku <question>`, the answer, `[exit <code>]`. That text is read here. It holds the names of
 * variables and no value.
 */
const ASKED = /^\$ dokku ([a-z][a-z-]*(?::[a-z-]+)?)(?: ([a-z0-9][a-z0-9.-]*))?$/;

/** The questions per app that the command asks; `docs/import-from-a-file.md` and the screen show the same command. */
export const DOKKU_QUESTIONS = [
  "apps:report", "builder:report", "config:keys", "docker-options:report", "domains:report", "git:report",
  "ports:report", "ps:report", "ps:scale", "resource:report", "storage:list",
] as const;

const DATABASE_PLUGINS = /^[ \t]*(postgres|mysql|mariadb|mongo|redis|clickhouse|rabbitmq|elasticsearch|meilisearch)[ \t]+\S+[ \t]+enabled\b/gm;
/** Dokku sets these itself; they mean nothing elsewhere. */
const DOKKUS_OWN = /^(?:DOKKU_\w*|GIT_REV|NO_VHOST)$/;
const HEROKU_PORT = 5000; // where Dokku expects an app that names no port

export const isDokkuReport = (text: string): boolean => /^\$ dokku apps:list\r?$/m.test(text);

export function readDokku(texts: string[], notes: Notes): FileFleet {
  const apps: FileApp[] = [];
  const seen = new Set<string>();
  let names = 0;
  for (const text of texts) {
    const answers = answersOf(text, notes);
    for (const m of (answers.get("plugin:list") ?? "").matchAll(DATABASE_PLUGINS)) notes.add(m[1], "service_plugin");
    for (const name of parseAppsList(answers.get("apps:list") ?? "")) {
      if (seen.has(name)) continue; // two servers with an app of the same name: the first file counts, as everywhere a name is taken
      seen.add(name);
      const app = readApp(name, (question) => answers.get(`${question} ${name}`) ?? "", notes);
      names += app.missing.size;
      if (names > MAX_VARIABLES * 5) throw new PlatformFileError("file_too_large");
      apps.push(app);
    }
  }
  return { apps, databases: [] };
}

function answersOf(text: string, notes: Notes): Map<string, string> {
  const out = new Map<string, string>();
  let asked: string | null = null;
  let lines: string[] = [];
  const close = () => {
    if (asked !== null) out.set(asked, lines.join("\n"));
    asked = null;
    lines = [];
  };
  for (const line of text.split(/\r\n|\n/)) {
    const question = ASKED.exec(line);
    if (question) {
      close();
      asked = question[2] ? `${question[1]} ${question[2]}` : question[1];
      continue;
    }
    const exit = /^\[exit (\d{1,3})\]$/.exec(line);
    if (!exit) {
      lines.push(line);
      continue;
    }
    // an answer that says it failed is an error message, not a setting
    if (exit[1] !== "0" && asked !== null) {
      notes.add(`dokku ${asked}`, "report_failed");
      lines = [];
    }
    close();
  }
  close();
  return out;
}

function readApp(name: string, answer: (question: (typeof DOKKU_QUESTIONS)[number]) => string, notes: Notes): FileApp {
  const at = (field: string) => `${name}.${field}`;
  const scale = answer("ps:scale");
  const storage = answer("storage:list");
  const found = mapDokkuApp(name, {
    builder: answer("builder:report"),
    configKeys: answer("config:keys"),
    dockerOptions: answer("docker-options:report"),
    domains: answer("domains:report"),
    ports: answer("ports:report"),
    ps: answer("ps:report"),
    resource: answer("resource:report"),
    scale,
    storage,
  });
  const apps = parseReport(answer("apps:report"));
  const git = parseReport(answer("git:report"));
  const ps = parseReport(answer("ps:report"));
  const builder = parseReport(answer("builder:report"));

  const web = /^web:/m.test(scale) || !/^[a-z][a-z0-9_-]*:\s+[1-9]/m.test(scale); // an app nobody scaled runs its web process
  const app = newApp(`dokku:${name}`, name, web ? "web" : "worker");

  // what Dokku built stays on that server: the app is built again from its repository, or runs the image Dokku was given
  const source = apps["app deploy source"];
  const from = apps["app deploy source metadata"] ?? "";
  const image = git["git source image"] || (source === "docker-image" ? from : "");
  if (image) app.image = image;
  else {
    if (source === "git-sync") app.repository = from.replace(/#[^#]*$/, "") || undefined; // `<repository>#<commit>`
    app.baseDirectory = plainPath(builder["builder computed build dir"]);
    const pack = found.buildPack;
    if (pack === "dockerfile") app.build = "DOCKERFILE";
    else if (pack === "railpack") app.build = "RAILPACK";
    else if (pack === "herokuish" || pack === "paketo") {
      app.build = "HEROKU";
      notes.add(at("builder"), "buildpacks");
    } else if (pack !== "nixpacks") notes.add(at("builder"), "builder_unknown");
  }

  if (web) {
    app.port = found.ports?.[0] ?? HEROKU_PORT;
    if ((found.ports?.length ?? 0) > 1) notes.add(at("ports"), "extra_port");
  }
  for (const { key } of found.env ?? []) if (!DOKKUS_OWN.test(key)) setMissing(app, key, "no_value");
  // Dokku hands every app its port in PORT; an app that sets its own keeps it
  if (web && !app.missing.has("PORT")) setValue(app, "PORT", String(app.port));

  app.domains = (found.domains ?? []).map((d) => d.host);
  if (app.domains.length) notes.add(at("domains"), "domain_later");
  for (const v of found.volumes ?? []) app.volumes.push({ name: v.hostPath?.split("/").filter(Boolean).pop() ?? "data", path: v.mountPath });
  if (app.volumes.length) notes.add(at("storage"), "volume_data");
  // a mount in a form the list reader does not take (a named volume, further options) is reported, not lost
  if (storage.split("\n").filter((l) => /^\s+\S+:\//.test(l)).length > parseStorageList(storage).length) notes.add(at("storage"), "invalid_value");

  app.memoryMb = found.limits?.memoryMb;
  app.cpus = found.limits?.cpus;
  if (found.restart) {
    const [policy, retries] = found.restart.split(":");
    app.restart = { policy, ...(retries ? { maxRetries: Number(retries) } : {}) };
  }
  const grace = Number(ps["ps computed stop timeout seconds"] || Number.NaN);
  if (Number.isInteger(grace) && grace > 0) app.stopGraceSec = grace;
  if ((found.replicas ?? 1) > 1) notes.add(at("scale"), "replicas");
  if (ps["ps computed start cmd"] || ps["ps computed dockerfile start cmd"]) notes.add(at("startCommand"), "not_carried");
  for (const n of found.notCarried ?? []) notes.add(at(n.field), n.field === "processes" ? "processes" : n.field === "replicas" ? "scaled_to_zero" : "docker_options");
  return app;
}

/**
 * The apps of one Dokku server have nothing to do with each other, so a value never goes to an app by guess: `shop.env` belongs to the app
 * `shop`, and a variable of any other file goes to an app only when no second one names it.
 */
export function addDokkuValues(fleet: FileFleet, files: Array<{ name: string; rows: DotenvRow[] }>, notes: Notes): void {
  const ownerOf = (file: { name: string }) => fleet.apps.find((a) => `${a.name}.env` === file.name.toLowerCase()) ?? (fleet.apps.length === 1 ? fleet.apps[0] : undefined);
  const named = new Map(fleet.apps.map((a) => [a, new Set([...a.missing.keys(), ...a.variables.keys()])]));
  const given = new Set<string>();
  const each = (own: boolean, run: (key: string, value: string, owner: FileApp | undefined) => void) => {
    for (const file of files) {
      const owner = ownerOf(file);
      if (!!owner === own) for (const { key, value } of file.rows) if (!DOKKUS_OWN.test(key)) run(key, value, owner);
    }
  };
  each(true, (key, value, owner) => {
    setValue(owner!, key, value);
    given.add(`${owner!.ref} ${key}`);
  });
  each(false, (key, value) => {
    const takers = fleet.apps.filter((a) => named.get(a)!.has(key));
    if (takers.length !== 1) notes.add(key, takers.length ? "dotenv_shared" : "dotenv_unused");
    else if (!given.has(`${takers[0].ref} ${key}`)) setValue(takers[0], key, value); // the app's own file is the better source
  });
}
