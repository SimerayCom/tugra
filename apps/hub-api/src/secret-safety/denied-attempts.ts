import { noteCounted } from "../audit/counted-entries";

/** An API token was used for something it may not do. */
export interface DeniedAttempt {
  userId: string;
  tokenId?: string | null;
  surface: "api" | "mcp";
  reason: "scope" | "project_limit" | "address" | "api_off";
  /** What was tried, in the hub's own words: a tool of the catalog or a route pattern. Never text from the request. */
  what: string;
  /** The scopes it would have needed. */
  needs?: readonly string[];
  ip?: string | null;
  teamId?: string | null;
}

/** The route of a request as it was declared (`GET /api/v1/apps/:id/env`): the pattern, never the address that was asked for. */
export function routeOf(req: { method?: unknown; route?: { path?: unknown } }): string {
  const path = req.route?.path;
  return `${String(req.method ?? "GET").toUpperCase()} ${typeof path === "string" ? path : "?"}`;
}

/** All refused attempts of one token within an hour are one audit row; what was tried is counted inside it. The answer to the caller does not change. */
export function noteDenied(a: DeniedAttempt): void {
  noteCounted({
    actor: a.userId,
    action: "api_token.denied",
    target: a.tokenId ?? null,
    teamId: a.teamId ?? null,
    tokenId: a.tokenId ?? null,
    meta: { ...(a.ip ? { ip: a.ip } : {}) },
    tally: { name: "attempts", key: `${a.surface} ${a.what} · ${a.reason}${a.needs?.length ? ` (${[...a.needs].sort().join(", ")})` : ""}` },
  });
}
