/**
 * How an app's container runs, read from the box (in-place takeover): its command, entrypoint, user, working directory, every variable it has
 * that its image does not set itself, its mounts, its `HostConfig` (capabilities, ulimits, sysctls, tmpfs, limits, log driver, ...) and its
 * network aliases. Coolify's container is read before Tugra's copy is created, so what Tugra's record cannot say is recorded as the app's run
 * carry (see deploy/run-carry.ts); once Tugra's copy runs, both are read in one script and compared field by field. "Runs exactly like on
 * Coolify" is that comparison coming back empty, never the record compared with itself.
 *
 * Secrets: an environment value never leaves the box. The host prints, per variable, its NAME and a salted sha256 of the entry (the salt is new
 * for every comparison), so two containers are compared by value without the value being known to the hub; a difference is a NAME.
 */
import { createHash, randomBytes } from "node:crypto";
import { HOST_TEMPLATE, specDiff, specFromRead, type DbRunSpec, type SpecNameTarget, type SpecRead, type SpecTarget } from "../databases/db-run-spec";
import { CARRY_ENV_NAMES, type AppRunCarry } from "../deploy/run-carry";
import { foreignHostsIn, namesHost, type OwnScope } from "./env-guard";

export const APPRUN_MARK = "TUGRA_IP_APPRUN";

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SALT_RE = /^[0-9a-f]{32}$/;
export const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_BYTES = 128 * 1024;

/** The `Config` fields that decide what the container runs, without its environment (printed as hashes instead). */
const CFG_TEMPLATE = '{"Image":{{json .Config.Image}},"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}},"User":{{json .Config.User}},"WorkingDir":{{json .Config.WorkingDir}},"Healthcheck":{{json .Config.Healthcheck}}}';
/** One variable per line, Go-quoted, so a value with a newline stays on its line and is hashed whole. */
const ENV_TEMPLATE = '{{range .Config.Env}}{{printf "%q" .}}{{println}}{{end}}';

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** A new salt for one comparison. */
export const newSalt = (): string => randomBytes(16).toString("hex");

/** The hash the host prints for one variable (`"KEY=value"` as Go's `%q` writes a plain value), for a value the hub knows itself. */
export const envEntryHash = (salt: string, key: string, value: string): string => createHash("sha256").update(`${salt}"${key}=${value}"`).digest("hex");

/**
 * Per container (a recorded one by id with its name and image, or one of Tugra's by name): its Config without env, its HostConfig and networks,
 * its image's Config, a salted hash per variable of the container and of its image, and its mounts. Read-only: `docker inspect` only.
 */
