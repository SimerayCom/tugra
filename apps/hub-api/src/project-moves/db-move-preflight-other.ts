/**
 * Before a project move starts: what a MongoDB, MySQL / MariaDB or Redis / KeyDB database of the project needs said up front (rows 15 to
 * 26 of the move matrix). Read-only probes of each running source database (a script run in its container: only a version, a replica-set
 * name and a count come back), then pure rules:
 *
 *  - MongoDB replica set (row 19): the copy is ONE node, standalone. The member list, the set name and an app's `?replicaSet=` do not
 *    carry. A blocker the owner clears by acknowledging it (`acknowledge.mongoReplicaSet`); once acknowledged it is a warning. A source
 *    that is a secondary is said too (its data may lag the primary).
 *  - Version (rows 14, 18, 26): the copy runs the image of the source, so a dump never meets an older server; a copy that WOULD run an
 *    older server than the one that made the dump (a tag that moved) is a blocker, never a surprise during the restore.
 *  - MySQL / MariaDB: the dump carries the one database the record names; other schemas of the server are said (not carried), and a
 *    server whose accounts cannot be read (the root login of the container does not work) says its accounts will not be carried.
 *
 * A probe that fails is a warning (the move can still run; its own checks after the restore are the net), never a silent pass.
 */
import { PROBE_NAME } from "../common/compose-members";
import { Injectable, Logger } from "@nestjs/common";
import type { PlanBlocker, Plan } from "./project-move-plan";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CryptoService } from "../crypto/crypto.service";
import { dbContainerName, type DbCredentials } from "../databases/database-script";
import { configReplicaSet, mongoProbeCommand, parseMongoProbe } from "../backups/mongo-move";
import { MYSQL_SYSTEM_USERS } from "../backups/mysql-move";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export const PREFLIGHT_OTHER_ENGINES: ReadonlySet<string> = new Set(["MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB"]);

export interface OtherDbProbe {
  /** MongoDB: featureCompatibilityVersion of the running server. */
  fcv?: string | null;
  /** The running server's own version (`7.0.14`, `8.4.13`, `11.4.2-MariaDB`...); null when it did not say. */
  version: string | null;
  /** MongoDB: the replica set the server belongs to, null for a standalone. */
  replicaSet?: { name: string; members: number; primary: boolean } | null;
  /** MySQL / MariaDB: user schemas of the server besides the one the record names; null when unknown. */
  extraSchemas?: number | null;
  /** MySQL / MariaDB: whether the accounts could be read (root login of the container). Redis / KeyDB: whether ACL LIST answers. */
  accountsReadable?: boolean | null;
  /** MySQL / MariaDB: views, routines, triggers and events whose definer is an account the server does not have. */
  orphanDefiners?: number | null;
  /** Redis / KeyDB: whether the server can hold a write pause. */
  canFence?: boolean | null;
  /** MariaDB (a server without super_read_only): accounts other than root that hold SUPER and so write through read_only; null when unknown or not applicable. */
  privilegedWriters?: number | null;
  /** Redis / KeyDB: `redis_mode` (standalone, cluster, sentinel). */
  mode?: string;
  /** Redis / KeyDB: `role` of INFO replication (master, slave). */
  role?: string;
  /** Redis / KeyDB: replicas connected to this server. */
  replicas?: number;
  /** Redis / KeyDB: the modules the server has loaded, with the file each was loaded from (null when MODULE LIST did not say). */
  modules?: Array<{ name: string; path: string | null }>;
  /** Redis / KeyDB: where the container has mounts (a module file under one comes from a volume, not from the image). */
  mounts?: string[];
  /** Redis / KeyDB: live `maxmemory` in bytes (0 = no limit) and `maxmemory-policy`. */
  maxmemory?: number;
  policy?: string;
  /** Redis / KeyDB: connections open besides the probe's own. */
  clients?: number;
}

