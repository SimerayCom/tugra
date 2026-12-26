"use client";

import { useQuery } from "@tanstack/react-query";
import { useTeamScope } from "../components/team-scope";
import { api } from "../lib/api";
import { scopeAllows } from "../lib/team-scope";
import type { TeamPermission } from "../lib/types";

/** Whether to offer creating something here: the team in view (or one of them) lets the caller. See {@link scopeAllows}. */
export function useCan(permission: TeamPermission): boolean {
  const { teamId } = useTeamScope();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  return scopeAllows(teamId, teams, permission);
}
