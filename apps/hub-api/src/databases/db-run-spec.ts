/**
 * The run spec of a database container: what the SOURCE's container was started with (command, entrypoint, env, user, health check, read-only
 * mounts), recorded by an in-place takeover and used whenever Tugra (re)creates that container, so a move changes nothing the database runs with.
 *
 * Why it exists: Tugra's own run line only knows the flags its record can express. Coolify starts Redis with `--appendonly yes`; a Redis started
 * without it on Coolify's data directory loads only the (older) RDB and then rewrites it: silent data loss. The container therefore runs exactly
 * what Coolify's ran. Leaf module (no imports from the takeover or the importer).
 *
 * Secrets: the host script prints every value base64-encoded; the hub parses them into memory and the database service stores the spec encrypted
 * (like the credentials). Nothing here logs, throws or returns a value in a message: a difference is a list of NAMES (flag names, variable names).
 */
import { isReservedName } from "../deploy/reserved-names";
import { createHash } from "node:crypto";

export const SPEC_MARK = "TUGRA_DBSPEC";

/** Healthcheck of a container (durations in nanoseconds, as docker reports them). */
export interface DbRunHealth {
  test: string[];
  interval?: number;
  timeout?: number;
  startPeriod?: number;
  retries?: number;
}

export interface DbRunMount {
  type: "bind" | "volume";
  source: string;
  destination: string;
  /** Writable bind of a file or directory that is not the data (Coolify's TLS certificate and key, a file storage): the same host path, writable as on Coolify. Absent = read-only. */
  rw?: true;
}

/**
 * How the container runs beyond its command (`HostConfig`): only what differs from what docker gives a container with no such flag. Every field is
 * reproduced with its `docker run` flag. A setting docker run cannot reproduce here is named in `unsupported` and the spec is never applied.
 */
export interface DbRunHost {
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  sysctls?: Record<string, string>;
  /** `host:container:permissions` */
  devices?: string[];
  ulimits?: Array<{ name: string; soft: number; hard: number }>;
  shmSize?: number;
  init?: true;
  privileged?: true;
  readOnly?: true;
  oomKillDisable?: true;
  dns?: string[];
  dnsSearch?: string[];
  dnsOptions?: string[];
  /** `host:ip` */
  extraHosts?: string[];
  hostname?: string;
  cpusetCpus?: string;
  cpusetMems?: string;
  cpuShares?: number;
  nanoCpus?: number;
  cpuQuota?: number;
  cpuPeriod?: number;
  memory?: number;
  memorySwap?: number;
  memoryReservation?: number;
  memorySwappiness?: number;
  pidsLimit?: number;
  /** A log driver that is not docker's default `json-file` (Coolify's fluentd log drain), with its options. */
  log?: { type: string; opts: Record<string, string> };
  /** path -> mount options */
  tmpfs?: Record<string, string>;
  /** Settings this read found that a `docker run` here cannot reproduce (a fixed IP, GPUs, a shared namespace): names only. */
  unsupported?: string[];
}

export interface DbRunSpec {
  v: 1;
  /** The image reference the source container ran: the spec applies only to a database that runs this same image. */
  image: string;
  /** The entrypoint and command the container ran with, when they are not the image's own (both, never one: a docker entrypoint override clears the image's command). */
  exec?: { entrypoint: string[]; cmd: string[] };
  /** `KEY=value` of every variable the container had that its image does not set itself. */
  env: string[];
  user?: string;
  workdir?: string;
  /** Absent = the image's own check. */
  health?: DbRunHealth | "none";
  /** Mounts of the source container that are not its data: read-only ones (config files, the CA) and writable binds (TLS certificate and key, file storages). */
  mounts?: DbRunMount[];
  /** How it runs beyond the command (limits, ulimits, capabilities, shm, init, log driver, ...). Absent on a spec recorded before this was read. */
  host?: DbRunHost;
}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}=/;
const VOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const PATH_RE = /^\/[\x21-\x7e]{0,500}$/;
const MAX_ITEMS = 200;
const MAX_ARG = 16 * 1024;
const MAX_BYTES = 128 * 1024;
const NO_NUL = (v: string): boolean => !v.includes("\u0000");

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * The same image, spelled the same way docker would (the default registry and the implicit `latest` do not make two images different).
 * A record pinned to the exact image (`repo:tag@sha256:...`) is the same image as the container that runs `repo:tag`: the digest is
 * what the pin adds, never a difference. When both sides carry a digest they must agree.
 */
