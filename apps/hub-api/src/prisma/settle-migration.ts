/**
 * Closes the record of a migration that was cut off, so that the hub can start again. Run by the image around `prisma migrate deploy`
 * (deploy/hub-start.sh): before it, and once more when it failed or was stopped.
 *
 * Prisma writes a migration's row first, then runs the migration, then marks the row finished. A hub killed in between leaves an open row, and
 * every release refuses to start on it (P3009), the one an update goes back to included. The data is not in doubt: a migration is sent as one
 * statement list, which PostgreSQL applies as one transaction, so it is there whole or not at all (migrations-are-atomic.spec.ts keeps it so).
 * Only the answer is missing, and the database knows it: a migration that went through left catalog rows newer than its own record.
 *
 * Nothing but that one record is written. No data is restored, dropped or replaced, and what cannot be told is left for the owner.
 */
import { PrismaClient } from "@prisma/client";

/** The advisory lock `prisma migrate` holds while it works (its own constant). */
export const MIGRATE_LOCK = 72707369;
/** How long a migration may be stuck (behind a lock, or waiting for a client that is gone) before it is stopped, and how long a stopped one gets to go away. */
export const PATIENCE_MS = 10_000;
export const GONE_MS = 5_000;
/** A migration that works is waited for: it ends with its data in place, and it may belong to another hub that is starting. */
export const WORK_MS = 60 * 60_000;
const POLL_MS = 250;

export interface OpenMigration {
  id: string;
  name: string;
  /** Prisma counted the script as run */
  steps: number;
  /** Prisma recorded an error: the script was answered, and rolled back */
  failed: boolean;
  /** the record was loaded with others in one go (a restored database): how old it is says nothing */
  loaded: boolean;
  /** something in the schema is newer than the record */
  changed: boolean;
}
export type Verdict = "applied" | "not-applied" | "unknown";
export type Settled = { state: "nothing" } | { state: "busy" } | { state: "unknown" | "applied" | "not-applied"; names: string[] };

export function judge(m: OpenMigration): Verdict {
  if (m.steps > 0) return "applied";
  if (m.failed) return "not-applied";
  if (m.loaded) return "unknown";
  return m.changed ? "applied" : "not-applied";
}

