import { ConflictException, Injectable, Optional } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { RedisService } from "../redis/redis.service";
import { UPDATE_LOCK_KEY, UPDATE_QUEUE_KEY, UPDATE_SCOPE_KEY, UPDATE_STATUS_KEY, mapStatus } from "../update/update-status";
import type { InFlightItem, InFlightKind } from "./in-flight.dto";

/**
 * Work that lives only in this process (a server patch run, a swarm promote or ingress change): there is no row to read, so the code that
 * does it wraps the call in `track`. An update restarts this very process, which is exactly the process that knows about it. The entry is
 * removed when the call settles, however it ends.
 */
@Injectable()
export class InFlightRegistry {
  private readonly active = new Map<string, InFlightItem>();

  constructor(@Optional() private readonly redis?: RedisService) {}

  /** `id` is the thing the work is on (a cluster id, a server id) so the panel can link to it; it may repeat across concurrent calls. */
  async track<T>(spec: { kind: InFlightKind; id?: string; label: string; serverIds: string[]; teamId?: string | null }, fn: () => Promise<T>): Promise<T> {
    const key = randomBytes(6).toString("hex");
    this.active.set(key, { kind: spec.kind, id: spec.id ?? key, label: spec.label, serverIds: spec.serverIds, teamId: spec.teamId ?? null, since: new Date().toISOString() });
    try {
      return await fn();
    } finally {
      this.active.delete(key);
    }
  }

  /**
   * Work that replaces data where it lies (a restore, an import). An update refreshes this server's agent, which ends what the agent runs: the
   * data would be left half old, half new. So none starts while an update runs. It is registered BEFORE it asks, and an update looks at this
   * list once more AFTER it took its lease: whichever of the two was second sees the other.
   */
  overwriting<T>(spec: { id: string; label: string; serverIds: string[]; teamId: string | null }, fn: () => Promise<T>): Promise<T> {
    return this.track({ kind: "restore", ...spec }, async () => {
      if (await this.updating(spec.serverIds)) throw new ConflictException("an update is running: nothing was changed, start this again when it is finished");
      return fn();
    });
  }

  private async updating(serverIds: readonly string[]): Promise<boolean> {
    if (!this.redis) return false;
    try {
      const lease = await this.redis.get(UPDATE_LOCK_KEY);
      if (lease) {
        // the refresh of the hub's own agent holds the lease too, and touches no other server: a move between two of them goes on
        const [owner, server] = ((await this.redis.get(UPDATE_SCOPE_KEY)) ?? "").split(" ");
        if (owner !== lease || server === undefined || serverIds.includes(server)) return true;
      }
      const { phase } = mapStatus(await this.redis.get(UPDATE_STATUS_KEY));
      // without its lease a queued update counts only while the helper can still pick it up
      if (phase === "queued") return (await this.redis.client.llen(UPDATE_QUEUE_KEY)) > 0;
      return phase === "pulling" || phase === "recreating";
    } catch {
      return false; // without Redis no update is handed out either
    }
  }

  snapshot(): InFlightItem[] {
    return [...this.active.values()];
  }
}