export const sameImageRef = (a: string, b: string): boolean => {
  const [ra, da] = splitDigest(normImage(a));
  const [rb, db] = splitDigest(normImage(b));
  return ra === rb && (da === null || db === null || da === db);
};
function splitDigest(ref: string): [string, string | null] {
  const at = ref.indexOf("@");
  return at < 0 ? [ref, null] : [ref.slice(0, at), ref.slice(at + 1)];
}
function normImage(ref: string): string {
  let r = ref.trim().toLowerCase().replace(/^docker\.io\//, "").replace(/^library\//, "");
  if (!r.includes("@") && !/:[^/]+$/.test(r)) r += ":latest";
  if (r.includes("@")) {
    const [repo, digest] = [r.slice(0, r.indexOf("@")), r.slice(r.indexOf("@"))];
    return /:[^/]+$/.test(repo) ? r : `${repo}:latest${digest}`;
  }
  return r;
}

// ───────────────────────────── read (host script) ─────────────────────────────

/** A container to read: its recorded id with the name and image it had when recorded (it is read only while it still has them). */
export interface SpecTarget {
  id: string;
  name: string;
  image: string;
}

/** A container read by NAME (Tugra's own, just created): checked against its name only; its read is keyed by the name. */
export interface SpecNameTarget {
  name: string;
}

const SPEC_TEMPLATE = '{"Image":{{json .Config.Image}},"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}},"Env":{{json .Config.Env}},"User":{{json .Config.User}},"WorkingDir":{{json .Config.WorkingDir}},"Healthcheck":{{json .Config.Healthcheck}}}';
/**
 * The same fields of an IMAGE's config, without `Image`: an image's config has no such field in newer docker (its CLI then fails the whole
 * template and prints nothing), and the image's own name is never used, only what it bakes in.
 */
const IMAGE_TEMPLATE = '{"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}},"Env":{{json .Config.Env}},"User":{{json .Config.User}},"WorkingDir":{{json .Config.WorkingDir}},"Healthcheck":{{json .Config.Healthcheck}}}';
/** A container's run settings beyond its Config (no image has them): its HostConfig, its hostname and id (a hostname docker gave it is its id's first 12), and its networks' fixed addresses. */
export const HOST_TEMPLATE = '{"Id":{{json .Id}},"Hostname":{{json .Config.Hostname}},"Host":{{json .HostConfig}},"Networks":{{json .NetworkSettings.Networks}}}';

/**
 * Per recorded container: the `Config` fields that decide what it runs (command, entrypoint, env, user, working directory, health check), the
 * same fields of its IMAGE (so only what the container adds is kept) and its mounts. Values are base64 on one line. Read-only: `docker inspect` only.
 */
export function buildDbRunSpecReadScript(targets: readonly (SpecTarget | SpecNameTarget)[]): string {
  for (const t of targets) {
    if ("id" in t ? !HEX64.test(t.id) || !REF_RE.test(t.name) || !IMAGE_RE.test(t.image) : !REF_RE.test(t.name)) throw new Error("db-spec: invalid recorded container");
  }
  return [
    "set -u",
    "b64() { printf %s \"$1\" | base64 | tr -d '\\n'; }",
    // $1 = the ref the lines are keyed by (the recorded id, or the name), $2 = the name, $3 = the image ("" = the name alone is checked)
    "read_one() {",
    `  cur="$(docker inspect -f '{{.Name}}|{{.Config.Image}}' "$1" 2>/dev/null)" || { printf '${SPEC_MARK}|%s|absent\\n' "$1"; return; }`,
    `  if [ -n "$3" ]; then [ "$cur" = "/$2|$3" ]; else [ "\${cur%%|*}" = "/$2" ]; fi || { printf '${SPEC_MARK}|%s|changed\\n' "$1"; return; }`,
    `  printf '${SPEC_MARK}|%s|present\\n' "$1"`,
    `  printf '${SPEC_MARK}|%s|ctr|%s\\n' "$1" "$(b64 "$(docker inspect -f '${SPEC_TEMPLATE}' "$1" 2>/dev/null)")"`,
    `  printf '${SPEC_MARK}|%s|host|%s\\n' "$1" "$(b64 "$(docker inspect -f '${HOST_TEMPLATE}' "$1" 2>/dev/null)")"`,
    `  iid="$(docker inspect -f '{{.Image}}' "$1" 2>/dev/null)"`,
    // the id of the image the container RUNS (a tag moves on; an id does not)
    `  printf '${SPEC_MARK}|%s|iid|%s\\n' "$1" "$iid"`,
    `  printf '${SPEC_MARK}|%s|img|%s\\n' "$1" "$(b64 "$(docker image inspect -f '${IMAGE_TEMPLATE}' "$iid" 2>/dev/null)")"`,
    `  docker inspect -f '{{range .Mounts}}mount|{{with index . "Type"}}{{.}}{{end}}|{{with index . "Name"}}{{.}}{{end}}|{{.Source}}|{{.Destination}}|{{.RW}}{{"\\n"}}{{end}}' "$1" 2>/dev/null | while IFS= read -r l; do [ -n "$l" ] && printf '${SPEC_MARK}|%s|%s\\n' "$1" "$l"; done`,
    "}",
    ...targets.map((t) => ("id" in t ? `read_one ${shq(t.id)} ${shq(t.name)} ${shq(t.image)}` : `read_one ${shq(t.name)} ${shq(t.name)} ''`)),
    "",
  ].join("\n");
}

/** What the host said about one container. Holds values (env, command): keep it in memory only. */
export interface SpecRead {
  state: "present" | "absent" | "changed";
  /** The id of the image the container runs (`sha256:<64 hex>`); absent when the host did not report one. */
  imageId?: string;
  ctr?: unknown;
  img?: unknown;
  host?: unknown;
  mounts: Array<{ type: string; name: string; source: string; destination: string; rw: boolean }>;
}

/** Parse the read output keyed by container id. `null` for a cut output; an id without a line is absent from the map (never a spec). */
export function parseDbRunSpecRead(out: string, ids: readonly string[]): Map<string, SpecRead> | null {
  if (out.includes("…(truncated)")) return null;
  const want = new Set(ids);
  const res = new Map<string, SpecRead>();
  const dec = (v: string): unknown => {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(v) || v.length > MAX_BYTES * 2) return undefined;
    try {
      return JSON.parse(Buffer.from(v, "base64").toString("utf8"));
    } catch {
      return undefined;
    }
  };
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] !== SPEC_MARK || f.length < 3 || !want.has(f[1])) continue;
    const id = f[1];
    if ((f[2] === "absent" || f[2] === "changed" || f[2] === "present") && f.length === 3) {
      res.set(id, { state: f[2], mounts: [] });
      continue;
    }
    const cur = res.get(id);
    if (!cur || cur.state !== "present") continue;
    if (f[2] === "iid" && f.length === 4) {
      if (/^sha256:[0-9a-f]{64}$/.test(f[3])) cur.imageId = f[3];
    } else if ((f[2] === "ctr" || f[2] === "img" || f[2] === "host") && f.length === 4) {
      const v = dec(f[3]);
      if (v !== undefined) cur[f[2]] = v;
    } else if (f[2] === "mount" && f.length === 8 && (f[7] === "true" || f[7] === "false")) {
      cur.mounts.push({ type: f[3], name: f[4], source: f[5], destination: f[6], rw: f[7] === "true" });
    }
  }
  return res;
}

