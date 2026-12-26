import type { Monitor } from "./types";

type T = (key: string, vars?: Record<string, string | number>) => string;

/** What a monitor that waits for pings says now. `failed` is a down the job itself reported; `down` is silence. */
export type JobStatus = "waiting" | "up" | "late" | "down" | "failed" | "paused";

export function jobStatus(m: Pick<Monitor, "enabled" | "job">): JobStatus {
  if (!m.enabled) return "paused";
  if (!m.job) return "waiting";
  return m.job.state === "down" && m.job.failed ? "failed" : m.job.state;
}

/** Waiting and paused say nothing about the job, so they have no good or bad color. */
export function jobColor(s: JobStatus): string {
  if (s === "up") return "var(--c-g)";
  if (s === "late") return "var(--c-am)";
  if (s === "down" || s === "failed") return "var(--c-r)";
  return "var(--c-tx3)";
}

export const UNITS = { minutes: 60, hours: 3600, days: 86400 } as const;
export type Unit = keyof typeof UNITS;

/** 5400 -> 90 minutes, 7200 -> 2 hours: the largest unit that has no remainder. 90 -> 1.5 minutes, so that a form gives back what it was given. */
export function splitSeconds(sec: number): { n: number; unit: Unit } {
  for (const unit of ["days", "hours", "minutes"] as const) if (sec >= UNITS[unit] && sec % UNITS[unit] === 0) return { n: sec / UNITS[unit], unit };
  return { n: Math.max(1, Math.round((sec / 60) * 100) / 100), unit: "minutes" };
}

/** "2 hours"; a single one is "hour" after "every" and "1 hour" elsewhere. */
export function durationText(sec: number, t: T, afterEvery = false): string {
  const { n, unit } = splitSeconds(sec);
  return t(n !== 1 ? `monitors.job.many_${unit}` : afterEvery ? `monitors.job.one_${unit}` : `monitors.job.grace_one_${unit}`, { n });
}

export interface JobSchedule {
  everySec: number | null;
  cron: string | null;
  timezone: string | null;
  graceSec: number;
}

/** What the monitor will do, in one sentence. */
export function scheduleSentence(s: JobSchedule, t: T): string {
  return s.cron
    ? t("monitors.job.sentenceCron", { cron: s.cron, zone: s.timezone ?? "UTC", grace: durationText(s.graceSec, t) })
    : t("monitors.job.sentenceEvery", { every: durationText(s.everySec ?? 0, t, true), grace: durationText(s.graceSec, t) });
}

/** An interval of days with little room: where the clocks change for daylight saving, a crontab runs an hour later once a year. */
export const needsClockRoom = (s: JobSchedule): boolean => s.cron === null && (s.everySec ?? 0) >= 86400 && s.graceSec < 3600;

const STEPS: [number, string][] = [
  ...[1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30].map((n): [number, string] => [n * 60, n === 1 ? "* * * * *" : `*/${n} * * * *`]),
  ...[1, 2, 3, 4, 6, 8, 12].map((n): [number, string] => [n * 3600, n === 1 ? "0 * * * *" : `0 */${n} * * *`]),
  [86400, "0 3 * * *"],
  [7 * 86400, "0 3 * * 0"],
  [31 * 86400, "0 3 1 * *"],
];

/**
 * The crontab times for the monitor: its own expression, or the longest step a crontab can keep that is not longer than the interval, so a
 * job that runs by it is never late. `everySec` is that step when it is not the interval itself.
 */
export function crontabTimes(s: Pick<JobSchedule, "everySec" | "cron">): { times: string; everySec: number | null } {
  if (s.cron) return { times: s.cron, everySec: null };
  const every = s.everySec ?? 86400;
  const [step, times] = [...STEPS].reverse().find(([sec]) => sec <= every) ?? STEPS[0];
  return { times, everySec: step === every ? null : step };
}

const CURL = "curl -fsS -m 10 --retry 5 --retry-connrefused -o /dev/null";
const JOB = "/path/to/job.sh";

/** One line for a crontab. `if … else` and not `&& … ||`: a ping that does not get through must not report the job as failed. */
export function crontabLine(url: string, s: Pick<JobSchedule, "everySec" | "cron">): string {
  return `${crontabTimes(s).times} if ${JOB}; then ${CURL} ${url}; else ${CURL} ${url}/fail; fi`;
}

/** A script that sends the job's output along and keeps its exit code. */
export function shellSnippet(url: string): string {
  return [
    "#!/bin/sh",
    `url="${url}"`,
    `out=$(${JOB} 2>&1)`,
    "code=$?",
    '[ "$code" -eq 0 ] || url="$url/fail"',
    `printf '%s' "$out" | ${CURL} --data-binary @- "$url"`,
    'exit "$code"',
  ].join("\n");
}

export function curlSnippet(url: string, t: T): string {
  return [`# ${t("monitors.job.whenRan")}`, `${CURL} ${url}`, "", `# ${t("monitors.job.whenFailed")}`, `${CURL} ${url}/fail`].join("\n");
}
