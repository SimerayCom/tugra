import { randomUUID } from "node:crypto";
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { AGENT_FEATURE_CMD_JOURNAL } from "@tugra/shared";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentCommandTimeoutException, AgentDisconnectedException } from "../agent-gateway/agent-offline.exception";
import { AuditService } from "../audit/audit.service";
import { InFlightRegistry, type KeptWork } from "../in-flight/in-flight.registry";

/** How the agent said it ended. `exitCode` null: it did not end by itself, or nobody can say how; `output` is the reason. */
export interface RestoreEnd {
  exitCode: number | null;
  output: string;
}

const TICK_MS = 15_000;
const RETRY_MS = 2_000;
/** An agent that stays away this long is no longer waited for by the caller, and its work no longer holds an update: an update can not reach it either. */
export const AWAY_MS = 10 * 60_000;
/** The agent stops the script at its own limit; the answer gets this long to arrive. */
const LATE_MS = 60_000;
/** The agent keeps a result this long after the end: until then a server that comes back is still asked. */
const KEEP_MS = 7 * 24 * 3_600_000;
/** An answer that is only looked up. */
const LOOKUP_MS = 10_000;

/** The caller is let go, but nobody knows the outcome yet: the script may still be running. It is recorded when the agent is back. */
export class RestoreStillOutException extends AgentDisconnectedException {
  constructor() {
    super("the connection to the server was lost during the restore, which may still be running there: its result is recorded when the server is back");
  }
}

/**
 * Runs the scripts that overwrite data (a restore, an import) so that they are not lost sight of. The agent goes on with such a script when its
 * connection drops or the hub restarts. The work is written down before it is sent, with the id the agent journals it under, and whoever is there
 * afterwards asks the agent about that id: the same call after a dropped connection, this service after a restart of the hub. Until the agent has
 * said how it ended, the work stays on the "in flight" list, so no update cuts it. Nothing is ever sent twice.
 *
 * An agent without a journal can not be asked: it gets the plain command, as before.
 */