// ───────────────────────────── the spec a read means ─────────────────────────────

interface RawConfig {
  image: string;
  entrypoint: string[];
  cmd: string[];
  env: string[];
  user: string;
  workdir: string;
  health: DbRunHealth | "none" | null;
}

const strList = (v: unknown): string[] | null => {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ITEMS) return null;
  return v.every((x) => typeof x === "string" && x.length <= MAX_ARG && NO_NUL(x)) ? (v as string[]) : null;
};
const optStr = (v: unknown): string | null => (v === null || v === undefined ? "" : typeof v === "string" && v.length <= 4096 && NO_NUL(v) ? v : null);
const optNum = (v: unknown): number | undefined | null => (v === null || v === undefined ? undefined : typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 2 ** 53 ? v : null);

function rawOf(v: unknown): RawConfig | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const entrypoint = strList(o.Entrypoint);
  const cmd = strList(o.Cmd);
  const env = strList(o.Env);
  const user = optStr(o.User);
  const workdir = optStr(o.WorkingDir);
  const image = optStr(o.Image);
  if (!entrypoint || !cmd || !env || user === null || workdir === null || image === null) return null;
  let health: RawConfig["health"] = null;
  const h = o.Healthcheck;
  if (h && typeof h === "object") {
    const hc = h as Record<string, unknown>;
    const test = strList(hc.Test);
    const interval = optNum(hc.Interval);
    const timeout = optNum(hc.Timeout);
    const startPeriod = optNum(hc.StartPeriod);
    const retries = optNum(hc.Retries);
    if (!test || interval === null || timeout === null || startPeriod === null || retries === null) return null;
    if (test.length === 1 && test[0] === "NONE") health = "none";
    else if (test.length > 0) health = { test, ...(interval ? { interval } : {}), ...(timeout ? { timeout } : {}), ...(startPeriod ? { startPeriod } : {}), ...(retries ? { retries } : {}) };
  }
  return { image, entrypoint, cmd, env, user, workdir, health };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** docker's default `/dev/shm` of a container started without `--shm-size` (64 MiB). */
const DEFAULT_SHM = 64 * 1024 * 1024;
const FLAG_VAL_RE = /^[\x21-\x7e]{1,512}$/;
const SAFE_KEY_RE = /^[A-Za-z0-9_.\/-]{1,128}$/;
const intOf = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && Math.abs(v) < 2 ** 53 ? v : null);
const words = (v: unknown, re = FLAG_VAL_RE): string[] | null => {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v) || v.length > 64) return null;
  return v.every((x) => typeof x === "string" && re.test(x)) ? [...(v as string[])].sort() : null;
};
const strMap = (v: unknown, valRe = /^[\x20-\x7e]{0,512}$/): Record<string, string> | null => {
  if (v === null || v === undefined) return {};
  if (typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!SAFE_KEY_RE.test(k) || typeof x !== "string" || !valRe.test(x)) return null;
    out[k] = x;
  }
  return out;
};

/**
 * What a container's HostConfig says it runs with, beyond docker's defaults, in the spec's own shape. `null` = the host's answer is not one this
 * can trust (a value that is no plain word, a field of the wrong type): the spec is then `invalid`, never applied half. Things a `docker run` here
 * cannot reproduce (a fixed IP on a network, GPUs, a namespace shared with the host or another container) are named in `unsupported`.
 */