export interface OtherDbFacts {
  name: string;
  engine: string;
  /** The image the copy will run (the source's own). */
  image: string;
  /** The config file of the source (MongoDB: may declare a replica set the live probe cannot see when the node is not yet initiated). */
  configReplicaSet: string | null;
  probe: OtherDbProbe | null;
  /** Redis / KeyDB: the host port the database publishes on the source server (null = internal only). */
  hostPort?: number | null;
  /** Redis / KeyDB: the text of the custom config file the copy is started with (null = none). */
  configText?: string | null;
  /** Redis / KeyDB: the memory of the server the copy goes to, when it is known. */
  targetMemBytes?: number | null;
  /** Redis / KeyDB: modules of the source that the copy's image does not have; `null` = the image could not be asked. */
  missingModules?: string[] | null;
}

/** The dotted number a version or an image tag starts with (`7.0.14`, `8`, `11-alpine` → 11), as components; null for `latest` and the like. */
export function versionParts(v: string | null | undefined): number[] | null {
  const m = (v ?? "").match(/^v?(\d+(?:\.\d+){0,3})/);
  return m ? m[1].split(".").map(Number) : null;
}

/** The tag of an image reference (`mongo:7.0` → 7.0); null for no tag or a digest. */
export function imageTag(image: string): string | null {
  const last = image.split("/").pop() ?? image;
  const i = last.indexOf(":");
  return i < 0 ? null : last.slice(i + 1);
}

/**
 * The copy would run an older server than the source: compare the major and the minor, as many of them as BOTH name (a tag `7` against a
 * server `7.2.4` is the major only). Equal or newer, or anything that cannot be read, is not a downgrade.
 */
export function isDowngrade(sourceVersion: string | null, targetImage: string): boolean {
  const s = versionParts(sourceVersion);
  const t = versionParts(imageTag(targetImage));
  if (!s || !t) return false;
  // the patch level is not compared: a dump of 7.0.14 loads into 7.0.12, a dump of 7.2 does not load into 7.0
  for (let i = 0; i < Math.min(s.length, t.length, 2); i++) {
    if (t[i] < s[i]) return true;
    if (t[i] > s[i]) return false;
  }
  return false;
}

export function assessOtherDbMoves(facts: OtherDbFacts[], acks: { mongoReplicaSet?: boolean; mysqlOrphanDefiners?: boolean }): { blockers: PlanBlocker[]; warnings: Plan["warnings"] } {
  const blockers: PlanBlocker[] = [];
  const warnings: Plan["warnings"] = [];
  for (const f of facts) {
    if (!f.probe) {
      warnings.push({ code: "db_probe_unavailable", ref: f.name });
      // a replica set declared in the config is known without the probe
      // the members of a set that cannot be probed cannot be counted: a lock on one of them fences nothing, so it is not moved
      if (f.engine === "MONGO" && f.configReplicaSet) blockers.push({ code: "db_replica_set_members", ref: f.name });
      continue;
    }
    if (isDowngrade(f.probe.version, f.image)) blockers.push({ code: "db_version_downgrade", ref: f.name });
    if (f.engine === "MONGO") {
      const rs = f.probe.replicaSet?.name ?? f.configReplicaSet;
      // a replica set is fenced only when it is ONE member: with more, the others take the writes the lock holds back from this one
      if (f.probe.replicaSet && f.probe.replicaSet.members !== 1) blockers.push({ code: "db_replica_set_members", ref: f.name });
      else if (rs) {
        if (acks.mongoReplicaSet) warnings.push({ code: "db_replica_set_single_node", ref: f.name });
        else blockers.push({ code: "db_replica_set", ref: f.name });
        if (f.probe.replicaSet && !f.probe.replicaSet.primary) warnings.push({ code: "db_source_secondary", ref: f.name });
      }
    }
    if ((f.engine === "MYSQL" || f.engine === "MARIADB") && (f.probe.extraSchemas ?? 0) > 0) warnings.push({ code: "db_extra_schemas", ref: f.name });
    // unreadable authorization state is never "nothing to carry": it stops the move
    if (f.probe.accountsReadable === false && f.engine !== "MONGO") blockers.push({ code: "db_accounts_unreadable", ref: f.name });
    if ((f.engine === "MYSQL" || f.engine === "MARIADB") && (f.probe.orphanDefiners ?? 0) > 0) {
      if (acks.mysqlOrphanDefiners) warnings.push({ code: "db_definer_remapped", ref: f.name });
      else blockers.push({ code: "db_definer_missing", ref: f.name });
    }
    if ((f.engine === "MYSQL" || f.engine === "MARIADB") && (f.probe.privilegedWriters ?? 0) > 0) blockers.push({ code: "db_privileged_writers", ref: f.name });
    if ((f.engine === "REDIS" || f.engine === "KEYDB") && f.probe.canFence === false) blockers.push({ code: "db_cannot_fence", ref: f.name });
    if (f.engine === "REDIS" || f.engine === "KEYDB") assessRedis(f, blockers, warnings);
  }
  return { blockers, warnings };
}

