import type { Fields } from "./fields";
import { newApp, type FileApp, type FileFleet, type FileVariable, type ReadContext } from "./model";
import { setMissing } from "./render";

const MAX_STEPS = 8;
const MAX_LOOKUPS = 5_000; // for one file: variables that name each other many times over must not keep the hub busy ...
const MAX_CHARS = 2_000_000; // ... nor fill its memory
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

interface Declared {
  service: string;
  values: Map<string, string>;
}

/** Zeabur's template YAML: prebuilt images and GitHub repositories, with variables that refer to each other. */
export function readZeabur(root: Fields, ctx: ReadContext): FileFleet {
  root.ignore("apiVersion", "kind", "localization");
  const meta = root.child("metadata");
  meta?.ignore("name");
  meta?.done();
  const spec = root.child("spec");
  if (!spec) return { apps: [], databases: [] };
  spec.ignore("description", "icon", "coverImage", "tags", "readme", "resourceRequirement");
  const asked = new Set<string>();
  for (const v of spec.children("variables")) {
    const key = v.text("key");
    if (key) asked.add(key); // the person who installs the template fills it in
    v.ignore("type", "name", "description");
    v.done();
  }

  const apps: FileApp[] = [];
  const declared: Declared[] = [];
  const shared = new Map<string, string>(); // the service that shares a variable with the others
  spec.children("services").forEach((s, i) => {
    const name = s.text("name") ?? `service-${i + 1}`;
    const app = newApp(`service:${i}`, name, "private");
    const body = s.child("spec");
    const kind = s.text("template")?.toUpperCase();
    s.ignore("icon", "dependencies");
    if (s.has("domainKey")) s.notes.add(s.at("domainKey"), "domain_later");
    s.ignore("domainKey");
    s.done();
    if (!body) return s.notes.add(s.path, "not_carried"); // a template of the platform's own market
    readSource(app, body, kind);
    for (const p of body.children("ports")) {
      const port = p.number("port");
      const isHttp = p.text("type")?.toUpperCase() === "HTTP";
      if (isHttp && app.role !== "web") {
        app.role = "web";
        app.port = port;
      } else p.notes.add(p.path, "extra_port");
      p.ignore("id", "name");
      p.done();
    }
    for (const v of body.children("volumes")) {
      const dir = v.text("dir");
      if (dir) app.volumes.push({ name: v.text("id") ?? "data", path: dir });
      v.ignore("id");
      v.done();
      v.notes.add(v.path, "volume_data");
    }
    const health = body.child("healthCheck");
    const http = health?.child("http");
    if (http) app.health = { path: http.text("path") ?? "/" };
    http?.done();
    health?.ignore("type", "port");
    health?.done();
    const values = new Map<string, string>();
    const env = body.child("env");
    for (const key of env?.names() ?? []) {
      const plain = env!.exact(key);
      if (plain !== undefined) {
        values.set(key, plain);
        continue;
      }
      const row = env!.child(key);
      if (!row) continue;
      values.set(key, row.exact("default") ?? "");
      if (row.flag("expose") && !shared.has(key)) shared.set(key, name);
      row.ignore("readonly");
      row.done();
    }
    declared.push({ service: name, values });
    body.skip("config_files", "configs");
    body.skip("not_carried", "init", "portForwarding", "gpu");
    body.ignore("id", "instructions", "resourceRequest");
    body.done();
    apps.push(app);
  });
  spec.done();
  root.done();

  const byName = new Map(declared.map((d) => [d.service, d]));
  const scope: Scope = { ctx, shared, byName, left: MAX_LOOKUPS, room: MAX_CHARS };
  apps.forEach((app, i) => {
    for (const [key, raw] of declared[i].values) {
      const out = resolve(raw, declared[i], scope, 0);
      if (out) app.variables.set(key, out);
      else setMissing(app, key, [...raw.matchAll(REFERENCE)].some((m) => asked.has(m[1])) ? "no_value" : "service_reference");
    }
  });
  return { apps, databases: [] };
}

function readSource(app: FileApp, body: Fields, kind: string | undefined): void {
  const source = body.child("source");
  if (!source) return;
  app.image = source.text("image");
  const words = [...source.texts("command"), ...source.texts("args")];
  if (words.length) {
    app.startCommand = words.map(quoted).join(" ");
    app.startAs = source.has("command") ? "entrypoint" : "command";
  }
  app.branch = source.text("branch");
  const dir = source.text("rootDirectory");
  if (dir) app.baseDirectory = dir.replace(/^\/+/, "") || undefined;
  app.watchPaths = source.texts("watchPaths");
  // GitHub is known by the number of the repository, which is not an address
  if (!app.image && (kind === "GIT" || source.has("repo"))) source.notes.add(source.at("repo"), "not_carried");
  source.ignore("source", "repo");
  source.done();
}

const quoted = (word: string): string => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

interface Scope {
  ctx: ReadContext;
  shared: Map<string, string>;
  byName: Map<string, Declared>;
  left: number;
  room: number;
}

/**
 * Put the referred values in place. `${PASSWORD}` is a password the platform makes for each service; it is made here instead. Null when a part
 * is not known: an address the platform would give, or an answer the installer is asked for.
 */
function resolve(raw: string, own: Declared, scope: Scope, step: number): FileVariable | null {
  if (step > MAX_STEPS) return null;
  const secrets = new Set<string>();
  let known = true;
  const value = raw.replace(REFERENCE, (_all, name: string) => {
    if (!known || --scope.left < 0) {
      known = false;
      return "";
    }
    const self = own.values.get(name);
    const owner = self !== undefined && self !== raw ? own : scope.byName.get(scope.shared.get(name) ?? "");
    const text = owner?.values.get(name);
    if (text !== undefined && text !== raw) {
      const inner = resolve(text, owner!, scope, step + 1);
      if (inner && (scope.room -= inner.value.length) >= 0) {
        inner.secrets?.forEach((s) => secrets.add(s));
        return inner.value;
      }
    } else if (name === "PASSWORD") {
      const id = `${own.service}/PASSWORD`;
      secrets.add(id);
      return scope.ctx.secret(id);
    }
    known = false;
    return "";
  });
  if (!known) return null;
  return secrets.size ? { value, secrets: [...secrets] } : { value };
}