export function buildAppRunReadScript(targets: readonly (SpecTarget | SpecNameTarget)[], salt: string): string {
  if (!SALT_RE.test(salt)) throw new Error("app-run: invalid salt");
  for (const t of targets) {
    if ("id" in t ? !HEX64.test(t.id) || !REF_RE.test(t.name) || !IMAGE_RE.test(t.image) : !REF_RE.test(t.name)) throw new Error("app-run: invalid container");
  }
  const M = APPRUN_MARK;
  return [
    "set -u",
    `S=${shq(salt)}`,
    "b64() { printf %s \"$1\" | base64 | tr -d '\\n'; }",
    "hs() {",
    '  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d" " -f1',
    '  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d" " -f1',
    "  else echo none; fi",
    "}",
    // $1 = ref, $2 = env|ienv; a name that is not a plain identifier is printed as `?` (the read is then not trusted)
    "envh() {",
    "  while IFS= read -r l; do",
    '    [ -n "$l" ] || continue',
    '    k=${l#\\"}; k=${k%%=*}',
    `    case "$k" in ''|*[!A-Za-z0-9_.-]*) k='?';; esac`,
    `    printf '${M}|%s|%s|%s|%s\\n' "$1" "$2" "$k" "$(printf '%s%s' "$S" "$l" | hs)"`,
    "  done",
    "}",
    "read_one() {",
    `  cur="$(docker inspect -f '{{.Name}}|{{.Config.Image}}' "$1" 2>/dev/null)" || { printf '${M}|%s|absent\\n' "$1"; return; }`,
    `  if [ -n "$3" ]; then [ "$cur" = "/$2|$3" ]; else [ "\${cur%%|*}" = "/$2" ]; fi || { printf '${M}|%s|changed\\n' "$1"; return; }`,
    `  printf '${M}|%s|present\\n' "$1"`,
    `  printf '${M}|%s|ctr|%s\\n' "$1" "$(b64 "$(docker inspect -f '${CFG_TEMPLATE}' "$1" 2>/dev/null)")"`,
    `  printf '${M}|%s|host|%s\\n' "$1" "$(b64 "$(docker inspect -f '${HOST_TEMPLATE}' "$1" 2>/dev/null)")"`,
    `  iid="$(docker inspect -f '{{.Image}}' "$1" 2>/dev/null)"`,
    // the id of the image the container RUNS (never the tag's text: a tag moves, an id does not)
    `  printf '${M}|%s|iid|%s\\n' "$1" "$iid"`,
    `  printf '${M}|%s|img|%s\\n' "$1" "$(b64 "$(docker image inspect -f '${CFG_TEMPLATE}' "$iid" 2>/dev/null)")"`,
    `  docker inspect -f '${ENV_TEMPLATE}' "$1" 2>/dev/null | envh "$1" env`,
    `  docker image inspect -f '${ENV_TEMPLATE}' "$iid" 2>/dev/null | envh "$1" ienv`,
    `  docker inspect -f '{{range .Mounts}}mount|{{with index . "Type"}}{{.}}{{end}}|{{with index . "Name"}}{{.}}{{end}}|{{with index . "Source"}}{{.}}{{end}}|{{.Destination}}|{{.RW}}{{"\\n"}}{{end}}' "$1" 2>/dev/null | while IFS= read -r l; do [ -n "$l" ] && printf '${M}|%s|%s\\n' "$1" "$l"; done`,
    `  printf '${M}|%s|end\\n' "$1"`,
    "}",
    ...targets.map((t) => ("id" in t ? `read_one ${shq(t.id)} ${shq(t.name)} ${shq(t.image)}` : `read_one ${shq(t.name)} ${shq(t.name)} ''`)),
    "",
  ].join("\n");
}

/** How one container runs, as the comparison needs it: the spec (variables as `NAME=h:<hash>`) and its network aliases. Holds no value. */
export interface AppRuntime {
  spec: DbRunSpec;
  aliases: string[];
  /** The id of the image the container runs (`sha256:<64 hex>`). */
  imageId: string;
  /**
   * The variables the image itself sets (`NAME=h:<hash>`, same salt): the spec leaves out every one the container holds unchanged, so a name the
   * Tugra record holds with the very value the image bakes is the app's own, not a neighbour's.
   */
  baked?: string[];
}
export type AppRuntimeRead = { ok: true; rt: AppRuntime } | { ok: false; reason: "absent" | "changed" | "invalid" };

/** Parse the read, keyed by the ref each container was read by. `null` for a cut output; a ref with no complete answer is `invalid`. */
export function parseAppRunRead(out: string, refs: readonly string[]): Map<string, AppRuntimeRead> | null {
  if (out.includes("…(truncated)")) return null;
  const want = new Set(refs);
  type Raw = { state: "present" | "absent" | "changed"; iid?: string; ctr?: unknown; img?: unknown; host?: unknown; env: string[]; ienv: string[]; bad: boolean; end: boolean; mounts: SpecRead["mounts"] };
  const raw = new Map<string, Raw>();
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
    if (f[0] !== APPRUN_MARK || f.length < 3 || !want.has(f[1])) continue;
    if ((f[2] === "present" || f[2] === "absent" || f[2] === "changed") && f.length === 3) {
      raw.set(f[1], { state: f[2], env: [], ienv: [], bad: false, end: false, mounts: [] });
      continue;
    }
    const cur = raw.get(f[1]);
    if (!cur || cur.state !== "present") continue;
    if (f[2] === "iid" && f.length === 4) {
      if (/^sha256:[0-9a-f]{64}$/.test(f[3])) cur.iid = f[3];
      else cur.bad = true;
    } else if ((f[2] === "ctr" || f[2] === "img" || f[2] === "host") && f.length === 4) {
      const v = dec(f[3]);
      if (v === undefined) cur.bad = true;
      else cur[f[2]] = v;
    } else if ((f[2] === "env" || f[2] === "ienv") && f.length === 5) {
      if (!KEY_RE.test(f[3]) || !HEX64.test(f[4])) cur.bad = true;
      else cur[f[2]].push(`${f[3]}=h:${f[4]}`);
    } else if (f[2] === "mount" && f.length === 8 && (f[7] === "true" || f[7] === "false")) {
      cur.mounts.push({ type: f[3], name: f[4], source: f[5], destination: f[6], rw: f[7] === "true" });
    } else if (f[2] === "end" && f.length === 3) cur.end = true;
  }
  const res = new Map<string, AppRuntimeRead>();
  for (const ref of refs) {
    const r = raw.get(ref);
    if (!r) continue;
    if (r.state !== "present") {
      res.set(ref, { ok: false, reason: r.state });
      continue;
    }
    if (r.bad || !r.end || !r.iid || !r.ctr || !r.img || typeof r.ctr !== "object" || typeof r.img !== "object") {
      res.set(ref, { ok: false, reason: "invalid" });
      continue;
    }
    const read: SpecRead = { state: "present", ctr: { ...(r.ctr as object), Env: r.env }, img: { ...(r.img as object), Env: r.ienv }, host: r.host, mounts: r.mounts };
    const s = specFromRead(read);
    if (!s.ok) {
      res.set(ref, { ok: false, reason: s.reason });
      continue;
    }
    res.set(ref, { ok: true, rt: { spec: s.spec, aliases: aliasesOf(r.host), imageId: r.iid, baked: [...r.ienv] } });
  }
  return res;
}

