import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { formatClock, formatDate, formatDateTime, formatMedium, formatUtc, formatUtcDay, formatWithOptions, withUtc } from "./format-time";
import { resolveTimeZone, setCurrentTimeZone } from "./time-zone";
import { KEYS } from "./appearance";

const T = Date.UTC(2026, 10, 15, 14, 5, 9);

afterEach(() => {
  setCurrentTimeZone(null);
  localStorage.clear();
});

describe("format-time", () => {
  it("formatUtc renders the instant in UTC", () => {
    expect(formatUtc(T)).toBe("2026-11-15 14:05 UTC");
    expect(formatUtc(T, { seconds: true })).toBe("2026-11-15 14:05:09 UTC");
    expect(formatUtc(new Date(T).toISOString(), { dateOnly: true })).toBe("2026-11-15 UTC");
    expect(formatUtc("not a date")).toBe("");
    expect([formatUtcDay(T), formatUtcDay("not a date")]).toEqual(["2026-11-15", ""]);
  });

  it("withUtc only suffixes in localUtc mode", () => {
    expect(withUtc("14:05", T, "local")).toBe("14:05");
    expect(withUtc("14:05", T, "localUtc")).toBe("14:05 · 2026-11-15 14:05 UTC");
    expect(withUtc("x", "bad", "localUtc")).toBe("x");
  });
});

describe("formatters follow the effective time zone", () => {
  it("renders the same instant on each zone's clock", () => {
    setCurrentTimeZone("Europe/Istanbul"); // UTC+3 in November
    expect(formatClock(T, "local")).toMatch(/^0?5:05:09 PM$|^17:05:09$/);
    expect(formatDate(T, "local")).toMatch(/11\/15\/2026|15\/11\/2026|2026-11-15/);
    setCurrentTimeZone("Asia/Tokyo"); // UTC+9 -> 23:05 on the 15th
    expect(formatClock(T, "local")).toMatch(/^0?11:05:09 PM$|^23:05:09$/);
    setCurrentTimeZone("America/Los_Angeles"); // UTC-8 -> 06:05
    expect(formatClock(T, "local")).toMatch(/^0?6:05:09 AM$|^06:05:09$/);
  });

  it("moves the calendar day across midnight", () => {
    const lateUtc = Date.UTC(2026, 10, 15, 22, 30, 0);
    expect(formatDate(lateUtc, "local", "UTC")).toMatch(/15/);
    expect(formatDate(lateUtc, "local", "Asia/Tokyo")).toMatch(/16/); // 07:30 next day
  });

  it("an explicit zone wins over the current one; a bad zone falls back to it", () => {
    setCurrentTimeZone("Asia/Tokyo");
    expect(formatClock(T, "local", "UTC")).toMatch(/^0?2:05:09 PM$|^14:05:09$/);
    expect(formatClock(T, "local", "Not/AZone")).toBe(formatClock(T, "local", "Asia/Tokyo"));
  });

  it("falls back user -> hub -> browser, then UTC", () => {
    setCurrentTimeZone(resolveTimeZone("Asia/Tokyo", "Europe/Istanbul", "America/New_York"));
    expect(formatClock(T, "local")).toBe(formatClock(T, "local", "Asia/Tokyo"));
    setCurrentTimeZone(resolveTimeZone(null, "Europe/Istanbul", "America/New_York"));
    expect(formatClock(T, "local")).toBe(formatClock(T, "local", "Europe/Istanbul"));
    setCurrentTimeZone(resolveTimeZone(null, null, "America/New_York"));
    expect(formatClock(T, "local")).toBe(formatClock(T, "local", "America/New_York"));
    setCurrentTimeZone(null); // nothing set from the hub: the browser's own zone
    expect(formatClock(T, "local")).toBe(new Date(T).toLocaleTimeString());
  });

  it("formatDateTime is date + time on the zone's clock", () => {
    expect(formatDateTime(T, "local", "UTC")).toBe(new Date(T).toLocaleString(undefined, { timeZone: "UTC" }));
    expect(formatDateTime(T, "local", "Asia/Tokyo")).toBe(new Date(T).toLocaleString(undefined, { timeZone: "Asia/Tokyo" }));
  });

  it("formatMedium is a sentence-friendly date and time without seconds", () => {
    expect(formatMedium(T, "local", "UTC")).toBe(new Date(T).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }));
    expect(formatMedium("2026-12-01T03:23:34.634Z", "local", "Asia/Tokyo")).not.toMatch(/T03:23|Z$/);
  });

  it("formatWithOptions applies any Intl shape in the zone", () => {
    expect(formatWithOptions(T, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, "Asia/Tokyo")).toBe("23:05");
  });

  it("an invalid date renders a dash instead of throwing", () => {
    for (const fn of [formatDateTime, formatClock, formatDate, formatMedium]) expect(fn("not a date")).toBe("—");
  });
});

describe("the 'Your time + UTC' preference", () => {
  it("appends the UTC instant when stored, and an explicit mode wins over storage", () => {
    setCurrentTimeZone("Asia/Tokyo");
    expect(formatDateTime(T)).toBe(formatDateTime(T, "local"));
    localStorage.setItem(KEYS.chartTimes, "localUtc");
    expect(formatDateTime(T)).toBe(`${formatDateTime(T, "local")} · 2026-11-15 14:05:09 UTC`);
    expect(formatClock(T)).toContain("UTC");
    expect(formatDate(T)).toBe(`${formatDate(T, "local")} · 2026-11-15 UTC`);
    expect(formatDateTime(T, "local")).not.toContain("UTC");
  });

  it("does not repeat the clock when the zone shown already is UTC", () => {
    expect(formatDateTime(T, "localUtc", "UTC")).toBe(formatDateTime(T, "local", "UTC"));
  });
});

describe("raw ISO strings from the hub", () => {
  let iso: string;
  beforeEach(() => {
    iso = "2026-12-01T03:23:34.634Z";
  });
  it("never show up as ISO text in a formatted sentence", () => {
    setCurrentTimeZone("Europe/Istanbul");
    const out = formatMedium(iso, "local");
    expect(out).not.toContain("2026-12-01T");
    expect(out).toMatch(/6:23/); // 03:23 UTC is 06:23 in Istanbul
  });
});
