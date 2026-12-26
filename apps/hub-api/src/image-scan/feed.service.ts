import { Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { FeedDownloadError, withFeedFile } from "./feed-download";
import { advisoriesOf, feedUrl, isMalware, zipEntries, type Advisory, type Feed, type ZipSource } from "./osv";

/** A kept file is asked for again after this long (the server answers "not changed" when it is not). */
export const FEED_REFRESH_MS = 24 * 3_600_000;
/** After a failed attempt. */
export const FEED_RETRY_MS = 2 * 3_600_000;
/** Fewer records than this in a whole distribution's file is a broken file, not good news. */
const MIN_RECORDS = 1_000;
const WRITE_BATCH = 500;

/** The kept public advisories: one download per distribution, only the releases the fleet's images use. */
@Injectable()
export class VulnFeedService {
  private readonly logger = new Logger(VulnFeedService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Is this feed to be asked for now: never fetched, a release it lacks, or older than a day (and not just failed). */
  async due(feed: Feed, wanted: readonly string[], now = new Date()): Promise<{ etag: string | null } | null> {
    const row = await this.prisma.vulnFeed.findUnique({ where: { id: feed } });
    const kept = new Set(row?.ecosystems ?? []);
    const missing = wanted.some((e) => !kept.has(e));
    const since = (d: Date | null | undefined) => (d ? now.getTime() - d.getTime() : Infinity);
    if (row?.error && since(row.attemptAt) < FEED_RETRY_MS) return null;
    if (!missing && since(row?.fetchedAt) < FEED_REFRESH_MS) return null;
    // a release that is new here needs the file again, also when the file itself did not change
    return { etag: missing ? null : (row?.etag ?? null) };
  }

  /**
   * Bring one feed up to date for the wanted releases. True when what is kept changed. Never throws. `names`: the packages in use. npm's file
   * has some 200,000 records of packages published to do harm; only those of a name in use are kept, so a new name gets its own with the next file.
   */
  async refresh(feed: Feed, wanted: readonly string[], now = new Date(), names?: ReadonlySet<string>): Promise<boolean> {
    if (!wanted.length) return false;
    const all = [...new Set([...wanted])].sort();
    const due = await this.due(feed, all, now);
    if (!due) return false;
    await this.prisma.vulnFeed.upsert({ where: { id: feed }, create: { id: feed, attemptAt: now }, update: { attemptAt: now } });
    try {
      const got = await withFeedFile(feedUrl(feed), due.etag, (zip) => this.read(zip, new Set(all), names));
      if (!got) {
        await this.prisma.vulnFeed.update({ where: { id: feed }, data: { fetchedAt: now, error: null } });
        return false;
      }
      await this.store(feed, all, got.etag, got.result, now);
      return true;
    } catch (e) {
      const code = e instanceof FeedDownloadError ? e.code : "damaged";
      this.logger.warn(`advisories for ${feed} not refreshed: ${e instanceof Error ? e.message : String(e)}`);
      await this.prisma.vulnFeed.update({ where: { id: feed }, data: { error: code } }).catch(() => undefined);
      return false;
    }
  }

  private async read(zip: ZipSource, wanted: ReadonlySet<string>, names?: ReadonlySet<string>): Promise<{ records: number; rows: Map<string, Map<string, Advisory[]>> }> {
    const rows = new Map<string, Map<string, Advisory[]>>();
    let records = 0;
    for await (const { name, data } of zipEntries(zip)) {
      if (!name.endsWith(".json")) continue;
      records++;
      for (const [eco, pkg, adv] of advisoriesOf(JSON.parse(data.toString("utf8")), wanted)) {
        if (isMalware(adv.id) && !names?.has(pkg)) continue;
        let byName = rows.get(eco);
        if (!byName) rows.set(eco, (byName = new Map()));
        const list = byName.get(pkg);
        if (list) list.push(adv);
        else byName.set(pkg, [adv]);
      }
      // 60,000 files in one go would hold the hub's event loop for seconds
      if (records % 200 === 0) await new Promise((r) => setImmediate(r));
    }
    if (records < MIN_RECORDS) throw new Error(`only ${records} advisories in the file`);
    return { records, rows };
  }

  /** Replace the whole feed in one transaction: a reader sees the old file or the new one. */
  private async store(feed: Feed, ecosystems: string[], etag: string | null, got: { records: number; rows: Map<string, Map<string, Advisory[]>> }, now: Date): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.vulnAdvisory.deleteMany({ where: { OR: [{ ecosystem: feed }, { ecosystem: { startsWith: `${feed}:` } }] } });
        for (const [ecosystem, byName] of got.rows) {
          const all = [...byName].map(([name, advisories]) => ({ ecosystem, name, advisories: advisories as unknown as Prisma.InputJsonValue }));
          for (let i = 0; i < all.length; i += WRITE_BATCH) await tx.vulnAdvisory.createMany({ data: all.slice(i, i + WRITE_BATCH) });
        }
        await tx.vulnFeed.update({ where: { id: feed }, data: { ecosystems, etag, records: got.records, fetchedAt: now, error: null } });
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
  }

  /** The kept advisories of these source packages. */
  async lookup(ecosystem: string, sources: readonly string[]): Promise<Map<string, Advisory[]>> {
    const rows = await this.prisma.vulnAdvisory.findMany({ where: { ecosystem, name: { in: [...new Set(sources)] } } });
    return new Map(rows.map((r) => [r.name, r.advisories as unknown as Advisory[]]));
  }

  /** When the kept advisories of a release are from, and whether the file knows that release at all. */
  async coverage(feed: Feed, ecosystem: string): Promise<{ at: Date; known: boolean } | null> {
    const row = await this.prisma.vulnFeed.findUnique({ where: { id: feed } });
    if (!row?.fetchedAt || !row.ecosystems.includes(ecosystem)) return null;
    return { at: row.fetchedAt, known: (await this.prisma.vulnAdvisory.findFirst({ where: { ecosystem }, select: { name: true } })) !== null };
  }
}
