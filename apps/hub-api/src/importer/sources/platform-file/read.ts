import { parse as parseYaml } from "yaml";
import { parseDotenv, type DotenvRow } from "./dotenv";
import { addDokkuValues, isDokkuReport, readDokku } from "./dokku";
import { Fields, Notes, PlatformFileError } from "./fields";
import { readFly } from "./fly";
import { parseProcfile, readHeroku } from "./heroku";
import { MAX_APPS, newApp, type FileDatabase, type FileFleet, type FileNote, type PlatformFormat, type ReadContext } from "./model";
import { readRailway } from "./railway";
import { readRender, setValue } from "./render";
import { TomlError, parseToml } from "./toml";
import { readZeabur } from "./zeabur";
import { settle, type SettledApp } from "./settle";

export interface PlatformFile {
  name: string;
  text: string;
}
export interface PlatformRead {
  format: PlatformFormat;
  apps: SettledApp[];
  databases: FileDatabase[];
  notes: FileNote[];
}

export const MAX_FILES = 20;
export const MAX_FILE_CHARS = 512 * 1024;
const MAX_NODES = 50_000;
const MAX_DEPTH = 40;
const MAX_DATABASES = 20;

const baseName = (name: string): string => name.split(/[\\/]/).pop() ?? name;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Counted after parsing: aliases and merges can make a small file large, and every reader below walks all of it. */
function assertSize(value: unknown, file: string): void {
  let left = MAX_NODES;
  const walk = (v: unknown, depth: number): void => {
    if (--left < 0 || depth > MAX_DEPTH) throw new PlatformFileError("file_too_large", file);
    if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (isPlain(v)) for (const k of Object.keys(v)) walk(v[k], depth + 1);
  };
  walk(value, 0);
}

type Syntax = "yaml" | "toml" | "json";

/** Parse, with every YAML and TOML scalar as the text that was written. What the parser says about a broken file is not passed on: it quotes it. */
function parseText(file: PlatformFile, syntax: Syntax): Record<string, unknown> {
  const name = baseName(file.name);
  let out: unknown;
  try {
    out =
      syntax === "toml" ? parseToml(file.text)
      : syntax === "json" ? JSON.parse(file.text.replace(/^\uFEFF/, ""))
      : parseYaml(file.text, { schema: "failsafe", merge: true, uniqueKeys: false /* the check compares every key with every other */, maxAliasCount: 50, logLevel: "error" });
  } catch (e) {
    if (e instanceof ReferenceError && e.message.startsWith("Excessive")) throw new PlatformFileError("file_too_large", name); // too many aliases
    const at = e instanceof TomlError ? e.line : (e as { linePos?: Array<{ line: number }> }).linePos?.[0]?.line;
    throw new PlatformFileError("file_broken", name, at);
  }
  assertSize(out, name);
  if (!isPlain(out)) throw new PlatformFileError("file_unknown", name);
  return out;
}

interface Recognised {
  format: PlatformFormat;
  /** The parsed file; absent for a file that is only text (Procfile, .env, the output of Dokku) or a program. */
  data?: Record<string, unknown>;
  code?: true;
}

/** Which platform a file belongs to: by its name, else by what is in it. */
export function recognise(file: PlatformFile): Recognised {
  const name = baseName(file.name).toLowerCase();
  if (name === "procfile") return { format: "heroku" };
  if (/^\.env(\..+)?$/.test(name) || name.endsWith(".env")) return { format: "dotenv" };
  if (/^railway\.(ts|js|mjs|py|go)$/.test(name)) return { format: "railway", code: true };
  if (/\.ya?ml$/.test(name)) {
    const data = parseText(file, "yaml");
    if (String(data.apiVersion ?? "").startsWith("zeabur.com/")) return { format: "zeabur", data };
    if (/^render\.ya?ml$/.test(name) || ["services", "databases", "projects"].some((k) => Array.isArray(data[k]))) return { format: "render", data };
  } else if (name.endsWith(".toml")) {
    const data = parseText(file, "toml");
    if (name === "railway.toml") return { format: "railway", data };
    if (/^fly[.-]?.*\.toml$/.test(name) || (typeof data.app === "string" && ["http_service", "services", "env", "build", "vm"].some((k) => k in data))) return { format: "fly", data };
    if (isPlain(data.deploy) || (isPlain(data.build) && "builder" in data.build)) return { format: "railway", data };
  } else if (name.endsWith(".json")) {
    const data = parseText(file, "json");
    if (name === "railway.json" || String(data.$schema ?? "").includes("railway")) return { format: "railway", data };
    if (name === "app.json" || "formation" in data || "buildpacks" in data) return { format: "heroku", data };
  }
  if (isDokkuReport(file.text)) return { format: "dokku" };
  throw new PlatformFileError("file_unknown", baseName(file.name));
}

/**
 * Read the files of ONE platform, with an optional `.env` for the values the platform keeps elsewhere. Nothing is written and nothing is fetched.
 * `secret` makes the values the file asks to be generated.
 */
