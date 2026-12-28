import { dueSteps, toldChannels } from "../monitors/alerting/steps";
import type { Silence } from "../maintenance/maintenance.service";

/** What is to be done about one alert now. Without a database. */

const MIN = 60_000;
/** Maintenance is asked for again as often: it can be ended early. */
export const RETRY_MS = MIN;
/** While a message is being sent nobody else takes it; a hub that stopped in the middle leaves it for the next look after this. */
export const LEASE_MS = 5 * MIN;

export interface Alert {
  reason: string;
  announcedAt: Date | null;
  ackedAt: Date | null;
  told: readonly string[];
  heard: readonly string[];
  closing: string | null;
}
export interface Setup {
  /** Of the group. */
  status: string;
  enabled: boolean;
  alertOn: readonly string[];
  escalations: readonly { channelId: string; afterMin: number }[];
}

export type Plan =
  | { do: "drop" }
  | { do: "wait"; nextAt: Date | null }
  /** Tell who asked for it that there is an error. */
  | { do: "news" }
  /** Tell further channels, because nobody took it. */
  | { do: "further"; to: string[]; nextAt: Date | null }
  /** Tell everybody who heard of it that it is over. */
  | { do: "end"; how: string; to: string[] };

export function planOf(a: Alert, s: Setup, silence: Pick<Silence, "until"> | null, now: Date): Plan {
  const wait = (ms: number): Plan => ({ do: "wait", nextAt: new Date(now.getTime() + ms) });
  const afterSilence = (): Plan => wait(Math.min(Math.max(silence!.until.getTime() - now.getTime(), 1_000), RETRY_MS));
  const to = toldChannels([...a.heard, ...a.told]).sort();
  // an older hub changes the status and does not know of alerts
  const how = a.closing ?? (s.status === "open" ? null : s.status);
  if (how) return !to.length ? { do: "drop" } : silence ? afterSilence() : { do: "end", how, to };
  if (a.ackedAt) return { do: "wait", nextAt: null };
  if (!a.announcedAt && (!s.enabled || !s.alertOn.includes(a.reason))) return to.length ? wait(LEASE_MS) : { do: "drop" }; // turned on again it is news
  if (!s.enabled) return wait(LEASE_MS); // turned off: nothing is sent, looked at again
  if (silence) return afterSilence();
  if (!a.announcedAt) return { do: "news" };
  const { due, nextAt } = dueSteps(s.escalations, a.told, a.announcedAt, now);
  return due.length ? { do: "further", to: due, nextAt } : { do: "wait", nextAt };
}
