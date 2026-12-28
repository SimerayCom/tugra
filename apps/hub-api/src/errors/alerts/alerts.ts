import type { Prisma } from "@prisma/client";
import type { Status } from "../core/state";

/** What people are told about. `rising` is found by the clock of the hub, the others when the errors are written. */
export const REASONS = ["new", "returned", "rising"] as const;
export type Reason = (typeof REASONS)[number];

type Tx = Pick<Prisma.TransactionClient, "errorAlert" | "observeSource">;

/**
 * These functions run in the transaction that changes the groups, under the lock of their rows: when the hub stops right after it, the news is
 * there and is sent later. They only note what there is to say. Who says it to whom is not a matter of this folder (errors-tugra).
 */

/** Groups that are new, or came back after they were resolved. */
export async function announce(tx: Tx, sourceId: string, news: { opened?: readonly string[]; returned?: readonly string[] }, now: number): Promise<void> {
  const { opened = [], returned = [] } = news;
  if (!opened.length && !returned.length) return;
  const source = await tx.observeSource.findUnique({ where: { id: sourceId }, select: { alertOn: true, appId: true, syncedAt: true } });
  if (!source) return;
  const at = new Date(now);
  // what a service collected before it was connected is no news
  const history = source.appId === null && source.syncedAt === null;
  if (opened.length && !history && source.alertOn.includes("new")) {
    await tx.errorAlert.createMany({ data: opened.map((groupId) => ({ groupId, reason: "new" satisfies Reason, startedAt: at, nextAt: at })), skipDuplicates: true });
  }
  if (!returned.length) return;
  // back before anybody heard that it was over: then they do not hear it
  if (!source.alertOn.includes("returned")) return reopen(tx, returned, now);
  // `risenAt`: that it is back is news enough, that it also happens often is not told on top of it
  const had = new Map((await tx.errorAlert.findMany({ where: { groupId: { in: [...returned] } } })).map((a) => [a.groupId, a]));
  for (const groupId of returned) {
    const old = had.get(groupId);
    const values = { reason: "returned" satisfies Reason, startedAt: at, announcedAt: null, ackedAt: null, ackedBy: null, told: [], heard: old ? [...new Set([...old.heard, ...old.told])] : [], closing: null, risenAt: at, nextAt: at };
    await tx.errorAlert.upsert({ where: { groupId }, create: { groupId, ...values }, update: values });
  }
}

/** The status of groups changed, by a person or at the service: who heard of the error hears that it is over. */
export async function settle(tx: Tx, groupIds: readonly string[], status: Status, now: number): Promise<void> {
  if (!groupIds.length) return;
  if (status === "open") return reopen(tx, groupIds, now);
  const mine = { groupId: { in: [...groupIds] } };
  // nobody was told, and nobody is being told right now
  await tx.errorAlert.deleteMany({ where: { ...mine, announcedAt: null, told: { isEmpty: true }, heard: { isEmpty: true } } });
  await tx.errorAlert.updateMany({ where: { ...mine, OR: [{ closing: null }, { closing: { not: status } }] }, data: { closing: status, nextAt: new Date(now) } });
}

async function reopen(tx: Tx, groupIds: readonly string[], now: number): Promise<void> {
  await tx.errorAlert.updateMany({ where: { groupId: { in: [...groupIds] }, closing: { not: null } }, data: { closing: null, nextAt: new Date(now) } });
}
