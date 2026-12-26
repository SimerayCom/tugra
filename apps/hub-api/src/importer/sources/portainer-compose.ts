import { posix } from "node:path";
import { parse, stringify } from "yaml";
import { isSensitivePath } from "../../deploy/compose-safety";
import { tenantNameProblem } from "../../deploy/reserved-names";
import { MAX_CONFIG_FILE_BYTES, MAX_SERVICE_COMPOSE_BYTES, tokenizeVars } from "../import-service-map";
import { VOLUME_NAME_RE } from "../migration-volume";
import { why, type ReasonParams, type Unmapped } from "../reason";

/**
 * Pure: the compose file of one Portainer stack, rewritten so that it means the same outside Portainer. Portainer keeps the stack's
 * variables beside the file (`stack.env`), runs relative paths from its own data folder and lets a container be reached by its
 * `container_name`; none of that exists on the target, so each is written into the compose itself. What cannot be written is reported
 * as a fixed reason. No variable VALUE is ever put into the compose, a note or a reason: names only.
 */

export interface PathStat {
  dir: boolean;
  size: number;
}

/** One mount of a source container, as `docker ps` reports it. */
export interface SourceMount {
  type: string;
  /** The docker volume name (type `volume`). */
  name?: string;
  /** The path on the source server. */
  source?: string;
  destination: string;
  /** Whether a mounted path is a file or a folder, when the container said so. */
  stat?: PathStat;
}

/** A source container of the stack, by its compose service. */
export interface SourceMember {
  containerId: string;
  mounts: SourceMount[];
}

export interface StackComposeContext {
  /** The names of the stack's variables in Portainer. */
  envNames: ReadonlySet<string>;
  /** Used to JUDGE a published port written with a variable; a value never leaves this function. */
  envValue?: (name: string) => string | undefined;
  members: ReadonlyMap<string, SourceMember>;
}

export type StackNote = Unmapped & { level: "warn" | "info" };

export interface StackCompose {
  compose: string;
  notes: StackNote[];
  /** Variables the file reads that have no value in Portainer: compose reads them as empty, and so does the copy. */
  emptyVars: string[];
  /** Config files bound from the source server: `path` is the relative name the compose now uses, the rest says where to read it. */
  files: Array<{ path: string; service: string; containerId: string; target: string; /** Never read: it stays a file that is missing, and so it stops the stack. */ unread?: true }>;
  /** Compose volume key -> docker volume name on the source (named volumes a container mounts). */
  sourceVolumes: Record<string, string>;
  /** Variable name in the compose -> the stack's own name for it, where that is no name compose can refer to (`discovery.type`). */
  aliases: Record<string, string>;
  /** Every variable name the compose refers to. */
  refs: string[];
  /** The services of the file; absent when it could not be read as a compose document. */
  services?: string[];
}

/** The stack cannot be moved at all: a fixed reason. */
export interface StackRefusal {
  refused: Unmapped;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A bind whose target is a FILE, told by its name (a directory such as `conf.d` never matches). Only for a path no container described. */
const FILE_TARGET_RE = /\.(conf|cnf|cfg|config|ini|json|ya?ml|toml|env|xml|properties|sh|sql|crt|cer|pem|key|txt|html?|php|js|mjs|py|rb|lua|rules|list|acl|htpasswd|template|tmpl)$/i;
const MAX_FILES = 16;
/** The name Docker gives a volume nobody named. */
export const ANONYMOUS_VOLUME_RE = /^[0-9a-f]{64}$/;
const MOUNT_PATH_RE = /^\/[A-Za-z0-9._@+=,/-]{1,299}$/;

/** Folders people keep their stacks in. The gate refuses them as a mount, so a folder there becomes a volume and a single config file is read from the container. */
const OWN_FOLDER_RE = /^\/(?:opt|srv|home)\/(?!.*\/\.)/;
/** An absolute host path a stack's own file may be at: never a system file, a hidden one (`~/.ssh`) or a socket. */
const ownFilePath = (raw: string): boolean => {
  const p = cleanPath(raw.replace(/\/{2,}/g, "/"));
  return !p.endsWith(".sock") && (OWN_FOLDER_RE.test(p) || !isSensitivePath(raw));
};

/** `source:target:mode` in its parts; a `:` inside `${VAR:-default}` does not divide. */
function splitMount(s: string): string[] {
  const parts = [""];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "$" && s[i + 1] === "{") depth++;
    else if (s[i] === "}" && depth > 0) depth--;
    if (s[i] === ":" && depth === 0) parts.push("");
    else parts[parts.length - 1] += s[i];
  }
  return parts;
}

