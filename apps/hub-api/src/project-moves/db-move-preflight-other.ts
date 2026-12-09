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
}

export interface OtherDbFacts {
  name: string;
  engine: string;
  /** The image the copy will run (the source's own). */
  image: string;
  /** The config file of the source (MongoDB: may declare a replica set the live probe cannot see when the node is not yet initiated). */
  configReplicaSet: string | null;
  probe: OtherDbProbe | null;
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
  }
  return { blockers, warnings };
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

/** Redis / KeyDB: the server's version. */
export function redisProbeCommand(container: string, cli: "redis-cli" | "keydb-cli", password: string): string {
  const body = [
    `${cli} --no-auth-warning INFO server 2>&1 | tr -d '\\r' | sed -n 's/^redis_version:\\(.*\\)$/TUGRA_PROBE version=\\1/p'`,
    `a=$(${cli} --no-auth-warning ACL LIST 2>&1); case "$a" in "user "*) echo "TUGRA_PROBE accounts=ok";; *"unknown command"*|*"unknown subcommand"*) echo "TUGRA_PROBE accounts=ok";; *) echo "TUGRA_PROBE accounts=no";; esac`,
    `p=$(${cli} --no-auth-warning CLIENT PAUSE 1 WRITE 2>&1); [ "$p" = OK ] && echo "TUGRA_PROBE fence=ok" || echo "TUGRA_PROBE fence=no"`,
  ].join("\n");
  return `REDISCLI_AUTH=${shq(password)} docker exec -e REDISCLI_AUTH ${container} sh -c ${shq(body)}`;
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
  return { version, accountsReadable: output.includes("TUGRA_PROBE accounts=ok") ? true : output.includes("TUGRA_PROBE accounts=no") ? false : null, canFence: output.includes("TUGRA_PROBE fence=ok") ? true : output.includes("TUGRA_PROBE fence=no") ? false : null };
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

  private async probeRow(d: { id: string; name: string; engine: string; image: string; credentials: string; configFileEnc: string | null }, serverId: string, online: boolean): Promise<{ probe: OtherDbProbe | null; configReplicaSet: string | null }> {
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
    return { probe, configReplicaSet: d.engine === "MONGO" ? configReplicaSet(config) : null };
  }

  async assess(input: { databaseIds: string[]; serverId: string; online: boolean; acknowledge: { mongoReplicaSet?: boolean; mysqlOrphanDefiners?: boolean } }): Promise<{ blockers: PlanBlocker[]; warnings: Plan["warnings"] }> {
    const rows = await this.prisma.database.findMany({
      where: { id: { in: input.databaseIds }, serverId: input.serverId, status: "RUNNING", engine: { in: [...PREFLIGHT_OTHER_ENGINES] as never } },
      select: { id: true, name: true, engine: true, image: true, credentials: true, configFileEnc: true },
    });
    const facts: OtherDbFacts[] = [];
    for (const d of rows) {
      const r = await this.probeRow(d, input.serverId, input.online);
      facts.push({ name: d.name, engine: d.engine, image: d.image, configReplicaSet: r.configReplicaSet, probe: r.probe });
    }
    return assessOtherDbMoves(facts, input.acknowledge);
  }
}