export function hostOfRead(v: unknown): DbRunHost | null {
  if (!v || typeof v !== "object") return null;
  const top = v as Record<string, unknown>;
  const h = top.Host;
  if (!h || typeof h !== "object") return null;
  const o = h as Record<string, unknown>;
  const out: DbRunHost = {};
  const unsupported: string[] = [];
  const list = (key: string, field: "capAdd" | "capDrop" | "securityOpt" | "dns" | "dnsSearch" | "dnsOptions" | "extraHosts"): boolean => {
    const w = words(o[key]);
    if (!w) return false;
    if (w.length) out[field] = w;
    return true;
  };
  if (!list("CapAdd", "capAdd") || !list("CapDrop", "capDrop") || !list("SecurityOpt", "securityOpt") || !list("Dns", "dns") || !list("DnsSearch", "dnsSearch") || !list("DnsOptions", "dnsOptions") || !list("ExtraHosts", "extraHosts")) return null;
  const sysctls = strMap(o.Sysctls);
  const tmpfs = strMap(o.Tmpfs);
  if (!sysctls || !tmpfs) return null;
  if (Object.keys(sysctls).length) out.sysctls = sysctls;
  if (Object.keys(tmpfs).length) {
    if (!Object.keys(tmpfs).every((k) => PATH_RE.test(k))) return null;
    out.tmpfs = tmpfs;
  }
  if (o.Devices !== null && o.Devices !== undefined) {
    if (!Array.isArray(o.Devices) || o.Devices.length > 32) return null;
    const devs: string[] = [];
    for (const d of o.Devices as Array<Record<string, unknown>>) {
      const a = d?.PathOnHost;
      const b = d?.PathInContainer;
      const p = d?.CgroupPermissions;
      if (typeof a !== "string" || typeof b !== "string" || !PATH_RE.test(a) || !PATH_RE.test(b) || (p !== undefined && (typeof p !== "string" || !/^[rwm]{0,3}$/.test(p)))) return null;
      devs.push(`${a}:${b}${p ? `:${p}` : ""}`);
    }
    if (devs.length) out.devices = devs.sort();
  }
  if (o.Ulimits !== null && o.Ulimits !== undefined) {
    if (!Array.isArray(o.Ulimits) || o.Ulimits.length > 32) return null;
    const ul: DbRunHost["ulimits"] = [];
    for (const u of o.Ulimits as Array<Record<string, unknown>>) {
      const name = u?.Name;
      const soft = intOf(u?.Soft);
      const hard = intOf(u?.Hard);
      if (typeof name !== "string" || !/^[a-z]{1,20}$/.test(name) || soft === null || hard === null) return null;
      ul.push({ name, soft, hard });
    }
    if (ul.length) out.ulimits = ul.sort((a, b) => (a.name < b.name ? -1 : 1));
  }
  const num = (key: string, field: "shmSize" | "cpuShares" | "nanoCpus" | "cpuQuota" | "cpuPeriod" | "memory" | "memorySwap" | "memoryReservation" | "memorySwappiness" | "pidsLimit", unset: (n: number) => boolean): boolean => {
    const x = o[key];
    if (x === null || x === undefined) return true;
    const n = intOf(x);
    if (n === null) return false;
    if (!unset(n)) out[field] = n;
    return true;
  };
  if (
    !num("ShmSize", "shmSize", (n) => n === 0 || n === DEFAULT_SHM) ||
    !num("CpuShares", "cpuShares", (n) => n === 0) ||
    !num("NanoCpus", "nanoCpus", (n) => n === 0) ||
    !num("CpuQuota", "cpuQuota", (n) => n === 0) ||
    !num("CpuPeriod", "cpuPeriod", (n) => n === 0) ||
    !num("Memory", "memory", (n) => n === 0) ||
    !num("MemorySwap", "memorySwap", (n) => n === 0) ||
    !num("MemoryReservation", "memoryReservation", (n) => n === 0) ||
    !num("MemorySwappiness", "memorySwappiness", (n) => n === -1) ||
    !num("PidsLimit", "pidsLimit", (n) => n <= 0)
  )
    return null;
  for (const [key, field] of [["Init", "init"], ["Privileged", "privileged"], ["ReadonlyRootfs", "readOnly"], ["OomKillDisable", "oomKillDisable"]] as const) {
    const x = o[key];
    if (x !== null && x !== undefined && typeof x !== "boolean") return null;
    if (x === true) out[field] = true;
  }
  for (const [key, field] of [["CpusetCpus", "cpusetCpus"], ["CpusetMems", "cpusetMems"]] as const) {
    const x = o[key];
    if (x === null || x === undefined || x === "") continue;
    if (typeof x !== "string" || !/^[0-9,-]{1,64}$/.test(x)) return null;
    out[field] = x;
  }
  const lc = o.LogConfig as Record<string, unknown> | null | undefined;
  if (lc && typeof lc === "object") {
    const type = lc.Type;
    const opts = strMap(lc.Config);
    if (typeof type !== "string" || !/^[a-z0-9_-]{0,32}$/.test(type) || !opts) return null;
    // an option that may hold a secret (a token, a password, a key, a URL with a login) is never recorded: the container is left out by name
    const secretish = Object.entries(opts).some(([k, v]) => /token|pass|secret|credential|key|auth/i.test(k) || /:\/\/[^/@\s]*@/.test(v));
    // docker's default driver is not a setting of the container: Tugra caps its size (a rotation, not a behaviour)
    if (secretish) unsupported.push("log-opt");
    else if (type !== "" && type !== "json-file") out.log = { type, opts };
  }
  // what a docker run beside Tugra's network and names cannot take over
  for (const [key, ok] of [["NetworkMode", (x: string) => x === "" || x === "default" || x === "bridge" || !x.includes(":") && x !== "host" && x !== "none"], ["PidMode", (x: string) => x === ""], ["IpcMode", (x: string) => x === "" || x === "private" || x === "shareable"], ["UTSMode", (x: string) => x === ""], ["UsernsMode", (x: string) => x === ""], ["CgroupnsMode", (x: string) => x === "" || x === "private" || x === "host"]] as const) {
    const x = o[key];
    if (x === null || x === undefined) continue;
    if (typeof x !== "string") return null;
    if (!ok(x)) unsupported.push(key.replace(/Mode$/, "").toLowerCase());
  }
  if (Array.isArray(o.DeviceRequests) && o.DeviceRequests.length > 0) unsupported.push("gpus");
  if (Array.isArray(o.VolumesFrom) && o.VolumesFrom.length > 0) unsupported.push("volumes-from");
  if (Array.isArray(o.Links) && o.Links.length > 0) unsupported.push("link");
  // a hostname the owner set (docker's own is the first 12 characters of the id)
  const id = typeof top.Id === "string" ? top.Id : "";
  const hn = top.Hostname;
  if (typeof hn === "string" && hn !== "" && hn !== id.slice(0, 12)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(hn)) return null;
    // a hostname Docker answers DNS for on every network the container joins: a reserved one would be answered next to a Tugra container
    if (isReservedName(hn)) unsupported.push("hostname");
    else out.hostname = hn;
  }
  const nets = top.Networks;
  if (nets && typeof nets === "object") {
    for (const n of Object.values(nets as Record<string, unknown>)) {
      const ipam = (n as { IPAMConfig?: { IPv4Address?: unknown; IPv6Address?: unknown } | null } | null)?.IPAMConfig;
      if (ipam && ((typeof ipam.IPv4Address === "string" && ipam.IPv4Address) || (typeof ipam.IPv6Address === "string" && ipam.IPv6Address))) unsupported.push("ip");
    }
  }
  if (unsupported.length) out.unsupported = [...new Set(unsupported)].sort();
  return out;
}

