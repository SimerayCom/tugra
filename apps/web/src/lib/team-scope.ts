import type { Role, TeamPermission } from "./types";

/** Filter cross-team items to the active team scope (null = all teams). */
export function scopeByTeam<T extends { teamId: string }>(items: T[], teamId: string | null): T[] {
  return teamId ? items.filter((i) => i.teamId === teamId) : items;
}

/** The name of the team the global scope is on, or null when it shows all teams (or the scoped team is not in the list). */
export function scopeTeamName(teams: { id: string; name: string }[], scope: string | null): string | null {
  return scope ? (teams.find((tm) => tm.id === scope)?.name ?? null) : null;
}

/**
 * Seed a create-form's target team from the global scope. The global scope is a
 * *filter* (can be null = all teams), but creating something needs a concrete
 * team — so fall back to the first team when the scope is null or stale.
 */
export function defaultTeamId(scope: string | null, teams: { id: string }[]): string {
  return scope && teams.some((t) => t.id === scope) ? scope : (teams[0]?.id ?? "");
}

type Access = { id: string; role?: Role; permissions?: TeamPermission[] };

/** Whether the caller holds this permission in the team. An older hub sends no permissions: then only a plain Viewer is known to have none. */
export const teamAllows = (team: Omit<Access, "id">, permission: TeamPermission): boolean => (team.permissions ? team.permissions.includes(permission) : team.role !== "VIEWER");

/**
 * Whether to offer something that needs this permission: the team in scope grants it, or any team when all are shown. Only a known "no"
 * hides it (teams not read yet say nothing), and the hub refuses what is not allowed either way.
 */
export function scopeAllows(scope: string | null, teams: Access[], permission: TeamPermission): boolean {
  const shown = teams.some((t) => t.id === scope) ? teams.filter((t) => t.id === scope) : teams;
  return !shown.length || shown.some((t) => teamAllows(t, permission));
}
