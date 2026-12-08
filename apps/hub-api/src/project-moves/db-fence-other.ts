/**
 * The WRITE FENCE of a project move for MySQL / MariaDB, MongoDB and Redis / KeyDB. Stopping the apps of the project is not a fence: a worker
 * with a direct connection string, an external client or a job inside the database can still write, and a write after the dump is lost when the
 * source is set aside. The fence is raised on the SOURCE before the final dump, held through the comparison and the app moves, and lifted by
 * a rollback; the same is done to the COPY in the reverse direction when an owner undoes a move.
 *
 *  - MySQL / MariaDB: `read_only` (and `super_read_only` where the server has it) and the event scheduler off, then every client connection
 *    that is not a system one is killed and the in-flight transactions are waited for. The server keeps this until it restarts or the fence is
 *    lifted. The accounts Tugra reads with (root, and the application login for the dump, which only reads) are unaffected.
 *  - MongoDB: `fsyncLock`: writes stop (they wait), reads go on. Server state, so it holds across commands and a hub restart; undone by
 *    `fsyncUnlock`, which a rollback can always run.
 *  - Redis / KeyDB: `CLIENT PAUSE <ms> WRITE` (Redis 6.2 and later; an older server cannot be fenced and the move says so before it starts).
 *    The pause is a timer in the server, so the hub renews it while the fence is wanted; a gap longer than the timer is a BROKEN fence, which the
 *    runner answers by taking the dump again.
 *
 * The state the fence needs to be undone (the values it replaced; never a secret) is stored on the move, so a restart of the hub, a rollback or an
 * owner's undo lifts exactly what was raised. Scripts print fixed codes only (`TUGRA_FENCE_OK`, `TUGRA_FENCE_ERROR <code>`), run in the
 * database's container, with the password in the environment of `docker exec`.
 */
import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CryptoService } from "../crypto/crypto.service";
import { dbContainerName, type DbCredentials, type DbEngine } from "../databases/database-script";
import { DB_PW_ENV, MONGO_PING_JS, MONGO_SHELL_BODY } from "../importer/safe-db-scripts";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export const FENCE_ENGINES: ReadonlySet<string> = new Set(["MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB"]);
/** The Redis pause lasts this long and is renewed every third of it. */
export const REDIS_PAUSE_MS = 120_000;
export const REDIS_RENEW_MS = 40_000;

export interface FenceState {
  engine: string;
  /** The fence is up. */
  on: boolean;
  /** MySQL / MariaDB: the values the fence replaced, to put back. */
  prev?: { ro: string; sro: string; ev: string };
  /** Redis: when the pause was last renewed (epoch ms). */
  renewedAt?: number;
  /** The fence was broken (a Redis pause that lapsed): what was copied under it cannot be trusted. */
  broken?: boolean;
}

// ───────────────────────────── scripts ─────────────────────────────

const MYSQL_CLIENT = `C=$(command -v mariadb || command -v mysql); P="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"; r() { MYSQL_PWD="$P" "$C" -uroot --protocol=TCP -h127.0.0.1 -N -B "$@"; }; err() { echo "TUGRA_FENCE_ERROR $1"; exit 1; }`;

/** `$1` ro, `$2` sro, `$3` ev: the values to put back (empty on the first raise, then they are read here and printed). */
export function mysqlRaiseBody(): string {
  return [
    MYSQL_CLIENT,
    `if [ -z "$1" ]; then v=$(r -e "SELECT @@global.read_only, IFNULL(@@global.event_scheduler, 'NONE')" 2>/dev/null) || err read; s=$(r -e "SELECT @@global.super_read_only" 2>/dev/null) || s=NA; ro=$(printf '%s' "$v" | cut -f1); ev=$(printf '%s' "$v" | cut -f2); echo "TUGRA_FENCE_PREV $ro $s $ev"; fi`,
    `r -e "SET GLOBAL read_only = 1" 2>/dev/null || err set`,
    `if [ "$(r -e 'SELECT @@global.super_read_only' 2>/dev/null)" != "" ]; then r -e "SET GLOBAL super_read_only = 1" 2>/dev/null || err set; fi`,
    `ev=$(r -e "SELECT @@global.event_scheduler" 2>/dev/null); [ "$ev" = ON ] && { r -e "SET GLOBAL event_scheduler = OFF" 2>/dev/null || err set; }`,
    // every connection that is not a system one: killed, then the transactions they leave are waited for
    `i=0; while [ "$i" -lt 30 ]; do ids=$(r -e "SELECT id FROM information_schema.processlist WHERE user NOT IN ('root', 'system user', 'event_scheduler') AND id <> CONNECTION_ID()" 2>/dev/null) || err kill; for id in $ids; do r -e "KILL $id" >/dev/null 2>&1; done; n=$(r -e "SELECT COUNT(*) FROM information_schema.processlist WHERE user NOT IN ('root', 'system user', 'event_scheduler') AND command <> 'Sleep' AND id <> CONNECTION_ID()" 2>/dev/null) || err kill; t=$(r -e "SELECT COUNT(*) FROM information_schema.innodb_trx" 2>/dev/null || echo 0); [ "$n" = 0 ] && [ "\${t:-0}" = 0 ] && break; i=$((i + 1)); sleep 1; done; [ "$i" -lt 30 ] || err drain`,
    `[ "$(r -e 'SELECT @@global.read_only' 2>/dev/null)" = 1 ] || err verify`,
    `echo TUGRA_FENCE_OK`,
  ].join("\n");
}

