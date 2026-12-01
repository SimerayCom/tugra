/**
 * The one place that knows which time zone the panel shows times in. The effective zone is the signed-in user's own
 * choice, else the hub-wide default chosen at install, else the browser's zone (UTC when even that is unknown).
 * `setCurrentTimeZone` is fed by TimeZoneProvider (components/time-zone.tsx) from the hub's "me" response; plain
 * (non-React) formatters read it back through `currentTimeZone()`.
 */

/** The browser's own IANA zone, "UTC" when it cannot say. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const validCache = new Map<string, boolean>();

/** True for a zone name this browser can format with (offset strings like "+03:00" are not names). */
export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone.trim()) return false;
  const hit = validCache.get(zone);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    ok = !/^[+-]/.test(zone);
  } catch {
    ok = false;
  }
  validCache.set(zone, ok);
  return ok;
}

/** First usable zone of: the user's own, the hub default, the browser's. */
export function resolveTimeZone(own: string | null | undefined, hub: string | null | undefined, browser: string = browserTimeZone()): string {
  for (const z of [own, hub, browser]) if (isValidTimeZone(z)) return z;
  return "UTC";
}

let current: string | null = null;

/** Set (or with null clear) the zone non-React formatters use. An unusable value is ignored (cleared). */
export function setCurrentTimeZone(zone: string | null | undefined): void {
  current = isValidTimeZone(zone) ? zone : null;
}

/** The zone every formatter uses unless told otherwise: the one set from the hub, else the browser's. */
export function currentTimeZone(): string {
  return current ?? browserTimeZone();
}

/** A short fallback for browsers without Intl.supportedValuesOf (the picker still offers the common zones). */
const FALLBACK_ZONES = [
  "UTC", "Africa/Cairo", "Africa/Johannesburg", "Africa/Lagos", "America/Anchorage", "America/Argentina/Buenos_Aires", "America/Bogota",
  "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Mexico_City", "America/New_York", "America/Sao_Paulo", "America/Toronto",
  "Asia/Bangkok", "Asia/Dhaka", "Asia/Dubai", "Asia/Hong_Kong", "Asia/Jakarta", "Asia/Karachi", "Asia/Kolkata", "Asia/Seoul", "Asia/Shanghai",
  "Asia/Singapore", "Asia/Tehran", "Asia/Tokyo", "Australia/Sydney", "Europe/Amsterdam", "Europe/Berlin", "Europe/Istanbul", "Europe/London",
  "Europe/Madrid", "Europe/Moscow", "Europe/Paris", "Europe/Rome", "Pacific/Auckland", "Pacific/Honolulu",
];

/** Every IANA zone the browser knows (sorted), with UTC always present. */
export function listTimeZones(): string[] {
  let zones: string[] = [];
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof supported === "function") zones = supported("timeZone");
  } catch {
    zones = [];
  }
  if (zones.length === 0) zones = FALLBACK_ZONES;
  return zones.includes("UTC") ? zones : ["UTC", ...zones];
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** A cached Intl.DateTimeFormat (building one is slow and charts format hundreds of ticks). */
export function zoneFormatter(zone: string, opts: Intl.DateTimeFormatOptions, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? ""}|${zone}|${JSON.stringify(opts)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { ...opts, timeZone: zone });
    formatters.set(key, f);
    if (formatters.size > 200) formatters.delete(formatters.keys().next().value as string);
  }
  return f;
}

/** The wall-clock reading of `ms` in `zone`, expressed as if it were UTC (so `wall - ms` is the zone's offset). */
function wallAsUtc(ms: number, zone: string): number {
  const parts = zoneFormatter(zone, { hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }, "en-US").formatToParts(new Date(ms));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour") % 24, n("minute"), n("second"));
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The value an `<input type="datetime-local">` takes for this instant, read on the clock of `zone`. */
export function toZonedInputValue(d: Date, zone: string = currentTimeZone(), opts: { seconds?: boolean } = {}): string {
  const w = new Date(wallAsUtc(d.getTime(), zone));
  const base = `${w.getUTCFullYear()}-${pad(w.getUTCMonth() + 1)}-${pad(w.getUTCDate())}T${pad(w.getUTCHours())}:${pad(w.getUTCMinutes())}`;
  return opts.seconds ? `${base}:${pad(w.getUTCSeconds())}` : base;
}

/** A datetime-local value, read as wall time in `zone`, back to the instant it names; null when it is not a date. */
export function fromZonedInputValue(v: string, zone: string = currentTimeZone()): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  // Reject what Date.UTC would quietly roll over (month 13, hour 99, Feb 30).
  const check = new Date(wall);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || check.getUTCHours() !== h || check.getUTCMinutes() !== mi || check.getUTCSeconds() !== s) return null;
  // Two passes settle the offset across a DST change (the first guess may sit on the wrong side of the jump).
  let ms = wall - (wallAsUtc(wall, zone) - wall);
  ms = wall - (wallAsUtc(ms, zone) - ms);
  return new Date(ms);
}
