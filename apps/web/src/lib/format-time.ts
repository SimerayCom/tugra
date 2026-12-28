import { readChartTimes, type ChartTimes } from "./appearance";
import { dateLocale } from "./format";
import { currentTimeZone, isValidTimeZone, zoneFormatter } from "./time-zone";

/**
 * Timestamp formatting for everything the panel shows. Every formatter renders in the effective time zone (the
 * user's own, else the hub's default, else the browser's — see lib/time-zone.ts) and honours Settings → Appearance →
 * "Chart times": "Your time" shows only that zone; "Your time + UTC" appends the same instant in UTC. `mode`
 * defaults to the stored preference; pass it explicitly from a render that already subscribed via useAppearance()
 * so the output follows live changes. `zone` defaults to the effective zone.
 */

type Input = number | string | Date;

const NONE = "—";

function toDate(ts: Input): Date {
  return ts instanceof Date ? ts : new Date(ts);
}

function valid(d: Date): boolean {
  return !Number.isNaN(d.getTime());
}

const zoneOr = (zone?: string): string => (zone && isValidTimeZone(zone) ? zone : currentTimeZone());

/** The instant in UTC: "2026-11-15 14:05 UTC" (seconds when asked). Empty string for an invalid date. */
export function formatUtc(ts: Input, opts: { seconds?: boolean; dateOnly?: boolean } = {}): string {
  const d = toDate(ts);
  if (!valid(d)) return "";
  const iso = d.toISOString(); // 2026-11-15T14:05:09.000Z
  const date = iso.slice(0, 10);
  if (opts.dateOnly) return `${date} UTC`;
  return `${date} ${iso.slice(11, opts.seconds ? 19 : 16)} UTC`;
}

/** The UTC calendar day alone: "2026-11-15". Empty string for an invalid date. */
export function formatUtcDay(ts: Input): string {
  const d = toDate(ts);
  return valid(d) ? d.toISOString().slice(0, 10) : "";
}

/** `local` plus ` · <utc>` when the preference asks for UTC too. */
export function withUtc(local: string, ts: Input, mode: ChartTimes, opts: { seconds?: boolean; dateOnly?: boolean } = {}): string {
  if (mode !== "localUtc") return local;
  const utc = formatUtc(ts, opts);
  return utc ? `${local} · ${utc}` : local;
}

/** withUtc, except when the zone shown already is UTC (a second copy of the same clock adds nothing). */
function withUtcIn(local: string, ts: Input, mode: ChartTimes, zone: string | undefined, opts: { seconds?: boolean; dateOnly?: boolean } = {}): string {
  return zoneOr(zone) === "UTC" ? local : withUtc(local, ts, mode, opts);
}

/** Any Intl format of the instant in the effective zone (charts, one-off shapes). "—" for an invalid date. */
export function formatWithOptions(ts: Input, opts: Intl.DateTimeFormatOptions, zone?: string): string {
  const d = toDate(ts);
  return valid(d) ? zoneFormatter(zoneOr(zone), opts, dateLocale()).format(d) : NONE;
}

const DATE_PART: Intl.DateTimeFormatOptions = { year: "numeric", month: "numeric", day: "numeric" };
const TIME_PART: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "numeric", second: "numeric" };

/** Full date + time ("12/1/2026, 6:06:18 AM"), with the UTC suffix when enabled. */
export function formatDateTime(ts: Input, mode: ChartTimes = readChartTimes(), zone?: string): string {
  if (!valid(toDate(ts))) return NONE;
  return withUtcIn(formatWithOptions(ts, { ...DATE_PART, ...TIME_PART }, zone), ts, mode, zone, { seconds: true });
}

/** Clock time only ("6:06:18 AM"), with the UTC suffix when enabled. */
export function formatClock(ts: Input, mode: ChartTimes = readChartTimes(), zone?: string): string {
  if (!valid(toDate(ts))) return NONE;
  return withUtcIn(formatWithOptions(ts, TIME_PART, zone), ts, mode, zone, { seconds: true });
}

/** Calendar date only ("12/1/2026"), with the UTC date when enabled. */
export function formatDate(ts: Input, mode: ChartTimes = readChartTimes(), zone?: string): string {
  if (!valid(toDate(ts))) return NONE;
  return withUtcIn(formatWithOptions(ts, DATE_PART, zone), ts, mode, zone, { dateOnly: true });
}

/** Sentence-friendly date + time without seconds ("Dec 1, 2026, 6:06 AM"), with the UTC suffix when enabled. */
export function formatMedium(ts: Input, mode: ChartTimes = readChartTimes(), zone?: string): string {
  if (!valid(toDate(ts))) return NONE;
  return withUtcIn(formatWithOptions(ts, { dateStyle: "medium", timeStyle: "short" }, zone), ts, mode, zone);
}
