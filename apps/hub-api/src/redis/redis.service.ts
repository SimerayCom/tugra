import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private redis!: Redis;
  private readonly logger = new Logger(RedisService.name);

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    // commandTimeout makes a command REJECT (instead of hanging forever) when Redis is unreachable, so the
    // auth path (login rate-limit, refresh-token store) and every other caller fail fast rather than pile up
    // and exhaust the event loop. maxRetriesPerRequest stays unbounded so a short reconnect blip is still
    // retried within the timeout window, not failed outright.
    this.redis = new Redis(this.config.get<string>("REDIS_URL")!, {
      maxRetriesPerRequest: null,
      commandTimeout: this.config.get<number>("REDIS_COMMAND_TIMEOUT_MS") ?? 10_000,
    });
    // ioredis emits "error" on connection trouble; without a listener Node would throw on the unhandled
    // "error" event and crash the process. Log and let ioredis manage its own reconnect/backoff.
    this.redis.on("error", (err: Error) => this.logger.warn(`redis connection error: ${err.message}`));
  }

  get client(): Redis {
    return this.redis;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds) {
      await this.redis.set(key, value, "EX", ttlSeconds);
    } else {
      await this.redis.set(key, value);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length) await this.redis.del(...keys);
  }

  async sadd(key: string, member: string): Promise<void> {
    await this.redis.sadd(key, member);
  }

  async srem(key: string, ...members: string[]): Promise<void> {
    if (members.length) await this.redis.srem(key, ...members);
  }

  /**
   * Atomic counter with a fixed-window TTL applied on the FIRST increment (the count
   * expires as a whole once the window lapses). Used for per-email login rate limiting and
   * the failed-attempt lockout counter. Returns the post-increment value.
   */
  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const n = await this.redis.incr(key);
    if (ttlSeconds && n === 1) await this.redis.expire(key, ttlSeconds);
    return n;
  }

  /** Like incr, but adds `amount` at once (fixed-window TTL set when this is the first write in the window).
   *  Used to charge a rate-limit budget by units of WORK (e.g. messages in a JSON-RPC batch), not just calls. */
  async incrBy(key: string, amount: number, ttlSeconds?: number): Promise<number> {
    const n = await this.redis.incrby(key, amount);
    if (ttlSeconds && n === amount) await this.redis.expire(key, ttlSeconds);
    return n;
  }

  async smembers(key: string): Promise<string[]> {
    return this.redis.smembers(key);
  }

  /**
   * Atomic fixed-window "first seen" gate: SET key NX EX ttl. Returns true only for the FIRST caller
   * within the window (the key was set), false for every repeat until the window lapses. Used to
   * dedupe/throttle notifications (one alert per (channel,event,entity) per window).
   */
  async firstInWindow(key: string, ttlSeconds: number): Promise<boolean> {
    const r = await this.redis.set(key, "1", "EX", ttlSeconds, "NX");
    return r === "OK";
  }

  /**
   * An OWNED lease: SET key token NX EX ttl. True only for the first taker; the token says who holds it, so only that
   * holder can renew or release it (a lease that lapsed and was taken by someone else is never released by the old holder).
   */
  async acquireLease(key: string, token: string, ttlSeconds: number): Promise<boolean> {
    const r = await this.redis.set(key, token, "EX", ttlSeconds, "NX");
    return r === "OK";
  }

  /** Extend a lease, only while `token` still holds it. */
  async renewLease(key: string, token: string, ttlSeconds: number): Promise<boolean> {
    const r = await this.redis.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('expire',KEYS[1],ARGV[2]) else return 0 end", 1, key, token, String(ttlSeconds));
    return Number(r) === 1;
  }

  /** Release a lease, only while `token` still holds it. */
  async releaseLease(key: string, token: string): Promise<boolean> {
    const r = await this.redis.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", 1, key, token);
    return Number(r) === 1;
  }

  /**
   * Compare-and-set: write `next` only while the key still holds exactly `expected` (null = the key must not exist).
   * Returns whether it wrote. Used for records that several passes may race to update.
   */
  async compareAndSet(key: string, expected: string | null, next: string, ttlSeconds: number): Promise<boolean> {
    const r = await this.redis.eval(
      "local cur = redis.call('get',KEYS[1]); if (cur == false and ARGV[1] == '') or cur == ARGV[1] then redis.call('set',KEYS[1],ARGV[2],'EX',ARGV[3]); return 1 else return 0 end",
      1,
      key,
      expected ?? "",
      next,
      String(ttlSeconds),
    );
    return Number(r) === 1;
  }

  /** Delete the key only while it still holds exactly `expected`. Returns whether it deleted. */
  async compareAndDelete(key: string, expected: string): Promise<boolean> {
    const r = await this.redis.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", 1, key, expected);
    return Number(r) === 1;
  }

  /** The server's connection list (CLIENT LIST text). */
  async clientList(): Promise<string> {
    return String(await this.redis.client("LIST"));
  }

  /** Seconds a key has left (-1 no expiry, -2 absent). */
  async ttl(key: string): Promise<number> {
    return this.redis.ttl(key);
  }

  /**
   * Append to a capped "held alerts" ledger: the list keeps the newest `cap` entries, a sibling counter keeps the
   * true total (so a flood bigger than the cap still reports its real size). Both expire together. Returns the total.
   */
  async ledgerAdd(key: string, entry: string, cap: number, ttlSeconds: number): Promise<number> {
    const res = await this.redis
      .multi()
      .incr(`${key}:n`)
      .rpush(key, entry)
      .ltrim(key, -cap, -1)
      .expire(key, ttlSeconds)
      .expire(`${key}:n`, ttlSeconds)
      .exec();
    return Number(res?.[0]?.[1] ?? 0);
  }

  /** Atomically read and clear a ledger: the total, and the (capped) entries oldest first. */
  async ledgerDrain(key: string): Promise<{ total: number; entries: string[] }> {
    const res = await this.redis.multi().get(`${key}:n`).lrange(key, 0, -1).del(key, `${key}:n`).exec();
    return { total: Number(res?.[0]?.[1] ?? 0), entries: ((res?.[1]?.[1] as string[] | undefined) ?? []) };
  }

  /** Put drained entries back at the head of a ledger (oldest first, before anything added since) and add their count back, so a
   *  summary that could not be stored is summarised again. The cap keeps the newest entries, as ledgerAdd does. */
  async ledgerRestore(key: string, total: number, entries: string[], cap: number, ttlSeconds: number): Promise<void> {
    const m = this.redis.multi();
    if (total > 0) m.incrby(`${key}:n`, total);
    if (entries.length) m.lpush(key, ...[...entries].reverse()).ltrim(key, -cap, -1);
    await m.expire(key, ttlSeconds).expire(`${key}:n`, ttlSeconds).exec();
  }

  async expire(key: string, ttlSeconds: number): Promise<void> {
    await this.redis.expire(key, ttlSeconds);
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis?.quit();
  }
}