/** Calls `see` for every variable `s` refers to, also inside a default. */
function eachRef(s: string, see: (name: string, op?: string) => void): void {
  for (const t of tokenizeVars(s)) {
    if (t.t !== "ref") continue;
    see(t.name!, t.op);
    if (t.arg) eachRef(t.arg, see);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const cleanPath = (p: string): string => posix.normalize(p).replace(/(.)\/+$/, "$1");

/** The ports of the host Tugra's own proxy listens on. */
const PROXY_PORTS = new Set([80, 443]);

/** The published host range of one `ports:` entry, or null when the entry publishes no fixed host port. `text` is already resolved. */
export function publishedRange(entry: unknown, resolve: (s: string) => string = (s) => s): [number, number] | null {
  let host = "";
  if (typeof entry === "string") {
    const s = resolve(entry).trim().replace(/\/(tcp|udp|sctp)$/i, "").replace(/^\[[^\]]*\]:/, "");
    const parts = s.split(":");
    if (parts.length < 2) return null;
    host = parts[parts.length - 2];
  } else if (isObj(entry) && (typeof entry.published === "string" || typeof entry.published === "number")) {
    host = resolve(String(entry.published)).trim();
  }
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(host);
  if (!m) return null;
  const from = Number(m[1]);
  return [from, m[2] ? Number(m[2]) : from];
}

/** Resolve the variables of a short string with the stack's values (to judge it, never to write it). */
export function resolveWith(value: ((name: string) => string | undefined) | undefined): (s: string) => string {
  const one = (s: string): string =>
    tokenizeVars(s)
      .map((t) => {
        if (t.t === "lit") return t.text ?? "";
        const v = value?.(t.name!);
        if (t.op === ":-" || t.op === "-") return v === undefined || (v === "" && t.op === ":-") ? one(t.arg ?? "") : v;
        return v ?? "";
      })
      .join("");
  return one;
}

/** `service` answers to `name` on every network it is on. False when it has no network a name could be given on. */
function addAlias(def: Record<string, unknown>, name: string): boolean {
  if (def.network_mode !== undefined) return false;
  const nets: Record<string, unknown> = {};
  if (Array.isArray(def.networks)) for (const n of def.networks) nets[String(n)] = null;
  else if (isObj(def.networks)) Object.assign(nets, def.networks);
  if (Object.keys(nets).length === 0) nets.default = null;
  for (const [key, raw] of Object.entries(nets)) {
    const conf = isObj(raw) ? raw : {};
    const have = Array.isArray(conf.aliases) ? conf.aliases : [];
    nets[key] = { ...conf, aliases: have.includes(name) ? have : [...have, name] };
  }
  def.networks = nets;
  return true;
}

/** The service's `environment` as name -> compose text (null = "take it from the stack"); undefined when it has a shape we do not read. */
function readEnvironment(raw: unknown): Map<string, unknown> | undefined {
  const out = new Map<string, unknown>();
  if (raw === undefined || raw === null) return out;
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (typeof e !== "string") return undefined;
      const eq = e.indexOf("=");
      out.set(eq < 0 ? e : e.slice(0, eq), eq < 0 ? null : e.slice(eq + 1));
    }
    return out;
  }
  if (!isObj(raw)) return undefined;
  for (const [k, v] of Object.entries(raw)) out.set(k, v);
  return out;
}