/** A Redis memory size as the server's own config accepts it (`256mb`, `1gb`, `1000`): bytes, or null when it is not one. */
export function redisMemoryBytes(v: string): number | null {
  const m = /^(\d+)([kmg]b?)?$/i.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const u = (m[2] ?? "").toLowerCase();
  if (u === "") return n;
  const mult = u.length === 2 ? { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[u[0] as "k" | "m" | "g"] : { k: 1000, m: 1000 ** 2, g: 1000 ** 3 }[u as "k" | "m" | "g"];
  return n * mult;
}

/** What a custom redis.conf says about memory (the last uncommented line wins, as it does for the server). */
export function configMemory(text: string | null | undefined): { maxmemory: number | null; policy: string | null } {
  let maxmemory: number | null = null;
  let policy: string | null = null;
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    const mm = /^maxmemory\s+(\S+)/i.exec(line);
    if (mm) maxmemory = redisMemoryBytes(mm[1]);
    const mp = /^maxmemory-policy\s+(\S+)/i.exec(line);
    if (mp) policy = mp[1].toLowerCase();
  }
  return { maxmemory, policy };
}

/** The rules for a Redis / KeyDB source (rows R5, R6, R11 and R12 of the move matrix). */
function assessRedis(f: OtherDbFacts, blockers: PlanBlocker[], warnings: Plan["warnings"]): void {
  const p = f.probe!;
  // R11: Sentinel and replication are not supported: the copy is ONE standalone server, nothing is told to the replicas or the sentinels
  if (p.mode === "sentinel") blockers.push({ code: "db_redis_sentinel", ref: f.name });
  else if (p.role === "slave" || p.role === "replica" || (p.replicas ?? 0) > 0) blockers.push({ code: "db_redis_replication", ref: f.name });
  // R5: a module the source has loaded that the image of the copy does not have (the data would not load)
  if ((f.missingModules ?? []).length > 0) blockers.push({ code: "db_redis_module_unavailable", ref: f.name, codes: f.missingModules! });
  else if ((p.modules ?? []).length > 0 && f.missingModules === null) warnings.push({ code: "db_redis_modules_unverified", ref: f.name });
  // R6: the limit and the eviction policy the server runs with: they travel only through the config file of the record
  const live = p.maxmemory ?? 0;
  if (live > 0 && f.targetMemBytes && live > f.targetMemBytes) warnings.push({ code: "db_redis_maxmemory_exceeds_target", ref: f.name, bytes: live });
  const cfg = configMemory(f.configText);
  const policy = p.policy ?? "noeviction";
  const limitCarried = live === 0 || cfg.maxmemory === live;
  const policyCarried = policy === "noeviction" || cfg.policy === policy;
  if (!limitCarried || !policyCarried) warnings.push({ code: "db_redis_memory_not_carried", ref: f.name, ...(live > 0 ? { bytes: live } : {}) });
  // R12: the published port and the clients on it: whoever writes from outside the project keeps writing to the OLD server
  if (typeof f.hostPort === "number") warnings.push({ code: "db_published_port_writers", ref: `${f.name}|${f.hostPort}|${p.clients ?? "?"}` });
}

// ───────────────────────────── the probes ─────────────────────────────

const sysSchemas = "'mysql','information_schema','performance_schema','sys'";

