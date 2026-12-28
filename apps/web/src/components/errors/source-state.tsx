"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { STATE_COLOR, type ErrorSource } from "../../lib/app-errors";
import { teamAllows } from "../../lib/team-scope";
import { useTeamScope } from "../team-scope";
import { StatusPill } from "../ui";

/** Whether to offer changing this source: who may see an app's errors may, for a connected service its own team has to let them. */
export function useMayChange(source: ErrorSource): boolean {
  const { data } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const team = data?.find((x) => x.id === source.teamId);
  return source.appId !== null || !team || teamAllows(team, "integrations");
}

/** Whether to offer connecting a service: one team in view has to allow both. Teams that are not read yet say nothing. */
export function useMayConnect(): boolean {
  const { teamId } = useTeamScope();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const own = teams.filter((x) => x.id === teamId);
  const shown = own.length ? own : teams;
  return !shown.length || shown.some((x) => teamAllows(x, "integrations") && teamAllows(x, "apps:config"));
}

export function SourceState({ source }: { source: ErrorSource }) {
  const t = useT();
  return <StatusPill label={t(`appErrors.state.${source.state}`)} color={STATE_COLOR[source.state]} busy={source.state === "waiting" && source.appId === null} />;
}

/** Above the list: a source that brings nothing makes the list look better than things are. */
export function SourceNotices({ sources }: { sources: readonly ErrorSource[] }) {
  const t = useT();
  const bad = sources.filter((s) => s.state === "failing" || s.state === "stale");
  if (!bad.length) return null;
  return (
    <ul style={{ listStyle: "none", margin: "0 0 14px", padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
      {bad.map((s) => (
        <li key={s.id} role="status" style={{ fontSize: 13, color: s.state === "failing" ? "var(--c-r)" : "var(--c-am)", overflowWrap: "anywhere" }}>
          <Link className="tg-link" href={`/errors/sources/${s.id}`}>{s.name}</Link>: {t(s.failure ? `appErrors.failure.${s.failure}` : "appErrors.staleNote")}
        </li>
      ))}
    </ul>
  );
}
