/**
 * The size of one relayed part of a move (MOVE_PART_MIB): one definition for the env schema, the preflight, the image carry and the project
 * volume carry. Every part travels as ONE HTTP request through the hub's public origin, and a hub behind Cloudflare refuses a request body
 * over 100 MB with 413 before the hub ever sees it (3 Dec 2026: a 256 MiB part of a 1 GB image never reached the target, the move rolled
 * back). So the largest part stays under that limit with room to spare, whatever the env asks for.
 */
export const DEFAULT_PART_MIB = 64;
export const MIN_PART_MIB = 16;
export const MAX_PART_MIB = 90;

/** A configured MiB value clamped into [MIN, MAX]; a non-number (or NaN) is the default. */
export function clampPartMib(n: number): number {
  return Number.isFinite(n) ? Math.min(MAX_PART_MIB, Math.max(MIN_PART_MIB, Math.floor(n))) : DEFAULT_PART_MIB;
}

/** The default part size in bytes. */
export const DEFAULT_PART_BYTES = DEFAULT_PART_MIB * 1024 * 1024;
