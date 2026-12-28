import { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { utcTimestamp } from "../common/sql-time";
import { changedValues, type Env } from "./write-only";

type Db = Pick<PrismaService, "$executeRaw" | "appVariableHistory">;

/** Remember which values of an app's variables a write changed, and forget the variables that are gone. */
export async function recordValueChanges(db: Db, appId: string, before: Env, after: Env, now = new Date()): Promise<void> {
  const { changed, gone } = changedValues(before, after);
  if (gone.length) await db.appVariableHistory.deleteMany({ where: { appId, key: { in: gone } } });
  await stamp(db, appId, changed, "valueChangedAt", now);
}

/** Remember that these values were returned to somebody. */
export const recordValueReads = (db: Db, appId: string, keys: string[], now = new Date()): Promise<void> => stamp(db, appId, keys, "lastReadAt", now);

async function stamp(db: Db, appId: string, keys: string[], column: "valueChangedAt" | "lastReadAt", now: Date): Promise<void> {
  if (!keys.length) return;
  const col = Prisma.raw(`"${column}"`);
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "AppVariableHistory" ("appId", "key", ${col})
    SELECT ${appId}::text, k, ${utcTimestamp(now)}::timestamp FROM unnest(${keys}::text[]) AS k
    ON CONFLICT ("appId", "key") DO UPDATE SET ${col} = EXCLUDED.${col}`);
}
