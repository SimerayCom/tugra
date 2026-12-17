import { CLOUDFLARE_ALLOWLIST_ENTRY } from "@tugra/shared/dist/origin-lock";

/**
 * The IP allowlist the domain options form saves: the Cloudflare entry first when the lock is on, then the typed
 * addresses and CIDRs (one per line, blanks dropped). A `cloudflare` line typed into the list counts as the lock
 * and is saved once.
 */
export function allowlistToSave(cloudflareLock: boolean, text: string): string[] {
  const typed = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const lock = cloudflareLock || typed.includes(CLOUDFLARE_ALLOWLIST_ENTRY);
  const rest = typed.filter((e) => e !== CLOUDFLARE_ALLOWLIST_ENTRY);
  return lock ? [CLOUDFLARE_ALLOWLIST_ENTRY, ...rest] : rest;
}
