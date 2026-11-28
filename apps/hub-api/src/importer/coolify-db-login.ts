/**
 * The login of a Coolify database container, read from the container's OWN environment on the host (Coolify standalone databases are named
 * by their uuid and start with the credentials in their env), and the comparison of two logins by HASH.
 *
 * Why it exists: an in-place takeover runs Tugra's database container on Coolify's data directory. The data only knows Coolify's roles, so Tugra's
 * container must carry Coolify's login, never a freshly minted one. Leaf module (no imports from the importer or the takeover): the importer
 * (a NEW in-place import creates the database with this login), the takeover (the pre-handover check and the repair of a database that was
 * created with another login) and the specs all use it.
 *
 * Secrets: the script runs on the host and prints values base64-encoded so they survive the line protocol; the hub parses them into memory,
 * hands them to the encrypted credential store of the database and drops them. Nothing here logs, throws or returns a value in a message: a
 * failure is a fixed reason, a mismatch is a list of field NAMES.
 */
import { createHash } from "node:crypto";
import { shq } from "../deploy/deploy-script";

export const LOGIN_MARK = "TUGRA_DBLOGIN";

/** Engines whose login can be read from a Coolify container (the takeover's fingerprint engines). */
export type LoginEngine = "POSTGRES" | "MYSQL" | "MARIADB" | "MONGO" | "REDIS" | "KEYDB" | "DRAGONFLY" | "CLICKHOUSE";
export const LOGIN_ENGINES: readonly LoginEngine[] = ["POSTGRES", "MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB", "DRAGONFLY", "CLICKHOUSE"];
export const isLoginEngine = (e: string): e is LoginEngine => (LOGIN_ENGINES as readonly string[]).includes(e);
const isRedisFamily = (e: LoginEngine): boolean => e === "REDIS" || e === "KEYDB" || e === "DRAGONFLY";

/** What the engine's data directory (or, for the redis family, its command line) was started with. `rootPassword` only where the engine keeps one apart. */
export interface DbLogin {
  user?: string;
  password: string;
  database?: string;
  rootPassword?: string;
}

/** The fields a login is compared on (names only ever leave this file). */
export type LoginField = "user" | "password" | "database" | "root_password";

/** The environment variables the script prints (names only; every other variable of the container stays on the host). */
const ENV_KEYS = [
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
  "MYSQL_USER",
  "MYSQL_PASSWORD",
  "MYSQL_DATABASE",
  "MYSQL_ROOT_PASSWORD",
  "MARIADB_USER",
  "MARIADB_PASSWORD",
  "MARIADB_DATABASE",
  "MARIADB_ROOT_PASSWORD",
  "MONGO_INITDB_ROOT_USERNAME",
  "MONGO_INITDB_ROOT_PASSWORD",
  "MONGO_INITDB_DATABASE",
  "REDIS_PASSWORD",
  "KEYDB_PASSWORD",
  "DRAGONFLY_PASSWORD",
  "DFLY_requirepass",
  "CLICKHOUSE_USER",
  "CLICKHOUSE_PASSWORD",
  "CLICKHOUSE_DB",
  "CLICKHOUSE_ADMIN_USER",
  "CLICKHOUSE_ADMIN_PASSWORD",
] as const;

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export interface LoginTarget {
  /** The container: its recorded id, or the name Coolify gave it (the database's uuid). The ref is what the result is keyed by. */
  ref: string;
  engine: LoginEngine;
  /** When given, the container is read only while it still has this name and image (a recorded container is never read after it was replaced). */
  name?: string;
  image?: string;
}

/**
 * Per container: whether it is there and the values of {@link ENV_KEYS} that it has, plus (a redis-family container only) the arguments that
 * carry `requirepass` and the one after it. Values are base64 on one line. Read-only: `docker inspect` only.
 */
