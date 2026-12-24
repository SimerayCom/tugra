import type { AgentRead } from "../../coolify-takeover/coolify-agent-read";
import type { AgentReadPort } from "./agent-coolify.client";

/** How long a preview may answer from the read its session already has. */
export const AGENT_READ_REUSE_MS = 10 * 60_000;
/** A preview starts that time again, but nobody answers from a read older than this. */
export const AGENT_READ_MAX_AGE_MS = 30 * 60_000;
/** A big installation's read is large: only the newest few sessions keep theirs. */
const MAX_KEPT_READS = 2;

export type AgentReadMode = "reuse" | "keep" | "fresh";

/**
 * The last agent read of each import session, so the service preview (asked again on every choice the operator makes) does not read
 * the whole Coolify database again after the plan has just read it. A plan reads fresh and its read replaces the kept one; every other use
 * of a session (an apply, a run's steps) reads fresh too and lets the kept one go, so a large read is held only where a preview can follow. In memory only; the read carries no secret value.
 */
export class AgentReadCache {
  private readonly kept = new Map<string, { read: Promise<AgentRead>; timer: NodeJS.Timeout; since: number }>();

  /** `port` for one session. "reuse": answer from the kept read when there is one, else read and keep. "keep": read and keep. "fresh": read only. */
  portFor(port: AgentReadPort, sessionId: string, mode: AgentReadMode): AgentReadPort {
    const logs = port.readDeployLogs?.bind(port);
    return {
      read: (agentServerId) => {
        const key = keyOf(agentServerId, sessionId);
        const held = mode === "reuse" ? this.kept.get(key) : undefined;
        if (held && Date.now() - held.since < AGENT_READ_MAX_AGE_MS) {
          held.timer.refresh();
          return held.read;
        }
        const read = port.read(agentServerId);
        if (mode === "fresh") this.remove(key);
        else this.keep(key, read);
        return read;
      },
      ...(logs ? { readDeployLogs: logs } : {}),
      supportsEnvRowRefs: (agentServerId) => port.supportsEnvRowRefs?.(agentServerId) === true,
    };
  }

  /** The session ended: its read goes with it. */
  drop(agentServerId: string, sessionId: string): void {
    this.remove(keyOf(agentServerId, sessionId));
  }

  private keep(key: string, read: Promise<AgentRead>): void {
    this.remove(key);
    const timer = setTimeout(() => this.remove(key), AGENT_READ_REUSE_MS);
    timer.unref?.();
    this.kept.set(key, { read, timer, since: Date.now() });
    for (const oldest of [...this.kept.keys()].slice(0, Math.max(0, this.kept.size - MAX_KEPT_READS))) this.remove(oldest);
    // a failed read is not kept: the next preview reads again
    read.catch(() => {
      if (this.kept.get(key)?.read === read) this.remove(key);
    });
  }

  private remove(key: string): void {
    const held = this.kept.get(key);
    if (!held) return;
    clearTimeout(held.timer);
    this.kept.delete(key);
  }
}

const keyOf = (agentServerId: string, sessionId: string): string => `${agentServerId}\u0000${sessionId}`;