/** MySQL / MariaDB: version, the other schemas, whether root can read the accounts. `$1` is the record's database. */
export function mysqlProbeCommand(container: string): string {
  const body = [
    `C=$(command -v mariadb || command -v mysql); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"`,
    `r() { MYSQL_PWD="$P" "$C" -uroot --protocol=TCP -h127.0.0.1 -N -B "$@"; }`,
    `v=$(r -e "SELECT VERSION()" 2>/dev/null) && echo "TUGRA_PROBE version=$v"`,
    `if n=$(r -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name NOT IN (${sysSchemas}) AND schema_name <> '$1'" 2>/dev/null); then echo "TUGRA_PROBE schemas=$n"; else echo "TUGRA_PROBE schemas=?"; fi`,
    `if r -e "SELECT COUNT(*) FROM mysql.user WHERE user NOT IN (${MYSQL_SYSTEM_USERS.map((u) => `'${u}'`).join(",")})" >/dev/null 2>&1; then echo "TUGRA_PROBE accounts=ok"; else echo "TUGRA_PROBE accounts=no"; fi`,
    // an object whose definer is no account of this server (and so none of the accounts the move carries)
    // a server without super_read_only (MariaDB): an account with SUPER that is not root writes through read_only
    `if [ -z "$(r -e 'SELECT @@global.super_read_only' 2>/dev/null)" ]; then pv=$(r -e "SELECT COUNT(*) FROM mysql.user WHERE Super_priv = 'Y' AND user NOT IN ('root', 'mariadb.sys', 'mysql.sys', 'mysql.infoschema', 'mysql.session', 'mysqlxsys')" 2>/dev/null) && echo "TUGRA_PROBE privileged=$pv"; fi`,
    `o=$(r -e "SELECT COUNT(*) FROM (SELECT definer d FROM information_schema.views WHERE table_schema = '$1' UNION ALL SELECT definer FROM information_schema.routines WHERE routine_schema = '$1' UNION ALL SELECT definer FROM information_schema.triggers WHERE trigger_schema = '$1' UNION ALL SELECT definer FROM information_schema.events WHERE event_schema = '$1') x WHERE x.d NOT IN (SELECT CONCAT(user, CHAR(64), host) FROM mysql.user)" 2>/dev/null) && echo "TUGRA_PROBE orphans=$o"`,
  ].join("\n");
  return `docker exec ${container} sh -c ${shq(body)} tugra-probe`;
}

/**
 * Redis / KeyDB: the version, the mode (sentinel), the role and replicas, the modules (name and file) and the container's mounts, the memory
 * limit and policy, the connections open, whether ACL answers and whether a write pause can be held. Read-only (the pause lasts one millisecond).
 */
