"use client";

import Link from "next/link";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useT } from "../../../i18n/provider";
import { useFleetTrend } from "../../../hooks/useFleetTrend";
import { ServerTable } from "../../../components/server-table";
import { SavedViewsBar } from "../../../components/saved-views-bar";
import { AgentFleetNotice } from "../../../components/agent-fleet-notice";
import { TagFilter, userTags } from "../../../components/tags";
import { Btn } from "../../../components/ui";
import { ErrorState } from "../../../components/error-state";
import { scopeByTeam, scopeTeamName } from "../../../lib/team-scope";
import { statusFromParam } from "../../../lib/fleet";
import { useTeamScope } from "../../../components/team-scope";
import type { ServerStatus } from "../../../lib/types";
import { SkeletonTable } from "../../../components/skeleton";
import { useToast } from "../../../components/toast";
import type { InFlightItem, ServerView } from "../../../lib/types";
import { HelpLink } from "../../../components/help-link";
import { useOptionalConfirm } from "../../../components/confirm";
import { cutRestoresText, heldFromError, heldSummary, inFlightLines, restoreIds, updateAnywayLabel } from "../../../lib/in-flight";
import { useCan } from "../../../hooks/useCan";

export default function ServersPage() {
  // useSearchParams needs a Suspense boundary for the static prerender.
  return (
    <Suspense fallback={<div style={{ padding: "var(--page-pad)" }}><SkeletonTable rows={6} /></div>}>
      <ServersPageInner />
    </Suspense>
  );
}

function ServersPageInner() {
  const t = useT();
  const sp = useSearchParams();
  const { teamId } = useTeamScope();
  const canAdd = useCan("servers:manage");
  const { data: servers, isLoading, isError, refetch } = useQuery({
    queryKey: ["servers"],
    queryFn: () => api.listServers(),
    // Poll so an agent going OFFLINE→ONLINE shows on its own (the detail page + fleet already poll 5s; the
    // list had no interval, so its status badges only updated on a manual refresh/navigation). Selection
    // state is component-local, so a background refetch never clears it.
    refetchInterval: 5000,
  });
  const trends = useFleetTrend();
  const qc = useQueryClient();
  const toast = useToast();
  // The version agents should be on: the newest published release, else the hub's own (agents track the hub).
  const { data: version } = useQuery({ queryKey: ["instanceVersion"], queryFn: () => api.getInstanceVersion(), staleTime: 5 * 60_000, retry: false });
  const agentTarget = version ? (version.latest ?? version.current) : null;
  const [updating, setUpdating] = useState<ReadonlySet<string>>(new Set());
  const confirm = useOptionalConfirm();
  const updateAgent = useMutation({
    // Work is running on the server (a migration, deploy, backup, ...): the hub answers 409 with the list and the row asks "Update anyway?".
    // A restore that began while the question was open is asked about as well.
    mutationFn: async (s: ServerView) => {
      let agreed: InFlightItem[] | null = null;
      for (;;) {
        try {
          return await (agreed ? api.updateAgent(s.id, true, restoreIds(agreed)) : api.updateAgent(s.id));
        } catch (e) {
          const held = heldFromError(e);
          if (!held) throw e;
          const go = confirm
            ? await confirm({
                title: t("inFlight.updateAnywayTitle"),
                body: [t("inFlight.updateAnywayAgentBody"), inFlightLines(t, held), cutRestoresText(t, held)].filter(Boolean).join("\n\n"),
                confirmLabel: updateAnywayLabel(t, held),
                cancelLabel: t("inFlight.wait"),
                danger: true,
              })
            : false;
          if (!go) {
            toast(heldSummary(t, held), "info");
            return null;
          }
          agreed = held;
        }
      }
    },
    onMutate: (s) => setUpdating((prev) => new Set(prev).add(s.id)),
    onSuccess: (res, s) => {
      if (!res) return;
      const sent = res.status === "ok" && res.sent > 0;
      toast(t(sent ? "servers.agentUpdateQueued" : "servers.agentUpdateSkipped", { name: s.name }), sent ? "success" : "info");
      qc.invalidateQueries({ queryKey: ["servers"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
    onSettled: (_r, _e, s) => setUpdating((prev) => { const next = new Set(prev); next.delete(s.id); return next; }),
  });
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [status, setStatus] = useState<ServerStatus | null>(() => statusFromParam(sp.get("status")));
  const scoped = scopeByTeam(servers ?? [], teamId);
  const scopeName = scopeTeamName(teams, teamId);
  const allTags = [...new Set(scoped.flatMap((s) => userTags(s.tags)))].sort();
  // A tag that no server carries any more must not keep hiding rows: its chip is gone, so it could not be switched off.
  const activeTags = selectedTags.filter((tag) => scoped.some((s) => s.tags.includes(tag)));
  const visible = scoped.filter((s) => activeTags.every((tag) => s.tags.includes(tag)));

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18 }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>{t("servers.title")}</h1>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {canAdd && <Link href="/servers/new"><Btn>{t("servers.add")}</Btn></Link>}
          <HelpLink guide="add-a-server" />
        </div>
      </div>
      <AgentFleetNotice />
      {isLoading && <SkeletonTable rows={6} />}
      {isError && !servers && <ErrorState onRetry={() => refetch()} />}
      {servers && (
        <>
          <SavedViewsBar status={status} tags={activeTags} onApply={(v) => { setStatus(v.status); setSelectedTags(v.tags); }} />
          <TagFilter all={allTags} selected={activeTags} onChange={setSelectedTags} />
          <ServerTable
            canAdd={canAdd}
            servers={visible}
            teams={teams}
            scope={scopeName ? { teamName: scopeName, allCount: servers.length } : null}
            status={status}
            onStatusChange={setStatus}
            tags={activeTags}
            onTagsChange={setSelectedTags}
            trends={trends}
            agentTarget={agentTarget}
            onUpdateAgent={(s) => updateAgent.mutate(s)}
            updatingAgentIds={updating}
          />
        </>
      )}
    </div>
  );
}
