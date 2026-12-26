import type { DashboardDiskForecastRow, MetricsSample, Monitor } from "./types";

/** What the levels are when a server has no disk monitor yet (the hub makes one with the same numbers). */
export const DEFAULT_WARN_PCT = 80;
export const DEFAULT_CRITICAL_PCT = 90;
/** The least a build limit can be: 1 GB (the hub always leaves a build 768 MiB). */
export const MIN_BUILD_GB = 1;

export type RoomLevel = "ok" | "warn" | "crit";

const num = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) ? n : null);

/** The disk monitor the card edits: the one Tugra made for the server, else the first one watching its disk. */
export function diskMonitorOf(monitors: Monitor[], serverId: string): Monitor | null {
  const mine = monitors.filter((m) => m.serverId === serverId && m.metric === "DISK");
  return mine.find((m) => m.auto) ?? mine[0] ?? null;
}

export interface Room {
  used: number;
  free: number;
  pct: number;
}

/** Used, free and percent of a pair of readings, or null when the server did not report it. */
export function roomOf(used: unknown, total: unknown): Room | null {
  const u = num(used);
  const t = num(total);
  if (u === null || t === null || t <= 0) return null;
  return { used: u, free: Math.max(0, t - u), pct: Math.round((u / t) * 100) };
}

/** Swap: a reading, `none` when the server has none, `unknown` when its agent does not report it (an old one). */
export function swapOf(s: MetricsSample): Room | "none" | "unknown" {
  if (num(s.swapTotal) === null) return "unknown";
  return roomOf(s.swapUsed, s.swapTotal) ?? "none";
}

export function levelOf(pct: number, warnPct: number | null, criticalPct: number): RoomLevel {
  return pct >= criticalPct ? "crit" : warnPct !== null && pct >= warnPct ? "warn" : "ok";
}

export type Forecast = { kind: "collecting" } | { kind: "steady" } | { kind: "days"; days: number };

/** What the disk forecast says about one server, or null when it says nothing (no row for it). */
export function forecastOf(rows: DashboardDiskForecastRow[] | undefined, serverId: string): Forecast | null {
  const row = rows?.find((r) => r.serverId === serverId);
  if (!row) return null;
  if (row.growthBytesPerDay === null) return { kind: "collecting" };
  return row.daysToFull === null ? { kind: "steady" } : { kind: "days", days: Math.floor(row.daysToFull) };
}

export interface RoomDraft {
  warn: string;
  critical: string;
  channelIds: string[];
  buildMode: "auto" | "fixed";
  buildGb: string;
}

export function draftOf(m: Monitor | null, buildMemoryLimitMb: number | null | undefined): RoomDraft {
  return {
    warn: String((m ? m.warnPct : DEFAULT_WARN_PCT) ?? ""),
    critical: String(m?.thresholdPct ?? DEFAULT_CRITICAL_PCT),
    channelIds: m?.channelIds ?? [],
    buildMode: buildMemoryLimitMb == null ? "auto" : "fixed",
    buildGb: buildMemoryLimitMb == null ? "" : String(Math.round((buildMemoryLimitMb / 1024) * 100) / 100),
  };
}

export type RoomError = "warnRange" | "criticalRange" | "warnBelow" | "buildMin";

/** The first thing wrong with the draft, or null. An empty warning level means no warning. */
export function draftError(d: RoomDraft): RoomError | null {
  const whole = (v: string, max: number) => /^\d{1,3}$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= max;
  if (!whole(d.critical, 100)) return "criticalRange";
  if (d.warn.trim() !== "") {
    if (!whole(d.warn, 99)) return "warnRange";
    if (Number(d.warn) >= Number(d.critical)) return "warnBelow";
  }
  if (d.buildMode === "fixed" && !(Number(d.buildGb) >= MIN_BUILD_GB && Number(d.buildGb) <= 1024)) return "buildMin";
  return null;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
export const alertInput = (d: RoomDraft) => ({ warnPct: d.warn.trim() === "" ? null : Number(d.warn), thresholdPct: Number(d.critical), channelIds: d.channelIds });
/** Only what was changed: a save of the levels must not write back a channel list someone else changed meanwhile. */
export function alertChanges(d: RoomDraft, saved: RoomDraft): Partial<ReturnType<typeof alertInput>> {
  const { channelIds, ...levels } = alertInput(d);
  return { ...(d.warn.trim() !== saved.warn || d.critical.trim() !== saved.critical ? levels : {}), ...(sameSet(d.channelIds, saved.channelIds) ? {} : { channelIds }) };
}
export const buildLimitInput = (d: RoomDraft): number | null => (d.buildMode === "auto" ? null : Math.round(Number(d.buildGb) * 1024));

export const alertChanged = (a: RoomDraft, b: RoomDraft): boolean => a.warn.trim() !== b.warn || a.critical.trim() !== b.critical || !sameSet(a.channelIds, b.channelIds);
export const buildChanged = (a: RoomDraft, b: RoomDraft): boolean => a.buildMode !== b.buildMode || (a.buildMode === "fixed" && Number(a.buildGb) !== Number(b.buildGb));
