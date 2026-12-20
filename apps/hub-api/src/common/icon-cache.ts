/**
 * How long a browser keeps an icon. Icon URLs carry `?v=<iconUpdatedAt>` (the web's *IconUrl helpers), so a request whose `v` is the icon's
 * current version can be kept for a year: a new icon gets a new URL. Any other request (no `v`, an old one) gets the short lifetime, so a stale
 * link never pins an old picture.
 */
export function iconCacheControl(requested: string | undefined, version: string | null): string {
  return version !== null && requested === version ? "private, max-age=31536000, immutable" : "private, max-age=60";
}

/** The part of a response this needs (express's Response has it). */
export interface HeaderSink {
  setHeader(name: string, value: string): unknown;
}