export function buildDbLoginReadScript(targets: readonly LoginTarget[]): string {
  for (const t of targets) {
    if (!REF_RE.test(t.ref)) throw new Error("db-login: invalid container reference");
    if (!isLoginEngine(t.engine)) throw new Error("db-login: unsupported engine");
    if ((t.name === undefined) !== (t.image === undefined)) throw new Error("db-login: name and image go together");
    if (t.name !== undefined && (!REF_RE.test(t.name) || !IMAGE_RE.test(t.image as string))) throw new Error("db-login: invalid recorded container");
  }
  const keys = ENV_KEYS.join("|");
  return [
    "set -u",
    "b64() { printf %s \"$1\" | base64 | tr -d '\\n'; }",
    "read_one() {",
    // $1 = container ref, $2 = recorded name or "-", $3 = recorded image or "-", $4 = "redis" for the redis family
    `  docker inspect "$1" >/dev/null 2>&1 || { printf '${LOGIN_MARK}|%s|absent\\n' "$1"; return; }`,
    '  if [ "$2" != "-" ]; then',
    `    cur="$(docker inspect -f '{{.Name}}|{{.Config.Image}}' "$1" 2>/dev/null)" || { printf '${LOGIN_MARK}|%s|absent\\n' "$1"; return; }`,
    `    [ "$cur" = "/$2|$3" ] || { printf '${LOGIN_MARK}|%s|changed\\n' "$1"; return; }`,
    "  fi",
    `  printf '${LOGIN_MARK}|%s|present\\n' "$1"`,
    `  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | while IFS= read -r l; do`,
    '    k="${l%%=*}"; v="${l#*=}"',
    `    case "$k" in ${keys}) printf '${LOGIN_MARK}|%s|env|%s|%s\\n' "$1" "$k" "$(b64 "$v")" ;; esac`,
    "  done",
    // only the arguments that carry requirepass (and the one after it), and only for the engines that take their password there
    '  if [ "$4" = redis ]; then',
    `    docker inspect -f '{{range .Config.Entrypoint}}{{println .}}{{end}}{{range .Config.Cmd}}{{println .}}{{end}}' "$1" 2>/dev/null | { prev=""; while IFS= read -r a; do`,
    `      case "$prev$a" in *requirepass*) printf '${LOGIN_MARK}|%s|arg|%s\\n' "$1" "$(b64 "$a")" ;; esac`,
    '      prev="$a"',
    "    done; }",
    "  fi",
    "}",
    ...targets.map((t) => `read_one ${shq(t.ref)} ${shq(t.name ?? "-")} ${shq(t.image ?? "-")} ${shq(isRedisFamily(t.engine) ? "redis" : "-")}`),
    "",
  ].join("\n");
}

// ───────────────────────────── parse ─────────────────────────────

/** What the host said about one container. `env` and `args` hold values: keep them in memory only. */
export interface LoginRead {
  state: "present" | "absent" | "changed";
  env: Record<string, string>;
  args: string[];
}

/** Parse the read output keyed by ref. `null` for a cut output; a ref without a line is absent from the map (never a login). */
export function parseDbLoginRead(out: string, refs: readonly string[]): Map<string, LoginRead> | null {
  if (out.includes("…(truncated)")) return null;
  const want = new Set(refs);
  const res = new Map<string, LoginRead>();
  const dec = (v: string): string | null => (/^[A-Za-z0-9+/]*={0,2}$/.test(v) ? Buffer.from(v, "base64").toString("utf8") : null);
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] !== LOGIN_MARK || f.length < 3 || !want.has(f[1])) continue;
    const ref = f[1];
    if (f[2] === "absent" || f[2] === "changed" || f[2] === "present") {
      if (f.length === 3) res.set(ref, { state: f[2], env: {}, args: [] });
      continue;
    }
    const cur = res.get(ref);
    if (!cur || cur.state !== "present") continue;
    if (f[2] === "env" && f.length === 5 && (ENV_KEYS as readonly string[]).includes(f[3])) {
      const v = dec(f[4]);
      if (v !== null) cur.env[f[3]] = v;
    } else if (f[2] === "arg" && f.length === 4) {
      const v = dec(f[3]);
      if (v !== null) cur.args.push(v);
    }
  }
  return res;
}

