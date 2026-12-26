import { createHash } from "node:crypto";
import { parseExpression } from "cron-parser";
import { maskDeploymentText } from "../applications/deployment-log-mask";
import type { JobOutput } from "./job-ping-body";

/**
 * A monitor that waits for a scheduled job to ping it. In the database it is a METRIC monitor of no server with this metric (the previous
 * version of the hub reads the row and lists it; a new MonitorType value would break its whole list); outside it is type HEARTBEAT.
 */
export const JOB_PING_METRIC = "HEARTBEAT";
export function isJobPing(m: { type: string; metric?: string | null }): boolean {
  return m.type === "METRIC" && m.metric === JOB_PING_METRIC;
}

export const MIN_EVERY_SEC = 60;
export const MIN_GRACE_SEC = 60;
export const MAX_JOB_SECONDS = 366 * 24 * 3600;
export const DEFAULT_GRACE_SEC = 300;

export const JOB_FAILED = "job:failed";
export const JOB_MISSED = "job:missed";

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface JobSchedule {
  everySec: number | null;
  cron: string | null;
  timezone: string | null;
  graceSec: number;
}

function cronAfter(s: JobSchedule, from: Date): Date {
  return parseExpression(s.cron!, { currentDate: from, tz: s.timezone ?? "UTC" }).next().toDate();
}

/** The first moment after `from` at which a ping is expected. */
export function nextExpected(s: JobSchedule, from: Date): Date {
  return s.cron ? cronAfter(s, from) : new Date(from.getTime() + s.everySec! * 1000);
}

/**
 * When the next ping is expected after one that came at `at`. A cron job whose clock runs a little ahead pings just before its time: that
 * ping is the one for that time, not one for the time before it.
 */
export function expectedAfterPing(s: JobSchedule, at: Date): Date {
  const next = nextExpected(s, at);
  if (!s.cron) return next;
  return next.getTime() - at.getTime() <= earlyMs(s, next) ? cronAfter(s, next) : next;
}

/** How far the clocks of a time zone are ahead of UTC at a moment. */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * How long before `due` a ping still counts for it. When the clocks have just gone forward, a job whose time was skipped runs at once,
 * while the expression puts it as much later as the clocks moved.
 */
function earlyMs(s: JobSchedule, due: Date): number {
  if (!s.cron) return Math.min(s.graceSec, s.everySec! / 2) * 1000;
  const zone = s.timezone ?? "UTC";
  const jump = zoneOffsetMs(due, zone) - zoneOffsetMs(new Date(due.getTime() - 2 * 3_600_000), zone);
  return Math.min(Math.max(5 * 60_000, jump), (cronAfter(s, due).getTime() - due.getTime()) / 4);
}

/** How long after its time a cron job usually pings (the time it takes to run), going by its last ping; 0 when that says nothing. */
function usualDelayMs(s: JobSchedule, lastPingAt: Date | null): number {
  if (!s.cron || !lastPingAt) return 0;
  const delay = lastPingAt.getTime() - parseExpression(s.cron, { currentDate: lastPingAt, tz: s.timezone ?? "UTC" }).prev().toDate().getTime();
  return delay <= s.graceSec * 1000 ? delay : 0;
}

/** When the monitor goes down unless a ping comes. */
export function deadline(s: JobSchedule, nextExpectedAt: Date): Date {
  return new Date(nextExpectedAt.getTime() + s.graceSec * 1000);
}

/**
 * Between `from` and `to` the hub may not have heard a ping (it was stopped, or its database was). True when the ping now waited for may
 * have come in that time, so that its absence says nothing about the job. A `short` time (a restart) excuses only a ping that was due right then,
 * or that this job usually sends about then: anywhere else in the grace time a real failure is far more likely, and the copied lines try
 * again for half a minute.
 */
export function mayHaveBeenMissed(s: JobSchedule, nextExpectedAt: Date, from: Date, to: Date, short?: { lastPingAt: Date | null }): boolean {
  const due = nextExpectedAt.getTime();
  const last = deadline(s, nextExpectedAt).getTime();
  const within = (start: number, end: number) => to.getTime() >= start && from.getTime() <= Math.min(end, last);
  if (!short) return within(due - earlyMs(s, nextExpectedAt), last);
  const delay = usualDelayMs(s, short.lastPingAt);
  const spread = Math.max(60_000, delay / 2);
  return within(due - earlyMs(s, nextExpectedAt), due + 60_000) || within(due + delay - spread, due + delay + spread);
}

export type JobState = "waiting" | "up" | "late" | "down";

/** What the monitor says now. Before the first ping it says nothing about the job: waiting is neither good nor bad. */
export function jobState(status: string, nextExpectedAt: Date | null, now: Date): JobState {
  if (status === "DOWN") return "down";
  if (status !== "UP") return "waiting";
  return nextExpectedAt && now > nextExpectedAt ? "late" : "up";
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

const OUTPUT_MAX = 2000;
// eslint-disable-next-line no-control-regex
const CONTROL = /\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** The end of a job's output as it is kept in the history: masked first (`secrets` too), cut after, whole lines where it can be. */
export function keptOutput(out: JobOutput | null, secrets: readonly string[] = []): string | null {
  if (!out) return null;
  // the first line of a cut output may be the second half of a secret whose name was cut off
  const whole = out.cut ? out.text.slice(out.text.indexOf("\n") + 1 || out.text.length) : out.text;
  const text = maskDeploymentText(whole.replace(/\r\n?/g, "\n").replace(CONTROL, ""), secrets).trim();
  if (text.length <= OUTPUT_MAX) return text || null;
  const end = text.slice(-OUTPUT_MAX);
  const line = end.indexOf("\n");
  return `…${line >= 0 && line < OUTPUT_MAX / 2 ? end.slice(line + 1) : end}`;
}
