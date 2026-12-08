import { Injectable, Logger } from "@nestjs/common";
import type { DbConsistencySummary } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CryptoService } from "../crypto/crypto.service";
import type { DbCredentials, DbEngine, DbSpec } from "../databases/database-script";
import { compareMongo, mongoFingerprintCommand, parseMongoFingerprint } from "./db-consistency-mongo";
import { compareMysql, exactTablesOf, mysqlFingerprintCommand, parseMysqlFingerprint } from "./db-consistency-mysql";
import { compareRedis, parseRedisFingerprint, redisFingerprintCommand } from "./db-consistency-redis";
import type { ConsistencyOutcome } from "./db-consistency-types";

/** The engines this check covers (Postgres has its own). */
export const OTHER_CONSISTENCY_ENGINES: ReadonlySet<string> = new Set(["MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB"]);

/** Counting every small table of a big database takes a while; the agent is given this long per read. */
const READ_TIMEOUT_MS = 30 * 60_000;

/** The result the runner stores and the report shows. `unavailable`: a read failed twice, which fails the move as a mismatch does. */
export interface OtherConsistencyResult {
  ok: boolean;
  countsOk: boolean;
  schemaOk: boolean;
  usersOk: boolean;
  unavailable: boolean;
  summary: DbConsistencySummary;
  /** One short line each, names and numbers only: what the owner is told when the move stops. */
  mismatches: string[];
}

/**
 * The comparison of a restored copy with its source (rows of the matrix: 11 for Postgres is another file; 20 here for MySQL / MariaDB,
 * the same for MongoDB and Redis / KeyDB). Run right after the restore and before any app moves, with the writers frozen, so a copy that
 * does not hold what the source holds stops the move while every app still serves from the source.
 *
 * Both servers read their own database (a script run in its container); only counts, names and digests come back. Returns null for an
 * engine this check does not cover.
 */
@Injectable()
export class OtherDbConsistencyService {
  private readonly log = new Logger(OtherDbConsistencyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly crypto: CryptoService,
  ) {}

  private async spec(id: string): Promise<{ spec: DbSpec; serverId: string } | null> {
    const row = await this.prisma.database.findUnique({ where: { id }, select: { id: true, engine: true, image: true, port: true, hostPort: true, credentials: true, serverId: true } });
    if (!row) return null;
    const credentials = JSON.parse(this.crypto.decrypt(row.credentials)) as DbCredentials;
    return { spec: { id: row.id, engine: row.engine as DbEngine, image: row.image, port: row.port, hostPort: row.hostPort, credentials }, serverId: row.serverId };
  }

  /** One read: the command run on the database's server; one retry (an agent hiccup must not fail a move that is fine). */
  private async read(serverId: string, command: string): Promise<string | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this.agentWs.sendCommand(serverId, command, "backup", READ_TIMEOUT_MS);
        if (r.exitCode === 0) return r.output;
      } catch (e) {
        this.log.warn(`consistency read failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      }
    }
    return null;
  }

  async check(sourceId: string, copyId: string): Promise<OtherConsistencyResult | null> {
    try {
      return await this.compare(sourceId, copyId);
    } catch (e) {
      this.log.warn(`consistency check failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      return this.unavailable("databases");
    }
  }

  private unavailable(what: string): OtherConsistencyResult {
    return {
      ok: false,
      countsOk: false,
      schemaOk: false,
      usersOk: false,
      unavailable: true,
      summary: { objects: 0, exactObjects: 0, estimatedObjects: 0, rows: 0, schemaChecked: false, usersChecked: false, users: 0, definersRewritten: 0 },
      mismatches: [`the ${what} could not be read, so the copy could not be checked`],
    };
  }

  private async compare(sourceId: string, copyId: string): Promise<OtherConsistencyResult | null> {
    const [src, dst] = await Promise.all([this.spec(sourceId), this.spec(copyId)]);
    if (!src || !dst || src.spec.engine !== dst.spec.engine || !OTHER_CONSISTENCY_ENGINES.has(src.spec.engine)) return null;
    const unavailable = (what: string): OtherConsistencyResult => this.unavailable(what);
    const done = (o: ConsistencyOutcome): OtherConsistencyResult => ({ ...o, unavailable: false });

    switch (src.spec.engine) {
      case "MYSQL":
      case "MARIADB": {
        const a = await this.read(src.serverId, mysqlFingerprintCommand(src.spec));
        if (a === null) return unavailable("source database");
        const fa = parseMysqlFingerprint(a);
        const b = await this.read(dst.serverId, mysqlFingerprintCommand(dst.spec, { kind: "list", tables: exactTablesOf(fa) }));
        if (b === null) return unavailable("copy");
        return done(compareMysql(fa, parseMysqlFingerprint(b)));
      }
      case "MONGO": {
        const a = await this.read(src.serverId, mongoFingerprintCommand(src.spec));
        if (a === null) return unavailable("source database");
        const b = await this.read(dst.serverId, mongoFingerprintCommand(dst.spec));
        if (b === null) return unavailable("copy");
        return done(compareMongo(parseMongoFingerprint(a), parseMongoFingerprint(b)));
      }
      default: {
        const a = await this.read(src.serverId, redisFingerprintCommand(src.spec));
        if (a === null) return unavailable("source database");
        const b = await this.read(dst.serverId, redisFingerprintCommand(dst.spec));
        if (b === null) return unavailable("copy");
        return done(compareRedis(parseRedisFingerprint(a), parseRedisFingerprint(b)));
      }
    }
  }
}

/** The words a failed check puts on the move: the first mismatches, one line. Names and numbers only. */
export function mismatchDetail(r: Pick<OtherConsistencyResult, "mismatches">): string {
  return `check: ${r.mismatches.slice(0, 5).join("; ")}`.replace(/\s+/g, " ").slice(0, 400);
}
