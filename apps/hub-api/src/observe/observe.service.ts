import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional, PayloadTooLargeException, ServiceUnavailableException, UnauthorizedException, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { AppObserve, Application } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { readRunSecrets, rememberedValues } from "../applications/run-secrets";
import type { S3Config } from "../backups/destination";
import { resolveDestinationSpec } from "../backups/destination-resolver";
import { setBounded } from "../common/bounded-map";
import { configuredHubUrl } from "../common/hub-url";
import { NOT_PUBLIC } from "../common/public-ip";
import { loadProjectCtx } from "../common/resource-project";
import { TeamAccessService } from "../common/team-access.service";
import { CryptoService } from "../crypto/crypto.service";
import { AppErrors } from "../errors-tugra/app-errors.service";
import { ErrorFinder } from "../errors-tugra/otlp-errors";
import { assertDestinationUsable } from "../destinations/destination-use";
import { mapLimit } from "../importer/sources/map-limit";
import { PrismaService } from "../prisma/prisma.service";
import { MAX_UNPACKED, pack, unpack } from "./chunk-file";
import { LimitsSchema, type Limits, type StoreWait, type ObserveLogs, type ObserveMetrics, type ObserveView, type TraceDetail, type TraceList, type UpdateObserveInput } from "./dto";
import { maskFor, maskLog, maskMetric, maskSpan, storedMask, type Mask } from "./mask";
import { OTLP_PATH, otlpVariables } from "./observe-env";
import { readLogs, readMetrics, readSpans, type LogLevel, type LogRecord, type MetricRecord, type Signal, type SpanRecord } from "./otlp";
import { OtlpFormatError, OtlpTooMuchError, decodeOtlpProto, parseOtlpJson } from "./otlp-proto";
import { S3Error, s3Object } from "./s3-object";
import { MetricTable, TraceTable } from "./tables";

const TICK_MS = 60_000;
const SWEEP_EVERY = 15;
/** A file is written when this much has come together, or when its first record has waited this long. */
const FILE_BYTES = 1024 * 1024;
const FILE_AGE_MS = 5 * 60_000;
/**
 * Kept in memory while the store cannot be reached; beyond it new data is refused, and the sender tries again. Before the hub has no room
 * left for apps whose store works, it gives up what waits for one that does not (makeRoom).
 */
const APP_MAX_WAITING = 4 * 1024 * 1024;
const ALL_MAX_WAITING = 64 * 1024 * 1024;
/** One request as records; a file stays below what unpack() accepts. */
const BATCH_MAX = 12 * 1024 * 1024;
/** Accepted from one app per minute, unpacked. */
const APP_PER_MINUTE = 30 * 1024 * 1024;
/** Only what is NOT a token is remembered, so that a sender with an old one does not ask the database each time. */
const UNKNOWN_CACHE_MS = 30_000;
const MASK_CACHE_MS = 15_000;
/** The next try after a store could not be reached or asked to wait: twice as late each time. */
const RETRY_MIN_MS = 45_000;
const RETRY_MAX_MS = 30 * 60_000;
/** After a store said no: only other settings help, so it is asked again now and then. */
const REFUSED_RETRY_MS = 30 * 60_000;
/** How long data waits for a former store to say whether it has it already. */
const OLD_STORE_WAIT_MS = 30 * 60_000;
/** One read: the longest window, the files and the unpacked bytes it goes through, newest first. */
export const WINDOW_MAX_MS = 24 * 3_600_000;
const READ_FILES = 300;
const READ_BYTES = 64 * 1024 * 1024;
const READS_AT_ONCE = 3;
const READS_WAITING = 20;
const TRACES = 100;
const TRACE_SPANS = 2_000;
const LINES = 200;
/** A trace is looked for this far around the time its row showed. */
const TRACE_AROUND_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

interface Batch {
  id: string;
  lines: string[];
  from: number;
  to: number;
  /** Where it goes, once decided: a second attempt writes the same object. */
  target?: { key: string; destinationId: string };
  /** A write to `target` ended without a clear no: the object may be there. */
  maybe?: boolean;
  /** The object is there, this many bytes; only the database does not know it yet. */
  stored?: number;
  /** Since when the former store is asked whether it has it. */
  leaving?: number;
}
/** One request, ready to be kept. */
interface Lines {
  lines: string[];
  bytes: number;
  from: number;
  to: number;
}
interface Waiting {
  /** The id the file of `lines` will have: a reader that saw the lines must not read that file too. */
  id: string;
  appId: string;
  signal: Signal;
  lines: string[];
  bytes: number;
  since: number;
  from: number;
  to: number;
  sending: Batch | null;
  sendingBytes: number;
  /** Since when its store fails; null while it works. */
  failing: number | null;
  busy: Promise<void> | null;
  /** No new try before `at`, as long as the store is the one of `print`. */
  retry: { why: StoreWait; at: number; print: string } | null;
  tries: number;
}
interface Store {
  s3: S3Config;
  passphrase: string | null;
}
export interface Sender {
  appId: string;
  name: string;
}
export interface Window {
  from: number;
  to: number;
}
type AnyRecord = SpanRecord | LogRecord | MetricRecord;
/** What may happen to an app's data now: kept by its settings, removed because the app is gone, or left exactly as it is. */
type Keeping = { state: "kept"; row: AppObserve; limits: Limits } | { state: "gone" } | { state: "hold"; why: string };

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");
const digest = (s: string): string => createHash("sha1").update(s).digest("base64url").slice(0, 12);

