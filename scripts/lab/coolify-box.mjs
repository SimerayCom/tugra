#!/usr/bin/env node
// The Coolify-shaped box tool (scripts/lab/coolify-box.sh calls it). Plain Node >= 22, stdlib only, and openssl for the certificates.
//
//   coolify-box.mjs ident <len>                   a random lowercase identifier (starts with a letter)
//   coolify-box.mjs pw <len> [--special]          a random password; --special adds characters that need URL encoding (@ : / ? # %)
//   coolify-box.mjs app-key                        a Laravel-style APP_KEY ("base64:" + 32 bytes)
//   coolify-box.mjs acme <dir> <host>...           a lab CA, a leaf certificate for the hosts, and acme.json in Traefik's format
//   coolify-box.mjs sql <spec.json>                the SQL that builds a Coolify-shaped `coolify-db` (stdout; it carries secrets, pipe it, never log it)
//   coolify-box.mjs plan <out.json> --worker-ip IP --hosts a,b ...   draw a random box identity into a 0600 file (see planBox)
//   coolify-box.mjs get <spec.json> <dotted.path>  one value of the spec (a secret goes to a variable, never to a log)
//   coolify-box.mjs url-parts                      stdin: a connection URL; prints "host port" (never the credentials)
//   coolify-box.mjs url-shape                      stdin: a connection URL; prints the sha256 of everything except the host
//
// Nothing here prints a secret unless the caller asked for exactly that value with `get` or `pw`, and the lab scripts only ever assign
// those to a shell variable or pass them through the environment of a container (never argv, never a check description, never a log).
import { createCipheriv, createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SPECIAL = "@:/?#%";

/** A random identifier: a lowercase letter first, then lowercase letters and digits (a valid role, database and docker name). */
export function randomIdent(len) {
  const tail = LOWER + "0123456789";
  let s = LOWER[randomInt(LOWER.length)];
  while (s.length < len) s += tail[randomInt(tail.length)];
  return s;
}

/** A random password of exactly `len` characters. `special` swaps a few positions for characters a URL must percent-encode. */
export function randomPassword(len, special = false) {
  let s = "";
  while (s.length < len) s += ALNUM[randomInt(ALNUM.length)];
  if (special) {
    const chars = s.split("");
    for (let i = 0; i < SPECIAL.length; i++) chars[2 + i * 3] = SPECIAL[i];
    s = chars.join("");
  }
  return s;
}

export function randomAppKey() {
  return `base64:${randomBytes(32).toString("base64")}`;
}

/** PHP serialize() of a string, the form Laravel's encrypt() stores. */
export function phpSerialize(s) {
  return `s:${Buffer.byteLength(s)}:"${s}";`;
}

/**
 * The Laravel payload of a value (base64 of {iv, value, mac, tag}; AES-256-CBC with an HMAC-SHA256 over the base64 iv and value).
 * `serialized` true = encrypt() (a PHP-serialized string), false = encryptString() (the plain text).
 */
export function laravelEncrypt(plain, appKey, serialized) {
  const raw = appKey.startsWith("base64:") ? Buffer.from(appKey.slice(7), "base64") : Buffer.from(appKey);
  if (raw.length !== 32) throw new Error("the lab APP_KEY must be 32 bytes");
  const iv = randomBytes(16);
  const c = createCipheriv("aes-256-cbc", raw, iv);
  const value = Buffer.concat([c.update(serialized ? phpSerialize(plain) : plain, "utf8"), c.final()]).toString("base64");
  const ivB = iv.toString("base64");
  const mac = createHmac("sha256", raw).update(ivB + value).digest("hex");
  return Buffer.from(JSON.stringify({ iv: ivB, value, mac, tag: "" })).toString("base64");
}

const sq = (v) => (v === null || v === undefined ? "null" : typeof v === "boolean" ? (v ? "true" : "false") : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const insert = (table, row) => `insert into public.${table} (${Object.keys(row).map((k) => `"${k}"`).join(", ")}) values (${Object.values(row).map(sq).join(", ")});`;
const T = "App\\Models\\";
const SD = `${T}StandaloneDocker`;

const DDL = {
  teams: "id bigint primary key, name text, description text, personal_team boolean",
  team_user: "team_id bigint, user_id bigint, role text",
  servers: 'id bigint primary key, uuid text, name text, description text, ip text, port int, "user" text, team_id bigint, private_key_id bigint, unreachable_count int, server_metadata text, deleted_at timestamp',
  server_settings: "server_id bigint, is_reachable boolean, is_usable boolean, is_build_server boolean, is_swarm_manager boolean, is_swarm_worker boolean, wildcard_domain text",
  projects: "id bigint primary key, uuid text, name text, description text, team_id bigint",
  environments: "id bigint primary key, uuid text, name text, description text, project_id bigint",
  standalone_dockers: "id bigint primary key, uuid text, name text, network text, server_id bigint",
  applications:
    "id bigint primary key, uuid text, name text, description text, fqdn text, git_repository text, git_branch text, build_pack text, ports_exposes text, ports_mappings text, " +
    "docker_registry_image_name text, docker_registry_image_tag text, environment_id bigint, destination_id bigint, destination_type text, status text, restart_count int, " +
    "health_check_enabled boolean, health_check_path text, limits_memory text, limits_cpus text, deleted_at timestamp",
  application_settings: "application_id bigint, is_static boolean, is_spa boolean, custom_container_name_prefix text",
  standalone_postgresqls:
    "id bigint primary key, uuid text, name text, description text, image text, status text, environment_id bigint, destination_id bigint, destination_type text, is_public boolean, public_port int, " +
    "postgres_user text, postgres_password text, postgres_db text, limits_memory text, limits_cpus text, deleted_at timestamp",
  standalone_mariadbs:
    "id bigint primary key, uuid text, name text, description text, image text, status text, environment_id bigint, destination_id bigint, destination_type text, is_public boolean, public_port int, " +
    "mariadb_user text, mariadb_password text, mariadb_root_password text, mariadb_database text, limits_memory text, limits_cpus text, deleted_at timestamp",
  standalone_redis:
    "id bigint primary key, uuid text, name text, description text, image text, status text, environment_id bigint, destination_id bigint, destination_type text, is_public boolean, public_port int, " +
    "limits_memory text, limits_cpus text, deleted_at timestamp",
  environment_variables:
    "id bigint primary key, uuid text, key text, value text, is_preview boolean, is_buildtime boolean, is_runtime boolean, is_literal boolean, is_multiline boolean, is_shown_once boolean, resourceable_type text, resourceable_id bigint",
  local_persistent_volumes: "id bigint primary key, name text, mount_path text, host_path text, resource_id bigint, resource_type text",
  migrations: "id serial primary key, migration text, batch int",
};

const ENGINE_TABLE = { postgres: ["standalone_postgresqls", `${T}StandalonePostgresql`], mariadb: ["standalone_mariadbs", `${T}StandaloneMariadb`], redis: ["standalone_redis", `${T}StandaloneRedis`] };

/**
 * The SQL of a Coolify-shaped control-plane database from a box spec:
 *   { appKey, workerIp, network, hosts: [host...], app: { id, uuid, name, image, tag, port, volume, env: {K: V} },
 *     dbs: [{ engine: postgres|mariadb|redis, id, uuid, name, image, user, db, password, rootPassword, publicPort, memory, cpus, volume }] }
 * Secrets are stored the way Coolify stores them: a database password with encryptString (plain text inside), an environment value
 * with encrypt() (a PHP-serialized string). A database's USER and DATABASE are plain columns, as in Coolify.
 */
export function buildCoolifySql(spec) {
  const out = ["begin;"];
  for (const [name, ddl] of Object.entries(DDL)) out.push(`create table public.${name} (${ddl});`);
  out.push(insert("teams", { id: 0, name: "Root Team", description: null, personal_team: true }));
  out.push(insert("team_user", { team_id: 0, user_id: 0, role: "owner" }));
  out.push(insert("servers", { id: 0, uuid: "lab-srv-local", name: "localhost", description: "This server", ip: "host.docker.internal", port: 22, user: "root", team_id: 0, private_key_id: 1, unreachable_count: 0, server_metadata: null, deleted_at: null }));
  out.push(insert("servers", { id: 1, uuid: "lab-srv-worker", name: "worker", description: "The box the apps run on", ip: spec.workerIp ?? "192.0.2.10", port: 22, user: "root", team_id: 0, private_key_id: 1, unreachable_count: 0, server_metadata: null, deleted_at: null }));
  for (const id of [0, 1]) out.push(insert("server_settings", { server_id: id, is_reachable: true, is_usable: true, is_build_server: false, is_swarm_manager: false, is_swarm_worker: false, wildcard_domain: null }));
  out.push(insert("projects", { id: 1, uuid: "lab-project", name: "Lab", description: null, team_id: 0 }));
  out.push(insert("environments", { id: 1, uuid: "lab-env", name: "production", description: null, project_id: 1 }));
  out.push(insert("standalone_dockers", { id: 0, uuid: "lab-docker-local", name: "coolify", network: "coolify", server_id: 0 }));
  out.push(insert("standalone_dockers", { id: 1, uuid: "lab-docker-worker", name: "worker", network: spec.network ?? "coolify", server_id: 1 }));
  out.push(insert("migrations", { migration: "2025_11_20_000000_lab_box", batch: 1 }));

  let envId = 0;
  let volId = 0;
  const env = (resourceType, resourceId, key, value) =>
    out.push(
      insert("environment_variables", {
        id: ++envId, uuid: `lab-env-${envId}`, key, value: laravelEncrypt(value, spec.appKey, true), is_preview: false, is_buildtime: false, is_runtime: true, is_literal: true, is_multiline: false, is_shown_once: false,
        resourceable_type: resourceType, resourceable_id: resourceId,
      }),
    );
  const vol = (name, mount, resourceId, resourceType) => out.push(insert("local_persistent_volumes", { id: ++volId, name, mount_path: mount, host_path: null, resource_id: resourceId, resource_type: resourceType }));

  for (const d of spec.dbs ?? []) {
    const [table, type] = ENGINE_TABLE[d.engine];
    const base = { id: d.id, uuid: d.uuid, name: d.name, description: null, image: d.image, status: "running:healthy", environment_id: 1, destination_id: 1, destination_type: SD, is_public: !!d.publicPort, public_port: d.publicPort ?? null, limits_memory: d.memory ?? "0", limits_cpus: d.cpus ?? "0", deleted_at: null };
    if (d.engine === "postgres") {
      out.push(insert(table, { ...base, postgres_user: d.user, postgres_password: laravelEncrypt(d.password, spec.appKey, false), postgres_db: d.db }));
      vol(d.volume, "/var/lib/postgresql/data", d.id, type);
    } else if (d.engine === "mariadb") {
      out.push(insert(table, { ...base, mariadb_user: d.user, mariadb_password: laravelEncrypt(d.password, spec.appKey, false), mariadb_root_password: laravelEncrypt(d.rootPassword ?? d.password, spec.appKey, false), mariadb_database: d.db }));
      vol(d.volume, "/var/lib/mysql", d.id, type);
    } else {
      out.push(insert(table, base));
      env(type, d.id, "REDIS_PASSWORD", d.password); // a Coolify Redis keeps its password in environment_variables
      vol(d.volume, "/data", d.id, type);
    }
  }

  const a = spec.app;
  if (a) {
    out.push(
      insert("applications", {
        id: a.id, uuid: a.uuid, name: a.name, description: null, fqdn: (spec.hosts ?? []).map((h) => `https://${h}`).join(","), git_repository: null, git_branch: null, build_pack: "dockerimage", ports_exposes: String(a.port), ports_mappings: null,
        docker_registry_image_name: a.image, docker_registry_image_tag: a.tag, environment_id: 1, destination_id: 1, destination_type: SD, status: "running:healthy", restart_count: 0,
        health_check_enabled: false, health_check_path: null, limits_memory: "0", limits_cpus: "0", deleted_at: null,
      }),
    );
    out.push(insert("application_settings", { application_id: a.id, is_static: false, is_spa: false, custom_container_name_prefix: null }));
    for (const [k, v] of Object.entries(a.env ?? {})) env(`${T}Application`, a.id, k, v);
    if (a.volume) vol(a.volume, "/app/uploads", a.id, `${T}Application`);
  }
  out.push("commit;");
  return out.join("\n") + "\n";
}

/** A lab CA and a leaf certificate for `hosts`, and the acme.json Traefik reads (resolver `letsencrypt`, certificate and key base64 PEM). */
export function buildAcme(dir, hosts) {
  mkdirSync(dir, { recursive: true });
  const o = (name) => join(dir, name);
  const sh = (args, input) => execFileSync("openssl", args, { stdio: ["pipe", "pipe", "pipe"], input });
  sh(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=Tugra Lab CA", "-keyout", o("ca.key"), "-out", o("ca.pem")]);
  sh(["req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${hosts[0]}`, "-keyout", o("leaf.key"), "-out", o("leaf.csr")]);
  writeFileSync(o("ext.cnf"), `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(",")}\nbasicConstraints=CA:FALSE\n`);
  sh(["x509", "-req", "-in", o("leaf.csr"), "-CA", o("ca.pem"), "-CAkey", o("ca.key"), "-CAcreateserial", "-days", "365", "-extfile", o("ext.cnf"), "-out", o("leaf.pem")]);
  const chain = readFileSync(o("leaf.pem"), "utf8") + readFileSync(o("ca.pem"), "utf8");
  const b64 = (s) => Buffer.from(s).toString("base64");
  const acme = {
    letsencrypt: {
      Account: { Email: "", Registration: null, PrivateKey: null, KeyType: "" },
      Certificates: [{ domain: { main: hosts[0], ...(hosts.length > 1 ? { sans: hosts.slice(1) } : {}) }, certificate: b64(chain), key: b64(readFileSync(o("leaf.key"), "utf8")), Store: "default" }],
    },
  };
  writeFileSync(o("acme.json"), JSON.stringify(acme));
  chmodSync(o("acme.json"), 0o600);
  chmodSync(o("ca.key"), 0o600);
  chmodSync(o("leaf.key"), 0o600);
  return { ca: o("ca.pem"), acme: o("acme.json") };
}

/** host and port of a connection URL, and a hash of the rest (user, password, path, query): equal shapes mean the credentials did not move. */
export function urlParts(url) {
  const u = new URL(url);
  return { host: u.hostname, port: u.port, shape: createHash("sha256").update(`${u.protocol}${u.username}:${u.password}@${u.port}${u.pathname}${u.search}`).digest("hex") };
}

const hex = (n) => randomBytes(n).toString("hex");
/** A Coolify-style resource id: 24 lowercase alphanumerics starting with a letter. */
export const coolifyUuid = () => `l${hex(12).slice(0, 23)}`;

const enc = encodeURIComponent;

/**
 * The identity of a lab box, drawn at random so a fixture can never agree with what Tugra mints by accident: a 12 character role, a random
 * database name, a 32 character password (`special`: with characters a URL must percent-encode), and a second role with its own password.
 * `engines` is a subset of pg, redis, mariadb. Everything is written to one 0600 file; a secret is read back only by `get`.
 */
export function planBox(o) {
  const engines = o.engines ?? ["pg", "redis"];
  const special = !!o.special;
  const stamp = `${Math.floor(Date.now() / 1000)}000`;
  const appUuid = coolifyUuid();
  const dbs = [];
  let id = 0;
  if (engines.includes("pg")) {
    const uuid = coolifyUuid();
    dbs.push({ engine: "postgres", id: ++id, uuid, container: uuid, name: `pg-${randomIdent(5)}`, image: o.pgImage, user: randomIdent(12), db: randomIdent(10), password: randomPassword(32, special), user2: randomIdent(12), password2: randomPassword(32, false), publicPort: 15000 + randomInt(4000), memory: "512m", cpus: "1", volume: `postgres-data-${uuid}` });
  }
  if (engines.includes("redis")) {
    const uuid = coolifyUuid();
    dbs.push({ engine: "redis", id: ++id, uuid, container: uuid, name: `redis-${randomIdent(5)}`, image: o.redisImage, password: randomPassword(32, special), memory: "256m", cpus: "1", volume: `redis-data-${uuid}` });
  }
  if (engines.includes("mariadb")) {
    const uuid = coolifyUuid();
    dbs.push({ engine: "mariadb", id: ++id, uuid, container: uuid, name: `maria-${randomIdent(5)}`, image: o.mariadbImage, user: randomIdent(12), db: randomIdent(10), password: randomPassword(32, special), rootPassword: randomPassword(32, false), memory: "512m", cpus: "1", volume: `mariadb-data-${uuid}` });
  }
  const env = { PORT: "8080", NODE_ENV: "production", COOLIFY_FQDN: o.hosts.join(","), COOLIFY_URL: o.hosts.map((h) => `https://${h}`).join(",") };
  for (const d of dbs) {
    if (d.engine === "postgres") env.DATABASE_URL = `postgres://${enc(d.user)}:${enc(d.password)}@${d.uuid}:5432/${d.db}`;
    if (d.engine === "redis") env.REDIS_URL = `redis://default:${enc(d.password)}@${d.uuid}:6379/0`;
    if (d.engine === "mariadb") env.MARIADB_URL = `mysql://${enc(d.user)}:${enc(d.password)}@${d.uuid}:3306/${d.db}`;
  }
  return {
    appKey: randomAppKey(), workerIp: o.workerIp, network: "coolify", hosts: o.hosts, stamp,
    app: { id: 1, uuid: appUuid, container: `${appUuid}-${stamp}`, name: `app-${randomIdent(5)}`, image: o.appImage, tag: o.appTag, port: 8080, volume: `${appUuid}-uploads`, env },
    dbs,
  };
}

function dig(obj, path) {
  return path.split(".").reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);
}

function main() {
  const [cmd, ...a] = process.argv.slice(2);
  switch (cmd) {
    case "ident": return void console.log(randomIdent(Number(a[0] || 12)));
    case "pw": return void console.log(randomPassword(Number(a[0] || 32), a.includes("--special")));
    case "app-key": return void console.log(randomAppKey());
    case "acme": {
      const r = buildAcme(a[0], a.slice(1));
      console.log(`CB_CA=${r.ca}\nCB_ACME=${r.acme}`);
      return;
    }
    case "sql": return void process.stdout.write(buildCoolifySql(JSON.parse(readFileSync(a[0], "utf8"))));
    case "plan": {
      // plan <out.json> --worker-ip IP --hosts a,b --engines pg,redis --app-image IMG --app-tag TAG --pg-image I --redis-image I --mariadb-image I [--special]
      const f = (name) => a[a.indexOf(`--${name}`) + 1];
      const spec = planBox({ workerIp: f("worker-ip"), hosts: f("hosts").split(","), engines: f("engines")?.split(","), appImage: f("app-image"), appTag: f("app-tag"), pgImage: f("pg-image"), redisImage: f("redis-image"), mariadbImage: f("mariadb-image"), special: a.includes("--special") });
      writeFileSync(a[0], JSON.stringify(spec, null, 2), { mode: 0o600 });
      chmodSync(a[0], 0o600);
      return;
    }
    case "get": {
      const v = dig(JSON.parse(readFileSync(a[0], "utf8")), a[1]);
      if (v === undefined) throw new Error(`no ${a[1]} in the spec`);
      return void process.stdout.write(String(v));
    }
    case "url-parts": {
      const p = urlParts(readFileSync(0, "utf8").trim());
      return void console.log(`${p.host} ${p.port}`);
    }
    case "url-shape": return void console.log(urlParts(readFileSync(0, "utf8").trim()).shape);
    default: throw new Error("usage: coolify-box.mjs ident|pw|app-key|acme|plan|sql|get|url-parts|url-shape");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (e) { console.error(`coolify-box: ${e.message}`); process.exit(1); }
}
