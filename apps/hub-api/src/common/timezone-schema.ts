import { z } from "zod";
import { isValidIana } from "./timezone";

/** Canonical IANA spelling of `value` ("america/new_york" -> "America/New_York"), or null when it is not a zone name. */
export function canonicalTimezone(value: string): string | null {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value) || !isValidIana(value)) return null;
  return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
}

/** An IANA time zone name ("Europe/Istanbul"), normalised to its canonical spelling. Anything else is a 400. */
export const TimezoneSchema = z
  .string()
  .trim()
  .max(64)
  .refine((v) => canonicalTimezone(v) !== null, { message: "must be an IANA time zone name such as Europe/Istanbul" })
  .transform((v) => canonicalTimezone(v) as string);
