import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setActiveLocale } from "../i18n/active";
import en from "../i18n/locales/en";
import { fmtSeconds } from "./app-move";
import { formatDuration, formatSize } from "./backups";
import { fmtBytes, formatUptime } from "./fleet";
import { dateLocale, formatFixed, formatMoney, formatNumber, formatPercent, formatUnit } from "./format";
import { formatWithOptions } from "./format-time";
import { uptimeText } from "./monitors";
import { formatBytes } from "./update-review";

const TR = { common: { units: { day: "{n} gün", hour: "{n} sa", minute: "{n} dk", second: "{n} sn", ms: "{n} ms" } } };
const browser = (...tags: string[]) => vi.spyOn(window.navigator, "languages", "get").mockReturnValue(tags);
afterEach(() => {
  setActiveLocale("en", en);
  vi.restoreAllMocks();
});

describe("numbers", () => {
  it("in English are written as before", () => {
    expect(formatNumber(1234567)).toBe("1,234,567");
    expect(formatFixed(1234.56, 1)).toBe("1234.6");
    expect([formatPercent(12.4), formatPercent(12.34, 1)]).toEqual(["12%", "12.3%"]);
    expect([formatMoney(599, "EUR"), formatMoney(2400, "USD")]).toEqual(["€5.99", "$24"]);
    expect([formatUnit(3, "day"), formatUnit(420, "ms")]).toEqual(["3d", "420 ms"]);
    expect([fmtSeconds(45), fmtSeconds(200), fmtSeconds(180), fmtSeconds(7500), fmtSeconds(7200)]).toEqual(["45s", "3m 20s", "3m", "2h 5m", "2h"]);
  });

  it("follow the language of the panel", () => {
    setActiveLocale("tr", TR);
    expect(formatNumber(1234567)).toBe("1.234.567");
    expect(formatFixed(1234.56, 1)).toBe("1234,6");
    expect([formatPercent(12.4), formatPercent(12.34, 1)]).toEqual(["%12", "%12,3"]);
    expect(formatMoney(599, "EUR")).toBe("€5,99");
    expect(fmtBytes(1.5 * 2 ** 30)).toBe("1,5 GB");
    expect(formatUptime(90061)).toBe("1 gün 1 sa");
    expect([formatSize("1572864"), formatBytes(1.5 * 2 ** 30)]).toEqual(["1,5 MB", "1,5 GB"]);
    expect([formatDuration(420), formatDuration(42_000), formatDuration(200_000)]).toEqual(["420 ms", "42 sn", "3 dk 20 sn"]);
    expect([uptimeText(100), uptimeText(99.9)]).toEqual(["%100", "%99,90"]);
  });

  it("an unknown currency is written with its code", () => {
    expect(formatMoney(599, "??")).toBe("5.99 ??");
  });
});

describe("dates", () => {
  it("in English keep the form of the browser, in another language take that language", () => {
    browser("de-AT", "en");
    expect(dateLocale()).toBeUndefined();
    setActiveLocale("tr", TR);
    expect(dateLocale()).toBe("tr");
    browser("en", "tr-CY");
    expect(dateLocale()).toBe("tr-CY");
    expect(formatWithOptions("2026-12-01T06:00:00Z", { month: "long" }, "UTC")).toBe("Aralık");
  });
});

const root = join(__dirname, "..");
/** The source files (tests aside) that hold `pattern`, as paths under src/. */
const filesWith = (pattern: RegExp): string[] =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .filter((f) => pattern.test(readFileSync(join(root, f), "utf8")))
    .map((f) => relative(root, join(root, f)).split("\\").join("/"))
    .sort();

// A bare toLocaleString() or Intl formatter writes in the browser's language, next to texts in another one.
it("nothing else formats what it shows by itself", () => {
  const bare = /\.toLocale(String|DateString|TimeString)(\?\.)?\(|\bIntl\.(NumberFormat|DateTimeFormat|RelativeTimeFormat|ListFormat|DurationFormat)\s*\(/;
  expect(filesWith(bare)).toEqual(["lib/format.ts", "lib/time-zone.ts"]);
});

// A day or a minute cut out of an ISO stamp is written by lib/format-time.ts. The other three make day keys and file names.
it("nothing else cuts a date out of a timestamp", () => {
  const cut = /(toISOString\(\)|At!?|\biso)\??\.(slice|substring)\(0, ?(10|16|19)\)/;
  expect(filesWith(cut)).toEqual(["lib/app-errors.ts", "lib/format-time.ts", "lib/log-search.ts", "lib/recovery-codes-file.ts"]);
});