// ───────────────────────────── the login a read means ─────────────────────────────

/** `$NAME` / `${NAME}` as a whole argument: the value lives in the container's env. */
const ENV_REF = /^\$(?:\{(\w+)\}|(\w+))$/;

/** The password after `--requirepass`, in the argument list of the container (a separate argument, `--requirepass=x`, or inside a `sh -c` string). */
function requirepassOf(args: readonly string[], env: Readonly<Record<string, string>>): string | undefined {
  const resolve = (raw: string): string | undefined => {
    const m = ENV_REF.exec(raw);
    if (!m) return raw;
    return env[m[1] ?? m[2]];
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--requirepass") {
      const next = args[i + 1];
      if (next !== undefined) return resolve(next);
      continue;
    }
    const eq = /^--requirepass=(.*)$/s.exec(a);
    if (eq) return resolve(eq[1]);
    const inline = /--requirepass[ =]+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(a);
    if (inline) return resolve(inline[1] ?? inline[2] ?? inline[3]);
  }
  return undefined;
}

export type LoginReadFailure = "absent" | "changed" | "incomplete" | "invalid";

// A name Tugra accepts as a database user or database (the same shape DatabasesService.createForImport enforces) and a password it stores.
const IDENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
const okIdent = (v: string | undefined): boolean => v === undefined || IDENT_RE.test(v);
const okSecret = (v: string | undefined): boolean => v === undefined || (v.length >= 1 && v.length <= 256 && !/[\u0000\r\n]/.test(v));

/**
 * The login of one container as its own environment says (what the engine's data directory was initialised with, or for the redis family what
 * its command line asks for). `incomplete`: a value the engine needs is not there. `invalid`: a value Tugra could not store faithfully.
 */
export function loginFromRead(engine: LoginEngine, read: LoginRead | undefined): { ok: true; login: DbLogin } | { ok: false; reason: LoginReadFailure } {
  if (!read) return { ok: false, reason: "absent" };
  if (read.state !== "present") return { ok: false, reason: read.state };
  const e = read.env;
  const nz = (v: string | undefined): string | undefined => (v !== undefined && v !== "" ? v : undefined);
  let login: DbLogin | null = null;
  switch (engine) {
    case "POSTGRES": {
      const password = nz(e.POSTGRES_PASSWORD);
      if (!password) return { ok: false, reason: "incomplete" };
      const user = nz(e.POSTGRES_USER) ?? "postgres";
      login = { user, password, database: nz(e.POSTGRES_DB) ?? user };
      break;
    }
    case "MYSQL":
    case "MARIADB": {
      const p = engine === "MARIADB" ? "MARIADB" : "MYSQL";
      const pick = (k: string): string | undefined => nz(e[`${p}_${k}`]) ?? (engine === "MARIADB" ? nz(e[`MYSQL_${k}`]) : undefined);
      const root = pick("ROOT_PASSWORD");
      const user = pick("USER");
      const password = pick("PASSWORD") ?? (user ? undefined : root);
      if (!password) return { ok: false, reason: "incomplete" };
      login = { user: user ?? "root", password, database: pick("DATABASE") ?? "mysql", ...(root && root !== password ? { rootPassword: root } : {}) };
      break;
    }
    case "MONGO": {
      const user = nz(e.MONGO_INITDB_ROOT_USERNAME);
      const password = nz(e.MONGO_INITDB_ROOT_PASSWORD);
      if (!user || !password) return { ok: false, reason: "incomplete" };
      login = { user, password, database: nz(e.MONGO_INITDB_DATABASE) ?? "admin" };
      break;
    }
    case "CLICKHOUSE": {
      const password = nz(e.CLICKHOUSE_PASSWORD) ?? nz(e.CLICKHOUSE_ADMIN_PASSWORD);
      if (!password) return { ok: false, reason: "incomplete" };
      login = { user: nz(e.CLICKHOUSE_USER) ?? nz(e.CLICKHOUSE_ADMIN_USER) ?? "default", password, database: nz(e.CLICKHOUSE_DB) ?? "default" };
      break;
    }
    case "REDIS":
    case "KEYDB":
    case "DRAGONFLY": {
      const fromEnv = engine === "REDIS" ? nz(e.REDIS_PASSWORD) : engine === "KEYDB" ? nz(e.KEYDB_PASSWORD) : nz(e.DRAGONFLY_PASSWORD) ?? nz(e.DFLY_requirepass);
      // the command line is what the server actually runs with; the env is where Coolify keeps the same value
      const password = nz(requirepassOf(read.args, e)) ?? fromEnv;
      if (!password) return { ok: false, reason: "incomplete" };
      login = { password };
      break;
    }
  }
  if (!okIdent(login.user) || !okIdent(login.database) || !okSecret(login.password) || !okSecret(login.rootPassword)) return { ok: false, reason: "invalid" };
  return { ok: true, login };
}