const envFilePaths = (raw: unknown): string[] =>
  (Array.isArray(raw) ? raw : [raw]).map((e) => (typeof e === "string" ? e : isObj(e) && typeof e.path === "string" ? e.path : "")).filter(Boolean);

/** A volume key the data step can address, unique among `taken`. */
function volumeKey(key: string, taken: ReadonlySet<string>): string {
  const base = key.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 38) || "data";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

export function prepareStackCompose(raw: string, ctx: StackComposeContext): StackCompose | StackRefusal {
  const untouched: StackCompose = { compose: raw, notes: [], emptyVars: [], files: [], sourceVolumes: {}, aliases: {}, refs: [] };
  // A file the shared transform refuses (too large, not a compose document) is handed over as it is: the refusal and its text are one place.
  if (Buffer.byteLength(raw, "utf8") > MAX_SERVICE_COMPOSE_BYTES) return untouched;
  let doc: unknown;
  try {
    doc = parse(raw, { merge: true, maxAliasCount: 50 });
  } catch {
    return untouched;
  }
  if (!isObj(doc) || !isObj(doc.services)) return untouched;
  const services: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [name, def] of Object.entries(doc.services)) {
    if (!isObj(def)) return untouched;
    services[name] = structuredClone(def);
  }

  if (doc.include !== undefined || Object.values(services).some((d) => isObj(d.extends) && d.extends.file !== undefined)) return { refused: { field: "include", ...why("portainer_compose_include") } };
  for (const top of [doc.configs, doc.secrets]) {
    if (isObj(top) && Object.values(top).some((c) => isObj(c) && c.file !== undefined)) return { refused: { field: "configs", ...why("portainer_compose_files") } };
  }
  const builds = Object.entries(services).filter(([, d]) => d.build !== undefined && typeof d.image !== "string").map(([n]) => n).sort();
  if (builds.length) return { refused: { field: "build", ...why("portainer_build", { services: builds.slice(0, 10).join(", ") }) } };

  const notes: StackNote[] = [];
  const files: StackCompose["files"] = [];
  const resolve = resolveWith(ctx.envValue);

  const mountAt = (service: string, target: string): SourceMount | undefined => {
    const at = cleanPath(resolve(target) || "/");
    return ctx.members.get(service)?.mounts.find((m) => cleanPath(m.destination) === at);
  };

  // A mount whose source is written with a variable is read as what it is: a volume the file declares, or the folder Docker says is mounted there.
  // Its path may hold a variable's value, so it is never written out: the folder becomes a named volume and the notes show the file's own words.
  const declared = isObj(doc.volumes) ? doc.volumes : {};
  const written = new Map<string, string>(); // folder or file on the source server -> how the file writes it
  for (const [name, def] of Object.entries(services)) {
    if (!Array.isArray(def.volumes)) continue;
    def.volumes = def.volumes.map((entry) => {
      const parts = typeof entry === "string" ? splitMount(entry) : [];
      const source = typeof entry === "string" ? (parts.length > 1 ? parts[0] : "") : isObj(entry) && typeof entry.source === "string" ? entry.source : "";
      if (!source.includes("$")) return entry;
      const mount = mountAt(name, typeof entry === "string" ? parts[1] : String((entry as { target?: unknown }).target ?? ""));
      const volume = resolve(source);
      const bound = mount?.type === "bind" && mount.source?.startsWith("/") ? cleanPath(mount.source) : "";
      const real = Object.hasOwn(declared, volume) ? volume : bound && ownFilePath(bound) ? bound : "";
      if (!real) return entry; // the gate refuses a source it cannot read
      if (real === bound) written.set(real, source);
      return typeof entry === "string" ? [real, ...parts.slice(1)].join(":") : { ...(entry as object), source: real };
    });
  }

  // Volume keys the data step cannot address (upper case, a dot) get one it can; the source volume is found by container and path.
  const used = new Set<string>();
  for (const def of Object.values(services)) for (const v of Array.isArray(def.volumes) ? def.volumes : []) {
    const src = typeof v === "string" ? (splitMount(v).length > 1 ? splitMount(v)[0] : "") : isObj(v) && (v.type === undefined || v.type === "volume") && typeof v.source === "string" ? v.source : "";
    if (/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(src)) used.add(src);
  }
  const renamed = new Map<string, string>();
  const taken = new Set([...used].filter((k) => VOLUME_NAME_RE.test(k)));
  for (const k of [...used].sort()) {
    if (VOLUME_NAME_RE.test(k)) continue;
    const to = volumeKey(k, taken);
    taken.add(to);
    renamed.set(k, to);
    notes.push({ field: `volume:${to}`, level: "info", ...why("portainer_volume_renamed", { name: k }) });
  }

  const serviceNames = new Set(Object.keys(services).map((n) => n.toLowerCase()));
  const sourceVolumes: Record<string, string> = Object.create(null);
  const folders = new Map<string, string>(); // folder on the source server -> volume key
  const copied = new Set<string>(); // every folder that becomes a volume, here or in the shared transform
  const carried = new Set<string>(); // every file that becomes a config file of the app
  const shown = (path: string): string => written.get(path) ?? path;

  // `discovery.type` is a variable a container can have and compose cannot refer to: the compose refers to it under a name it can.
  const aliases = new Map<string, string>(); // the stack's name -> the compose's
  const names = new Set(ctx.envNames);
  eachRef(stringify(doc), (n) => names.add(n));
  const refName = (k: string): string => {
    if (ENV_NAME_RE.test(k)) return k;
    let alias = aliases.get(k);
    if (alias) return alias;
    const base = k.toUpperCase().replace(/[^A-Z0-9_]/g, "_").replace(/^(?=\d|$)/, "_");
    alias = base;
    for (let n = 2; names.has(alias); n++) alias = `${base}_${n}`;
    names.add(alias);
    aliases.set(k, alias);
    return alias;
  };

  for (const name of Object.keys(services).sort()) {
    const def = services[name];
    const member = ctx.members.get(name);

    if (def.build !== undefined) {
      delete def.build;
      notes.push({ field: `${name}.build`, level: "warn", ...why("portainer_build_image") });
    }

    // Variables: `stack.env` is the stack's own variables, so the service names them itself; any other env file is a file nobody can read.
    const env = readEnvironment(def.environment);
    if (def.env_file !== undefined) {
      const paths = envFilePaths(def.env_file);
      const other = paths.filter((p) => posix.normalize(p) !== "stack.env");
      if (env && paths.some((p) => posix.normalize(p) === "stack.env")) {
        for (const k of [...ctx.envNames].sort()) if (!env.has(k)) env.set(k, null);
      }
      if (other.length) notes.push({ field: `${name}.env_file`, level: "warn", ...why("portainer_env_file", { files: other.slice(0, 5).join(", ") }) });
      delete def.env_file;
    }
    if (env) {
      const out: Record<string, unknown> = Object.create(null);
      // a name with no value is taken from the stack's variables; one the stack does not have is not set at all
      for (const [k, v] of env) if (v !== null && v !== undefined) out[k] = v;
        else if (ctx.envNames.has(k)) out[k] = `\${${refName(k)}}`;
      if (Object.keys(out).length) def.environment = { ...out };
      else delete def.environment;
    }

    // The name other containers may use for this one stays a name on the stack's networks.
    if (def.container_name !== undefined) {
      const cn = typeof def.container_name === "string" ? def.container_name : "";
      delete def.container_name;
      const free = cn !== "" && !cn.includes("$") && tenantNameProblem(cn) === null && (cn.toLowerCase() === name.toLowerCase() || !serviceNames.has(cn.toLowerCase()));
      if (free && addAlias(def, cn)) notes.push({ field: `${name}.container_name`, level: "info", ...why("portainer_container_name") });
      else notes.push({ field: `${name}.container_name`, level: "warn", ...why("portainer_container_name_lost") });
    }

    // Ports: kept, except the ones Tugra's own proxy listens on.
    if (Array.isArray(def.ports)) {
      const kept = def.ports.map((p) => (typeof p === "number" ? String(p) : p)).filter((p) => {
        const r = publishedRange(p, resolve);
        const clash = r ? [...PROXY_PORTS].filter((x) => x >= r[0] && x <= r[1]) : [];
        if (clash.length) notes.push({ field: `${name}.ports`, level: "warn", ...why("portainer_proxy_port", { port: clash.join(", ") }) });
        return clash.length === 0;
      });
      if (kept.length) def.ports = kept;
      else delete def.ports;
    }

    // Volumes: relative paths are Portainer's own folder on the source server, so they become the real path a container mounts.
    const mountsAt = new Set<string>(); // where the service mounts something the compose names
    const nameless = (member?.mounts ?? []).filter((m) => m.type === "volume" && ANONYMOUS_VOLUME_RE.test(m.name ?? ""));
    const unnamed = new Set(nameless.filter((m) => MOUNT_PATH_RE.test(m.destination)).map((m) => cleanPath(m.destination)));
    const targets = new Map<string, string>(); // a path without a name for its volume -> how the file writes it
    if (Array.isArray(def.volumes)) {
      def.volumes = def.volumes.flatMap((entry) => {
        const short = typeof entry === "string";
        if (!short && !isObj(entry)) return [entry];
        const parts = short ? splitMount(entry) : [];
        const bare = short ? parts.length < 2 : (entry.type === "volume" || entry.type === undefined) && !entry.source;
        const source = short ? parts[0] : typeof entry.source === "string" ? entry.source : "";
        const target = short ? (parts[1] ?? parts[0]) : typeof entry.target === "string" ? entry.target : "";
        const at = cleanPath(resolve(target) || "/");
        if (bare) targets.set(at, target);
        if (bare) return unnamed.has(at) ? [] : [entry]; // named below, with its data
        mountsAt.add(at);
        const set = (to: string): unknown => (short ? [to, ...parts.slice(1)].join(":") : { ...entry, source: to });
        const mount = mountAt(name, target);
        if (used.has(source)) {
          const key = renamed.get(source) ?? source;
          if (mount?.type === "volume" && mount.name) sourceVolumes[key] = mount.name;
          return [set(key)];
        }
        const relative = /^(\.|~)/.test(source);
        const absolute = source.startsWith("/");
        if (!relative && !absolute) return [entry]; // written with a variable no container explains: the shared transform and its gate judge it
        if (absolute && !ownFilePath(source)) return [entry];
        if (member && (mount?.stat ? !mount.stat.dir : FILE_TARGET_RE.test(at))) {
          // A file the app may need is never left out quietly: one that cannot be carried stays missing, and that stops the stack.
          const tooLarge = !!mount?.stat && mount.stat.size > MAX_CONFIG_FILE_BYTES;
          const readOnly = short ? (parts[2] ?? "").split(",").includes("ro") : entry.read_only === true;
          const tooMany = files.length >= MAX_FILES;
          const code = tooLarge ? "portainer_file_too_large" : tooMany ? "portainer_too_many_files" : readOnly ? undefined : "portainer_file_read_only";
          const params: ReasonParams = { path: target };
          if (code === "portainer_too_many_files") params.max = MAX_FILES;
          if (code) notes.push({ field: `${name}.volumes`, level: "warn", ...why(code, params) });
          const path = `./files/${files.length + 1}-${posix.basename(target).replace(/[^A-Za-z0-9._-]+/g, "-")}`;
          files.push({ path, service: name, containerId: member.containerId, target: at, ...(tooLarge || tooMany ? { unread: true } : {}) });
          const from = absolute ? cleanPath(source) : mount?.type === "bind" && mount.source?.startsWith("/") ? cleanPath(mount.source) : "";
          if (from) carried.add(from);
          return [set(path)];
        }
        if (!member && FILE_TARGET_RE.test(at)) return [entry]; // a file nobody can read: it blocks the stack, it never becomes a volume
        const folder = relative && mount?.type === "bind" && mount.source?.startsWith("/") ? cleanPath(mount.source) : absolute ? cleanPath(source) : "";
        if (!folder) return [entry];
        copied.add(folder);
        if (!OWN_FOLDER_RE.test(folder) && !written.has(folder)) return [set(folder)]; // the shared transform makes a volume of it, or its gate refuses it
        const key = folders.get(folder) ?? volumeKey(`${name}-${posix.basename(target)}`, taken);
        if (!folders.has(folder)) {
          folders.set(folder, key);
          taken.add(key);
          notes.push({ field: `volume:${key}`, level: "warn", ...why("portainer_folder_volume", { path: shown(folder) }) });
        }
        return [short ? set(key) : { type: "volume", source: key, target, ...(entry.read_only === true ? { read_only: true } : {}) }];
      });
    }
    // A volume nobody named (the image declares it, or the compose gives only a path) holds data like any other: it gets a name.
    for (const m of member?.mounts ?? []) {
      const at = cleanPath(m.destination);
      if (!unnamed.has(at) || mountsAt.has(at) || m.type !== "volume") continue;
      const to = targets.get(at) ?? at;
      const key = volumeKey(`${name}-${posix.basename(to)}`, taken);
      taken.add(key);
      sourceVolumes[key] = m.name!;
      def.volumes = [...(Array.isArray(def.volumes) ? def.volumes : []), `${key}:${to}`];
      notes.push({ field: `volume:${key}`, level: "info", ...why("portainer_unnamed_volume", { path: to }) });
    }
    for (const m of nameless) {
      const at = cleanPath(m.destination);
      if (!unnamed.has(at) && !mountsAt.has(at)) notes.push({ field: `${name}.volumes`, level: "warn", ...why("portainer_unnamed_volume_left", { path: targets.get(at) ?? at }) });
    }
    if (Array.isArray(def.volumes) && def.volumes.length === 0) delete def.volumes;
  }

  // Two mounts of one folder are one volume; a folder and a folder inside it are two copies, and what one gets the other no longer sees.
  const parentOf = (path: string): string | undefined => [...copied].sort().reverse().find((p) => path.startsWith(`${p}/`));
  for (const [paths, code] of [[copied, "portainer_nested_folder"], [carried, "portainer_file_in_folder"]] as const) {
    for (const path of [...paths].sort()) {
      const parent = parentOf(path);
      if (parent) notes.push({ field: "volumes", level: "warn", ...why(code, { path: shown(path), parent: shown(parent) }) });
    }
  }

  const top: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k === "services" || k === "name") continue; // the project name is Tugra's own on the target
    top[k] = k === "volumes" && isObj(v) ? Object.fromEntries(Object.entries(v).map(([key, conf]) => [renamed.get(key) ?? key, conf])) : v;
  }
  const compose = stringify({ ...top, services: { ...services } }, { lineWidth: 0 });

  const emptyVars = new Set<string>();
  const refs = new Set<string>();
  const filled = new Set([...ctx.envNames, ...aliases.values()]);
  eachRef(compose, (name, op) => {
    refs.add(name);
    const hasDefault = op === ":-" || op === "-" || op === ":+" || op === "+";
    if (!hasDefault && !filled.has(name)) emptyVars.add(name);
  });
  const empty = [...emptyVars].sort();
  if (empty.length) notes.push({ field: "environment", level: "info", ...why("portainer_empty_variables", { names: empty.slice(0, 10).join(", ") }) });

  return { compose, notes, emptyVars: empty, files, sourceVolumes, aliases: Object.fromEntries([...aliases].map(([name, alias]) => [alias, name])), refs: [...refs].sort(), services: Object.keys(services) };
}
