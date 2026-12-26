import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";

/** The copy that holds the lease, as the others see it. */
export interface LeaderInfo {
  holder: string;
  address: string;
  epoch: number;
}

export type ClaimResult = { won: true; epoch: number } | { won: false; leader: LeaderInfo | null };

/** Where the lease lives. Every time comparison is done by the store with ITS clock. */
export interface LeaseStore {
  /** Take the lease when nobody holds it, it ran out, or this holder already has it (then the epoch stays). `leader` is null when it ran out in between. */
  claim(me: { holder: string; address: string }, ttlMs: number): Promise<ClaimResult>;
  /** Extend the lease. False = it is no longer ours (it ran out or another copy has it). */
  renew(me: { holder: string; epoch: number }, ttlMs: number): Promise<boolean>;
  /** Give the lease back so another copy can take it at once. */
  release(me: { holder: string; epoch: number }): Promise<void>;
}

export interface LeaseTiming {
  /** How long the store keeps a lease that is not renewed. */
  ttlMs: number;
  /** How often the holder renews it, and how often a waiting copy asks for it. */
  renewMs: number;
  /** The holder stops this long before the store would let another copy in. */
  marginMs: number;
}

/** 30 s: renewed every 6 s, the holder gives up at 24 s, another copy can take it at 30 s. */
export function leaseTiming(ttlMs: number): LeaseTiming {
  return { ttlMs, renewMs: Math.floor(ttlMs / 5), marginMs: Math.floor(ttlMs / 5) };
}

const RETRY_MS = 1_000;

interface Stamp {
  wall: number;
  mono: number;
}
const stamp = (): Stamp => ({ wall: Date.now(), mono: performance.now() });
/** The longer of the two clocks: the monotonic one can stand still while a machine sleeps, the wall clock can be set back. */
const elapsed = (from: Stamp): number => Math.max(Date.now() - from.wall, performance.now() - from.mono);

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer from the database in ${ms} ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e as Error); },
    );
  });
}

/**
 * The lease that lets exactly one hub copy run the app.
 *
 * The holder counts its own deadline from the moment BEFORE it sent the last successful renewal, minus a margin. The store counts from
 * the moment it received it, so the holder always stops first, whatever the network or a pause did in between. A lease is never taken
 * back by the same process: once lost, the process ends and starts again as a waiting copy.
 */
export class HubLease {
  private readonly logger = new Logger("HubLeader");
  readonly holder = randomUUID();
  private epochHeld: number | null = null;
  private since: Stamp | null = null;
  private deadline: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;
  private stopped = false;
  private asked: Promise<ClaimResult> | null = null;
  private onLost: ((why: string) => void) | null = null;

  constructor(
    private readonly store: LeaseStore,
    private readonly timing: LeaseTiming,
    private readonly address: string,
  ) {}

  get epoch(): number | null {
    return this.epochHeld;
  }

  /** May this process act as the leader right now? */
  isValid(): boolean {
    return this.remaining() > 0;
  }

  private remaining(): number {
    if (this.since === null) return 0;
    return this.timing.ttlMs - this.timing.marginMs - elapsed(this.since);
  }

  /**
   * Ask for the lease until it is ours. `onWaiting` hears who holds it after every refused try (null = nobody known).
   * Resolves with the epoch, or null when stop() was called first.
   */
  async waitForTurn(onWaiting: (leader: LeaderInfo | null) => void = () => undefined): Promise<number | null> {
    let down = false;
    while (!this.stopped) {
      const at = stamp();
      try {
        this.asked = this.store.claim({ holder: this.holder, address: this.address }, this.timing.ttlMs);
        const r = await within(this.asked, this.timing.renewMs);
        if (down) this.logger.log("the database answers again");
        down = false;
        if (r.won) {
          this.epochHeld = r.epoch;
          this.since = at;
          // An answer that took longer than the lease lasts is worth nothing: ask again (the store lets the same holder in).
          if (this.isValid() && !this.stopped) return r.epoch;
          this.since = null;
          continue;
        }
        onWaiting(r.leader);
      } catch (e) {
        if (!down) this.logger.warn(`cannot ask for the lease: ${e instanceof Error ? e.message : String(e)}`);
        down = true;
      }
      await this.pause(down ? RETRY_MS : this.timing.renewMs);
    }
    return null;
  }

  /** Keep the lease. `onLost` is called once, as soon as this process may no longer act as the leader. */
  keep(onLost: (why: string) => void): void {
    this.onLost = onLost;
    this.armDeadline();
    void this.renewLoop();
  }

  private async renewLoop(): Promise<void> {
    let failing = false;
    for (;;) {
      await this.pause(failing ? RETRY_MS : this.timing.renewMs);
      if (this.stopped) return;
      const at = stamp();
      try {
        const kept = await within(this.store.renew({ holder: this.holder, epoch: this.epochHeld ?? -1 }, this.timing.ttlMs), this.timing.renewMs);
        if (this.stopped) return;
        if (!kept) return this.lose("another copy holds the lease or it ran out");
        this.since = at;
        this.armDeadline();
        if (failing) this.logger.log("the lease is renewed again");
        failing = false;
      } catch (e) {
        if (!failing) this.logger.warn(`cannot renew the lease: ${e instanceof Error ? e.message : String(e)}`);
        failing = true;
      }
    }
  }

  private armDeadline(): void {
    if (this.deadline) clearTimeout(this.deadline);
    if (this.stopped) return;
    const left = this.remaining();
    if (left <= 0) return this.lose("the lease was not renewed in time");
    this.deadline = setTimeout(() => this.armDeadline(), left);
  }

  /** This process may no longer act as the leader. Also called by the fence when it finds out first. */
  lose(why: string): void {
    if (this.stopped) return;
    this.stop();
    this.since = null;
    this.onLost?.(why);
  }

  private pause(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.wake = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.wake = done;
    });
  }

  /** Stop asking and renewing; the lease then runs out by itself. */
  stop(): void {
    this.stopped = true;
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
    this.wake?.();
  }

  /** Stop, and let another copy in at once. Call it only when this process does no more work. */
  async release(): Promise<void> {
    this.stop();
    this.since = null;
    // The last question may still be on its way: when it wins after all, that lease has to go back too.
    const last = this.asked && (await within(this.asked, 2_000).catch(() => null));
    const epoch = this.epochHeld ?? (last?.won ? last.epoch : null);
    if (epoch === null) return;
    this.epochHeld = null;
    await within(this.store.release({ holder: this.holder, epoch }), 2_000).catch((e) =>
      this.logger.warn(`the lease was not given back, it runs out by itself: ${e instanceof Error ? e.message : String(e)}`),
    );
  }
}