/** The DNS names a container answers to on its networks (its own short id left out: docker adds it to every container). */
function aliasesOf(host: unknown): string[] {
  const nets = (host as { Networks?: unknown } | null)?.Networks;
  if (!nets || typeof nets !== "object") return [];
  const out = new Set<string>();
  for (const n of Object.values(nets as Record<string, unknown>)) {
    const a = (n as { Aliases?: unknown } | null)?.Aliases;
    if (!Array.isArray(a)) continue;
    for (const x of a) if (typeof x === "string" && ALIAS_RE.test(x) && !/^[0-9a-f]{12}$/.test(x)) out.add(x);
  }
  return [...out].sort();
}

/** What Tugra's record of the app already has for the carry to leave alone. */
export interface CarryContext {
  /** Container paths of the volumes and host folders Tugra's record mounts. */
  declaredPaths: readonly string[];
  /** Coolify's container name and the commit it runs (the values of the variables Coolify's runtime sets itself). */
  coolifyName: string;
  commitSha: string | null;
  /** The image Coolify's container runs (`<uuid>:<commit>` for an app Coolify built from git). */
  image?: string;
  /** Coolify's uuid of the app, the hosts Tugra's record serves and its git branch: what Coolify's address and branch variables hold. */
  uuid?: string;
  hosts?: readonly string[];
  branch?: string | null;
  salt: string;
}

const COMMIT_RE = /^[0-9a-f]{7,64}$/;

/** The commit in an image Coolify built from git (`<uuid>:<commit>`, optionally under a registry): the tag when it is a hex commit. */
export function commitOfImage(image: string, uuid?: string): string | null {
  const ref = image.split("@")[0];
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  if (colon <= slash) return null;
  const repo = ref.slice(slash + 1, colon);
  const tag = ref.slice(colon + 1);
  if (uuid !== undefined && repo !== uuid) return null;
  return COMMIT_RE.test(tag) ? tag : null;
}

/**
 * The values Coolify's runtime may have given a variable of {@link CARRY_ENV_NAMES}, from what the hub knows itself: the one the box confirms by
 * hash is carried. Coolify writes an empty value where it has none (a worker with no domain, an image app with no branch), "unknown" for a
 * commit it could not resolve, and the address as its comma-joined URLs (`COOLIFY_URL`) and bare hosts (`COOLIFY_FQDN`), swapped before its
 * compose parsing version 3.
 */
function envCandidates(k: string, ctx: CarryContext): string[] {
  if (k === "COOLIFY_CONTAINER_NAME") return [ctx.coolifyName];
  if (k === "SOURCE_COMMIT") return [ctx.commitSha ?? "", ...(ctx.image ? [commitOfImage(ctx.image) ?? ""] : []), "unknown", "HEAD", ""];
  if (k === "COOLIFY_RESOURCE_UUID") return [ctx.uuid ?? "", ""];
  if (k === "COOLIFY_BRANCH") return [ctx.branch ?? "", ""];
  const hosts = [...new Set((ctx.hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean))].slice(0, 10);
  const out = [""];
  for (const set of [hosts, ...hosts.map((h) => [h])]) {
    if (set.length === 0) continue;
    out.push(set.join(","), set.map((h) => `https://${h}`).join(","), set.map((h) => `http://${h}`).join(","));
  }
  return out;
}

