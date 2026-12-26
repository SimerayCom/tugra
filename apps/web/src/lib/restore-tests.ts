/** The scheduled restore tests of databases: the hub's answers, and the plain-words editor over a 5-field cron. */

export interface RestoreTestSetting {
  databaseId: string;
  name: string;
  engine: string;
  mode: "default" | "on" | "off";
  active: boolean;
  cron: string | null;
  intervalHours: number | null;
  scheduleFrom: "database" | "team" | "default";
  nextRun: string | null;
  teamEnabled: boolean;
}

export interface TeamRestoreTests {
  teamId: string;
  teamName: string;
  enabled: boolean;
  cron: string | null;
  canWrite: boolean;
  notice: boolean;
  nextRun: string | null;
  databases: RestoreTestSetting[];
}

/** The hub refuses anything more frequent: each test restores a whole database. */
export const TEST_MIN_HOURS = 12;

/** `auto` = nothing set here: the team's time for a database, the spread weekly default for a team. */
export type TestFrequency = "auto" | "daily" | "weekly" | "monthly" | "hours" | "custom";
export interface TestTime {
  frequency: TestFrequency;
  /** 0 = Sunday, as in cron */
  weekday: string;
  time: string;
  hours: string;
  cron: string;
}

const BLANK: TestTime = { frequency: "auto", weekday: "0", time: "03:00", hours: "24", cron: "" };
const two = (n: string) => n.padStart(2, "0");

export function testTimeFrom(cron: string | null, intervalHours: number | null = null): TestTime {
  if (!cron) return intervalHours ? { ...BLANK, frequency: "hours", hours: String(intervalHours) } : BLANK;
  const m = /^(\d{1,2}) (\d{1,2}) (\*|1) \* (\*|[0-6])$/.exec(cron.trim());
  if (!m || (m[3] !== "*" && m[4] !== "*") || Number(m[1]) > 59 || Number(m[2]) > 23) return { ...BLANK, frequency: "custom", cron };
  return { ...BLANK, cron, time: `${two(m[2])}:${two(m[1])}`, frequency: m[3] === "1" ? "monthly" : m[4] === "*" ? "daily" : "weekly", weekday: m[4] === "*" ? "0" : m[4] };
}

/** The wire fields, or null while the form does not say a whole time yet. */
export function testTimeFields(v: TestTime, minHours = TEST_MIN_HOURS): { cron: string | null; intervalHours?: number } | null {
  if (v.frequency === "auto") return { cron: null };
  if (v.frequency === "hours") {
    const h = Math.floor(Number(v.hours));
    return h >= minHours && h <= 720 ? { cron: null, intervalHours: h } : null;
  }
  if (v.frequency === "custom") return v.cron.trim() ? { cron: v.cron.trim() } : null;
  const t = /^(\d{2}):(\d{2})$/.exec(v.time);
  if (!t) return null;
  const at = `${Number(t[2])} ${Number(t[1])}`;
  return { cron: v.frequency === "daily" ? `${at} * * *` : v.frequency === "weekly" ? `${at} * * ${v.weekday}` : `${at} 1 * *` };
}

/** `skipped` never started and `interrupted` never came back: neither says anything about the backup. */
export interface RestoreTestRun {
  id: string;
  result: "running" | "passed" | "failed" | "skipped" | "interrupted";
  reason: string | null;
  needBytes: number | null;
  freeBytes: number | null;
  startedAt: string;
  durationMs: number | null;
  backupId: string | null;
  scheduled: boolean;
}

export interface RestoreTestStep {
  key: "start" | "restore" | "check" | "remove";
  state: "done" | "failed" | "running" | "pending" | "unknown" | "none";
  ms: number | null;
}

export interface RestoreTestDetail extends RestoreTestRun {
  database: { id: string; name: string; engine: string };
  serverOnline: boolean;
  backup: { id: string; filename: string; sizeBytes: string | null; createdAt: string; place: "local" | "remote" | "removed"; destination: string | null } | null;
  steps: RestoreTestStep[];
  checked: { compared: boolean; databases: number | null; tables: number | null } | null;
  canWrite: boolean;
  output: string | null;
}