type Db = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;
type Client = Db & { $transaction<T>(fn: (tx: Db) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };

const OPEN = "finished_at IS NULL AND rolled_back_at IS NULL";

/** The open records, with what the catalog says about each. `age()` compares transaction ids across a wraparound; a negative one is older than it can tell. */
export const OPEN_ROWS_SQL = `
WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname = current_schema()),
rel AS (SELECT c.oid, c.xmin AS x FROM pg_class c JOIN ns ON c.relnamespace = ns.oid),
typ AS (SELECT t.oid, t.xmin AS x FROM pg_type t JOIN ns ON t.typnamespace = ns.oid),
made AS (
  SELECT x FROM rel
  UNION ALL SELECT x FROM typ
  UNION ALL SELECT a.xmin FROM pg_attribute a JOIN rel ON a.attrelid = rel.oid
  UNION ALL SELECT d.xmin FROM pg_attrdef d JOIN rel ON d.adrelid = rel.oid
  UNION ALL SELECT i.xmin FROM pg_index i JOIN rel ON i.indrelid = rel.oid
  UNION ALL SELECT g.xmin FROM pg_trigger g JOIN rel ON g.tgrelid = rel.oid
  UNION ALL SELECT e.xmin FROM pg_enum e JOIN typ ON e.enumtypid = typ.oid
  UNION ALL SELECT k.xmin FROM pg_constraint k JOIN ns ON k.connamespace = ns.oid
  UNION ALL SELECT p.xmin FROM pg_proc p JOIN ns ON p.pronamespace = ns.oid
)
SELECT r.id, r.migration_name AS name, r.applied_steps_count AS steps, r.logs IS NOT NULL AS failed,
  EXISTS (SELECT 1 FROM _prisma_migrations o WHERE o.id <> r.id AND o.xmin = r.xmin) AS loaded,
  EXISTS (SELECT 1 FROM made WHERE age(made.x) >= 0 AND age(made.x) < age(r.xmin)) AS changed
FROM _prisma_migrations r WHERE r.finished_at IS NULL AND r.rolled_back_at IS NULL
ORDER BY r.started_at`;

/** Under the migration lock, so that no migration can be running: judge the open record and close it. Null = the lock is taken. */
async function closeOpen(db: Client): Promise<Settled | null> {
  return db.$transaction(
    async (tx) => {
      const [lock] = await tx.$queryRawUnsafe<{ got: boolean }[]>(`SELECT pg_try_advisory_xact_lock(${MIGRATE_LOCK}) AS got`);
      if (!lock?.got) return null;
      const rows = await tx.$queryRawUnsafe<OpenMigration[]>(OPEN_ROWS_SQL);
      if (rows.length === 0) return { state: "nothing" as const };
      const names = rows.map((r) => r.name);
      // Prisma stops at the first open record, so there is never more than one of its own making
      const verdict = rows.length === 1 ? judge(rows[0]) : "unknown";
      if (verdict === "applied") {
        await tx.$executeRawUnsafe(`UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1, logs = NULL WHERE id = $1 AND ${OPEN}`, rows[0].id);
      } else if (verdict === "not-applied") {
        await tx.$executeRawUnsafe(`UPDATE _prisma_migrations SET rolled_back_at = now() WHERE id = $1 AND ${OPEN}`, rows[0].id);
      }
      return { state: verdict, names };
    },
    { timeout: 20_000, maxWait: 10_000 },
  );
}

const HOLDER = `FROM pg_locks l JOIN pg_database d ON d.oid = l.database AND d.datname = current_database() JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE l.locktype = 'advisory' AND l.granted AND l.classid = 0 AND l.objid = ${MIGRATE_LOCK} AND l.objsubid = 1`;

/** `atOnce`: this container is being stopped, so nothing is waited for: its own migration is ended. One that works for another hub is not. */
export async function settle(db: Client, o: { atOnce?: boolean; patienceMs?: number; goneMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): Promise<Settled> {
  const clock = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const [table] = await db.$queryRawUnsafe<{ there: boolean }[]>("SELECT to_regclass('_prisma_migrations') IS NOT NULL AS there");
  if (!table?.there) return { state: "nothing" }; // a new database
  const open = await db.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM _prisma_migrations WHERE ${OPEN} LIMIT 1`);
  if (open.length === 0) return { state: "nothing" };
  // A migration whose client was killed goes on in the server until it wants to answer: one that waits for a lock can still go through later.
  // Only such a stuck one is stopped, after a while; one that works is left to end.
  let until = clock() + (o.atOnce ? (o.goneMs ?? GONE_MS) : WORK_MS);
  let stuckSince: number | null = null;
  let stopped = false;
  for (;;) {
    const done = await closeOpen(db);
    if (done) return done;
    if (clock() >= until) return { state: "busy" };
    if (!stopped) {
      const [holder] = await db.$queryRawUnsafe<{ stuck: boolean; own: boolean }[]>(`SELECT COALESCE(a.wait_event_type IN ('Lock', 'Client'), false) AS stuck, a.client_addr IS NOT DISTINCT FROM inet_client_addr() AS own ${HOLDER}`);
      stuckSince = holder?.stuck ? (stuckSince ?? clock()) : null;
      if (holder && ((o.atOnce && (holder.own || holder.stuck)) || (stuckSince !== null && clock() - stuckSince >= (o.patienceMs ?? PATIENCE_MS)))) {
        stopped = true;
        until = clock() + (o.goneMs ?? GONE_MS);
        await db.$queryRawUnsafe(`SELECT pg_terminate_backend(l.pid) AS ended ${HOLDER}`);
      }
    }
    await sleep(POLL_MS);
  }
}

export function sentence(s: Settled): string | null {
  if (s.state === "nothing") return null;
  if (s.state === "busy") return "a database migration is still running and could not be stopped; its record was left as it is";
  const names = s.names.join(", ");
  if (s.state === "applied") return `the database migration ${names} was cut off after it went through; recorded as applied`;
  if (s.state === "not-applied") return `the database migration ${names} was cut off before it changed anything; it will run again`;
  return `the database migration ${names} was cut off and it cannot be told whether it went through; nothing was changed (see docs/upgrade.md)`;
}

async function main(): Promise<void> {
  const db = new PrismaClient();
  try {
    const line = sentence(await settle(db as unknown as Client, process.argv.includes("--now") ? { atOnce: true } : {}));
    if (line) console.log(`[hub-start] ${line}`);
  } catch (e) {
    console.error(`[hub-start] could not look at the database migrations: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) void main();