/**
 * What Tugra's record of the app needs on top of itself to run like Coolify's container: its HostConfig, the read-only mounts the record does
 * not declare, and Coolify's own variables (a container name, a commit, the app's address, branch and uuid, each possibly empty) whose value the
 * hub knows and the box confirms by hash. `null` when the container runs with a setting a `docker run` here cannot reproduce (a fixed IP, GPUs, a
 * namespace shared with the host): `unsupported` names it.
 */
export function carryOf(coolify: AppRuntime, ctx: CarryContext): { carry: AppRunCarry | null; unsupported: string[] } {
  const host = coolify.spec.host;
  if (host?.unsupported?.length) return { carry: null, unsupported: [...host.unsupported] };
  const carry: AppRunCarry = { v: 1 };
  if (host && Object.keys(host).length > 0) carry.host = host;
  const mounts = (coolify.spec.mounts ?? []).filter((m) => !m.rw && !ctx.declaredPaths.includes(m.destination)).map((m) => ({ type: m.type, source: m.source, destination: m.destination }));
  if (mounts.length > 0) carry.mounts = mounts;
  const have = new Map(coolify.spec.env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 3)]));
  const env: string[] = [];
  for (const k of CARRY_ENV_NAMES) {
    const h = have.get(k);
    if (!h) continue;
    const v = [...new Set(envCandidates(k, ctx))].find((c) => /^[\x21-\x7e]{0,255}$/.test(c) && !/["\\]/.test(c) && envEntryHash(ctx.salt, k, c) === h);
    if (v !== undefined) env.push(`${k}=${v}`);
  }
  if (env.length > 0) carry.env = env;
  return { carry, unsupported: [] };
}

/** The variables Coolify's deploy adds to a service's containers itself (never written in the compose file). */
const COOLIFY_SERVICE_VAR = /^(?:COOLIFY_[A-Z0-9_]*|SERVICE_(?:FQDN|URL)_[A-Z0-9_]+)$/;

/**
 * What Tugra's running copy runs differently from Coolify's container, as NAMES (`env:API_URL`, `ulimit:nofile`, `cap-add`, `mount:/etc/x`,
 * `alias:api`, `--flag`, `user`, ...). Empty = it runs exactly like Coolify's. Both must be read in one script (one salt).
 *
 * Allowed by design, never a difference: the health check (Tugra's own decides when its proxy routes to the container, Coolify's only fed
 * docker's status), the container's name, its restart policy and labels (read and carried apart), the networks' names (Tugra's own) and docker's
 * automatic aliases. A Coolify volume Tugra aliased is the same data under Tugra's name (`volumes`: Coolify name -> Tugra name).
 *
 * The image is compared by ID, never by the tag's text (a tag moves on; `image` is named when the two containers run different images).
 *
 * A service member (`service`) runs from its compose file: the variables Coolify's deploy adds to every container of a service (`COOLIFY_*`,
 * `SERVICE_FQDN_*`, `SERVICE_URL_*`) are not carried, so when only Coolify's container has one it is not a difference. One Tugra's container
 * also sets, to another value, still is; and so is every variable the compose file itself names (a generated `SERVICE_PASSWORD_*`).
 */
export function appRuntimeDiff(coolify: AppRuntime, tugra: AppRuntime, ctx: { volumes: ReadonlyArray<{ from: string; to: string }>; coolifyName: string; service?: boolean }): string[] {
  const alias = new Map(ctx.volumes.map((v) => [v.from, v.to]));
  const nameOf = (e: string): string => e.slice(0, e.indexOf("="));
  const tugraNames = new Set(tugra.spec.env.map(nameOf));
  const coolifyEnv = ctx.service ? coolify.spec.env.filter((e) => tugraNames.has(nameOf(e)) || !COOLIFY_SERVICE_VAR.test(nameOf(e))) : coolify.spec.env;
  const c: DbRunSpec = { ...coolify.spec, env: coolifyEnv, health: undefined, mounts: (coolify.spec.mounts ?? []).map((m) => (m.type === "volume" && alias.has(m.source) ? { ...m, source: alias.get(m.source)! } : m)) };
  const t: DbRunSpec = { ...tugra.spec, health: undefined };
  const out = new Set(specDiff(c, t));
  if (coolify.imageId !== tugra.imageId) out.add("image");
  for (const a of coolify.aliases) if (a !== ctx.coolifyName && !tugra.aliases.includes(a)) out.add(`alias:${a}`);
  return [...out].sort().slice(0, 40);
}

// ───────────────────────────── Coolify's own runtime variables ─────────────────────────────

export const APPENV_MARK = "TUGRA_IP_APPENV";
/** The most variables read in one go, and the largest value taken (the agent returns 64 KiB per command). */
export const APPENV_MAX_NAMES = 60;
const APPENV_MAX_VALUE = 8 * 1024;

/**
 * The VALUES of some named variables of Coolify's container (its `Config.Env`): the ones the app's own record lacks, which Coolify's deploy put into
 * the container (`COOLIFY_FQDN`, `COOLIFY_URL`, `HOST`, `PORT`, ...). Read-only `docker inspect`; the container is checked by id, name and image first,
 * like the run read. Each match is printed as `TUGRA_IP_APPENV|<id>|v|<base64 of the JSON string "NAME=value">`. The names are validated and
 * go into the template as quoted words; no value is ever part of a script. The hub keeps what it reads in memory and in the app's encrypted
 * environment: nothing here is logged, audited or put in a parameter.
 */
export function buildAppEnvValuesScript(target: { id: string; name: string; image: string }, names: readonly string[]): string {
  if (!HEX64.test(target.id) || !REF_RE.test(target.name) || !IMAGE_RE.test(target.image)) throw new Error("app-env: invalid container");
  if (names.length === 0 || names.length > APPENV_MAX_NAMES || !names.every((n) => KEY_RE.test(n))) throw new Error("app-env: invalid names");
  const M = APPENV_MARK;
  const id = shq(target.id);
  const list = names.map((n) => `"${n}"`).join(" ");
  const fmt = `{{range .Config.Env}}{{$k := index (split . "=") 0}}{{if eq $k ${list}}}{{json .}}{{println}}{{end}}{{end}}`;
  return [
    "set -u",
    `cur="$(docker inspect -f '{{.Name}}|{{.Config.Image}}' ${id} 2>/dev/null)" || { echo '${M}|${target.id}|absent'; exit 0; }`,
    `[ "$cur" = ${shq(`/${target.name}|${target.image}`)} ] || { echo '${M}|${target.id}|changed'; exit 0; }`,
    `echo '${M}|${target.id}|present'`,
    `docker inspect -f '${fmt}' ${id} 2>/dev/null | while IFS= read -r l; do [ -n "$l" ] && printf '${M}|%s|v|%s\\n' ${id} "$(printf %s "$l" | base64 | tr -d '\\n')"; done`,
    `echo '${M}|${target.id}|end'`,
    "",
  ].join("\n");
}

/** The values read, by name; `null` for a cut, absent or changed container or one whose answer is not complete (never a partial read). */
export function parseAppEnvValues(out: string, id: string, names: readonly string[]): Map<string, string> | null {
  if (out.includes("…(truncated)")) return null;
  const want = new Set(names);
  const vals = new Map<string, string>();
  let present = false;
  let end = false;
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] !== APPENV_MARK || f[1] !== id) continue;
    if (f.length === 3 && f[2] === "present") present = true;
    else if (f.length === 3 && f[2] === "end") end = true;
    else if (f.length === 4 && f[2] === "v" && /^[A-Za-z0-9+/]*={0,2}$/.test(f[3]) && f[3].length <= APPENV_MAX_VALUE * 2) {
      try {
        const s: unknown = JSON.parse(Buffer.from(f[3], "base64").toString("utf8"));
        if (typeof s !== "string") return null;
        const eq = s.indexOf("=");
        const k = eq > 0 ? s.slice(0, eq) : "";
        const v = s.slice(eq + 1);
        if (!want.has(k) || v.length > APPENV_MAX_VALUE || v.includes("\0")) return null;
        vals.set(k, v);
      } catch {
        return null;
      }
    }
  }
  return present && end ? vals : null;
}