export function mysqlReleaseBody(): string {
  return [
    MYSQL_CLIENT,
    `[ "$2" != NA ] && [ -n "$2" ] && { r -e "SET GLOBAL super_read_only = $2" 2>/dev/null || err set; }`,
    `r -e "SET GLOBAL read_only = $1" 2>/dev/null || err set`,
    `case "$3" in ON|1) r -e "SET GLOBAL event_scheduler = ON" 2>/dev/null || err set;; esac`,
    `[ "$(r -e 'SELECT @@global.read_only' 2>/dev/null)" = "$1" ] || err verify`,
    `echo TUGRA_FENCE_OK`,
  ].join("\n");
}

const MONGO_FENCE_JS = (action: "lock" | "unlock" | "verify"): string =>
  MONGO_PING_JS +
  String.raw`;try{var locked=function(){var o=a.adminCommand({currentOp:1});return o.fsyncLock===true};` +
  (action === "lock"
    ? String.raw`if(!locked()){var r=a.adminCommand({fsync:1,lock:true});if(r.ok!==1)throw new Error("lock")}if(!locked())throw new Error("verify");print("TUGRA_FENCE_OK")`
    : action === "unlock"
      ? String.raw`var n=0;while(locked()&&n++<20){var r=a.adminCommand({fsyncUnlock:1});if(r.ok!==1)throw new Error("unlock")}if(locked())throw new Error("verify");print("TUGRA_FENCE_OK")`
      : String.raw`if(!locked())throw new Error("verify");print("TUGRA_FENCE_OK")`) +
  String.raw`}catch(e){print("TUGRA_FENCE_ERROR "+(e.message==="lock"||e.message==="unlock"||e.message==="verify"?e.message:"mongo"));quit(1)}`;

/** Redis: the pause, renewed with the same command; the probe is a write that changes nothing (a DEL of a key that does not exist). */
export function redisPauseBody(cli: string, probe: boolean): string {
  return [
    `r=$(${cli} --no-auth-warning CLIENT PAUSE ${REDIS_PAUSE_MS} WRITE 2>&1); [ "$r" = OK ] || { echo "TUGRA_FENCE_ERROR pause"; exit 1; }`,
    ...(probe
      ? [`${cli} --no-auth-warning DEL tugra:fence:probe:none >/dev/null 2>&1 & pid=$!; sleep 2; if kill -0 $pid 2>/dev/null; then kill $pid 2>/dev/null; else echo "TUGRA_FENCE_ERROR verify"; exit 1; fi`]
      : []),
    `echo TUGRA_FENCE_OK`,
  ].join("\n");
}
export const redisUnpauseBody = (cli: string): string => `r=$(${cli} --no-auth-warning CLIENT UNPAUSE 2>&1); [ "$r" = OK ] || { echo "TUGRA_FENCE_ERROR unpause"; exit 1; }; echo TUGRA_FENCE_OK`;

const withEnv = (name: string, value: string, cmd: string) => `${name}=${shq(value)} ${cmd}`;

export type FenceAction = "raise" | "renew" | "verify" | "release";

export function fenceCommand(engine: string, id: string, creds: DbCredentials, action: FenceAction, state?: FenceState): string {
  const name = dbContainerName({ id });
  switch (engine) {
    case "MYSQL":
    case "MARIADB": {
      const p = state?.prev;
      if (action === "release") return `docker exec ${name} sh -c ${shq(mysqlReleaseBody())} tugra-fence ${shq(p?.ro ?? "0")} ${shq(p?.sro ?? "NA")} ${shq(p?.ev ?? "OFF")}`;
      return `docker exec ${name} sh -c ${shq(mysqlRaiseBody())} tugra-fence ${shq(p?.ro ?? "")} ${shq(p?.sro ?? "")} ${shq(p?.ev ?? "")}`;
    }
    case "MONGO": {
      const js = MONGO_FENCE_JS(action === "release" ? "unlock" : action === "verify" ? "verify" : "lock");
      return withEnv(DB_PW_ENV, creds.password, `docker exec -e ${DB_PW_ENV} ${name} sh -c ${shq(MONGO_SHELL_BODY)} tugra-fence ${shq(creds.username)} exact 1 ${shq(js)}`);
    }
    default: {
      const cli = engine === "KEYDB" ? "keydb-cli" : "redis-cli";
      const body = action === "release" ? redisUnpauseBody(cli) : redisPauseBody(cli, action === "raise" || action === "verify");
      return withEnv("REDISCLI_AUTH", creds.password, `docker exec -e REDISCLI_AUTH ${name} sh -c ${shq(body)}`);
    }
  }
}

