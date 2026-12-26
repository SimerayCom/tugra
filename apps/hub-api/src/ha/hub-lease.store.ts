import { PrismaClient } from "@prisma/client";
import { withPoolParams } from "../prisma/database-url";
import type { ClaimResult, LeaderInfo, LeaseStore } from "./hub-lease";

const ROW = "leader";

export function leaseUrl(url: string): string {
  const pooled = withPoolParams(url, { connectionLimit: 2, poolTimeout: 5 });
  if (/[?&]socket_timeout=/i.test(pooled) || !pooled.includes("?")) return pooled;
  return pooled.replace("?", "?socket_timeout=5&");
}

/** The lease as one Postgres row. now() is the database's clock, so the copies do not have to agree on the time. */
export class PgLeaseStore implements LeaseStore {
  constructor(private readonly db: Pick<PrismaClient, "$queryRaw" | "$executeRaw" | "$disconnect">) {}

  /**
   * Its own small pool: a renewal must not wait behind the app's queries. A question without an answer gives its connection up, so that a
   * database that moved to another machine is found again within seconds, not when TCP gives up.
   */
  static connect(url = process.env.DATABASE_URL): PgLeaseStore {
    return new PgLeaseStore(new PrismaClient(url ? { datasourceUrl: leaseUrl(url) } : undefined));
  }

  async claim(me: { holder: string; address: string }, ttlMs: number): Promise<ClaimResult> {
    // One statement: of two copies that ask at the same moment the second waits for the row and then sees the first one's lease.
    const won = await this.db.$queryRaw<{ epoch: number }[]>`
      INSERT INTO "HubLeader" ("id", "holder", "address", "epoch", "expiresAt", "claimedAt")
      VALUES (${ROW}, ${me.holder}, ${me.address}, 1, now() + ${ttlMs}::int * interval '1 millisecond', now())
      ON CONFLICT ("id") DO UPDATE SET
        "holder" = EXCLUDED."holder", "address" = EXCLUDED."address",
        -- The same holder asks again only when an answer got lost: still the same turn, so a late duplicate changes nothing.
        "epoch" = "HubLeader"."epoch" + CASE WHEN "HubLeader"."holder" = EXCLUDED."holder" AND "HubLeader"."expiresAt" > now() THEN 0 ELSE 1 END,
        "expiresAt" = EXCLUDED."expiresAt", "claimedAt" = EXCLUDED."claimedAt"
      WHERE "HubLeader"."expiresAt" <= now() OR "HubLeader"."holder" = EXCLUDED."holder"
      RETURNING "epoch"`;
    if (won[0]) return { won: true, epoch: won[0].epoch };
    const live = await this.db.$queryRaw<LeaderInfo[]>`
      SELECT "holder", "address", "epoch" FROM "HubLeader" WHERE "id" = ${ROW} AND "expiresAt" > now()`;
    return { won: false, leader: live[0] ?? null };
  }

  async renew(me: { holder: string; epoch: number }, ttlMs: number): Promise<boolean> {
    const n = await this.db.$executeRaw`
      UPDATE "HubLeader" SET "expiresAt" = now() + ${ttlMs}::int * interval '1 millisecond'
      WHERE "id" = ${ROW} AND "holder" = ${me.holder} AND "epoch" = ${me.epoch}::int AND "expiresAt" > now()`;
    return n === 1;
  }

  async release(me: { holder: string; epoch: number }): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "HubLeader" SET "expiresAt" = now() WHERE "id" = ${ROW} AND "holder" = ${me.holder} AND "epoch" = ${me.epoch}::int`;
  }

  async close(): Promise<void> {
    await this.db.$disconnect();
  }
}
