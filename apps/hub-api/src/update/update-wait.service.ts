import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { InFlightService } from "../in-flight/in-flight.service";
import { RedisService } from "../redis/redis.service";
import type { UpdateApplyResult, UpdateWaitView } from "./dto";
import { UpdaterService } from "./updater.service";

export const UPDATE_WAIT_KEY = "instance:update:wait";
/** The longest an update waits for the hub to be idle. After that the owner decides again. */
export const UPDATE_WAIT_MAX_MS = 6 * 3_600_000;
const LOOK_MS = 15_000;
const KEEP_S = 24 * 3600;

interface Wait {
  target: string;
  actor: string;
  since: string;
  until: string;
  /** Why it is over without an update: `expired`, or the answer the update gave. */
  ended?: string;
}

/** "Update when idle": the wish is kept in Redis, so a restart of the hub does not lose it, and it can be taken back until the update starts. */
@Injectable()
export class UpdateWaitService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(UpdateWaitService.name);
  private timer: NodeJS.Timeout | null = null;
  private looking = false;
  /** Taken back while a look had the wait in its hands: it is not put back then. */
  private takenBack = false;

  constructor(
    private readonly redis: RedisService,
    private readonly inFlight: InFlightService,
    private readonly updater: UpdaterService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    const w = await this.read();
    if (w && !w.ended) this.arm();
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  private arm(): void {
    if (this.timer || process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref();
  }

  private async read(): Promise<Wait | null> {
    try {
      const w = JSON.parse((await this.redis.get(UPDATE_WAIT_KEY)) ?? "null") as Partial<Wait> | null;
      return w && typeof w.target === "string" && typeof w.actor === "string" && typeof w.since === "string" && typeof w.until === "string" ? (w as Wait) : null;
    } catch {
      return null;
    }
  }

  /** Update now if nothing runs, else as soon as nothing does. */
  async request(actor: string, target?: string): Promise<UpdateApplyResult> {
    const now = await this.updater.requestUpdate({ actor, auto: false, expect: target });
    if (now.status !== "held" || !now.targetVersion) return now;
    const at = Date.now();
    await this.redis.set(UPDATE_WAIT_KEY, JSON.stringify({ target: now.targetVersion, actor, since: new Date(at).toISOString(), until: new Date(at + UPDATE_WAIT_MAX_MS).toISOString() } satisfies Wait), KEEP_S);
    this.arm();
    return { status: "waiting", targetVersion: now.targetVersion, inFlight: now.inFlight };
  }

  /** True when there was something to take back. Whoever removes the wait has it: a start that got there first is not taken back. */
  async cancel(): Promise<boolean> {
    const w = await this.read();
    const mine = (await this.redis.client.del(UPDATE_WAIT_KEY)) > 0;
    if (!mine) this.takenBack = this.looking;
    this.onModuleDestroy();
    return mine && !!w && !w.ended;
  }

  async view(): Promise<UpdateWaitView | null> {
    const w = await this.read();
    return w && { target: w.target, since: w.since, until: w.until, ended: w.ended ?? null };
  }

  /** One look. Never throws. */
  async look(now = Date.now()): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    this.takenBack = false;
    let w: Wait | null = null;
    let claimed = false;
    try {
      w = await this.read();
      if (!w || w.ended) return this.onModuleDestroy();
      if (now >= Date.parse(w.until)) return await this.end(w, "expired");
      if ((await this.inFlight.list()).length > 0) return;
      const again = await this.read(); // taken back while the list was read
      if (!again || again.since !== w.since) return;
      const claim = async () => (claimed = (await this.redis.client.del(UPDATE_WAIT_KEY)) > 0);
      const r = await this.updater.requestUpdate({ actor: w.actor, auto: false, expect: w.target, claim });
      if (r.status === "held" || r.status === "error") {
        // work started in between, or the release list did not answer: look again
        if (claimed) await this.goOn(w);
        return;
      }
      if (r.status === "started") {
        this.logger.log(`the hub is idle: updating to ${w.target}`);
        this.onModuleDestroy();
      } else if (claimed ? !this.takenBack : await this.read()) await this.end(w, r.status);
      else this.onModuleDestroy(); // taken back meanwhile: nothing to say about it
    } catch (e) {
      this.logger.warn(`could not look whether the hub is idle: ${e instanceof Error ? e.message : e}`);
      // it broke off between taking the wait and the start: the wait goes on (a start that did get through answers "in progress" next time)
      if (w && claimed) await this.goOn(w).catch(() => undefined);
    } finally {
      this.looking = false;
    }
  }

  /** Put a taken wait back, unless the owner took it back meanwhile: the update did not start, so that still counts. */
  private async goOn(w: Wait): Promise<void> {
    if (this.takenBack) return;
    await this.redis.set(UPDATE_WAIT_KEY, JSON.stringify(w), KEEP_S);
    this.arm();
  }

  private async end(w: Wait, why: string): Promise<void> {
    this.logger.log(`the waiting update to ${w.target} did not start: ${why}`);
    await this.redis.set(UPDATE_WAIT_KEY, JSON.stringify({ ...w, ended: why }), KEEP_S);
    this.onModuleDestroy();
  }
}