export type SpecReadFailure = "absent" | "changed" | "invalid";

/**
 * The run spec of one container: everything it runs with that its image does not say by itself. `invalid`: the host's answer was not complete or
 * has a value that cannot be started again faithfully.
 */
export function specFromRead(read: SpecRead | undefined): { ok: true; spec: DbRunSpec } | { ok: false; reason: SpecReadFailure } {
  if (!read) return { ok: false, reason: "absent" };
  if (read.state !== "present") return { ok: false, reason: read.state };
  const c = rawOf(read.ctr);
  const i = rawOf(read.img);
  if (!c || !i || !IMAGE_RE.test(c.image)) return { ok: false, reason: "invalid" };
  const baked = new Set(i.env);
  const env = c.env.filter((e) => !baked.has(e));
  if (env.some((e) => !ENV_RE.test(e))) return { ok: false, reason: "invalid" };
  const spec: DbRunSpec = { v: 1, image: c.image, env };
  if (!sameList(c.entrypoint, i.entrypoint) || !sameList(c.cmd, i.cmd)) spec.exec = { entrypoint: c.entrypoint, cmd: c.cmd };
  if (c.user && c.user !== i.user) spec.user = c.user;
  if (c.workdir && c.workdir !== i.workdir) spec.workdir = c.workdir;
  if (JSON.stringify(c.health) !== JSON.stringify(i.health) && c.health !== null) spec.health = c.health;
  const mounts: DbRunMount[] = [];
  for (const m of read.mounts) {
    if (m.type !== "bind" && m.type !== "volume") continue;
    // a writable VOLUME is data (the data directory, an extra volume): the takeover aliases those. A writable BIND that is not data (Coolify's
    // TLS certificate and key, a file storage) is mounted again from the same host path, writable as it was: only one container ever runs on it
    if (m.rw && m.type === "volume") continue;
    const source = m.type === "volume" ? m.name : m.source;
    if (!PATH_RE.test(m.destination) || (m.type === "volume" ? !VOL_RE.test(source) : !PATH_RE.test(source))) return { ok: false, reason: "invalid" };
    mounts.push({ type: m.type, source, destination: m.destination, ...(m.rw ? { rw: true as const } : {}) });
  }
  if (mounts.length > 0) spec.mounts = mounts;
  // a read with no HostConfig line comes from no host of this release (the script always prints one): nothing is assumed about it
  if (read.host === undefined) return { ok: false, reason: "invalid" };
  const host = hostOfRead(read.host);
  if (!host) return { ok: false, reason: "invalid" };
  if (Object.keys(host).length > 0) spec.host = host;
  return validRunSpec(spec) ? { ok: true, spec } : { ok: false, reason: "invalid" };
}

/** Is this value a spec this module can apply (a stored blob is checked on the way out as well as on the way in)? */
export function validRunSpec(v: unknown): v is DbRunSpec {
  if (!v || typeof v !== "object") return false;
  const s = v as DbRunSpec;
  if (s.v !== 1 || typeof s.image !== "string" || !IMAGE_RE.test(s.image) || !Array.isArray(s.env) || s.env.length > MAX_ITEMS) return false;
  if (!s.env.every((e) => typeof e === "string" && ENV_RE.test(e) && e.length <= MAX_ARG && NO_NUL(e))) return false;
  if (s.exec !== undefined && (!strList(s.exec?.entrypoint) || !strList(s.exec?.cmd) || s.exec.entrypoint.length + s.exec.cmd.length > MAX_ITEMS)) return false;
  if (s.user !== undefined && optStr(s.user) === null) return false;
  if (s.workdir !== undefined && (optStr(s.workdir) === null || (s.workdir !== "" && !PATH_RE.test(s.workdir)))) return false;
  if (s.health !== undefined && s.health !== "none" && (!s.health || !strList(s.health.test) || s.health.test.length === 0)) return false;
  if (s.mounts !== undefined && (!Array.isArray(s.mounts) || s.mounts.length > 50 || !s.mounts.every((m) => (m.type === "bind" || m.type === "volume") && typeof m.source === "string" && typeof m.destination === "string" && PATH_RE.test(m.destination) && (m.type === "volume" ? VOL_RE.test(m.source) && m.rw === undefined : PATH_RE.test(m.source)) && (m.rw === undefined || m.rw === true)))) return false;
  if (s.host !== undefined && !validHost(s.host)) return false;
  return JSON.stringify(s).length <= MAX_BYTES;
}

