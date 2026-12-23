import { Prisma } from "@prisma/client";
import { PrismaRunStore } from "../run-store.prisma";
import type { RunRow, StepPatch } from "../run-store";
import type { StepKey } from "../run-contract";
import type { RunWorld } from "./run-world";

type Where = { id: string; ownerId?: string | null; ponrAt?: null; abortRequested?: boolean; status?: { in: string[] } };

/** What the database hands back for a column written with Prisma's null markers. */
const stored = (data: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === Prisma.JsonNull || v === Prisma.DbNull ? null : structuredClone(v)]));

/**
 * Lets the world's engine run on the production {@link PrismaRunStore}: its queries answer from the world's own run and step rows, so a
 * spec reads those where it always does. Only the calls the engine makes while it drives steps are answered, every row as a copy, as from
 * a query. Events and server locks are not kept: a spec about those needs the world's own store.
 */
export function usePrismaStore(w: RunWorld): void {
  const matches = (r: RunRow | undefined, q: Where): r is RunRow =>
    !!r &&
    (q.ownerId === undefined || r.ownerId === q.ownerId) &&
    (q.ponrAt === undefined || r.ponrAt === null) &&
    (q.abortRequested === undefined || r.abortRequested === q.abortRequested) &&
    (!q.status || q.status.in.includes(r.status));
  const write = (q: Where, data: Record<string, unknown>): { count: number } => {
    const row = w.store.runs.get(q.id);
    if (!matches(row, q)) return { count: 0 };
    Object.assign(row, stored(data));
    return { count: 1 };
  };
  const client = {
    migrationRun: {
      findUnique: async ({ where }: { where: Where }) => w.store.get(where.id),
      count: async ({ where }: { where: Where }) => (matches(w.store.runs.get(where.id), where) ? 1 : 0),
      updateMany: async ({ where, data }: { where: Where; data: Record<string, unknown> }) => write(where, data),
      update: async ({ where }: { where: Where }) => {
        const row = w.store.runs.get(where.id);
        if (!matches(row, where)) throw new Prisma.PrismaClientKnownRequestError("not found", { code: "P2025", clientVersion: "x" });
        row.eventSeq += 1;
        return { eventSeq: row.eventSeq };
      },
    },
    migrationRunStep: {
      findMany: async ({ where }: { where: { runId: string } }) => w.store.steps(where.runId),
      update: async ({ where, data }: { where: { runId_key: { runId: string; key: StepKey } }; data: Record<string, unknown> }) =>
        w.store.updateStep(where.runId_key.runId, where.runId_key.key, stored(data) as StepPatch),
    },
    migrationRunEvent: { create: async () => undefined },
    migrationRunServerLock: { deleteMany: async () => ({ count: 0 }), createMany: async () => ({ count: 0 }) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(client),
  };
  (w.engine as unknown as { store: PrismaRunStore }).store = new PrismaRunStore(client as never);
}
