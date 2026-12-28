import type { ConnectorErrorCode } from "../errors/connector";

/** When a service is read, and from when on. Pure, so that the times can be tested. */
export const EVERY_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How far back the first read of a day goes: a phone tells of a crash when the app is next opened, and what was resolved at the service has no new errors. */
const LOOK_BACK_DAYS = 30;

const midnight = (at: number): number => Math.floor(at / DAY_MS) * DAY_MS;

/** Whole days, because the numbers of a day replace those that were read before. `syncedTo`: up to when the last complete read went. */
export function windowStart(syncedTo: number | null, now: number, historyDays: number): number {
  const today = midnight(now);
  const back = Math.min(LOOK_BACK_DAYS, historyDays - 1) * DAY_MS;
  return syncedTo !== null && midnight(syncedTo) === today ? today - Math.min(DAY_MS, back) : today - back;
}

/** Nothing gets better by itself after these: somebody has to do something at the service or here. */
const NEEDS_SOMEBODY: ReadonlySet<ConnectorErrorCode> = new Set<ConnectorErrorCode>(["config", "auth", "permission", "disabled", "notFound"]);

/** How long to wait after a read that failed. `failures`: how many in a row, this one included. `waitMs`: what the service asked for. */
export function pause(code: ConnectorErrorCode, failures: number, waitMs: number | null): number {
  const first = code === "quota" ? HOUR_MS : EVERY_MS;
  const longest = NEEDS_SOMEBODY.has(code) ? DAY_MS : 6 * HOUR_MS;
  const own = Math.min(first * 2 ** Math.min(Math.max(failures, 1) - 1, 10), longest);
  return Math.max(own, Math.min(waitMs ?? 0, DAY_MS));
}

/** Spreads what was connected at the same moment. `chance`: 0 to 1. */
export const spread = (ms: number, chance: number): number => Math.round(ms * (1 + chance / 10));