/**
 * What apps report about themselves over OpenTelemetry (traces, logs, metrics): taken in with a token per app, secrets hidden, kept as
 * compressed files in an S3 destination of the team, and read back for the panel. The database only knows which file covers which time.
 * Off for every app until someone turns it on. Up to FILE_AGE_MS of data waits in memory; a normal stop writes it, a crash loses it.
 */
@Injectable()
export class ObserveService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ObserveService.name);
  private timer?: NodeJS.Timeout;
  private ticks = 0;
  private stopping = false;
  private sweeping: Promise<void> | null = null;
  private readonly waiting = new Map<string, Waiting>();
  private readonly unknown = new Map<string, number>();
  private readonly masks = new Map<string, { at: number; values: string[] | null }>();
  private readonly minutes = new Map<string, { minute: number; bytes: number; seen: boolean }>();
  private reads = 0;
  private readonly readQueue: (() => void)[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    @Optional() private readonly errors?: AppErrors,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // specs call tick() themselves
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    this.stopping = true;
    // twice: the first round may only end a write that was under way while more came in
    for (let round = 0; round < 2; round++) await Promise.all([...this.waiting.values()].map((w) => this.flush(w)));
    const lost = [...this.waiting.values()].filter((w) => w.lines.length || w.sending).length;
    if (lost) this.logger.warn(`telemetry of ${lost} app signal(s) could not be stored before the stop`);
    for (const w of this.waiting.values()) if (w.sending) await this.leave(w, w.sending);
  }

  async tick(now = Date.now()): Promise<void> {
    for (const w of this.waiting.values()) {
      if (w.sending || (w.lines.length && now - w.since >= FILE_AGE_MS)) void this.flush(w, now);
      else if (!w.lines.length && !w.busy) this.waiting.delete(`${w.appId} ${w.signal}`);
    }
    if (this.ticks++ % SWEEP_EVERY === 0) await this.sweep(now);
  }

  // ---- settings ----

  private async loadApp(userId: string, appId: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("application not found");
    // the same permission as the app's logs: what is kept here says as much about the app
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    return app;
  }

  async view(userId: string, appId: string): Promise<ObserveView> {
    await this.loadApp(userId, appId);
    return this.viewOf(appId);
  }

  private async viewOf(appId: string): Promise<ObserveView> {
    const [row, kept] = await Promise.all([
      this.prisma.appObserve.findUnique({ where: { appId } }),
      this.prisma.observeChunk.aggregate({ where: { appId, items: { gt: 0 } }, _sum: { bytes: true }, _min: { fromAt: true } }), // without what is only there to be deleted
    ]);
    const dest = row ? await this.prisma.backupDestination.findUnique({ where: { id: row.destinationId }, select: { name: true } }) : null;
    const hub = configuredHubUrl();
    const late = [...this.waiting.values()].filter((w) => w.appId === appId && w.sending).flatMap((w) => w.retry ?? []).sort((a, b) => a.at - b.at)[0];
    const hasData = (kept._sum.bytes ?? 0) > 0 || [...this.waiting.values()].some((w) => w.appId === appId && (w.lines.length > 0 || w.sending !== null));
    return {
      enabled: row?.enabled ?? false,
      configured: row !== null,
      destinationId: dest ? row!.destinationId : null,
      destinationName: dest?.name ?? null,
      retentionDays: row?.retentionDays ?? 7,
      maxMb: row?.maxMb ?? 500,
      endpoint: hub ? `${hub}${OTLP_PATH}` : null,
      storedBytes: kept._sum.bytes ?? 0,
      oldestAt: kept._min.fromAt?.toISOString() ?? null,
      lastAt: row?.lastAt?.toISOString() ?? null,
      error: row?.error ?? null,
      onHold: row ? (LimitsSchema.safeParse(row).success ? null : "bad_limits") : hasData ? "no_settings" : null,
      retry: late ? { why: late.why, at: new Date(late.at).toISOString() } : null,
    };
  }

  async update(userId: string, appId: string, dto: UpdateObserveInput): Promise<ObserveView> {
    const app = await this.loadApp(userId, appId);
    const row = await this.prisma.appObserve.findUnique({ where: { appId } });
    const destinationId = dto.destinationId ?? row?.destinationId;
    if (!destinationId) throw new BadRequestException("choose an S3 destination");
    if (row?.destinationId !== destinationId) await assertDestinationUsable(this.prisma, this.access, userId, destinationId, app.teamId);
    // turning it off, or a shorter time, must work while the store is out of reach or gone
    if (dto.enabled && (!row?.enabled || row.destinationId !== destinationId)) await this.probe(destinationId);
    const values = { enabled: dto.enabled, destinationId, retentionDays: dto.retentionDays, maxMb: dto.maxMb };
    if (row) await this.prisma.appObserve.update({ where: { appId }, data: { ...values, error: null } });
    else await this.prisma.appObserve.create({ data: { appId, ...values, ...this.mint() } });
    if (!dto.enabled) for (const w of this.waiting.values()) if (w.appId === appId) void this.flush(w); // the rest is stored now, or given up (failed)
    await this.audit.log({ actor: userId, action: "app.observe.update", target: appId, meta: values });
    return this.viewOf(appId);
  }

  private mint(): { tokenHash: string; tokenEnc: string } {
    const token = randomBytes(32).toString("base64url");
    return { tokenHash: hashToken(token), tokenEnc: this.crypto.encrypt(token) };
  }

  /** The variables an app needs, with its token (the caller may read secrets). */
  async env(userId: string, appId: string): Promise<{ env: Record<string, string> }> {
    await this.loadApp(userId, appId);
    const row = await this.prisma.appObserve.findUnique({ where: { appId } });
    if (!row) throw new NotFoundException("collecting was never turned on for this app");
    const hub = configuredHubUrl();
    if (!hub) throw new ConflictException("the hub public URL is not configured — set HUB_PUBLIC_URL");
    return { env: otlpVariables(hub, this.crypto.decrypt(row.tokenEnc)) };
  }

  /** A new token; the running app is refused until it is deployed again. */
  async rotateToken(userId: string, appId: string): Promise<ObserveView> {
    await this.loadApp(userId, appId);
    const done = await this.prisma.appObserve.updateMany({ where: { appId }, data: this.mint() });
    if (!done.count) throw new NotFoundException("collecting was never turned on for this app");
    await this.audit.log({ actor: userId, action: "app.observe.rotate_token", target: appId });
    return this.viewOf(appId);
  }

  /**
   * The one place that decides whether data may be deleted or given up. Settings that are missing say nothing about the app: only when the
   * app itself is not in the database any more is its data removed. Throws when the database does not answer, and then nothing is touched.
   */
  private async keepingOf(appId: string): Promise<Keeping> {
    const row = await this.prisma.appObserve.findUnique({ where: { appId } });
    if (!row) {
      const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { id: true } });
      return app ? { state: "hold", why: "the settings of the collecting are missing; save them again on the app's Observe tab" } : { state: "gone" };
    }
    const limits = LimitsSchema.safeParse(row);
    return limits.success ? { state: "kept", row, limits: limits.data } : { state: "hold", why: "the days or the size to keep are not valid; save them again on the app's Observe tab" };
  }

  // ---- the store ----

  private async store(destinationId: string): Promise<Store> {
    const spec = await resolveDestinationSpec(this.prisma, this.crypto, destinationId);
    if (spec.type !== "S3" || !spec.s3?.bucket) throw new BadRequestException("the destination is not an S3 bucket, or it was deleted");
    return { s3: spec.s3, passphrase: spec.encryption.enabled ? spec.encryption.key : null };
  }

  private objectKey(s3: S3Config, ...parts: string[]): string {
    return [s3.prefix.replace(/^\/+|\/+$/g, ""), "tugra-observe", ...parts].filter(Boolean).join("/");
  }

  /** Writes, reads and deletes a small object from the hub itself: the destination's own test runs on a server and says nothing about this. */
  private async probe(destinationId: string): Promise<void> {
    const { s3, passphrase } = await this.store(destinationId);
    const key = this.objectKey(s3, "check", randomUUID());
    try {
      await s3Object.put(s3, key, await pack(["check"], passphrase));
      const back = await unpack(await s3Object.get(s3, key, 1024), passphrase);
      if (back[0] !== "check") throw new Error("the object came back changed");
      await s3Object.remove(s3, key);
    } catch (e) {
      throw new BadGatewayException(`the hub could not use this destination: ${reason(e)}`);
    }
  }

  // ---- taking in ----

  /**
   * Whose token it is, asked of the database for every request: a new token, or collecting turned off, counts from then on in every hub
   * process. When the database does not answer nobody is let in; the sender tries again.
   */
  async admit(token: string, now = Date.now()): Promise<Sender> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new UnauthorizedException("unknown token");
    const tokenHash = hashToken(token);
    if (now - (this.unknown.get(tokenHash) ?? -Infinity) <= UNKNOWN_CACHE_MS) throw new UnauthorizedException("unknown token");
    const row = await this.prisma.appObserve.findUnique({ where: { tokenHash }, select: { enabled: true, appId: true, app: { select: { name: true } } } }).catch(() => {
      throw new ServiceUnavailableException("the token could not be checked; send it again");
    });
    if (!row) {
      setBounded(this.unknown, tokenHash, now, 5_000);
      throw new UnauthorizedException("unknown token");
    }
    if (!row.enabled) throw new ForbiddenException("collecting is turned off for this app");
    return { appId: row.appId, name: row.app.name };
  }

  async ingest(sender: Sender, signal: Signal, json: boolean, body: Buffer, now = Date.now()): Promise<void> {
    this.count(sender.appId, body.length, now);
    // before the body is taken apart: what that makes is many times its size, and must not wait for anything
    const values = await this.maskValues(sender.appId, now);
    const finder = new ErrorFinder(now);
    const batch = this.read(sender, signal, json, body, values, now, finder);
    if (batch.lines.length) this.keep(sender.appId, signal, batch, now);
    this.errors?.take(sender.appId, finder, now);
    await this.seen(sender.appId, now);
  }

  /** The body as the lines that are kept, secrets hidden. Stops as soon as it is too much. */
  private read(sender: Sender, signal: Signal, json: boolean, body: Buffer, values: string[] | null, now: number, finder: ErrorFinder): Lines {
    const batch: Lines = { lines: [], bytes: 0, from: Infinity, to: 0 };
    const add = <T extends AnyRecord>(read: T[], hide: (r: T, mask: Mask) => T): void => {
      const mask = maskFor(read, values);
      for (const r of read) {
        const kept = hide(r, mask);
        const line = JSON.stringify(kept);
        batch.bytes += Buffer.byteLength(line) + 1;
        if (batch.bytes > BATCH_MAX) throw new OtlpTooMuchError("too much data in one request");
        batch.lines.push(line);
        if (signal !== "metrics") finder.take(r as SpanRecord | LogRecord, kept as SpanRecord | LogRecord);
        batch.from = Math.min(batch.from, r.t);
        batch.to = Math.max(batch.to, r.t);
      }
    };
    try {
      const request = json ? parseOtlpJson(body) : decodeOtlpProto(signal, body);
      if (signal === "traces") add(readSpans(request, sender.name, now, finder.span), maskSpan);
      else if (signal === "logs") add(readLogs(request, sender.name, now, finder.log), maskLog);
      else add(readMetrics(request, sender.name, now, digest), maskMetric);
    } catch (e) {
      if (e instanceof OtlpTooMuchError) throw new PayloadTooLargeException(e.message);
      if (e instanceof OtlpFormatError) throw new BadRequestException(`not an OTLP request: ${e.message}`);
      if (e instanceof SyntaxError) throw new BadRequestException("not an OTLP request");
      throw e;
    }
    return batch;
  }

  private usedOf(appId: string, now: number): { minute: number; bytes: number; seen: boolean } {
    const minute = Math.floor(now / 60_000);
    const c = this.minutes.get(appId);
    return c?.minute === minute ? c : { minute, bytes: 0, seen: false };
  }

  /** Refuses an app that has used up its minute, before its body is read. */
  allow(appId: string, now = Date.now()): void {
    if (this.usedOf(appId, now).bytes >= APP_PER_MINUTE) throw tooMuch();
  }

  /** Counts work that led to nothing. */
  spend(appId: string, bytes: number, now = Date.now()): void {
    const used = this.usedOf(appId, now);
    used.bytes += bytes;
    setBounded(this.minutes, appId, used, 10_000);
  }

  private count(appId: string, bytes: number, now: number): void {
    if (this.usedOf(appId, now).bytes + bytes > APP_PER_MINUTE) throw tooMuch();
    this.spend(appId, bytes, now);
  }

  /** Once a minute at most: the panel shows when data last came. */
  private async seen(appId: string, now: number): Promise<void> {
    const c = this.minutes.get(appId);
    if (!c || c.seen) return;
    c.seen = true;
    await this.prisma.appObserve.updateMany({ where: { appId }, data: { lastAt: new Date(now) } }).catch(() => undefined);
  }

  /** The values the app was started with. When they cannot be read, the names still hide what they can, as for its deployment logs. */
  private async maskValues(appId: string, now: number): Promise<string[] | null> {
    const known = this.masks.get(appId);
    if (known && now - known.at <= MASK_CACHE_MS) return known.values;
    const secrets = await readRunSecrets(this.prisma, this.crypto, appId).catch(() => null);
    const values = secrets && rememberedValues(secrets);
    setBounded(this.masks, appId, { at: now, values }, 2_000);
    return values;
  }

  private keep(appId: string, signal: Signal, { lines, bytes, from, to }: Lines, now: number): void {
    let all = 0;
    let own = 0;
    for (const w of this.waiting.values()) {
      const held = w.bytes + w.sendingBytes;
      all += held;
      if (w.appId === appId) own += held;
    }
    // a batch of an app that has nothing waiting is taken whatever its size, or it could never be stored
    const full = own > 0 && own + bytes > APP_MAX_WAITING;
    if (full || (all + bytes > ALL_MAX_WAITING && !this.makeRoom(all + bytes - ALL_MAX_WAITING))) {
      for (const w of this.waiting.values()) if (w.appId === appId) void this.flush(w, now);
      throw new ServiceUnavailableException("earlier data is still being stored; send it again");
    }
    const id = `${appId} ${signal}`;
    let w = this.waiting.get(id);
    if (!w) this.waiting.set(id, (w = { id: randomUUID(), appId, signal, lines: [], bytes: 0, since: now, from: Infinity, to: 0, sending: null, sendingBytes: 0, failing: null, busy: null, retry: null, tries: 0 }));
    if (!w.lines.length) Object.assign(w, { since: now, from: Infinity, to: 0 });
    for (const l of lines) w.lines.push(l);
    w.bytes += bytes;
    w.from = Math.min(w.from, from);
    w.to = Math.max(w.to, to);
    if (w.bytes >= FILE_BYTES) void this.flush(w, now);
  }

  /** Gives up what waits for stores that fail, the one that fails longest first. False, and nothing given up, when that is not enough. */
  private makeRoom(need: number): boolean {
    const failing = [...this.waiting.values()].filter((w) => w.failing !== null && w.bytes + w.sendingBytes > 0).sort((a, b) => a.failing! - b.failing!);
    if (failing.reduce((n, w) => n + w.bytes + w.sendingBytes, 0) < need) return false;
    let left = need;
    for (const w of failing) {
      if (left <= 0) break;
      left -= w.bytes + w.sendingBytes;
      this.giveUp(w);
    }
    return true;
  }

  private giveUp(w: Waiting): void {
    if (w.bytes + w.sendingBytes > 0) this.logger.warn(`telemetry of app ${w.appId} (${w.signal}) given up: its store does not take it`);
    if (w.sending) void this.leave(w, w.sending);
    Object.assign(w, { sending: null, sendingBytes: 0, lines: [], bytes: 0, failing: null, retry: null, tries: 0 });
  }

  /** Stores what waits, one file at a time. Never throws: what failed is tried again with a later tick. */
  private flush(w: Waiting, now = Date.now()): Promise<void> {
    w.busy ??= this.write(w, now)
      .catch((e) => {
        w.failing ??= Date.now();
        return this.failed(w.appId, e);
      })
      .finally(() => {
        w.busy = null;
      });
    return w.busy;
  }

  private async write(w: Waiting, now: number): Promise<void> {
    if (!w.sending) {
      if (!w.lines.length) return;
      w.sending = { id: w.id, lines: w.lines, from: w.from, to: w.to };
      w.id = randomUUID();
      w.sendingBytes = w.bytes;
      w.lines = [];
      w.bytes = 0;
    }
    const batch = w.sending;
    const drop = () => Object.assign(w, { sending: null, sendingBytes: 0, failing: null, retry: null, tries: 0 });
    const keeping = await this.keepingOf(w.appId);
    if (keeping.state === "gone") {
      await this.leave(w, batch);
      return void drop();
    }
    if (keeping.state === "hold") throw new ServiceUnavailableException(keeping.why); // the batch waits, as for a store that fails
    const { row } = keeping;
    // an earlier attempt may have got through without hearing back
    const indexed = batch.target && (await this.prisma.observeChunk.findUnique({ where: { id: batch.id }, select: { id: true } }));
    if (!indexed) {
      let there = false;
      // the settings point elsewhere since the last attempt: that is where it goes now, unless the old store has it already
      if (batch.target && batch.target.destinationId !== row.destinationId) {
        const old = await this.inOldStore(w, batch, row.enabled, now);
        if (old === "wait") return;
        // under a name of its own: both destinations may be the same bucket, where deleting the first file would take the second along
        if (old === "absent") Object.assign(batch, { id: randomUUID(), target: undefined, maybe: false, stored: undefined, leaving: undefined });
        there = old === "there";
      }
      if (!there && !(await this.send(w, batch, row, now))) return;
      await this.index(w, batch);
    }
    drop();
    if (row.error) await this.prisma.appObserve.updateMany({ where: { appId: w.appId }, data: { error: null } }).catch(() => undefined);
  }

  /** Puts the file into the store of the settings, once. False: it is not time to try again yet. */
  private async send(w: Waiting, batch: Batch, { destinationId, enabled }: AppObserve, now: number): Promise<boolean> {
    const { s3, passphrase } = await this.store(destinationId);
    if (batch.stored !== undefined) return true;
    const print = digest(JSON.stringify([destinationId, s3, passphrase]));
    // other settings may work where the last ones did not, so they are tried at once; what is turned off, or stops, has its last try now
    if (w.retry && w.retry.print === print && now < w.retry.at && enabled && !this.stopping) return false;
    batch.target ??= { destinationId, key: this.objectKey(s3, w.appId, w.signal, new Date(batch.from).toISOString().slice(0, 10), `${batch.from}-${batch.id}.jsonl.gz${passphrase === null ? "" : ".enc"}`) };
    const file = await pack(batch.lines, passphrase);
    try {
      await s3Object.put(s3, batch.target.key, file);
    } catch (e) {
      if (!notStored(e)) batch.maybe = true;
      if (w.sending === batch) this.putOff(w, refused(e) ? "refused" : "unavailable", print, now);
      else await this.leave(w, batch); // given up meanwhile
      throw e;
    }
    batch.stored = file.length;
    if (w.sending === batch) Object.assign(w, { retry: null, tries: 0 }); // what may fail from here on is not the store
    return true;
  }

  /**
   * Whether a file that may have reached the store the settings named before is there. "wait": that store cannot say yet. After
   * OLD_STORE_WAIT_MS the data goes to the new one, and the old object is written down to be deleted once its store can be reached.
   */
  private async inOldStore(w: Waiting, batch: Batch, enabled: boolean, now: number): Promise<"there" | "absent" | "wait"> {
    const target = batch.target!;
    if (!batch.maybe && batch.stored === undefined) return "absent"; // that store never had it
    const known = await this.prisma.backupDestination.findUnique({ where: { id: target.destinationId }, select: { id: true } });
    if (!known) return "absent"; // deleted in Tugra: nobody can reach it any more
    if (batch.stored !== undefined) return "there";
    if (w.retry?.why === "old_destination" && now < w.retry.at && enabled && !this.stopping) return "wait";
    batch.leaving ??= now;
    try {
      const { s3, passphrase } = await this.store(target.destinationId);
      const file = await s3Object.get(s3, target.key, MAX_UNPACKED);
      const lines = await unpack(file, passphrase);
      if (lines.length === batch.lines.length && lines.every((l, i) => l === batch.lines[i])) {
        batch.stored = file.length;
        return "there";
      }
      this.logger.warn(`telemetry of app ${w.appId}: the file in the former store is not the one this hub wrote; it is left as it is`);
      return "absent";
    } catch (e) {
      if (e instanceof S3Error && e.status === 404) return "absent";
      if (now - batch.leaving >= OLD_STORE_WAIT_MS) {
        await this.toDelete(w, target, randomUUID());
        return "absent";
      }
      this.putOff(w, "old_destination", "", now);
      w.retry!.at = Math.min(w.retry!.at, batch.leaving + OLD_STORE_WAIT_MS);
      throw e;
    }
  }

  private putOff(w: Waiting, why: StoreWait, print: string, now: number): void {
    w.tries = w.retry?.print === print ? w.tries + 1 : 1;
    const wait = why === "refused" ? REFUSED_RETRY_MS : Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (w.tries - 1));
    w.retry = { why, print, at: now + wait * (0.8 + Math.random() * 0.4) }; // not every app at the same moment
  }

  private async index(w: Waiting, batch: Batch): Promise<void> {
    const about = { appId: w.appId, signal: w.signal, ...batch.target!, fromAt: new Date(batch.from), toAt: new Date(batch.to), items: batch.lines.length, bytes: batch.stored! };
    await this.prisma.observeChunk.upsert({ where: { id: batch.id }, create: { id: batch.id, ...about }, update: about });
  }

  /** Writes down an object that may be in a store, as empty and older than anything is kept: no view reads it and the next cleaning deletes it. */
  private async toDelete(w: Waiting, target: NonNullable<Batch["target"]>, id: string): Promise<void> {
    const row = { id, appId: w.appId, signal: w.signal, ...target, fromAt: new Date(0), toAt: new Date(0), items: 0, bytes: 0 };
    await this.prisma.observeChunk.upsert({ where: { id }, create: row, update: {} }); // one that is stored and known stays
  }

  /** The hub lets go of a file: what may be in a store must not be forgotten there. */
  private async leave(w: Waiting, batch: Batch): Promise<void> {
    if (!batch.target || (!batch.maybe && batch.stored === undefined)) return;
    await (batch.stored === undefined ? this.toDelete(w, batch.target, batch.id) : this.index(w, batch)).catch((e) =>
      this.logger.warn(`a telemetry file of app ${w.appId} may be left in its store: ${reason(e)}`),
    );
  }

  private async failed(appId: string, e: unknown): Promise<void> {
    this.logger.warn(`telemetry of app ${appId} not stored: ${reason(e)}`);
    await this.prisma.appObserve.updateMany({ where: { appId }, data: { error: reason(e) } }).catch(() => undefined);
    // turned off: nobody will repair the store for what is left. Settings that are not valid are no word of anybody, so then it waits
    const row = await this.prisma.appObserve.findUnique({ where: { appId }, select: { enabled: true, retentionDays: true, maxMb: true } }).catch(() => undefined);
    if (row && !row.enabled && LimitsSchema.safeParse(row).success) for (const w of this.waiting.values()) if (w.appId === appId) this.giveUp(w);
  }

  // ---- cleaning up ----

  /** Deletes files older than an app keeps them, the oldest beyond its size, and those of apps that are gone. */
  sweep(now = Date.now()): Promise<void> {
    this.sweeping ??= this.sweepOnce(now)
      .catch((e) => this.logger.warn(`telemetry not cleaned up: ${reason(e)}`))
      .finally(() => {
        this.sweeping = null;
      });
    return this.sweeping;
  }

  private async sweepOnce(now: number): Promise<void> {
    const held = await this.prisma.observeChunk.groupBy({ by: ["appId"] });
    await mapLimit(held, 3, async ({ appId }) => {
      try {
        const keeping = await this.keepingOf(appId);
        if (keeping.state === "hold") return this.logger.warn(`telemetry of app ${appId} not cleaned up: ${keeping.why}`);
        // a store that is out of reach keeps its files until the next pass; those in the others go meanwhile
        const broken: string[] = [];
        for (let more = true; more; ) {
          const failed = await this.sweepApp(appId, keeping.state === "kept" ? keeping.limits : undefined, broken, now);
          if (failed) broken.push(failed);
          more = failed !== null;
        }
      } catch (e) {
        // what cannot be asked about one app does not stop the others
        this.logger.warn(`telemetry of app ${appId} not cleaned up: ${reason(e)}`);
      }
    });
  }

  /** One app's files outside `skip`; without `keep` the app is gone, and so are all of them. Returns the destination that failed, or null when it got through. */
  private async sweepApp(appId: string, keep: Limits | undefined, skip: string[], now: number): Promise<string | null> {
    const where = { appId, destinationId: { notIn: skip } };
    const cutoff = keep ? now - keep.retentionDays * DAY_MS : Infinity;
    const total = (await this.prisma.observeChunk.aggregate({ where, _sum: { bytes: true } }))._sum.bytes ?? 0;
    let over = keep ? total - keep.maxMb * 1024 * 1024 : Infinity;
    const oldest = await this.prisma.observeChunk.findMany({ where, orderBy: { toAt: "asc" }, take: 1_000 });
    const stores = new Map<string, Store | null>();
    for (const c of oldest) {
      if (c.toAt.getTime() >= cutoff && over <= 0) break;
      try {
        if (!stores.has(c.destinationId)) {
          const there = await this.prisma.backupDestination.findUnique({ where: { id: c.destinationId }, select: { id: true } });
          stores.set(c.destinationId, there ? await this.store(c.destinationId) : null);
        }
        const store = stores.get(c.destinationId);
        // without its destination nobody can reach the object any more: only the row goes
        if (store) await s3Object.remove(store.s3, c.key);
        await this.prisma.observeChunk.deleteMany({ where: { id: c.id } });
        over -= c.bytes;
      } catch (e) {
        this.logger.warn(`telemetry file of app ${appId} not deleted: ${reason(e)}`);
        return c.destinationId;
      }
    }
    return null;
  }

  // ---- reading ----

  /** At most READS_AT_ONCE reads hold unpacked files in memory; a few more wait their turn. */
  private async turn<T>(work: () => Promise<T>): Promise<T> {
    if (this.reads >= READS_AT_ONCE) {
      if (this.readQueue.length >= READS_WAITING) throw new ServiceUnavailableException("too many searches at once; try again in a moment");
      await new Promise<void>((go) => this.readQueue.push(go));
    } else this.reads++;
    try {
      return await work();
    } finally {
      const next = this.readQueue.shift();
      if (next) next();
      else this.reads--;
    }
  }

  /**
   * Every record of a window, file by file from the newest, what still waits in memory first. `enough` may stop it before a file whose
   * records are all older than the given time. Returns whether the whole window was read, and from when on.
   */
  private async scan<T extends AnyRecord>(appId: string, signal: Signal, win: Window, take: (r: T) => void, enough: (olderThan: number) => boolean = () => false): Promise<{ partial: boolean; since: number }> {
    // before anything is looked for in a record: what is hidden cannot be found either. Only a unit is compared with the app's own values
    const hide = storedMask(signal === "metrics" ? await this.maskValues(appId, Date.now()) : null);
    const read = (lines: readonly string[]) => {
      for (const line of lines) {
        const r = JSON.parse(line) as T;
        if (r.t >= win.from && r.t <= win.to) take(hide(r));
      }
    };
    const w = this.waiting.get(`${appId} ${signal}`);
    const seen = w ? [w.id, ...(w.sending ? [w.sending.id] : [])] : [];
    if (w) read(w.lines);
    if (w?.sending) read(w.sending.lines);
    const files = await this.prisma.observeChunk.findMany({
      where: { appId, signal, toAt: { gte: new Date(win.from) }, fromAt: { lte: new Date(win.to) }, id: { notIn: seen } },
      orderBy: { toAt: "desc" },
      take: READ_FILES + 1,
    });
    const current = files.length ? (await this.prisma.appObserve.findUnique({ where: { appId }, select: { destinationId: true } }))?.destinationId : undefined;
    const stores = new Map<string, Promise<Store>>();
    const lost = new Set<string>();
    let missing = false;
    const open = async (c: (typeof files)[number]): Promise<string[]> => {
      if (lost.has(c.destinationId)) return [];
      try {
        if (!stores.has(c.destinationId)) stores.set(c.destinationId, this.store(c.destinationId));
        const { s3, passphrase } = await stores.get(c.destinationId)!;
        return await unpack(await s3Object.get(s3, c.key, MAX_UNPACKED), passphrase);
      } catch (e) {
        const removed = e instanceof S3Error && e.status === 404 && e.code !== "NoSuchBucket"; // in the bucket itself
        // a destination the app does not use any more, deleted or out of reach: what is in the new one is shown all the same
        if (!removed && c.destinationId === current) throw e;
        if (!removed) lost.add(c.destinationId);
        missing = true;
        return [];
      }
    };
    let bytes = 0;
    const AHEAD = 4;
    for (let i = 0; i < files.length; i += AHEAD) {
      const next = files[i]!.toAt.getTime();
      if (enough(next)) break;
      if (i >= READ_FILES || bytes > READ_BYTES) return { partial: true, since: next };
      let parts: string[][];
      try {
        parts = await Promise.all(files.slice(i, Math.min(i + AHEAD, READ_FILES)).map(open));
      } catch (e) {
        throw new BadGatewayException(`the stored data could not be read: ${reason(e)}`);
      }
      for (const lines of parts) {
        for (const l of lines) bytes += l.length;
        read(lines);
      }
    }
    return { partial: missing, since: win.from };
  }

  async traces(userId: string, appId: string, win: Window, filter: { q?: string; errors?: boolean; minMs?: number }): Promise<TraceList> {
    await this.loadApp(userId, appId);
    return this.turn(async () => {
      const table = new TraceTable();
      const read = await this.scan<SpanRecord>(appId, "traces", win, (s) => table.add(s));
      const { rows, ...sums } = table.result(filter, TRACES);
      return { traces: rows, ...sums, ...read, partial: read.partial || table.full };
    });
  }

  async trace(userId: string, appId: string, traceId: string, at: number): Promise<TraceDetail> {
    await this.loadApp(userId, appId);
    if (!/^[0-9a-f]{32}$/.test(traceId)) throw new BadRequestException("bad trace id");
    if (!(at > 0 && at <= 8.64e14)) throw new BadRequestException("at must be a unix time in milliseconds");
    return this.turn(async () => {
      const spans: SpanRecord[] = [];
      let more = false;
      const read = await this.scan<SpanRecord>(appId, "traces", { from: at - TRACE_AROUND_MS, to: at + TRACE_AROUND_MS }, (s) => {
        if (s.tr !== traceId) return;
        if (spans.length < TRACE_SPANS) spans.push(s);
        else more = true;
      });
      if (!spans.length) throw new NotFoundException("this trace is not kept any more");
      spans.sort((a, b) => a.t - b.t || b.d - a.d);
      return {
        id: traceId,
        spans: spans.map((s) => ({
          id: s.sp,
          parent: s.ps ?? null,
          name: s.n,
          service: s.s,
          kind: s.k,
          at: s.t,
          ms: s.d,
          error: s.e === 1,
          message: s.m ?? "",
          attributes: s.a ?? {},
          events: (s.ev ?? []).map((e) => ({ at: e.t, name: e.n, attributes: e.a ?? {} })),
        })),
        ...read,
        partial: read.partial || more,
      };
    });
  }

  async logs(userId: string, appId: string, win: Window, filter: { q?: string; levels?: LogLevel[]; trace?: string }): Promise<ObserveLogs> {
    await this.loadApp(userId, appId);
    const q = filter.q?.trim().toLowerCase();
    return this.turn(async () => {
      let newest: LogRecord[] = [];
      const trim = () => {
        newest.sort((a, b) => b.t - a.t);
        newest = newest.slice(0, LINES);
      };
      const read = await this.scan<LogRecord>(
        appId,
        "logs",
        win,
        (l) => {
          if (filter.levels?.length && !filter.levels.includes(l.l)) return;
          if (filter.trace && l.tr !== filter.trace) return;
          if (q && !l.m.toLowerCase().includes(q) && !(l.a && Object.values(l.a).some((v) => String(v).toLowerCase().includes(q)))) return;
          newest.push(l);
          if (newest.length >= LINES * 5) trim();
        },
        (olderThan) => {
          trim();
          return newest.length === LINES && newest[LINES - 1]!.t >= olderThan;
        },
      );
      trim();
      return { lines: newest.map((l) => ({ at: l.t, service: l.s, level: l.l, message: l.m, trace: l.tr ?? null, attributes: l.a ?? {} })), ...read };
    });
  }

  async metrics(userId: string, appId: string, win: Window, name?: string): Promise<ObserveMetrics> {
    await this.loadApp(userId, appId);
    return this.turn(async () => {
      const table = new MetricTable(win.from, win.to, name);
      const read = await this.scan<MetricRecord>(appId, "metrics", win, (p) => table.add(p));
      const metric = table.series();
      return { names: table.list(), metric, ...read, partial: read.partial || table.full };
    });
  }
}