export function redisProbeCommand(container: string, cli: "redis-cli" | "keydb-cli", password: string): string {
  const q = (cmd: string, sedProgram: string) => `${cli} --no-auth-warning ${cmd} 2>&1 | tr -d '\\r' | sed -n ${shq(sedProgram)}`;
  const body = [
    q("INFO server", "s/^redis_version:\\(.*\\)$/TUGRA_PROBE version=\\1/p; s/^redis_mode:\\(.*\\)$/TUGRA_PROBE mode=\\1/p"),
    q("INFO replication", "s/^role:\\(.*\\)$/TUGRA_PROBE role=\\1/p; s/^connected_slaves:\\([0-9]*\\)$/TUGRA_PROBE replicas=\\1/p"),
    q("INFO modules", "s/^module:name=\\([^,]*\\),.*$/TUGRA_PROBE module=\\1/p"),
    // MODULE LIST prints one word per line: the file follows the word `path`, the name the word `name`
    `${cli} --no-auth-warning MODULE LIST 2>/dev/null | tr -d '\\r' | awk 'k=="name"{n=$0;k="";next} k=="path"{print "TUGRA_PROBE modpath=" n "=" $0;k="";next} $0=="name"||$0=="path"{k=$0}'`,
    `m=$(${cli} --no-auth-warning CONFIG GET maxmemory 2>/dev/null | tr -d '\\r' | sed -n 2p); case "$m" in ''|*[!0-9]*) ;; *) echo "TUGRA_PROBE maxmemory=$m";; esac`,
    `m=$(${cli} --no-auth-warning CONFIG GET maxmemory-policy 2>/dev/null | tr -d '\\r' | sed -n 2p); case "$m" in ''|*[!a-z-]*) ;; *) echo "TUGRA_PROBE policy=$m";; esac`,
    // the probe's own connection is the one whose last command is `client`
    `m=$(${cli} --no-auth-warning CLIENT LIST 2>/dev/null | tr -d '\\r' | grep -vc ' cmd=client'); case "$m" in ''|*[!0-9]*) ;; *) echo "TUGRA_PROBE clients=$m";; esac`,
    `a=$(${cli} --no-auth-warning ACL LIST 2>&1); case "$a" in "user "*) echo "TUGRA_PROBE accounts=ok";; *"unknown command"*|*"unknown subcommand"*) echo "TUGRA_PROBE accounts=ok";; *) echo "TUGRA_PROBE accounts=no";; esac`,
    `p=$(${cli} --no-auth-warning CLIENT PAUSE 1 WRITE 2>&1); [ "$p" = OK ] && echo "TUGRA_PROBE fence=ok" || echo "TUGRA_PROBE fence=no"`,
  ].join("\n");
  // the host's own view of the container comes after the server's answers; the answer's exit code is the server's
  return `REDISCLI_AUTH=${shq(password)} docker exec -e REDISCLI_AUTH ${container} sh -c ${shq(body)}; rc=$?; docker inspect -f '{{range .Mounts}}TUGRA_PROBE mount={{.Destination}}{{println}}{{end}}' ${container} 2>/dev/null || true; exit $rc`;
}

/**
 * On the TARGET: which of the module files (paths inside the image) the copy's image holds, read in a throwaway container with no network and
 * no data (the image is pulled first when the server lacks it: the copy needs it there anyway). Prints `TUGRA_MOD ok|missing <path>`.
 */
export function redisModuleTargetLines(image: string, paths: string[]): string[] {
  const ref = shq(image);
  return [
    `__id=$(docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true)`,
    `[ -n "$__id" ] || { docker pull -q ${ref} >/dev/null 2>&1 || true; __id=$(docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true); }`,
    `[ -n "$__id" ] || { echo "TUGRA_NO_IMAGE" >&2; exit 5; }`,
    `docker run --rm ${PROBE_NAME} --network none --entrypoint sh ${ref} -c 'for p in "$@"; do if [ -f "$p" ]; then echo "TUGRA_MOD ok $p"; else echo "TUGRA_MOD missing $p"; fi; done' sh ${paths.map(shq).join(" ")}`,
  ];
}

/**
 * Which of the source's modules the copy's image lacks. A module file under one of the container's mounts comes from a volume the move carries,
 * not from the image: it is not judged here. A module whose file is unknown, or an image that could not be asked, is `null` (unverified).
 */
export function judgeModules(modules: Array<{ name: string; path: string | null }>, mounts: string[], targetOutput: string | null): string[] | null {
  const onMount = (path: string) => mounts.some((m) => m !== "/" && (path === m || path.startsWith(`${m.replace(/\/$/, "")}/`)));
  const inImage = modules.filter((m) => !(m.path && onMount(m.path)));
  if (inImage.length === 0) return [];
  if (inImage.some((m) => !m.path || !/^[A-Za-z0-9_./+-]+$/.test(m.path))) return null;
  if (targetOutput === null) return null;
  const status = new Map<string, string>();
  for (const l of targetOutput.split("\n")) {
    const m = /^TUGRA_MOD (ok|missing) (\S+)$/.exec(l.trim());
    if (m) status.set(m[2], m[1]);
  }
  if (inImage.some((m) => !status.has(m.path!))) return null;
  return inImage.filter((m) => status.get(m.path!) === "missing").map((m) => m.name);
}

