/** The header a long request carries so its progress can be read while it runs (GET /run-progress/:key). */
export const RUN_KEY_HEADER = "x-run-key";

/** A UUID of our own making. `crypto.randomUUID` is missing on a panel opened over plain http, `getRandomValues` is not. */
export function newRunKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The request options of a followed run; none without a key. */
export const followedBy = (key?: string): { headers?: Record<string, string> } => (key ? { headers: { [RUN_KEY_HEADER]: key } } : {});
