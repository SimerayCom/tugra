/**
 * Right after a hub start no agent is connected yet: each one comes back on its own reconnect timer. A schedule that comes due in that window
 * would be sent to nobody and lost until its next slot. It is put off instead, a few seconds at a time, and runs once when the agent is back.
 * When the window is over it runs as usual, so a server that really is away is still reported.
 */
import type { Queue } from "bullmq";
import type { TickSchedulerService } from "./tick-scheduler.service";

/** An agent waits up to 30 s (+20%) between two rounds, and a round takes a dial and a handshake of up to 15 s each. */
export const AGENT_RETURN_WINDOW_MS = 3 * 60_000;
export const AGENT_RETURN_STEP_MS = 5_000;

/** Says whether this hub has just started and the server's agent is still to come back. */
export interface AgentReturn {
  isReturning(serverId: string): boolean;
}

/**
 * One look per step and name: the id carries the step, so the same slot handled twice, and a second slot that comes due while the first still
 * waits, end up as one waiting job.
 */
export function returnStep(name: string, now = Date.now()): { jobId: string; at: number } {
  const step = Math.floor(now / AGENT_RETURN_STEP_MS) + 1;
  return { jobId: `${name.replace(/:/g, "-")}-agent-${step}`, at: step * AGENT_RETURN_STEP_MS };
}

/** Puts a due job off while the agent is still to come back; true when it was put off. A job that waited carries `late: true`. */
export async function putOffUntilAgent(queue: Queue | undefined, agents: AgentReturn, job: { name: string; data: object }, serverId: string | null | undefined): Promise<boolean> {
  if (!queue || !serverId || !agents.isReturning(serverId)) return false;
  const now = Date.now();
  const { jobId, at } = returnStep(job.name, now);
  await queue.add(job.name, { ...job.data, late: true }, { delay: at - now, jobId, removeOnComplete: true, removeOnFail: true });
  return true;
}

export const lateTick = (name: string) => `${name}-late`;

/** The same for a tick of the shared scheduler queue, whose handler for the later look is registered with `ticks.handle(lateTick(name), run)`. */
export async function putOffTickUntilAgent(ticks: TickSchedulerService, agents: AgentReturn, name: string, serverId: string | null | undefined): Promise<boolean> {
  if (!ticks.enabled || !serverId || !agents.isReturning(serverId)) return false;
  const { jobId, at } = returnStep(name);
  await ticks.enqueueAt(lateTick(name), {}, jobId, new Date(at));
  return true;
}
