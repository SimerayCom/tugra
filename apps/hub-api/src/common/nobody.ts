/** The IP allow-list that lets no visitor in: what an import sets on an app whose access gate it could not carry. */
export const NOBODY = "127.0.0.1/32";

/** Whether an app's IP allow-list lets no visitor in (every entry is the server itself). */
export function closedToVisitors(ipAllowlist: readonly string[] | null | undefined): boolean {
  return !!ipAllowlist?.length && ipAllowlist.every((e) => e.trim() === NOBODY || e.trim() === "127.0.0.1");
}