export function parseProbe(engine: string, output: string): OtherDbProbe | null {
  if (engine === "MONGO") {
    const m = parseMongoProbe(output);
    return m ? { version: m.version, fcv: m.fcv, replicaSet: m.replicaSet ? { name: m.replicaSet, members: m.members, primary: m.primary } : null } : null;
  }
  const version = output.match(/^TUGRA_PROBE version=(\S+)/m)?.[1] ?? null;
  if (!version && !/TUGRA_PROBE/.test(output)) return null;
  if (engine === "MYSQL" || engine === "MARIADB") {
    const sc = output.match(/^TUGRA_PROBE schemas=(\d+|\?)/m)?.[1];
    const orph = output.match(/^TUGRA_PROBE orphans=(\d+)/m)?.[1];
    const priv = output.match(/^TUGRA_PROBE privileged=(\d+)/m)?.[1];
    return { version, privilegedWriters: priv !== undefined ? Number(priv) : null, extraSchemas: sc && sc !== "?" ? Number(sc) : null, accountsReadable: output.includes("TUGRA_PROBE accounts=ok") ? true : output.includes("TUGRA_PROBE accounts=no") ? false : null, orphanDefiners: orph !== undefined ? Number(orph) : null };
  }
  const probe: OtherDbProbe = { version, accountsReadable: output.includes("TUGRA_PROBE accounts=ok") ? true : output.includes("TUGRA_PROBE accounts=no") ? false : null, canFence: output.includes("TUGRA_PROBE fence=ok") ? true : output.includes("TUGRA_PROBE fence=no") ? false : null };
  const word = (key: string) => output.match(new RegExp(`^TUGRA_PROBE ${key}=(\\S+)`, "m"))?.[1];
  const num = (key: string) => {
    const v = word(key);
    return v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined;
  };
  const mode = word("mode");
  if (mode) probe.mode = mode;
  const role = word("role");
  if (role) probe.role = role;
  const replicas = num("replicas");
  if (replicas !== undefined) probe.replicas = replicas;
  const maxmemory = num("maxmemory");
  if (maxmemory !== undefined) probe.maxmemory = maxmemory;
  const policy = word("policy");
  if (policy) probe.policy = policy;
  const clients = num("clients");
  if (clients !== undefined) probe.clients = clients;
  const paths = new Map<string, string>();
  for (const m of output.matchAll(/^TUGRA_PROBE modpath=([^=\n]+)=(\S+)$/gm)) paths.set(m[1], m[2]);
  const names = [...output.matchAll(/^TUGRA_PROBE module=(\S+)$/gm)].map((m) => m[1]);
  if (names.length) probe.modules = names.map((name) => ({ name, path: paths.get(name) ?? null }));
  const mounts = [...output.matchAll(/^TUGRA_PROBE mount=(\S+)$/gm)].map((m) => m[1]);
  if (mounts.length) probe.mounts = mounts;
  return probe;
}

/** Probes the running source databases of a project move (read-only) and applies the rules. */
@Injectable()
export class OtherDbPreflightService {
  private readonly log = new Logger(OtherDbPreflightService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly crypto: CryptoService,
  ) {}

  /** One running database probed on its own server (read-only); null when it could not be read. */
  async probeDatabase(dbId: string): Promise<{ probe: OtherDbProbe | null; engine: string; image: string; configReplicaSet: string | null; name: string } | null> {
    const d = await this.prisma.database.findUnique({ where: { id: dbId }, select: { id: true, name: true, engine: true, image: true, credentials: true, configFileEnc: true, serverId: true } });
    if (!d) return null;
    return { ...(await this.probeRow(d, d.serverId, true)), engine: d.engine, image: d.image, name: d.name };
  }

