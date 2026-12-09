import { Injectable, Logger } from "@nestjs/common";
import type { DbConsistencySummary } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CryptoService } from "../crypto/crypto.service";
import type { DbCredentials, DbEngine, DbSpec } from "../databases/database-script";
import { COLLECTIONS_PER_READ, addMongoPage, compareMongo, emptyMongoFingerprint, mongoFingerprintCommand, type MongoFingerprint } from "./db-consistency-mongo";
import { TABLES_PER_READ, compareMysql, mysqlDigestCommand, mysqlInventoryCommand, parseMysqlDigests, parseMysqlInventory, type DefinerPolicy, type MysqlDigests } from "./db-consistency-mysql";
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

  /** The row digests of the tables, a few at a time (each answer stays far under the agent's output cap); null when a read failed. */
  private async digests(side: { spec: DbSpec; serverId: string }, tables: string[]): Promise<MysqlDigests | null> {
    const all: MysqlDigests = { tables: new Map(), done: true };
    for (let i = 0; i < tables.length; i += TABLES_PER_READ) {
      const out = await this.read(side.serverId, mysqlDigestCommand(side.spec, tables.slice(i, i + TABLES_PER_READ)));
      if (out === null) return null;
      const part = parseMysqlDigests(out);
      all.done = all.done && part.done;
      for (const [k, v] of part.tables) all.tables.set(k, v);
    }
    return all;
  }

  /** Every page of a MongoDB's collections; null when a read failed. */
  private async mongoPages(side: { spec: DbSpec; serverId: string }): Promise<MongoFingerprint | null> {
    const fp = emptyMongoFingerprint();
    for (let offset = 0, pages = 0; pages < 4000; pages++, offset += COLLECTIONS_PER_READ) {
      const out = await this.read(side.serverId, mongoFingerprintCommand(side.spec, offset));
      if (out === null) return null;
      addMongoPage(fp, out);
      if (fp.total === null || offset + COLLECTIONS_PER_READ >= fp.total) return fp;
    }
    return null;
  }

  async check(sourceId: string, copyId: string, opts: { mapOrphanDefiners?: boolean } = {}): Promise<OtherConsistencyResult | null> {
    try {
      return await this.compare(sourceId, copyId, opts);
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

  private async compare(sourceId: string, copyId: string, opts: { mapOrphanDefiners?: boolean }): Promise<OtherConsistencyResult | null> {
    const [src, dst] = await Promise.all([this.spec(sourceId), this.spec(copyId)]);
    if (!src || !dst || src.spec.engine !== dst.spec.engine || !OTHER_CONSISTENCY_ENGINES.has(src.spec.engine)) return null;
    const unavailable = (what: string): OtherConsistencyResult => this.unavailable(what);
    const policy: DefinerPolicy = { orphanTo: opts.mapOrphanDefiners ? `${dst.spec.credentials.username}@%` : null };
    const done = (o: ConsistencyOutcome): OtherConsistencyResult => ({ ...o, unavailable: false });

    switch (src.spec.engine) {
      case "MYSQL":
      case "MARIADB": {
        const a = await this.read(src.serverId, mysqlInventoryCommand(src.spec));
        if (a === null) return unavailable("source database");
        const b = await this.read(dst.serverId, mysqlInventoryCommand(dst.spec));
        if (b === null) return unavailable("copy");
        const ia = parseMysqlInventory(a);
        const ib = parseMysqlInventory(b);
        const rowsA = await this.digests(src, ia.tables);
        const rowsB = await this.digests(dst, ia.tables);
        if (!rowsA) return unavailable("source database");
        if (!rowsB) return unavailable("copy");
        return done(compareMysql(ia, ib, rowsA, rowsB, policy));
      }
      case "MONGO": {
        const a = await this.mongoPages(src);
        if (!a) return unavailable("source database");
        const b = await this.mongoPages(dst);
        if (!b) return unavailable("copy");
        return done(compareMongo(a, b));
      }
      default: {
        const base = Date.now();
        const a = await this.read(src.serverId, redisFingerprintCommand(src.spec, base));
        if (a === null) return unavailable("source database");
        const b = await this.read(dst.serverId, redisFingerprintCommand(dst.spec, base));
        if (b === null) return unavailable("copy");
        return done(compareRedis(parseRedisFingerprint(a), parseRedisFingerprint(b), base, Date.now()));
      }
    }
  }
}

/** The words a failed check puts on the move: the first mismatches, one line. Names and numbers only. */
export function mismatchDetail(r: Pick<OtherConsistencyResult, "mismatches">): string {
  return `check: ${r.mismatches.slice(0, 5).join("; ")}`.replace(/\s+/g, " ").slice(0, 400);
}