/** A stored host part is re-checked like the read: every value a plain word, so no flag built from it can break the run line. */
function validHost(h: unknown): h is DbRunHost {
  if (!h || typeof h !== "object" || Array.isArray(h)) return false;
  const o = h as Record<string, unknown>;
  const known = new Set(["capAdd", "capDrop", "securityOpt", "sysctls", "devices", "ulimits", "shmSize", "init", "privileged", "readOnly", "oomKillDisable", "dns", "dnsSearch", "dnsOptions", "extraHosts", "hostname", "cpusetCpus", "cpusetMems", "cpuShares", "nanoCpus", "cpuQuota", "cpuPeriod", "memory", "memorySwap", "memoryReservation", "memorySwappiness", "pidsLimit", "log", "tmpfs", "unsupported"]);
  for (const [k, v] of Object.entries(o)) {
    if (!known.has(k)) return false;
    if (["capAdd", "capDrop", "securityOpt", "dns", "dnsSearch", "dnsOptions", "extraHosts", "devices", "unsupported"].includes(k) && words(v) === null) return false;
    if (["shmSize", "cpuShares", "nanoCpus", "cpuQuota", "cpuPeriod", "memory", "memorySwap", "memoryReservation", "memorySwappiness", "pidsLimit"].includes(k) && intOf(v) === null) return false;
    if (["init", "privileged", "readOnly", "oomKillDisable"].includes(k) && v !== true) return false;
    if ((k === "cpusetCpus" || k === "cpusetMems") && (typeof v !== "string" || !/^[0-9,-]{1,64}$/.test(v))) return false;
    if (k === "hostname" && (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(v) || isReservedName(v))) return false;
    if ((k === "sysctls" || k === "tmpfs") && strMap(v) === null) return false;
    if (k === "ulimits" && (!Array.isArray(v) || !v.every((u: { name?: unknown; soft?: unknown; hard?: unknown }) => typeof u?.name === "string" && /^[a-z]{1,20}$/.test(u.name) && intOf(u.soft) !== null && intOf(u.hard) !== null))) return false;
    if (k === "log" && (!v || typeof v !== "object" || typeof (v as { type?: unknown }).type !== "string" || !/^[a-z0-9_-]{1,32}$/.test((v as { type: string }).type) || strMap((v as { opts?: unknown }).opts) === null)) return false;
  }
  return true;
}

/** One hash of the whole spec: what two specs are compared on (the values cannot be got back from it). */
export const specDigest = (s: DbRunSpec): string => sha(JSON.stringify(s));

// ───────────────────────────── applying it ─────────────────────────────

const REDIS_PW_ENV = new Set(["REDIS_PASSWORD", "KEYDB_PASSWORD", "DRAGONFLY_PASSWORD", "DFLY_requirepass"]);

/**
 * The spec with the managed password put where the source's was: the password after `--requirepass` (a separate argument or `--requirepass=`) and
 * the password variables of the redis family. Tugra's stored login always wins over the one recorded, so a password changed in Tugra later is
 * never overridden by an old command line; every other flag stays as recorded. Other engines take their credentials from the env Tugra sets last.
 */
export function withManagedPassword(spec: DbRunSpec, redisFamily: boolean, password: string): DbRunSpec {
  if (!redisFamily) return spec;
  const swap = (a: readonly string[]): string[] => {
    const out = [...a];
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] === "--requirepass" && i + 1 < out.length) out[i + 1] = password;
      else if (out[i].startsWith("--requirepass=")) out[i] = `--requirepass=${password}`;
    }
    return out;
  };
  return {
    ...spec,
    env: spec.env.map((e) => (REDIS_PW_ENV.has(e.slice(0, e.indexOf("="))) ? `${e.slice(0, e.indexOf("="))}=${password}` : e)),
    ...(spec.exec ? { exec: { entrypoint: swap(spec.exec.entrypoint), cmd: swap(spec.exec.cmd) } } : {}),
  };
}

/** The `docker run` flags of a spec's host part, each value quoted (every one was checked to be a plain word when it was read and when it was stored). */
export function hostFlags(h: DbRunHost | undefined): string[] {
  if (!h) return [];
  const f: string[] = [];
  for (const c of h.capAdd ?? []) f.push(`--cap-add ${shq(c)}`);
  for (const c of h.capDrop ?? []) f.push(`--cap-drop ${shq(c)}`);
  for (const c of h.securityOpt ?? []) f.push(`--security-opt ${shq(c)}`);
  for (const [k, v] of Object.entries(h.sysctls ?? {})) f.push(`--sysctl ${shq(`${k}=${v}`)}`);
  for (const d of h.devices ?? []) f.push(`--device ${shq(d)}`);
  for (const u of h.ulimits ?? []) f.push(`--ulimit ${shq(`${u.name}=${u.soft}:${u.hard}`)}`);
  if (h.shmSize) f.push(`--shm-size ${h.shmSize}b`);
  if (h.init) f.push("--init");
  if (h.privileged) f.push("--privileged");
  if (h.readOnly) f.push("--read-only");
  if (h.oomKillDisable) f.push("--oom-kill-disable");
  for (const d of h.dns ?? []) f.push(`--dns ${shq(d)}`);
  for (const d of h.dnsSearch ?? []) f.push(`--dns-search ${shq(d)}`);
  for (const d of h.dnsOptions ?? []) f.push(`--dns-option ${shq(d)}`);
  for (const e of h.extraHosts ?? []) f.push(`--add-host ${shq(e)}`);
  if (h.hostname) f.push(`--hostname ${shq(h.hostname)}`);
  if (h.cpusetCpus) f.push(`--cpuset-cpus ${shq(h.cpusetCpus)}`);
  if (h.cpusetMems) f.push(`--cpuset-mems ${shq(h.cpusetMems)}`);
  if (h.cpuShares) f.push(`--cpu-shares ${h.cpuShares}`);
  if (h.nanoCpus) f.push(`--cpus ${(h.nanoCpus / 1e9).toString()}`);
  if (h.cpuQuota) f.push(`--cpu-quota ${h.cpuQuota}`);
  if (h.cpuPeriod) f.push(`--cpu-period ${h.cpuPeriod}`);
  if (h.memory) f.push(`--memory ${h.memory}b`);
  if (h.memorySwap) f.push(`--memory-swap ${h.memorySwap === -1 ? "-1" : `${h.memorySwap}b`}`);
  if (h.memoryReservation) f.push(`--memory-reservation ${h.memoryReservation}b`);
  if (h.memorySwappiness !== undefined) f.push(`--memory-swappiness ${h.memorySwappiness}`);
  if (h.pidsLimit) f.push(`--pids-limit ${h.pidsLimit}`);
  if (h.log) {
    // the last --log-driver wins over Tugra's own json-file rotation; its options replace Tugra's
    f.push(`--log-driver ${shq(h.log.type)}`);
    for (const [k, v] of Object.entries(h.log.opts)) f.push(`--log-opt ${shq(`${k}=${v}`)}`);
  }
  for (const [p, opt] of Object.entries(h.tmpfs ?? {})) f.push(`--tmpfs ${shq(opt ? `${p}:${opt}` : p)}`);
  return f;
}

