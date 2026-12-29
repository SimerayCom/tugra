/**
 * When a planned maintenance window is on. PURE. A weekly window is kept as wall-clock time in its zone, so it stays at the same hour when the
 * clocks change; its length is real time.
 */
export interface WindowTimes {
  startsAt: Date;
  endsAt: Date | null;
  /** 1 = Monday ... 7 = Sunday; empty = once, from startsAt to endsAt. */
  weekdays: number[];
  startTime: string | null;
  durationMin: number | null;
  timezone: string | null;
}
export interface Span {
  start: Date;
  end: Date;
}

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** The longest a weekly window may take: until it would begin again. */
export const MAX_WEEKLY_MIN = 7 * 24 * 60;
/** Longer than this is not maintenance: it would hide real outages. */
export const MAX_ONCE_MS = 31 * DAY;

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();
function wallOf(at: number, tz: string): Wall {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (formats.size > 200) formats.clear();
    formats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute) };
}

const asUtc = (w: Wall): number => Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);

/** The instant at which the clocks of `tz` show `w`. A time the clocks skip in spring is the moment they skip it (an hour later on the wall). */
export function instantOf(w: Wall, tz: string): number {
  const want = asUtc(w);
  const offset = (at: number) => asUtc(wallOf(at, tz)) - Math.floor(at / MIN) * MIN;
  // the offset a day before and a day after are the only two it can be; of a time that comes twice in autumn, the first
  for (const o of [offset(want - DAY), offset(want + DAY)]) if (asUtc(wallOf(want - o, tz)) === want) return want - o;
  return want - offset(want - DAY);
}

/** The start of the weekly window on each local day from `fromDay` to `toDay` days around `now`, in order. */
function starts(w: WindowTimes, now: number, fromDay: number, toDay: number): number[] {
  const tz = w.timezone ?? "UTC";
  const [h, mi] = (w.startTime ?? "00:00").split(":").map(Number);
  const today = wallOf(now, tz);
  const out: number[] = [];
  for (let i = fromDay; i <= toDay; i++) {
    const day = new Date(Date.UTC(today.y, today.mo - 1, today.d + i));
    if (!w.weekdays.includes(day.getUTCDay() || 7)) continue;
    const at = instantOf({ y: day.getUTCFullYear(), mo: day.getUTCMonth() + 1, d: day.getUTCDate(), h, mi }, tz);
    if (at < w.startsAt.getTime() || (w.endsAt && at >= w.endsAt.getTime())) continue;
    out.push(at);
  }
  return out;
}

/** The span that is on at `now`: from its start (included) to its end (not included). Weekly spans that touch are one. */
export function spanAt(w: WindowTimes, now: Date): Span | null {
  const t = now.getTime();
  if (!w.weekdays.length) return w.endsAt && t >= w.startsAt.getTime() && t < w.endsAt.getTime() ? { start: w.startsAt, end: w.endsAt } : null;
  const length = (w.durationMin ?? 0) * MIN;
  const all = starts(w, t, -Math.ceil(length / DAY) - 1, 8);
  let from: number | null = null;
  let to = 0;
  for (const at of all) {
    if (from === null ? at <= t && t < at + length : at <= to) {
      from ??= at;
      to = Math.max(to, at + length);
    }
  }
  return from === null ? null : { start: new Date(from), end: new Date(to) };
}

/** The next span that has not begun yet, or null when there is none. */
export function nextSpan(w: WindowTimes, now: Date): Span | null {
  const t = now.getTime();
  if (!w.weekdays.length) return w.endsAt && w.startsAt.getTime() > t ? { start: w.startsAt, end: w.endsAt } : null;
  // a window that is to begin in the future is looked at from there
  const from = Math.max(t, w.startsAt.getTime());
  const at = starts(w, from, 0, 8).find((x) => x > t);
  return at === undefined ? null : { start: new Date(at), end: new Date(at + (w.durationMin ?? 0) * MIN) };
}