export function readPlatformFiles(files: PlatformFile[], secret: (id: string) => string): PlatformRead {
  const notes = new Notes();
  const found = files.map((file) => {
    if (file.text.length > MAX_FILE_CHARS) throw new PlatformFileError("file_too_large", baseName(file.name));
    return { file, ...recognise(file) };
  });
  const formats = [...new Set(found.map((f) => f.format).filter((f) => f !== "dotenv"))];
  if (formats.length > 1) throw new PlatformFileError("mixed_platforms");
  const format = formats.length ? formats[0] : "dotenv";
  for (const f of found) if (f.code) notes.add(baseName(f.file.name), "code_file");

  const fleet =
    format === "dotenv" ? onlyVariables()
    : format === "dokku" ? readDokku(found.filter((f) => f.format === "dokku").map((f) => f.file.text), notes)
    : fleetOf(format, found, notes, { secret, companion: found.find((f) => baseName(f.file.name).toLowerCase() === "procfile")?.file.text });
  if (fleet.apps.length > MAX_APPS || fleet.databases.length > MAX_DATABASES) throw new PlatformFileError("file_too_large");
  const values = found
    .filter((f) => f.format === "dotenv")
    .map((f) => ({ name: baseName(f.file.name), rows: parseDotenv(f.file.text, (line) => notes.add(`${baseName(f.file.name)}:${line}`, "invalid_value")) }));
  if (format === "dokku") addDokkuValues(fleet, values, notes);
  else addValues(fleet, values.flatMap((v) => v.rows), format, notes, found.filter((f) => f.format === format && f.data).length <= 1);
  const apps = unique(fleet.apps).map((a) => settle(a, notes));
  if (!apps.length && !fleet.databases.length && !notes.list().length) throw new PlatformFileError("nothing_found");
  return { format, apps, databases: unique(fleet.databases), notes: notes.list() };
}

function fleetOf(format: PlatformFormat, found: Array<Recognised & { file: PlatformFile }>, notes: Notes, ctx: ReadContext): FileFleet {
  const out: FileFleet = { apps: [], databases: [] };
  const parsed = found.filter((f) => f.format === format && f.data);
  // a Procfile alone still says which processes there are
  if (format === "heroku" && !parsed.length && parseProcfile(ctx.companion ?? "").length) parsed.push({ format, data: {}, file: { name: "Procfile", text: "" } });
  parsed.forEach((f, i) => {
    const root = Fields.of(f.data, parsed.length > 1 ? baseName(f.file.name) : "", notes);
    if (!root) return;
    const one =
      format === "render" ? readRender(root, ctx)
      : format === "fly" ? readFly(root)
      : format === "heroku" ? readHeroku(root, ctx)
      : format === "railway" ? readRailway(root)
      : readZeabur(root, ctx);
    const tag = parsed.length > 1 ? `${i}/` : "";
    out.apps.push(...one.apps.map((a) => ({ ...a, ref: `${tag}${a.ref}`, databases: a.databases.map((d) => ({ ...d, ref: `${tag}${d.ref}` })) })));
    out.databases.push(...one.databases.map((d) => ({ ...d, ref: `${tag}${d.ref}` })));
  });
  return out;
}

/** A `.env` alone: one app built from the repository, with these variables. */
function onlyVariables(): FileFleet {
  return { apps: [newApp("service", "app", "web")], databases: [] };
}

/**
 * One app gets every variable of the `.env`, and so does every process of one Fly or Heroku app: there they share their secrets, and the file
 * does not name them. Of several apps, each gets the ones it names, and what no app names is reported.
 */
function addValues(fleet: FileFleet, rows: DotenvRow[], format: PlatformFormat, notes: Notes, oneFile: boolean): void {
  const together = fleet.apps.length === 1 || (oneFile && (format === "fly" || format === "heroku"));
  const portIsPort = format !== "fly" && format !== "zeabur"; // those two say in the file what the app listens on
  for (const { key, value } of rows) {
    const takers = together ? fleet.apps : fleet.apps.filter((a) => a.missing.has(key) || a.variables.has(key));
    // a linked database keeps the variable: the old address in the file points at the old server
    for (const app of takers) if (!app.databases.some((d) => d.key === key)) {
      setValue(app, key, value);
      if (key === "PORT" && portIsPort && app.role === "web" && /^\d{2,5}$/.test(value)) app.port = Number(value); // what the app listens on
    }
    if (!takers.length && !fleet.apps.some((a) => a.databases.some((d) => d.key === key))) notes.add(key, "dotenv_unused");
  }
}

/** Two entries with one name get different ones: the name says later whether something exists already. */
function unique<T extends { ref: string; name: string }>(rows: T[]): T[] {
  const names = new Set<string>();
  const refs = new Set<string>();
  return rows.map((row) => {
    const free = (set: Set<string>, base: string, limit: number) => {
      let out = base.slice(0, limit);
      for (let n = 2; set.has(out.toLowerCase()); n++) out = `${base.slice(0, limit - 4)}-${n}`;
      set.add(out.toLowerCase());
      return out;
    };
    return { ...row, name: free(names, row.name.replace(/\s+/g, " ").trim() || "app", 60), ref: free(refs, row.ref, 200) };
  });
}
