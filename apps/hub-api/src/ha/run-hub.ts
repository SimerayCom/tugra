import type { Socket } from "node:net";
import { Logger } from "@nestjs/common";
import { CopyListener } from "./copy-tunnel";
import { FrontDoor } from "./front-door";
import { parseHostPort, type HaConfig } from "./ha-config";
import { HubLease, type LeaseStore } from "./hub-lease";
import { type LeaderFence, leaderFence } from "./leader-fence";

/** The whole hub (every scheduler, queue worker, boot cleanup and the agent gateway), built but not yet reachable. */
export interface RunningHub {
  listen(port: number): Promise<unknown>;
  /** Serve a connection that another copy accepted, as if it had arrived on the hub port. */
  take(socket: Socket): void;
  close(): Promise<void>;
}

export interface RunHubOptions {
  ha: HaConfig;
  hubPort: number;
  store: LeaseStore & { close(): Promise<void> };
  /** Builds and starts the app. Called at most once, and only while this copy holds the lease. */
  start: () => Promise<RunningHub>;
  /** Ends the process. */
  exit: (code: number) => void;
  fence?: LeaderFence;
  door?: Pick<FrontDoor, "listen" | "close" | "setLeader">;
  copies?: (epoch: number, take: (socket: Socket) => void) => Pick<CopyListener, "listen" | "refuseNew" | "close">;
}

/**
 * One of several hub copies. Exactly one runs the app; the others wait and take over when it stops.
 *
 * Nothing in the app has to know about other copies: a timer, a queue worker or a boot cleanup that assumes "I am the only hub" is
 * right, because the app does not exist in a copy without the lease. A copy that takes over starts the app the way a restarted hub
 * does, so the recovery of a hub that died in the middle of a deploy, a move or a backup is the one a restart already has.
 */
export class HubCopy {
  private readonly logger = new Logger("HubLeader");
  private readonly door: Pick<FrontDoor, "listen" | "close" | "setLeader">;
  private copies: Pick<CopyListener, "listen" | "refuseNew" | "close"> | null = null;
  private readonly lease: HubLease;
  private readonly fence: LeaderFence;
  private hub: RunningHub | null = null;
  private comingUp: Promise<void> | null = null;
  private ending = false;
  private stopping = false;
  private seen = "";

  constructor(private readonly o: RunHubOptions) {
    this.fence = o.fence ?? leaderFence;
    this.door = o.door ?? new FrontDoor(o.ha.key);
    this.lease = new HubLease(o.store, o.ha.timing, o.ha.address);
  }

  async run(): Promise<void> {
    await this.door.listen(this.o.hubPort);
    this.logger.log(`several hub copies (HUB_HA=1): waiting for the lease as ${this.o.ha.address}`);
    const epoch = await this.lease.waitForTurn((leader) => {
      const at = leader && parseHostPort(leader.address);
      this.door.setLeader(leader && at ? { ...at, epoch: leader.epoch } : null);
      const now = leader ? `${leader.address} runs the hub (epoch ${leader.epoch})` : "no copy runs the hub";
      if (now !== this.seen) this.logger.log(now);
      this.seen = now;
    });
    if (epoch === null || this.stopping) return; // stopped while waiting
    this.door.setLeader(null); // 503 until the app is up
    this.logger.log(`this copy runs the hub now (epoch ${epoch})`);
    this.fence.arm(
      () => this.lease.isValid(),
      () => this.lease.lose("the lease ran out while the process was paused"),
    );
    this.lease.keep((why) => this.lost(why));
    this.comingUp = this.bringUp(epoch);
    await this.comingUp;
  }

  private async bringUp(epoch: number): Promise<void> {
    try {
      const hub = await this.o.start();
      if (this.ending) return;
      this.hub = hub;
      if (this.stopping) return; // stop() closes it
      await this.door.close();
      await hub.listen(this.o.hubPort);
      if (this.ending || this.stopping) return;
      const take = (socket: Socket) => hub.take(socket);
      this.copies = this.o.copies?.(epoch, take) ?? new CopyListener(this.o.ha.key, epoch, take);
      await this.copies.listen(this.o.ha.port);
    } catch (e) {
      if (this.ending) return;
      this.logger.error(`the hub did not start: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      await this.leave(1); // let another copy try at once
    }
  }

  /** No clean shutdown here: its last writes would land next to those of the copy that took over. The restarted process waits its turn. */
  private lost(why: string): void {
    this.ending = true;
    this.fence.shut();
    this.logger.error(`this copy stops running the hub: ${why}`);
    this.o.exit(1);
  }

  /** SIGTERM / SIGINT: finish like a hub that runs alone, then let another copy in. */
  async stop(): Promise<void> {
    if (this.ending || this.stopping) return; // a second signal must not cut the first one short
    this.stopping = true;
    // A half-started app cannot be closed, and its boot cleanup may still write: let it come up first, then close it like any other.
    await this.comingUp;
    if (this.ending) return;
    const hub = this.hub;
    if (hub) {
      this.copies?.refuseNew();
      await hub.close().catch((e) => this.logger.warn(`shutdown: ${e instanceof Error ? e.message : String(e)}`));
      if (this.ending) return; // the lease was lost meanwhile
    }
    await this.leave(0);
  }

  private async leave(code: number): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    this.fence.shut(); // nothing may leave once another copy can start
    this.copies?.close();
    await this.lease.release();
    await this.door.close().catch(() => undefined);
    await this.o.store.close().catch(() => undefined);
    this.o.exit(code);
  }
}
