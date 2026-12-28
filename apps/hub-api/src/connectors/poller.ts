import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { ObserveSource, Prisma } from "@prisma/client";
import { ConnectorError, type Account, type Connector } from "../errors/connector";
import { cleanSample } from "../errors/core/sample";
import { CONNECTORS } from "../errors/errors.service";
import { ERROR_HOST, type ErrorHost } from "../errors/host";
import { ErrorStore } from "../errors/store";
import { PrismaService } from "../prisma/prisma.service";
import { EVERY_MS, pause, spread, windowStart } from "./schedule";

const TICK_MS = 60_000;
/** Read at the same time: one service that is slow must not hold up the others. */
const AT_ONCE = 3;
/** Sources one worker reads; the next tick goes on. */
const IN_A_ROW = 20;
/** Requests for the groups of one source, and for all it takes: what the first leaves is for examples. */
export const GROUP_CALLS = 17;
export const ALL_CALLS = 21;
const MAX_SAMPLES = 100;
/** Longer than a read can take: each request gives up after a while. */
const LEASE_MINUTES = 15;

const FREE = { leaseUntil: null, leaseBy: null };

/** Reads the services that were connected (Connector) when they are due, and hands what they say to the store. */
@Injectable()
export class ConnectorPoller implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ConnectorPoller.name);
  private readonly me = randomUUID();
  private timer?: NodeJS.Timeout;
  private readonly workers = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: ErrorStore,
    @Inject(ERROR_HOST) private readonly host: ErrorHost,
    @Inject(CONNECTORS) private readonly connectors: readonly Connector[],
  ) {
    // by the time of onModuleDestroy the database may be closed already
    this.prisma.registerBeforeDisconnect?.(() => this.onModuleDestroy());
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // specs call tick() themselves
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }
  /** Does not wait for a slow service: another hub may go on at once, and what is still under way here can no longer write its end. */
  async onModuleDestroy(): Promise<void> {
    if (this.stopping) return; // Nest asks once more after the database is closed
    this.stopping = true;
    clearInterval(this.timer);
    await this.prisma.observeSource.updateMany({ where: { leaseBy: this.me }, data: FREE }).catch(() => undefined);
  }

  /** Reads all that is due, next to what an earlier tick still reads. Never throws. */
  async tick(): Promise<void> {
    while (!this.stopping && this.workers.size < AT_ONCE) {
      const worker: Promise<void> = this.work()
        .catch((e: Error) => this.logger.warn(`connected services were not read: ${e.name}`))
        .finally(() => this.workers.delete(worker));
      this.workers.add(worker);
    }
    await Promise.all(this.workers);
  }

  private async work(): Promise<void> {
    for (let n = 0; n < IN_A_ROW && !this.stopping; n++) {
      const id = await this.claim();
      if (id === null) return;
      // the hub began to stop meanwhile, and gave back what it held before this one
      if (this.stopping) return void (await this.prisma.observeSource.updateMany({ where: { id, leaseBy: this.me }, data: FREE }));
      await this.read(id);
    }
  }

  /** The source that waits longest, for this hub alone. By the clock of the database: those of two hubs may differ. */
  private async claim(): Promise<string | null> {
    const kinds = this.connectors.map((c) => c.kind);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "ObserveSource" SET "leaseUntil" = now() + make_interval(mins => ${LEASE_MINUTES}::int), "leaseBy" = ${this.me}
      WHERE "id" = (
        SELECT "id" FROM "ObserveSource"
        WHERE "enabled" AND "teamId" IS NOT NULL AND "kind" = ANY(${kinds}::text[]) AND "nextAt" <= (now() AT TIME ZONE 'UTC') AND ("leaseUntil" IS NULL OR "leaseUntil" < now())
        ORDER BY "nextAt" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      RETURNING "id"`;
    return rows[0]?.id ?? null;
  }

  /** One source, claimed before. */
  async read(id: string, now = Date.now()): Promise<void> {
    const row = await this.prisma.observeSource.findUnique({ where: { id } });
    if (!row) return;
    let result: Prisma.ObserveSourceUpdateManyMutationInput;
    let askedToWait = false;
    try {
      const dropped = await this.take(row, now);
      result = { syncedAt: new Date(), syncedTo: new Date(now), failure: null, failures: 0, dropped, nextAt: new Date(now + spread(EVERY_MS, Math.random())) };
    } catch (e) {
      const failures = row.failures + 1;
      if (e instanceof ConnectorError) askedToWait = e.code === "quota";
      if (e instanceof ConnectorError) result = { failure: e.code, failures, nextAt: new Date(Date.now() + spread(pause(e.code, failures, e.waitMs), Math.random())) };
      else {
        // ours, not the service's: its state stays as it was. Only the kind of error is logged, a message can hold what was read
        this.logger.warn(`errors of source ${id} were read and not kept: ${(e as Error).name}`);
        result = { failures, nextAt: new Date(Date.now() + spread(pause("network", failures, null), Math.random())) };
      }
    }
    const mine = { id, leaseBy: this.me };
    // somebody who asked for another read meanwhile, or gave a new key, set the time anew: then this result is of no use any more
    let { count } = await this.prisma.observeSource.updateMany({ where: { ...mine, nextAt: row.nextAt }, data: { ...result, ...FREE } });
    // but a service that asked to be left alone is, also by who pressed the button
    if (!count && askedToWait) ({ count } = await this.prisma.observeSource.updateMany({ where: { ...mine, keyEnc: row.keyEnc }, data: { ...result, ...FREE } }));
    if (!count) await this.prisma.observeSource.updateMany({ where: mine, data: FREE });
  }

  /** How many groups there was no room for. */
  private async take(row: ObserveSource, now: number): Promise<number> {
    const connector = this.connectors.find((c) => c.kind === row.kind);
    if (!connector) throw new ConnectorError("config", "this service is not known");
    const account = this.accountOf(row);
    const session = connector.open(account, GROUP_CALLS);
    let dropped = 0;
    for await (const page of session.groups(windowStart(row.syncedTo?.getTime() ?? null, now, connector.historyDays), now)) {
      if (this.stopping) throw new Error("the hub stops");
      // the service names the most frequent first: what is beyond its last page are the rarest
      dropped += (await this.store.takeOver(row.id, page.groups, now)).dropped + (page.more ? 1 : 0);
    }
    await this.examples(row, connector, account, ALL_CALLS - session.calls);
    return dropped;
  }

  private async examples(row: ObserveSource, connector: Connector, account: Account, calls: number): Promise<void> {
    const wanted = await this.store.wanted(row.id, MAX_SAMPLES);
    if (!wanted.length || calls < 2) return;
    const session = connector.open(account, calls);
    let found: Awaited<ReturnType<typeof session.samples>>;
    try {
      found = await session.samples(wanted.map((w) => w.ref));
    } catch (e) {
      // the groups are complete; the examples can wait for the next read, unless the service asked to be left alone
      if (e instanceof ConnectorError && e.code !== "quota") return void this.logger.debug(`no examples for source ${row.id}: ${e.code}`);
      throw e;
    }
    const secret = this.host.decrypt(row.personKeyEnc);
    await this.store.fill(
      row.id,
      wanted.flatMap(({ groupId, ref }) => {
        const raw = found.get(ref);
        // one that could not be read is asked for again
        return raw === undefined ? [] : [{ groupId, ref, sample: raw && cleanSample(raw, { secret, allowedKeys: row.allowedKeys }) }];
      }),
    );
  }

  private accountOf(row: ObserveSource): Account {
    try {
      return { app: row.externalApp!, key: this.host.decrypt(row.keyEnc!) };
    } catch {
      throw new ConnectorError("config", "the key can no longer be read");
    }
  }
}