@Injectable()
export class RestoreCommandsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RestoreCommandsService.name);
  private timer?: ReturnType<typeof setInterval>;
  /** Work somebody in this process already waits for. */
  private readonly waiting = new Set<string>();
  /** Writes the outcome on the Restore row; set by the service that owns those rows. */
  late?: (restoreId: string, end: RestoreEnd) => Promise<void>;

  constructor(
    private readonly agentWs: AgentWsServer,
    private readonly registry: InFlightRegistry,
    private readonly audit: AuditService,
  ) {
    registry.agentOnline = (serverId) => this.agentWs.isOnline(serverId);
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    const look = () => void this.pickUp().catch((e) => this.logger.warn(`could not look for restores that were left running: ${e instanceof Error ? e.message : e}`));
    look();
    this.timer = setInterval(look, TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Send the script and wait for its end, through a dropped connection too. Throws what sendCommand throws; a lost outcome is an
   * AgentDisconnectedException, and one that is still to come a RestoreStillOutException (`late` gets it).
   */
  async run(work: Omit<KeptWork, "reqId" | "since" | "until">, command: string, timeoutMs: number, sensitive?: boolean): Promise<{ exitCode: number; output: string }> {
    const { serverId } = work;
    if (!this.journals(serverId)) {
      return this.agentWs.sendCommand(serverId, command, "backup", timeoutMs, undefined, undefined, { sensitive });
    }
    const reqId = `rst-${randomUUID()}`;
    const kept: KeptWork = { ...work, reqId, since: new Date().toISOString(), until: Date.now() + timeoutMs };
    let over = true;
    let written = false;
    this.waiting.add(reqId);
    try {
      return await this.agentWs.sendCommand(serverId, command, "backup", timeoutMs, undefined, undefined, { reqId, durable: true, sensitive, beforeSend: async () => void (written = await this.registry.keep(kept)) });
    } catch (e) {
      if (!(e instanceof AgentDisconnectedException || e instanceof AgentCommandTimeoutException)) throw e;
      const end = await this.follow(kept);
      if (end === "away" && !written) throw e; // nobody could ask about it later: it is reported as lost now
      if (end === "away") {
        over = false; // it stays written down, and is asked about when the agent is back
        throw new RestoreStillOutException();
      }
      if (end.exitCode === null) throw new AgentDisconnectedException(end.output);
      return { exitCode: end.exitCode, output: end.output };
    } finally {
      if (over) await this.registry.forget(reqId);
      else this.registry.setAway(kept, true);
      this.waiting.delete(reqId); // last: a look that has just read the list must not take this one for left behind
    }
  }

  /** Can the agent of this server say later how a command ended? */
  journals(serverId: string): boolean {
    return this.agentWs.agentSupports(serverId, AGENT_FEATURE_CMD_JOURNAL);
  }

  /** Everything written down that nobody here waits for: a hub before this one sent it, or its agent stayed away. */
  async pickUp(): Promise<void> {
    await Promise.all(
      (await this.registry.kept()).map(async (w) => {
        if (this.waiting.has(w.reqId)) return;
        this.waiting.add(w.reqId);
        try {
          await this.resume(w);
        } catch (e) {
          this.logger.warn(`restore ${w.item.label}: ${e instanceof Error ? e.message : e}`); // still written down: the next look tries again
        } finally {
          this.waiting.delete(w.reqId);
        }
      }),
    );
  }

  private async resume(w: KeptWork): Promise<void> {
    const online = this.agentWs.isOnline(w.serverId);
    if (!online && this.registry.isAway(w.reqId) && Date.now() <= w.until + KEEP_MS) return;
    if (online) this.registry.setAway(w, false);
    const end = await this.follow(w);
    if (end === "away") return this.registry.setAway(w, true);
    const ok = end.exitCode === 0;
    this.logger.log(`restore ${w.item.label}, left running by an earlier connection: ${ok ? "succeeded" : `failed (${end.exitCode ?? end.output})`}`);
    if (w.restoreId) await this.late?.(w.restoreId, end);
    const a = w.audit;
    await this.audit.log({ actor: a.actor, action: ok ? a.action : (a.failed ?? a.action), target: a.target, meta: { ...a.meta, status: ok ? "SUCCESS" : "FAILED", exitCode: end.exitCode, foundLater: true } });
    await this.registry.forget(w.reqId);
  }

  /**
   * Ask the agent until it has said how the script ended. "away": it has not been connected for too long. The script's own time limit says
   * nothing about the outcome: a script that ended while the hub was down is asked about however late it is.
   */
  async follow(w: Pick<KeptWork, "reqId" | "serverId" | "until">): Promise<RestoreEnd | "away"> {
    let since: number | null = null;
    for (;;) {
      if (this.agentWs.isOnline(w.serverId)) {
        since = null;
        if (!this.journals(w.serverId)) return { exitCode: null, output: "the agent that came back keeps no record of what it ran" };
        try {
          const r = await this.agentWs.adoptCommand(w.serverId, w.reqId, () => undefined, Math.max(LOOKUP_MS, w.until + LATE_MS - Date.now()));
          if (r.kind === "result") return { exitCode: r.exitCode, output: r.output };
          if (r.kind === "interrupted") return { exitCode: null, output: "the agent restarted while it ran, which ended it" };
          if (r.kind === "unknown") return { exitCode: null, output: "the agent has no record of it" };
          if (Date.now() > w.until + LATE_MS) return { exitCode: null, output: "the agent did not say how it ended" };
        } catch {
          // the connection dropped again
        }
      } else since ??= Date.now();
      if (Date.now() > w.until + KEEP_MS) return { exitCode: null, output: "the server did not come back in time to say how it ended" };
      if (since !== null && Date.now() - since > AWAY_MS) return "away";
      await this.pause(RETRY_MS);
    }
  }

  /** Overridable in tests. */
  protected pause(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms).unref?.());
  }
}
