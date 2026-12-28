/** Whom an outage that nobody acknowledged is told next, and when. PURE. */
export interface Step {
  channelId: string;
  /** Minutes after the outage was announced. */
  afterMin: number;
}

const MIN = 60_000;

const SENDING = "~";
/** How a channel stands in the list of told ones while its alert is on the way. When the hub stops at that moment it counts as not told. */
export const sending = (channelId: string): string => `${SENDING}${channelId}`;
/** Every channel that heard of the outage, or may have: the news of its end goes to them. */
export const toldChannels = (told: readonly string[]): string[] => [...new Set(told.map((c) => (c.startsWith(SENDING) ? c.slice(SENDING.length) : c)))];

/** The channels whose time has come and that were not told yet, and when to look again (null: everybody was told, or it is not announced yet). */
export function dueSteps(steps: readonly Step[], told: readonly string[], announcedAt: Date | null, now: Date): { due: string[]; nextAt: Date | null } {
  if (!announcedAt) return { due: [], nextAt: null };
  const at = (s: Step) => announcedAt.getTime() + s.afterMin * MIN;
  const left = steps.filter((s) => !told.includes(s.channelId));
  const later = left.filter((s) => at(s) > now.getTime()).map(at);
  return { due: left.filter((s) => at(s) <= now.getTime()).map((s) => s.channelId), nextAt: later.length ? new Date(Math.min(...later)) : null };
}
