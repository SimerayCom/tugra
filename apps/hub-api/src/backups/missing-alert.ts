/**
 * What became of one `backup_missing` / `verify_missing` alert, kept in Redis until a backup succeeds. An alert counts as sent only for the
 * channels whose queue took it; while none did, or some refused it, it stays owed and the next hourly look tries again.
 */
export const ALERT_WAITS = ["no_channel", "refused"] as const;
/** `no_channel`: no channel of the team takes this alert. `refused`: a channel does, but its queue could not. */
export type AlertWait = (typeof ALERT_WAITS)[number];

export interface MissingAlert {
  /** The channels that have it. Its recovery goes to these. */
  sent: string[];
  /** The channels that should have it and do not yet. */
  owed: string[];
  /** It is being handed to `owed` right now. Left behind by a hub that stopped there: any of them may have it. */
  trying?: boolean;
  wait?: AlertWait;
}

/** "all": the plain marker an older hub wrote. Who got that alert is not known, so it is never sent again and its recovery goes to everyone. */
export function parseMissingAlert(raw: string | null): MissingAlert | "all" | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<MissingAlert> | null;
    if (!v || !Array.isArray(v.sent) || !Array.isArray(v.owed)) return "all";
    const ids = (l: unknown[]) => l.filter((x): x is string => typeof x === "string");
    return { sent: ids(v.sent), owed: ids(v.owed), ...(v.trying === true ? { trying: true } : {}), ...(ALERT_WAITS.includes(v.wait as AlertWait) ? { wait: v.wait } : {}) };
  } catch {
    return "all";
  }
}

/** Nothing left to send. */
export const isSettled = (a: MissingAlert): boolean => a.sent.length > 0 && a.owed.length === 0;

/** Who gets it now, of the channels that take such alerts: everyone until one has it, then only those that still miss it. */
export const missingTargets = (a: MissingAlert | null, subscribed: readonly string[]): string[] => (a?.sent.length ? subscribed.filter((c) => a.owed.includes(c)) : [...subscribed]);
