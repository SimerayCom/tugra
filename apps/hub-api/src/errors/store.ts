import { gunzipSync, gzipSync } from "node:zlib";
import { Injectable } from "@nestjs/common";
import type { ErrorGroup, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import type { ExternalGroup } from "./connector";
import { announce, settle } from "./alerts/alerts";
import { culprit } from "./core/fingerprint";
import type { Sample } from "./core/sample";
import type { Status } from "./core/state";
import { asDay, cleanTitle, counted, dayOf, firstRow, SAMPLES, storable, takenOver, tally, timesOf, wantsSample, worthKeeping, type Incoming } from "./ledger";

/** Beyond it new groups of a source are not opened: something in them changes every time, and nobody reads that many. */
export const MAX_GROUPS = 2_000;
const TITLE = 200;
const DETAIL = 500;
const MAX_SAMPLE_BYTES = 2 * 1024 * 1024;
const TX = { timeout: 30_000, maxWait: 10_000 };
const DAY_MS = 86_400_000;
/** An event that is sent again comes within minutes; a sender that was cut off may take longer. */
const SEEN_MS = 2 * DAY_MS;
/** Groups and their numbers. */
export const KEEP_DAYS = 396;

export interface Changes {
  /** Ids of the groups that are new, and of those that came back after they were resolved. */
  opened: string[];
  returned: string[];
  /** Events, or groups of a service, that were not taken because of MAX_GROUPS. */
  dropped: number;
}

type Tx = Prisma.TransactionClient;
type Fresh = Omit<Prisma.ErrorGroupCreateManyInput, "sourceId">;

export const packSample = (s: Sample): Uint8Array<ArrayBuffer> => new Uint8Array(gzipSync(JSON.stringify(s)));
export function unpackSample(data: Uint8Array): Sample | null {
  try {
    return JSON.parse(gunzipSync(data, { maxOutputLength: MAX_SAMPLE_BYTES }).toString("utf8")) as Sample;
  } catch {
    return null;
  }
}

/** A row of the database as errors/core and ledger.ts know it. */
const stateOfRow = (g: ErrorGroup) => ({
  status: g.status as Status, count: g.count, firstAt: g.firstAt.getTime(), lastAt: g.lastAt.getTime(), firstRelease: g.firstRelease, lastRelease: g.lastRelease, firstCommit: g.firstCommit, lastCommit: g.lastCommit,
  resolvedAt: g.resolvedAt?.getTime() ?? null, resolvedIn: g.resolvedIn, returnedAt: g.returnedAt?.getTime() ?? null,
});
const date = (ms: number | null): Date | null => (ms === null ? null : new Date(ms));
/** A count is a 32-bit number in the database. */
const int = (n: number): number => Math.min(n, 2_000_000_000);

/**
 * Writes errors into their groups. Everything about one group happens under a lock on its row, and groups are always locked in the same
 * order: two hubs, or two requests, that count the same error at the same time neither lose one nor wait for each other for ever.
 */
@Injectable()
export class ErrorStore {
  constructor(private readonly prisma: PrismaService) {}

  /** Counts events of an app that sends them by itself. An event that was counted before changes nothing. */
  async record(sourceId: string, incoming: readonly Incoming[], now = Date.now()): Promise<Changes> {
    const byKey = new Map(incoming.map((i) => [i.key, i]));
    if (!byKey.size) return { opened: [], returned: [], dropped: 0 };
    const changes = await this.prisma.$transaction(async (tx) => {
      const keys = [...byKey.keys()].sort();
      const seen = await tx.errorSeen.createManyAndReturn({ data: keys.map((key) => ({ sourceId, key, at: new Date(now) })), skipDuplicates: true, select: { key: true } });
      const tallies = tally(seen.map((s) => byKey.get(s.key)!));
      if (!tallies.length) return { opened: [], returned: [], dropped: 0 };
      const { rows, opened } = await this.lock(
        tx,
        sourceId,
        tallies.map((t) => {
          const { sample } = t.events[0]!;
          const [error] = sample.thrown;
          return {
            fingerprint: t.fingerprint, kind: sample.kind, service: cleanTitle(t.scope, TITLE), title: cleanTitle(error?.type || error?.message || "Error", TITLE), named: Boolean(error?.type), detail: cleanTitle(error?.message ?? "", DETAIL),
            culprit: storable(culprit(sample.thrown)), firstAt: new Date(sample.at), lastAt: new Date(sample.at), firstRelease: sample.release, firstCommit: sample.commit,
          };
        }),
      );
      const returned: string[] = [];
      let dropped = 0;
      for (const t of tallies) {
        const row = rows.get(t.fingerprint);
        if (!row) {
          dropped += t.events.length;
          continue;
        }
        const after = counted(stateOfRow(row), t.events);
        const g = after.group;
        await tx.errorGroup.update({ where: { id: row.id }, data: { ...g, named: Boolean(t.events[0]!.sample.thrown[0]?.type), count: int(g.count), firstAt: new Date(g.firstAt), lastAt: new Date(g.lastAt), resolvedAt: date(g.resolvedAt), returnedAt: date(g.returnedAt) } });
        for (const [day, n] of after.days) {
          await tx.errorDay.upsert({ where: { groupId_day: { groupId: row.id, day: asDay(day) } }, create: { groupId: row.id, day: asDay(day), count: n }, update: { count: { increment: n } } });
        }
        const heads = await tx.errorSample.findMany({ where: { groupId: row.id }, select: { at: true, release: true } });
        const keep = worthKeeping(heads.map((h) => ({ at: h.at.getTime(), release: h.release })), t.events);
        await this.addSamples(tx, sourceId, row.id, keep.map((e) => ({ key: e.key, sample: e.sample })));
        if (after.returned) returned.push(row.id);
      }
      await announce(tx, sourceId, { opened, returned }, now);
      return { opened, returned, dropped };
    }, TX);
    await this.note(sourceId, changes.dropped, now);
    return changes;
  }

  /** Notes errors that never got here. */
  leftOut(sourceId: string, n: number, now = Date.now()): Promise<void> {
    return this.note(sourceId, n, now);
  }

  /** Takes over groups as a service gives them. Reading the same answer twice changes nothing. */
  async takeOver(sourceId: string, groups: readonly ExternalGroup[], now = Date.now()): Promise<Changes> {
    const byPrint = new Map(groups.map((x) => [`x:${x.id}`, x]));
    if (!byPrint.size) return { opened: [], returned: [], dropped: 0 };
    const changes = await this.prisma.$transaction(async (tx) => {
      const { rows, opened } = await this.lock(
        tx,
        sourceId,
        [...byPrint].map(([fingerprint, x]) => {
          const { first, last } = timesOf(x, now);
          const g = firstRow(x, now);
          return {
            fingerprint, kind: x.kind, title: cleanTitle(x.title || x.detail || x.id, TITLE), named: x.title !== "", detail: cleanTitle(x.detail, DETAIL), status: g.status, firstAt: new Date(first), lastAt: new Date(last), firstRelease: g.firstRelease,
            lastRelease: g.lastRelease, resolvedAt: date(g.resolvedAt), externalState: g.externalState, link: x.link,
          };
        }),
      );
      const returned: string[] = [];
      const open: string[] = [];
      for (const [print, x] of byPrint) {
        const row = rows.get(print);
        if (!row) continue;
        const days = await tx.errorDay.findMany({ where: { groupId: row.id, day: { in: x.days.map((d) => asDay(d.day)) } } });
        const after = takenOver({ ...stateOfRow(row), externalState: row.externalState }, x, new Map(days.map((d) => [dayOf(d.day.getTime()), d])), now);
        const samples = await tx.errorSample.findMany({ where: { groupId: row.id }, select: { at: true, release: true } });
        const wants = wantsSample(samples.map((s) => ({ ...s, at: s.at.getTime() })), row.sampleDone, x, now);
        const g = after.row;
        await tx.errorGroup.update({
          where: { id: row.id },
          data: {
            title: cleanTitle(x.title || x.detail || x.id, TITLE), named: x.title !== "", detail: cleanTitle(x.detail, DETAIL), link: x.link, status: g.status, count: int(g.count), firstAt: new Date(g.firstAt), lastAt: new Date(g.lastAt),
            firstRelease: g.firstRelease, lastRelease: g.lastRelease, resolvedAt: date(g.resolvedAt), resolvedIn: g.resolvedIn, returnedAt: date(g.returnedAt), externalState: g.externalState,
            ...(wants ? { sampleRef: x.sample } : {}),
          },
        });
        for (const { day, count, people } of after.days) {
          const values = { count: int(count), people: int(people) };
          await tx.errorDay.upsert({ where: { groupId_day: { groupId: row.id, day: asDay(day) } }, create: { groupId: row.id, day: asDay(day), ...values }, update: values });
        }
        if (after.returned) returned.push(row.id);
        else if (g.status !== row.status) await settle(tx, [row.id], g.status, now);
        if (g.status === "open") open.push(row.id);
      }
      await announce(tx, sourceId, { opened: opened.filter((id) => open.includes(id)), returned }, now);
      return { opened, returned, dropped: byPrint.size - rows.size };
    }, TX);
    // when there was one, not when it was read; how many were left out only the reader knows, they are the same at every read
    const last = new Date(Math.max(...[...byPrint.values()].map((x) => timesOf(x, now).last)));
    await this.prisma.observeSource.updateMany({ where: { id: sourceId, OR: [{ lastEventAt: null }, { lastEventAt: { lt: last } }] }, data: { lastEventAt: last } });
    return changes;
  }

  /** Groups with an example that is still to be read at the service, the latest first. */
  async wanted(sourceId: string, limit: number): Promise<{ groupId: string; ref: string }[]> {
    const rows = await this.prisma.errorGroup.findMany({ where: { sourceId, sampleRef: { not: null } }, orderBy: { lastAt: "desc" }, take: limit, select: { id: true, sampleRef: true } });
    return rows.map((r) => ({ groupId: r.id, ref: r.sampleRef! }));
  }

  /** Keeps what was read of them. `sample` null: it is gone at the service, so nobody asks for it again. */
  async fill(sourceId: string, found: readonly { groupId: string; ref: string; sample: Sample | null }[]): Promise<void> {
    for (const { groupId, ref, sample } of found) {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ErrorGroup" WHERE "id" = ${groupId} FOR UPDATE`;
        // the source may have been deleted meanwhile, or a newer example been found
        const row = await tx.errorGroup.findUnique({ where: { id: groupId } });
        if (!row || row.sourceId !== sourceId) return;
        if (sample) await this.addSamples(tx, sourceId, groupId, [{ key: ref, sample }]);
        await tx.errorGroup.update({
          where: { id: groupId },
          data: { sampleDone: ref, ...(row.sampleRef === ref ? { sampleRef: null } : {}), ...(sample ? { culprit: storable(culprit(sample.thrown)), lastCommit: sample.commit, ...(row.firstRelease === sample.release ? { firstCommit: sample.commit } : {}) } : {}) },
        });
      }, TX);
    }
  }

  /** Deletes what is older than it may be. */
  async sweep(now = Date.now()): Promise<void> {
    const before = (days: number): Date => new Date(now - days * DAY_MS);
    const kept = await this.prisma.observeSource.findMany({ distinct: ["retentionDays"], select: { retentionDays: true } });
    for (const { retentionDays } of kept) await this.prisma.errorSample.deleteMany({ where: { at: { lt: before(retentionDays) }, group: { source: { retentionDays } } } });
    await this.prisma.errorSeen.deleteMany({ where: { at: { lt: new Date(now - SEEN_MS) } } });
    await this.prisma.errorDay.deleteMany({ where: { day: { lt: before(KEEP_DAYS) } } });
    await this.prisma.errorGroup.deleteMany({ where: { lastAt: { lt: before(KEEP_DAYS) } } });
  }

  /** The rows of these groups, locked; those that are missing are made first, as long as there is room. */
  private async lock(tx: Tx, sourceId: string, fresh: readonly Fresh[]): Promise<{ rows: Map<string, ErrorGroup>; opened: string[] }> {
    const prints = fresh.map((g) => g.fingerprint).sort();
    const where = { sourceId, fingerprint: { in: prints } };
    const have = new Set((await tx.errorGroup.findMany({ where, select: { fingerprint: true } })).map((g) => g.fingerprint));
    const missing = fresh.filter((g) => !have.has(g.fingerprint)).sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
    let opened: string[] = [];
    if (missing.length) {
      const room = Math.max(0, MAX_GROUPS - (await tx.errorGroup.count({ where: { sourceId } })));
      const made = await tx.errorGroup.createManyAndReturn({ data: missing.slice(0, room).map((g) => ({ ...g, sourceId })), skipDuplicates: true, select: { id: true } });
      opened = made.map((g) => g.id);
    }
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ErrorGroup" WHERE "sourceId" = ${sourceId} AND "fingerprint" = ANY(${prints}::text[]) ORDER BY "fingerprint" FOR UPDATE`;
    // by these ids: a group that another writer made since then is not ours to change
    const rows = await tx.errorGroup.findMany({ where: { id: { in: locked.map((l) => l.id) } } });
    return { rows: new Map(rows.map((r) => [r.fingerprint, r])), opened };
  }

  /** The group is locked. */
  private async addSamples(tx: Tx, sourceId: string, groupId: string, samples: readonly { key: string; sample: Sample }[]): Promise<void> {
    if (!samples.length) return;
    await tx.errorSample.createMany({ data: samples.map(({ key, sample }) => ({ groupId, sourceId, key, at: new Date(sample.at), release: sample.release, person: sample.person, data: packSample(sample) })), skipDuplicates: true });
    const old = await tx.errorSample.findMany({ where: { groupId }, orderBy: [{ at: "desc" }, { id: "desc" }], skip: SAMPLES, select: { id: true } });
    if (old.length) await tx.errorSample.deleteMany({ where: { id: { in: old.map((s) => s.id) } } });
  }

  /** Outside the lock of the groups: every request of the source would wait for this one row. */
  private async note(sourceId: string, dropped: number, now: number): Promise<void> {
    await this.prisma.observeSource.updateMany({
      where: { id: sourceId, ...(dropped ? {} : { OR: [{ lastEventAt: null }, { lastEventAt: { lt: new Date(now - 60_000) } }] }) },
      data: { lastEventAt: new Date(now), ...(dropped ? { dropped: { increment: dropped } } : {}) },
    });
  }
}
