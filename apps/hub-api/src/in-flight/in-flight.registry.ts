import { ConflictException, Injectable, Optional } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { RedisService } from "../redis/redis.service";
import { UPDATE_LOCK_KEY, UPDATE_QUEUE_KEY, UPDATE_SCOPE_KEY, UPDATE_STATUS_KEY, mapStatus } from "../update/update-status";
import type { InFlightItem, InFlightKind } from "./in-flight.dto";

/** Work an agent does on its own once it has the command, written down so that it is found again after a restart of the hub. Holds no secret. */
export interface KeptWork {
  /** the id the agent journals the command under */
  reqId: string;
  serverId: string;
  item: { id: string; label: string; serverIds: string[]; teamId: string | null };
  since: string;
  /** when the agent stops it by itself (ms) */
  until: number;
  /** the Restore row that waits for the outcome */
  restoreId?: string;
  audit: { actor: string; action: string; /** the action of a failure, when it has its own name */ failed?: string; target: string; meta: Record<string, unknown> };
}
/** Redis hash: reqId -> KeptWork. */
export const KEPT_WORK_KEY = "inflight:restores";

/**
 * Work that lives only in this process (a server patch run, a swarm promote or ingress change): there is no row to read, so the code that
 * does it wraps the call in `track`. An update restarts this very process, which is exactly the process that knows about it. The entry is
 * removed when the call settles, however it ends.
 */
@Injectable()
export class InFlightRegistry {
  private readonly active = new Map<string, InFlightItem>();
  /** Kept work whose agent has been gone for long: nothing an update does can reach it. */
  private readonly away = new Map<string, Pick<KeptWork, "restoreId" | "serverId">>();
  /** Is the agent of this server connected? Set by RestoreCommandsService. */
  agentOnline?: (serverId: string) => boolean;
  /** Servers whose agent is being told to update right now, and by how many callers; once told, the audit row says so. */
  private readonly replacing = new Map<string, number>();
  /** Is an agent update on its way to one of these servers? Set by InFlightService, which can read it. */
  agentUpdating?: (serverIds: readonly string[]) => Promise<boolean>;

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
      await this.refuseDuringUpdate(spec.serverIds);
      return fn();
    });
  }

  /**
   * The other side of `overwriting`, for one agent: from here on nothing new starts on this server, so `fn` first looks for a restore that
   * already did, and writes down that the update was sent before it returns.
   */
  async replacingAgent<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    this.replacing.set(serverId, (this.replacing.get(serverId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const left = (this.replacing.get(serverId) ?? 1) - 1;
      if (left > 0) this.replacing.set(serverId, left);
      else this.replacing.delete(serverId);
    }
  }

  /** For work that registers itself in another way (a row): ask AFTER that, for the same reason. */
  async refuseDuringUpdate(serverIds: readonly string[]): Promise<void> {
    if (await this.updating(serverIds)) throw new ConflictException("an update is running: nothing was changed, start this again when it is finished");
    if (serverIds.some((id) => this.replacing.has(id)) || (await this.agentUpdating?.(serverIds))) throw new ConflictException("the agent of this server is being updated: nothing was changed, start this again in a few minutes");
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

  /** Best effort: a restore is worth more than its place on the list. False = it is not written down, so nobody asks about it later. */
  async keep(w: KeptWork): Promise<boolean> {
    if (!this.redis) return false;
    return this.redis.client.hset(KEPT_WORK_KEY, w.reqId, JSON.stringify(w)).then(
      () => true,
      () => false,
    );
  }

  async forget(reqId: string): Promise<void> {
    this.away.delete(reqId);
    await this.redis?.client.hdel(KEPT_WORK_KEY, reqId).catch(() => undefined);
  }

  async kept(): Promise<KeptWork[]> {
    if (!this.redis) return [];
    try {
      return Object.values(await this.redis.client.hgetall(KEPT_WORK_KEY)).flatMap((v) => {
        try {
          return [JSON.parse(v) as KeptWork];
        } catch {
          return [];
        }
      });
    } catch {
      return []; // without Redis no update is handed out either
    }
  }

  setAway(w: Pick<KeptWork, "reqId" | "restoreId" | "serverId">, away: boolean): void {
    if (away) this.away.set(w.reqId, { restoreId: w.restoreId, serverId: w.serverId });
    else this.away.delete(w.reqId);
  }
  /** The Restore rows that are still open only because their agent is gone. */
  awayRestores(): Set<string> {
    return new Set([...this.away.values()].flatMap((w) => (w.restoreId && !this.agentOnline?.(w.serverId) ? [w.restoreId] : [])));
  }
  isAway(reqId: string): boolean {
    return this.away.has(reqId);
  }

  /** The kept work as list items: also what a hub before this one started and an agent still does. */
  async unfinished(): Promise<InFlightItem[]> {
    return (await this.kept()).filter((w) => !this.away.has(w.reqId) || this.agentOnline?.(w.serverId)).map((w) => ({ kind: "restore", ...w.item, since: w.since }));
  }
}