const tooMuch = (): HttpException => new HttpException("this app sends more than is accepted per minute", 429);

/** The store said no, and will again until something is changed. Too much at once and a slow upload are not that. */
const refused = (e: unknown): boolean => e instanceof S3Error && e.status >= 300 && e.status < 500 && ![408, 425, 429].includes(e.status);
/** The object is certainly not there: the store did not take it, or was never reached. A lost answer or an error of the store says nothing. */
const notStored = (e: unknown): boolean =>
  e instanceof S3Error ? e.status >= 300 && e.status < 500 : (e as Error)?.message === NOT_PUBLIC || ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(String((e as { code?: string })?.code));

/** What went wrong, in words that hold no address, key or bucket content. */
function reason(e: unknown): string {
  if (e instanceof S3Error || e instanceof HttpException) return e.message;
  const err = (e ?? {}) as { name?: string; code?: string; message?: string };
  if (err.name === "TimeoutError" || err.name === "AbortError") return "the object store did not answer in time";
  if (err.message === NOT_PUBLIC) return NOT_PUBLIC;
  if (err.code && /^(?!ERR_)(E[A-Z_]+|[A-Z_]*CERT[A-Z_]*|UNABLE_TO_[A-Z_]+)$/.test(err.code)) return `the object store could not be reached (${err.code})`;
  return "unexpected error";
}
