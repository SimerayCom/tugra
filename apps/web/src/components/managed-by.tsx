"use client";

import type { MoveOffStatusView, TakeoverView } from "@tugra/shared";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { appSigns, isMovingStatus, type ManagedSign } from "../lib/managed-by";
import { TemplateLogo } from "../lib/template-icons";
import type { Application, Team } from "../lib/types";

/** Who manages something that another panel has a hand in: its logo and a short line. */
export function ManagedBySign({ sign }: { sign: ManagedSign }) {
  const t = useT();
  const moving = sign === "moving";
  return (
    <span
      data-testid="managed-by"
      title={moving ? t("apps.movingFromCoolifyHint") : undefined}
      style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "1px 7px 1px 4px", borderRadius: 6, background: "var(--c-el)", color: moving ? "var(--c-run)" : "var(--c-tx2)", fontSize: 12, fontWeight: 500, lineHeight: "18px", whiteSpace: "nowrap", flexShrink: 0 }}
    >
      <span aria-hidden style={{ display: "inline-flex" }}><TemplateLogo slug="coolify" name="Coolify" size={14} /></span>
      {t(moving ? "apps.movingFromCoolify" : "apps.managedByCoolify")}
    </span>
  );
}

const leads = (role: string | undefined) => role === "OWNER" || role === "ADMIN";

/** A takeover that still changes by itself or by the next step; a finished, failed or given back one is not asked for again. */
const isRunning = (status: string) => status === "PLANNED" || status === "GIVING_BACK" || isMovingStatus(status);

// The same query the move screens use: the hub answers it to a team's owner or admin only.
// It is asked again on a timer only while a takeover is unfinished, so a team without Coolify is read once per visit.
const moveStatus = (teamId: string) => ({
  queryKey: ["coolify-move", teamId],
  queryFn: () => api.coolifyMoveStatus(teamId),
  staleTime: 15_000,
  refetchInterval: (q: { state: { data?: MoveOffStatusView } }) => (q.state.data?.servers.some((s) => isRunning(s.takeover)) ? 30_000 : false as const),
  retry: false,
});

/**
 * The sign of each listed app whose server has an unfinished takeover from Coolify. One status read per team the user leads, and the
 * takeovers only of the servers that status names, so a fleet with no move asks nothing per server.
 */
export function useAppSigns(apps: Application[], teams: Team[]): Map<string, ManagedSign> {
  const teamIds = [...new Set(apps.map((a) => a.teamId))].filter((id) => leads(teams.find((tm) => tm.id === id)?.role)).sort();
  const statuses = useQueries({ queries: teamIds.map(moveStatus) });
  const listed = new Set(apps.map((a) => a.serverId));
  const serverIds = statuses
    .flatMap((q) => q.data?.servers ?? [])
    .filter((s) => s.takeover !== "none" && s.takeover !== "VERIFIED" && listed.has(s.serverId))
    .map((s) => s.serverId);
  const takeovers = useQueries({
    queries: serverIds.map((id) => ({ queryKey: ["coolify-inplace", id], queryFn: () => api.listInPlace(id), staleTime: 15_000, refetchInterval: (q: { state: { data?: TakeoverView[] } }) => (isRunning(q.state.data?.[0]?.status ?? "") ? 30_000 : (false as const)), retry: false })),
  });
  return new Map(takeovers.flatMap((q) => [...appSigns(q.data ?? [])]));
}

/** "Coolify → Tugra" on a server while its move is running. */
export function ServerMoveSign({ serverId, teamId, role }: { serverId: string; teamId: string; role: string | undefined }) {
  const q = useQuery({ ...moveStatus(teamId), enabled: leads(role) });
  const row = q.data?.servers.find((s) => s.serverId === serverId);
  return row && isMovingStatus(row.takeover) ? <ManagedBySign sign="moving" /> : null;
}
