/**
 * A boolean query-string flag. "1", "true", "yes" and "on" (any case) are on; anything else, or no value, is off.
 * One rule for every endpoint, so `?keepVolume=true` and `?keepVolume=1` mean the same thing: a caller that picks the
 * other spelling must never get the opposite of what it asked for (a kept volume deleted, a VM kept).
 */
export function queryFlag(v: string | undefined | null): boolean {
  return typeof v === "string" && /^(1|true|yes|on)$/i.test(v.trim());
}
