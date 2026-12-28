import { formatWithOptions } from "./format-time";

/** 1 = Monday ... 7 = Sunday, as the hub counts them. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** The short name of a weekday in the reader's language (1 January 2024 was a Monday). */
export function weekdayName(day: number): string {
  return formatWithOptions(Date.UTC(2024, 0, day, 12), { weekday: "short" }, "UTC");
}

/** Minutes from one "HH:MM" to the next time the clock shows the other: "23:00" to "01:00" is two hours, a time to itself a whole day. */
export function minutesBetween(from: string, until: string): number {
  const min = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  return (min(until) - min(from) + 1440) % 1440 || 1440;
}