export function parsePrev(output: string): FenceState["prev"] | null {
  const m = output.match(/^TUGRA_FENCE_PREV (\S+) (\S+) (\S+)$/m);
  return m ? { ro: m[1], sro: m[2], ev: m[3] } : null;
}
export const fenceOk = (output: string): boolean => /^TUGRA_FENCE_OK$/m.test(output) && !/TUGRA_FENCE_ERROR/.test(output);
export const fenceError = (output: string): string => output.match(/^TUGRA_FENCE_ERROR (\S+)/m)?.[1] ?? "unknown";

// ───────────────────────────── the service ─────────────────────────────

export class FenceError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

@Injectable()
export class OtherDbFenceService {
  private readonly log = new Logger(OtherDbFenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly crypto: CryptoService,
  ) {}

  /** Whether this service fences the engine (Postgres has its own). */
  covers(engine: string): boolean {
    return FENCE_ENGINES.has(engine);
  }

  private async target(dbId: string): Promise<{ engine: string; serverId: string; creds: DbCredentials } | null> {
    const row = await this.prisma.database.findUnique({ where: { id: dbId }, select: { engine: true, serverId: true, credentials: true } });
    if (!row || !FENCE_ENGINES.has(row.engine)) return null;
    return { engine: row.engine, serverId: row.serverId, creds: JSON.parse(this.crypto.decrypt(row.credentials)) as DbCredentials };
  }

  private async run(serverId: string, command: string): Promise<{ ok: boolean; output: string }> {
    const r = await this.agentWs.sendCommand(serverId, command, "backup", 120_000);
    return { ok: r.exitCode === 0 && fenceOk(r.output), output: r.output };
  }

  /** Raise the fence on a database; returns the state to store, or null for an engine this service does not fence. Throws {@link FenceError}. */
  async raise(dbId: string, previous?: FenceState): Promise<FenceState | null> {
    const t = await this.target(dbId);
    if (!t) return null;
    const state: FenceState = { engine: t.engine, on: false, prev: previous?.prev };
    const r = await this.run(t.serverId, fenceCommand(t.engine, dbId, t.creds, "raise", state));
    if (!r.ok) throw new FenceError(fenceError(r.output));
    if (t.engine === "MYSQL" || t.engine === "MARIADB") state.prev = state.prev ?? parsePrev(r.output) ?? undefined;
    if (t.engine === "REDIS" || t.engine === "KEYDB") state.renewedAt = Date.now();
    state.on = true;
    return state;
  }

  /** Is the fence still up, and was it up all along? A Redis pause that lapsed is broken, whatever the server says now. */
  async verify(dbId: string, state: FenceState): Promise<boolean> {
    if (!state.on || state.broken) return false;
    if ((state.engine === "REDIS" || state.engine === "KEYDB") && Date.now() - (state.renewedAt ?? 0) > REDIS_PAUSE_MS) return false;
    const t = await this.target(dbId);
    if (!t) return false;
    return (await this.run(t.serverId, fenceCommand(t.engine, dbId, t.creds, "verify", state)).catch(() => ({ ok: false }))).ok;
  }

  /**
   * Keep a Redis / KeyDB pause alive until the returned function is called; other engines hold their fence in the server and need no keeper.
   * A renewal that fails, or that comes after the pause lapsed, marks the state broken and calls `onBroken`.
   */
  keep(dbId: string, state: FenceState, onBroken: () => void | Promise<void>, everyMs: number = REDIS_RENEW_MS): () => void {
    if (state.engine !== "REDIS" && state.engine !== "KEYDB") return () => undefined;
    let stopped = false;
    const timer = setInterval(() => {
      void (async () => {
        if (stopped) return;
        try {
          const t = await this.target(dbId);
          const late = Date.now() - (state.renewedAt ?? 0) > REDIS_PAUSE_MS;
          const r = t ? await this.run(t.serverId, fenceCommand(t.engine, dbId, t.creds, "renew", state)) : { ok: false };
          if (stopped) return;
          if (!r.ok || late) throw new Error("renew");
          state.renewedAt = Date.now();
        } catch {
          state.broken = true;
          await onBroken();
        }
      })();
    }, everyMs);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  /** Lift the fence. Best effort for a database that is gone or stopped (its server state went with it); true when it is certainly lifted. */
  async release(dbId: string, state: FenceState): Promise<boolean> {
    if (!state.on) return true;
    try {
      const t = await this.target(dbId);
      if (!t) return true;
      const r = await this.run(t.serverId, fenceCommand(t.engine, dbId, t.creds, "release", state));
      if (r.ok) state.on = false;
      return r.ok;
    } catch (e) {
      this.log.warn(`fence release failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      return false;
    }
  }
}
