import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { setBounded } from "../common/bounded-map";
import { CryptoService } from "../crypto/crypto.service";
import { cleanSample } from "../errors/core/sample";
import { newPersonKey } from "../errors/errors.service";
import { ErrorStore } from "../errors/store";
import { PrismaService } from "../prisma/prisma.service";
import { toRaw, type ErrorFinder, type Found } from "./otlp-errors";

const FLUSH_MS = 5_000;
/** Waiting in memory, of one app and of all. */
const APP_MAX = 500;
const ALL_MAX = 2_000;
const APP_MAX_CHARS = 4 * 1024 * 1024;
const ALL_MAX_CHARS = 16 * 1024 * 1024;
/** Counted from one app per minute. */
const PER_MINUTE = 3_000;
const BATCH = 200;
/** Five minutes. Until then it may be the database that is away; after that it is more likely something in these errors. */
const TRIES = 60;
const SOURCE_CACHE_MS = 30_000;

interface Waiting {
  found: Found[];
  chars: number;
  /** Errors that were left out and are still to be noted at the source. */
  left: number;
  failures: number;
  busy: Promise<void> | null;
}
interface Source {
  id: string;
  enabled: boolean;
  allowedKeys: string[];
  personKey: string;
}

/** What an error takes in memory, nearly. */
const sizeOf = (f: Found): number => Object.entries(f.attributes).reduce((n, [k, v]) => n + k.length + String(v).length, 200 + f.stack.length + f.message.length);

/**
 * Takes the errors out of what apps send (observe/). Taking them never waits and never fails, so telemetry is accepted whatever happens here;
 * they are counted a few seconds later. A second try is safe: an error that was counted is not counted again.
 */
@Injectable()
export class AppErrors implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AppErrors.name);
  private timer?: NodeJS.Timeout;
  private readonly waiting = new Map<string, Waiting>();
  private readonly minutes = new Map<string, { minute: number; n: number }>();
  private readonly sources = new Map<string, { at: number; source: Source }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly store: ErrorStore,
  ) {
    // by the time of onModuleDestroy the database may be closed already
    this.prisma.registerBeforeDisconnect?.(() => this.onModuleDestroy());
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // specs call flush() themselves
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }
  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.flush(); // ends what is under way
    await this.flush();
  }

  take(appId: string, finder: Pick<ErrorFinder, "found" | "left">, now = Date.now()): void {
    if (!finder.found.length && !finder.left) return;
    const minute = Math.floor(now / 60_000);
    const before = this.minutes.get(appId);
    const used = before?.minute === minute ? before.n : 0;
    const w = this.waiting.get(appId) ?? { found: [], chars: 0, left: 0, failures: 0, busy: null };
    let [all, chars] = [0, 0];
    for (const x of this.waiting.values()) [all, chars] = [all + x.found.length, chars + x.chars];
    // a log record and the event of a span may tell of the same error in two requests
    const waits = new Set(w.found.map((f) => f.key));
    const fresh = finder.found.filter((f) => !waits.has(f.key));
    const room = Math.max(0, Math.min(PER_MINUTE - used, APP_MAX - w.found.length, ALL_MAX - all));
    let taken = 0;
    for (const f of fresh.slice(0, room)) {
      const size = sizeOf(f);
      if (w.chars + size > APP_MAX_CHARS || chars + size > ALL_MAX_CHARS) break;
      w.found.push(f);
      w.chars += size;
      chars += size;
      taken++;
    }
    w.left += finder.left + fresh.length - taken;
    setBounded(this.minutes, appId, { minute, n: used + taken }, 10_000);
    this.waiting.set(appId, w);
  }

  /** Never throws: what failed is tried again with the next one. */
  async flush(): Promise<void> {
    // one app after the other: errors must not take the connections that the rest of the hub needs
    for (const [appId, w] of this.waiting) {
      w.busy ??= this.write(appId, w)
        .then(
          () => void (w.failures = 0),
          (e: Error) => this.failed(appId, w, e),
        )
        .finally(() => {
          w.busy = null;
          if (!w.found.length && !w.left) this.waiting.delete(appId);
        });
      await w.busy;
    }
  }

  private failed(appId: string, w: Waiting, e: Error): void {
    this.sources.delete(appId); // it may have been deleted meanwhile
    if (++w.failures < TRIES) return;
    const given = this.shift(w, BATCH);
    w.left += given;
    w.failures = 0;
    this.logger.warn(`${given} error(s) of app ${appId} given up: ${e.name}`);
  }

  /** Lets go of the first ones; more may have come in behind them. */
  private shift(w: Waiting, n: number): number {
    const gone = w.found.splice(0, n);
    w.chars -= gone.reduce((n, f) => n + sizeOf(f), 0);
    return gone.length;
  }

  private async write(appId: string, w: Waiting): Promise<void> {
    const source = await this.sourceOf(appId);
    if (!source?.enabled) return void Object.assign(w, { found: [], chars: 0, left: 0 });
    while (w.found.length) {
      const batch = w.found.slice(0, BATCH);
      await this.store.record(source.id, batch.map((f) => ({ key: f.key, scope: f.service, sample: cleanSample(toRaw(f), { secret: source.personKey, allowedKeys: source.allowedKeys }) })));
      this.shift(w, batch.length);
    }
    const { left } = w;
    if (!left) return;
    await this.store.leftOut(source.id, left);
    w.left -= left;
  }

  /** The app's source, made with its first error. Null when the app is gone. */
  private async sourceOf(appId: string, now = Date.now()): Promise<Source | null> {
    const known = this.sources.get(appId);
    if (known && now - known.at <= SOURCE_CACHE_MS) return known.source;
    const find = () => this.prisma.observeSource.findUnique({ where: { appId } });
    const row =
      (await find()) ??
      (await this.prisma.observeSource.create({ data: { kind: "app", appId, name: "", personKeyEnc: this.crypto.encrypt(newPersonKey()) } }).catch((e: { code?: string }) => {
        if (e.code === "P2002") return find(); // another request made it
        if (e.code === "P2003") return null; // the app was deleted
        throw e;
      }));
    if (!row) return null;
    const source = { id: row.id, enabled: row.enabled, allowedKeys: row.allowedKeys, personKey: this.crypto.decrypt(row.personKeyEnc) };
    setBounded(this.sources, appId, { at: now, source }, 2_000);
    return source;
  }
}