// ───────────────────────────── compare by hash ─────────────────────────────

/** A stored Tugra credential as the engine's container would be started with it (see `credentialEnv` / `engineCommand`). */
export interface StoredLogin {
  username?: string;
  password: string;
  database?: string;
  rootPassword?: string;
}

/** The values a login stands for, per field, the way the engine reads them (defaults filled in), so two spellings of one login compare equal. */
function canonical(engine: LoginEngine, l: { user?: string; password: string; database?: string; rootPassword?: string }): Partial<Record<LoginField, string>> {
  switch (engine) {
    case "POSTGRES": {
      const user = l.user || "postgres";
      return { user, password: l.password, database: l.database || user };
    }
    case "MYSQL":
    case "MARIADB":
      return { user: l.user || "root", password: l.password, database: l.database || "mysql", root_password: l.rootPassword || l.password };
    case "MONGO":
      return { user: l.user ?? "", password: l.password };
    case "CLICKHOUSE":
      return { user: l.user || "default", password: l.password, database: l.database || "default" };
    default:
      return { password: l.password };
  }
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Per-field hashes of a login: what is compared and what may be stored; the values cannot be got back from them. */
export function loginHashes(engine: LoginEngine, l: { user?: string; password: string; database?: string; rootPassword?: string }): Partial<Record<LoginField, string>> {
  const out: Partial<Record<LoginField, string>> = {};
  for (const [k, v] of Object.entries(canonical(engine, l)) as Array<[LoginField, string]>) out[k] = sha(`${engine}\u0000${k}\u0000${v}`);
  return out;
}

/** One hash of the whole login. */
export function loginDigest(engine: LoginEngine, l: { user?: string; password: string; database?: string; rootPassword?: string }): string {
  const h = loginHashes(engine, l);
  return sha(Object.keys(h).sort().map((k) => `${k}=${h[k as LoginField]}`).join("\n"));
}

/** The field names on which two logins differ (empty = the same login). */
export function loginDiff(engine: LoginEngine, a: { user?: string; password: string; database?: string; rootPassword?: string }, b: { user?: string; password: string; database?: string; rootPassword?: string }): LoginField[] {
  const ha = loginHashes(engine, a);
  const hb = loginHashes(engine, b);
  return (Object.keys({ ...ha, ...hb }) as LoginField[]).filter((k) => ha[k] !== hb[k]).sort();
}

/** The login a Tugra database record stands for, in the shape {@link loginDiff} takes. */
export const loginOfStored = (c: StoredLogin): DbLogin => ({ user: c.username, password: c.password, database: c.database, ...(c.rootPassword ? { rootPassword: c.rootPassword } : {}) });

/** A hash that is a hex digest (the shape the specs and the stored per-field hashes use). */
export const isHexDigest = (v: unknown): v is string => typeof v === "string" && HEX64.test(v);