/** The names of the variables a container must start with exactly as Coolify's did: a key, a password, a secret, a token (the data and the clients depend on them). */
const SECRET_ENV_RE = /KEY|PASSWORD|PASSWD|SECRET|TOKEN|MASTER/i;

/**
 * Which credential variables of Coolify's container the Tugra record has with ANOTHER value (names only; one the hash cannot judge, such as a value
 * with a quote, is listed too: the caller fetches it and compares exactly). A name the record lacks is not listed: it is derived from another variable
 * or a literal of the compose file, and the read of Tugra's own container judges it once it runs.
 */
export function secretEnvDiffering(coolify: AppRuntime, tugraEnv: Readonly<Record<string, string>>, salt: string): string[] {
  const out: string[] = [];
  for (const e of coolify.spec.env) {
    const eq = e.indexOf("=");
    const k = e.slice(0, eq);
    const h = e.slice(eq + 3);
    if (!KEY_RE.test(k) || !SECRET_ENV_RE.test(k) || !Object.prototype.hasOwnProperty.call(tugraEnv, k)) continue;
    if (envEntryHash(salt, k, tugraEnv[k]) !== h) out.push(k);
  }
  return out.slice(0, APPENV_MAX_NAMES);
}

/** Variable names that are never carried: the ones the run itself decides for every container (docker's own and Tugra's). */
export const ENV_NEVER = new Set(["HOSTNAME", "HOME", "PATH", "TERM"]);

