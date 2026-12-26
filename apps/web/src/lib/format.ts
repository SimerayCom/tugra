import { activeLanguage, activeT } from "../i18n/active";

/**
 * Numbers, amounts and short spans in the language of the panel. The one place that decides which locale they are
 * written in; dates and times are in lib/format-time.ts and take theirs from dateLocale(). Nothing else in the panel
 * calls toLocaleString() or Intl for something it shows (format.test.ts looks for it).
 */

/** The locale of numbers and money. English is written the American way, whatever the browser is set to. */
const numberLocale = (): string => (activeLanguage() === "en" ? "en-US" : activeLanguage());

/**
 * The locale of dates and clocks. In English it is the browser's own (undefined), so a visitor from Europe keeps the
 * day in front of the month and the 24-hour clock. In another language it is that language, in the browser's regional
 * form when it has one.
 */
export function dateLocale(): string | undefined {
  const lang = activeLanguage();
  if (lang === "en") return undefined;
  const base = lang.split("-")[0];
  const own = typeof navigator === "undefined" ? undefined : navigator.languages?.find((l) => l.split("-")[0] === base);
  return own ?? lang;
}

const cache = new Map<string, Intl.NumberFormat>();
function numbers(opts: Intl.NumberFormatOptions = {}): Intl.NumberFormat {
  const key = `${numberLocale()}|${JSON.stringify(opts)}`;
  let f = cache.get(key);
  if (!f) cache.set(key, (f = new Intl.NumberFormat(numberLocale(), opts)));
  return f;
}

/** "1,234,567" */
export const formatNumber = (n: number): string => numbers().format(n);

/** A measured value with a fixed number of decimals and no thousands separator: "12.5". */
export function formatFixed(n: number, digits: number): string {
  const text = n.toFixed(digits);
  if (digits === 0 || activeLanguage() === "en") return text;
  const mark = numbers().formatToParts(1.5).find((p) => p.type === "decimal")?.value ?? ".";
  return mark === "." ? text : text.replace(".", mark);
}

/** A percentage given as 0..100: "12%", "%12", "12 %". */
export const formatPercent = (value: number, digits = 0): string =>
  activeLanguage() === "en" ? `${value.toFixed(digits)}%` : numbers({ style: "percent", useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value / 100);

/** An amount in minor units: "€5.99", "$24". Whole amounts drop the decimals. */
export function formatMoney(cents: number, currency: string): string {
  const digits = Math.abs(cents) % 100 === 0 ? 0 : 2;
  try {
    return numbers({ style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(cents / 100);
  } catch {
    return `${formatFixed(cents / 100, digits)} ${currency}`; // not a currency code this browser knows
  }
}

/** One part of a short span: "3d", "5m". The units are texts, because the browser's narrow ones mix up hours, minutes and seconds in some languages. */
export const formatUnit = (n: number, unit: "day" | "hour" | "minute" | "second" | "ms"): string => activeT(`common.units.${unit}`, { n });