  private async probeRow(d: { id: string; name: string; engine: string; image: string; credentials: string; configFileEnc: string | null }, serverId: string, online: boolean): Promise<{ probe: OtherDbProbe | null; configReplicaSet: string | null; configText: string | null }> {
    let creds: DbCredentials | null = null;
    let config: string | null = null;
    try {
      creds = JSON.parse(this.crypto.decrypt(d.credentials)) as DbCredentials;
      config = d.configFileEnc ? this.crypto.decrypt(d.configFileEnc) : null;
    } catch {
      creds = null;
    }
    const container = dbContainerName({ id: d.id });
    let probe: OtherDbProbe | null = null;
    if (creds && online) {
      const command =
        d.engine === "MONGO"
          ? mongoProbeCommand(container, creds.username, creds.password)
          : d.engine === "MYSQL" || d.engine === "MARIADB"
            ? `${mysqlProbeCommand(container)} ${shq(creds.database)}`
            : redisProbeCommand(container, d.engine === "KEYDB" ? "keydb-cli" : "redis-cli", creds.password);
      try {
        const r = await this.agentWs.sendCommand(serverId, command, "backup", 30_000);
        probe = r.exitCode === 0 ? parseProbe(d.engine, r.output) : null;
      } catch (e) {
        this.log.warn(`database probe failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      }
    }
    return { probe, configReplicaSet: d.engine === "MONGO" ? configReplicaSet(config) : null, configText: config };
  }

  /** The modules of a Redis / KeyDB source that the image of its copy lacks: null when that could not be established (see judgeModules). */
  private async missingModules(probe: OtherDbProbe, image: string, targetServerId: string | undefined): Promise<string[] | null> {
    const modules = probe.modules ?? [];
    if (modules.length === 0) return [];
    const mounts = probe.mounts ?? [];
    const needTarget = modules.filter((m) => !(m.path && mounts.some((x) => x !== "/" && (m.path === x || m.path!.startsWith(`${x.replace(/\/$/, "")}/`)))));
    const paths = needTarget.map((m) => m.path).filter((x): x is string => !!x && /^[A-Za-z0-9_./+-]+$/.test(x));
    let out: string | null = null;
    if (paths.length > 0 && targetServerId) {
      try {
        const r = await this.agentWs.sendCommand(targetServerId, redisModuleTargetLines(image, paths).join("\n"), "database", 15 * 60_000);
        out = r.exitCode === 0 ? r.output : null;
      } catch (e) {
        this.log.warn(`module check failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      }
    }
    return judgeModules(modules, mounts, out);
  }

  async assess(input: { databaseIds: string[]; serverId: string; online: boolean; acknowledge: { mongoReplicaSet?: boolean; mysqlOrphanDefiners?: boolean }; targetServerId?: string }): Promise<{ blockers: PlanBlocker[]; warnings: Plan["warnings"] }> {
    const rows = await this.prisma.database.findMany({
      where: { id: { in: input.databaseIds }, serverId: input.serverId, status: "RUNNING", engine: { in: [...PREFLIGHT_OTHER_ENGINES] as never } },
      select: { id: true, name: true, engine: true, image: true, credentials: true, configFileEnc: true, hostPort: true },
    });
    let targetMem: number | null | undefined;
    const facts: OtherDbFacts[] = [];
    for (const d of rows) {
      const r = await this.probeRow(d, input.serverId, input.online);
      const fact: OtherDbFacts = { name: d.name, engine: d.engine, image: d.image, configReplicaSet: r.configReplicaSet, probe: r.probe };
      if ((d.engine === "REDIS" || d.engine === "KEYDB") && r.probe) {
        fact.hostPort = (d as { hostPort?: number | null }).hostPort ?? null;
        fact.configText = r.configText;
        if (input.targetServerId && (r.probe.maxmemory ?? 0) > 0) {
          if (targetMem === undefined) {
            const t = await this.prisma.server?.findUnique({ where: { id: input.targetServerId }, select: { memTotalBytes: true } }).catch(() => null);
            targetMem = t?.memTotalBytes != null ? Number(t.memTotalBytes) : null;
          }
          fact.targetMemBytes = targetMem;
        }
        if ((r.probe.modules ?? []).length > 0) fact.missingModules = input.online ? await this.missingModules(r.probe, d.image, input.targetServerId) : null;
      }
      facts.push(fact);
    }
    return assessOtherDbMoves(facts, input.acknowledge);
  }
}