/**
 * Which of Coolify's container variables Tugra's app record has to learn: Coolify's `env` entries (salted hashes, from the run read) that the record
 * does not have (`absent`) or has with another value (`differs`, by the hash of the value the hub knows itself; a value the hash cannot judge, such as
 * one with a quote, is fetched and compared exactly). Names only. A name the carry already brings (a recorded `carry.env`) is left to it. A value the
 * record has that names a host of THIS takeover's own Tugra resources (the env remap rewrote a database or service host there) is only a candidate
 * (`verify`): the caller reads Coolify's own value and keeps it only when that value names the same resource ({@link namesSameResources}), since a
 * value that names a NEIGHBOUR's resource of the same move is as foreign as another project's. One that names a host of another resource (another
 * project's database, a Coolify uuid no item of the move owns) is `foreign`: never kept and never read over, the caller blocks and names it. Every
 * other differing name is fetched and carried from Coolify's container.
 */
export function envToLearn(
  coolify: AppRuntime,
  tugraEnv: Readonly<Record<string, string>>,
  opts: { salt: string; carried: readonly string[]; own: OwnScope },
): { fetch: string[]; verify: string[]; foreign: string[] } {
  const fetch: string[] = [];
  const verify: string[] = [];
  const foreign: string[] = [];
  const carried = new Set(opts.carried);
  for (const e of coolify.spec.env) {
    const eq = e.indexOf("=");
    const k = e.slice(0, eq);
    const h = e.slice(eq + 3);
    if (!KEY_RE.test(k) || ENV_NEVER.has(k)) continue;
    const tv = Object.prototype.hasOwnProperty.call(tugraEnv, k) ? tugraEnv[k] : undefined;
    // the run carry adds Coolify's own variable only where the record has none: a record holding it with another value (an import's guess of
    // COOLIFY_BRANCH for an image app Coolify ran with an empty one) would win over the carry, so that value is set to Coolify's like any other
    if (carried.has(k) && tv === undefined) continue;
    if (tv !== undefined && envEntryHash(opts.salt, k, tv) === h) continue;
    if (tv !== undefined && foreignHostsIn(k, tv, opts.own).length > 0) {
      foreign.push(k);
      continue;
    }
    if (tv !== undefined && namesHost(tv, opts.own.hosts)) {
      verify.push(k);
      continue;
    }
    fetch.push(k);
  }
  // one read asks for at most APPENV_MAX_NAMES names; a name that does not fit is never taken as verified
  const room = Math.max(0, APPENV_MAX_NAMES - Math.min(fetch.length, APPENV_MAX_NAMES));
  return { fetch: fetch.slice(0, APPENV_MAX_NAMES), verify: verify.slice(0, room), foreign: [...foreign, ...verify.slice(room)] };
}