/** `docker run` flags (`flags`) and the words after the image (`command`) a spec stands for. The command words are already quoted; `extraCmd` is appended as given (already quoted). */
export function runSpecArgs(spec: DbRunSpec, o: { healthCmdSet?: boolean; extraCmd?: string }): { flags: string[]; command: string[] } {
  const flags: string[] = [];
  const env = spec.env.map((e) => `-e ${shq(e)}`);
  flags.push(...env);
  if (spec.user) flags.push(`--user ${shq(spec.user)}`);
  if (spec.workdir) flags.push(`--workdir ${shq(spec.workdir)}`);
  for (const m of spec.mounts ?? []) flags.push(`-v ${shq(`${m.source}:${m.destination}${m.rw ? "" : ":ro"}`)}`);
  flags.push(...hostFlags(spec.host));
  // the recorded check is the check (the spec says the image's own when it has none): Tugra's own check is not added on top of it
  if (spec.health) {
    if (spec.health === "none") flags.push("--no-healthcheck");
    else {
      const cmd = healthShellCmd(spec.health.test);
      if (cmd) {
        flags.push(`--health-cmd ${shq(cmd)}`);
        if (spec.health.interval) flags.push(`--health-interval=${spec.health.interval}ns`);
        if (spec.health.timeout) flags.push(`--health-timeout=${spec.health.timeout}ns`);
        if (spec.health.startPeriod) flags.push(`--health-start-period=${spec.health.startPeriod}ns`);
        if (spec.health.retries) flags.push(`--health-retries=${spec.health.retries}`);
      }
    }
  }
  const command: string[] = [];
  if (spec.exec) {
    const [bin, ...ep] = spec.exec.entrypoint;
    flags.push(`--entrypoint ${shq(bin ?? "")}`);
    command.push(...[...ep, ...spec.exec.cmd].map(shq));
  }
  // already-quoted words Tugra adds on top of what was recorded (the WAL archive settings of a database that has PITR on)
  if (o.extraCmd) command.push(o.extraCmd);
  return { flags, command };
}

// ───────────────────────────── names (never values) ─────────────────────────────

/**
 * The options an argument list sets, by NAME with the value they were given (the value is only ever compared, never shown): `--appendonly` (yes),
 * `-c max_connections` (200). A shell line (`sh -c "redis-server --appendonly yes"`) is read for its own options too.
 */
function flagMap(words: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (w === "-c" && i + 1 < words.length && !words[i + 1].includes(" ")) {
      const [k, ...v] = words[i + 1].split("=");
      if (/^[A-Za-z_][\w.]{0,63}$/.test(k.trim())) out.set(`-c ${k.trim()}`, v.join("="));
      i += 1;
      continue;
    }
    const m = /^(--?[A-Za-z][\w-]{0,63})(?:=(.*))?$/s.exec(w);
    if (m && w !== "-c" && w.startsWith("-") && !w.includes(" ")) {
      const next = words[i + 1];
      const value = m[2] ?? (next !== undefined && !next.startsWith("-") ? next : "");
      out.set(m[1], value);
      if (m[2] === undefined && next !== undefined && !next.startsWith("-")) i += 1;
      continue;
    }
    if (w.includes(" ")) for (const x of w.matchAll(/(?:^|\s)(--[A-Za-z][\w-]{0,63})(?:[ =]+("[^"]*"|'[^']*'|\S+))?/g)) out.set(x[1], x[2] ?? "");
  }
  return out;
}

/** The option names an argument list sets: `--appendonly`, `-c max_connections` (the setting's name, not its value). */
export const flagNames = (words: readonly string[]): string[] => [...flagMap(words).keys()].sort();

/** The names of the options a spec's command sets (what the owner reads: "--appendonly"). */
export const specFlagNames = (s: DbRunSpec): string[] => flagNames(s.exec ? [...s.exec.entrypoint, ...s.exec.cmd] : []);

/**
 * What differs between the spec Coolify's container has and the one Tugra's container will run, as NAMES: option names of the command
 * (`--appendonly`), `command`, `entrypoint`, `env:NAME`, `user`, `workdir`, `healthcheck`, `mount:/path`. Empty = the same.
 */
export function specDiff(want: DbRunSpec, have: DbRunSpec): string[] {
  const out = new Set<string>();
  // `docker run --entrypoint` takes one word: the rest of a longer entrypoint runs as the first words of the command, which is the same process
  if ((want.exec?.entrypoint[0] ?? "") !== (have.exec?.entrypoint[0] ?? "") && (want.exec || have.exec)) out.add("entrypoint");
  const ww = want.exec ? [...want.exec.entrypoint.slice(1), ...want.exec.cmd] : [];
  const hw = have.exec ? [...have.exec.entrypoint.slice(1), ...have.exec.cmd] : [];
  if (!sameList(ww, hw)) {
    const wf = flagMap(ww);
    const hf = flagMap(hw);
    for (const k of new Set([...wf.keys(), ...hf.keys()])) if (wf.get(k) !== hf.get(k)) out.add(k);
    if (![...out].some((n) => n.startsWith("-"))) out.add("command");
  }
  const envOf = (s: DbRunSpec): Map<string, string> => new Map(s.env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  const we = envOf(want);
  const he = envOf(have);
  for (const k of new Set([...we.keys(), ...he.keys()])) if (we.get(k) !== he.get(k)) out.add(`env:${k}`);
  if ((want.user ?? "") !== (have.user ?? "")) out.add("user");
  if ((want.workdir ?? "") !== (have.workdir ?? "")) out.add("workdir");
  if (JSON.stringify(normHealth(want.health)) !== JSON.stringify(normHealth(have.health))) out.add("healthcheck");
  const mk = (s: DbRunSpec): Set<string> => new Set((s.mounts ?? []).map((m) => `${m.source}\u0000${m.destination}\u0000${m.rw ? "rw" : "ro"}`));
  const wm = mk(want);
  const hm = mk(have);
  for (const m of [...(want.mounts ?? []), ...(have.mounts ?? [])]) {
    const k = `${m.source}\u0000${m.destination}\u0000${m.rw ? "rw" : "ro"}`;
    if (wm.has(k) !== hm.has(k)) out.add(`mount:${m.destination}`);
  }
  for (const n of hostDiff(want.host, have.host)) out.add(n);
  return [...out].sort().slice(0, 40);
}

/**
 * A health check as `docker run --health-cmd` gives it back: the exec form (`CMD a b`) runs through the shell as the same words quoted, which is
 * the only form the flag has. Two checks that run the same thing at the same intervals compare equal.
 */
function normHealth(h: DbRunSpec["health"]): DbRunSpec["health"] | null {
  if (!h) return null;
  if (h === "none") return "none";
  const cmd = healthShellCmd(h.test);
  return { ...h, test: cmd ? ["CMD-SHELL", cmd] : h.test };
}

/**
 * The one shell string `--health-cmd` takes for a recorded check, running exactly what docker runs for it. Docker runs `CMD-SHELL a b c` as
 * `sh -c a b c`: only `a` is the command and `b c` are its positional parameters (`["CMD-SHELL","redis-cli","ping"]` runs `redis-cli` alone),
 * so a check of more than one string is kept as that same `sh -c` call, never joined into `a b c`. `CMD a b` runs the words as given.
 */
export function healthShellCmd(test: readonly string[]): string {
  const [kind, ...rest] = test;
  if (kind === "CMD") return rest.map(shq).join(" ");
  if (kind !== "CMD-SHELL" || rest.length === 0) return "";
  return rest.length === 1 ? rest[0] : `sh -c ${rest.map(shq).join(" ")}`;
}

/** The names of the host settings two specs run differently with (`ulimit:nofile`, `cap-add`, `shm-size`, `memory`, `log-driver`, ...). Values are compared, never returned. */
export function hostDiff(want: DbRunHost | undefined, have: DbRunHost | undefined): string[] {
  const a = want ?? {};
  const b = have ?? {};
  const out = new Set<string>();
  const NAME: Record<string, string> = {
    capAdd: "cap-add", capDrop: "cap-drop", securityOpt: "security-opt", devices: "device", shmSize: "shm-size", init: "init", privileged: "privileged",
    readOnly: "read-only", oomKillDisable: "oom-kill-disable", dns: "dns", dnsSearch: "dns-search", dnsOptions: "dns-option", extraHosts: "add-host",
    hostname: "hostname", cpusetCpus: "cpuset-cpus", cpusetMems: "cpuset-mems", cpuShares: "cpu-shares", nanoCpus: "cpus", cpuQuota: "cpu-quota",
    cpuPeriod: "cpu-period", memory: "memory", memorySwap: "memory-swap", memoryReservation: "memory-reservation", memorySwappiness: "memory-swappiness",
    pidsLimit: "pids-limit", log: "log-driver",
  };
  for (const [k, n] of Object.entries(NAME)) if (JSON.stringify((a as Record<string, unknown>)[k] ?? null) !== JSON.stringify((b as Record<string, unknown>)[k] ?? null)) out.add(n);
  for (const key of new Set([...Object.keys(a.sysctls ?? {}), ...Object.keys(b.sysctls ?? {})])) if (a.sysctls?.[key] !== b.sysctls?.[key]) out.add(`sysctl:${key}`);
  for (const key of new Set([...Object.keys(a.tmpfs ?? {}), ...Object.keys(b.tmpfs ?? {})])) if (a.tmpfs?.[key] !== b.tmpfs?.[key]) out.add(`tmpfs:${key}`);
  const ul = (h: DbRunHost): Map<string, string> => new Map((h.ulimits ?? []).map((u) => [u.name, `${u.soft}:${u.hard}`]));
  const ua = ul(a);
  const ub = ul(b);
  for (const key of new Set([...ua.keys(), ...ub.keys()])) if (ua.get(key) !== ub.get(key)) out.add(`ulimit:${key}`);
  for (const u of a.unsupported ?? []) out.add(u);
  return [...out];
}

/**
 * Field by field, what Tugra's container that is RUNNING now (`tugra`, read from the box after it started) runs differently from Coolify's (`coolify`,
 * read before it stopped), as names: the verdict "runs exactly like Coolify's" is this list being empty, never the record compared with itself.
 * `managedEnv` are the login variables Tugra sets for the engine (they only seed a NEW data directory, and carry the same login Coolify's has): a
 * name there that Coolify's container did not have is not a difference. Every other variable is compared by value (in memory), named only.
 */
export function liveDiff(coolify: DbRunSpec, tugra: DbRunSpec, managedEnv: readonly string[] = []): string[] {
  const managed = new Set(managedEnv);
  const have = new Set(coolify.env.map((e) => e.slice(0, e.indexOf("="))));
  const t: DbRunSpec = { ...tugra, env: tugra.env.filter((e) => have.has(e.slice(0, e.indexOf("="))) || !managed.has(e.slice(0, e.indexOf("=")))) };
  return specDiff(coolify, t);
}
