"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Box, SearchX } from "lucide-react";
import Link from "next/link";
import { useGuardedPush } from "../../../hooks/useUnsavedChanges";
import { api } from "../../../lib/api";
import { appStatusDisplay, appSourceSummary } from "../../../lib/apps";
import { ImageUpdateBadge } from "./[id]/image-update-card";
import { useT } from "../../../i18n/provider";
import { Btn, EmptyState, LinkBtn, StatusPill } from "../../../components/ui";
import { DataTable, type DataTableColumn } from "../../../components/data-table";
import { ListCard } from "../../../components/list";
import type { Application } from "../../../lib/types";
import { PageTitle } from "../../../components/page-header";
import { SkeletonTable } from "../../../components/skeleton";
import { statusLabel } from "../../../lib/status";
import { AppLogo } from "../../../components/app-logo";
import { appLogoProps } from "../../../lib/app-icon";
import { TextInput } from "../../../components/form";
import { ErrorState } from "../../../components/error-state";
import { TagChips, TagFilter, userTags } from "../../../components/tags";
import { SortBar } from "../../../components/sort-bar";
import { sortApps, toggleSort, defaultAppSortDir, type AppSortKey, type SortState } from "../../../lib/list-sort";
import { scopeByTeam } from "../../../lib/team-scope";
import { TeamBadge, useTeamContext, useTeamScope } from "../../../components/team-scope";
import { TeamGroups } from "../../../components/team-groups";
import { ProjectDot } from "../../../components/project-dot";
import { ManagedBySign, useAppSigns } from "../../../components/managed-by";
import { useCan } from "../../../hooks/useCan";

export default function AppsPage() {
  const t = useT();
  const push = useGuardedPush();
  const { teamId } = useTeamScope();
  const canAdd = useCan("apps:config");
  const { teams, show: showTeam } = useTeamContext();
  const { data: apps = [], isLoading, isError, refetch } = useQuery({
    queryKey: ["apps"],
    queryFn: () => api.listApps(),
    refetchInterval: 8000,
  });

  const signs = useAppSigns(apps, teams);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const scoped = scopeByTeam(apps, teamId);
  const allTags = [...new Set(scoped.flatMap((a) => userTags(a.tags)))].sort();
  const ql = q.trim().toLowerCase();
  const [sort, setSort] = useState<SortState<AppSortKey>>(null);
  const filtered = scoped.filter(
    (a) => selectedTags.every((tag) => userTags(a.tags).includes(tag)) && (ql === "" || a.name.toLowerCase().includes(ql)),
  );
  const visibleApps = sort ? sortApps(filtered, sort.key, sort.dir) : filtered;
  const toggleTag = (tag: string) => setSelectedTags((cur) => (cur.includes(tag) ? cur.filter((x) => x !== tag) : [...cur, tag]));
  // The whole row opens the app on a click; the name link is the keyboard path, so the tag chips (real buttons) can live inside.
  const columns: DataTableColumn<Application>[] = [
    {
      id: "name",
      label: t("apps.sortName"),
      wide: true,
      cell: (a) => (
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-(--c-tile)">
            <AppLogo {...appLogoProps(a)} size={18} />
          </span>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold">
              <Link href={`/apps/${a.id}`} className="text-foreground no-underline">{a.name}</Link>
              {signs.has(a.id) && <ManagedBySign sign={signs.get(a.id)!} />}
              <TagChips tags={a.tags} onSelect={toggleTag} selected={selectedTags} />
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <span className="max-w-90 truncate text-xs text-(--c-tx3)">{appSourceSummary(a)}</span>
              <ImageUpdateBadge app={a} />
            </div>
          </div>
        </div>
      ),
    },
    ...(showTeam ? [{ id: "team", label: t("servers.team"), cell: (a: Application) => <TeamBadge teamId={a.teamId} teams={teams} /> }] : []),
    {
      id: "project",
      label: t("apps.sortProject"),
      cell: (a) =>
        a.projectName && (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <ProjectDot projectId={a.projectId} />
            {a.projectName} / {a.environmentName}
          </span>
        ),
    },
    { id: "status", label: t("apps.sortStatus"), cell: (a) => <StatusPill label={statusLabel(t, appStatusDisplay(a).key)} color={appStatusDisplay(a).color} /> },
  ];

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageTitle
        title={t("apps.title")}
        subtitle={t("apps.subtitle")}
        actions={canAdd && <LinkBtn href="/resources/new?kind=app">{t("apps.newApp")}</LinkBtn>}
      />

      {isError && apps.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <SkeletonTable detailed />
      ) : (
        <>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
            <TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("apps.searchApps")} aria-label={t("apps.searchApps")} style={{ maxWidth: 260 }} />
            <SortBar
              options={[
                { key: "name", label: t("apps.sortName") },
                { key: "status", label: t("apps.sortStatus") },
                { key: "project", label: t("apps.sortProject") },
              ]}
              sort={sort}
              onSort={(key) => setSort((prev) => toggleSort(prev, key, defaultAppSortDir(key)))}
            />
          </div>
          <TagFilter all={allTags} selected={selectedTags} onChange={setSelectedTags} />
          {visibleApps.length > 0 && (
          <TeamGroups
            items={visibleApps}
            teams={teams}
            grouped={showTeam}
            render={(rows) => (
              <DataTable label={t("apps.title")} columns={columns} rows={rows} rowKey={(a) => a.id} rowClassName="tg-row" onRowClick={(a) => push(`/apps/${a.id}`)} />
            )}
          />
          )}
          {visibleApps.length === 0 && (
          <ListCard>
            {(apps.length === 0 ? (
                <EmptyState
                  icon={Box}
                  title={t("apps.emptyTitle")}
                  action={canAdd && <LinkBtn href="/resources/new?kind=app">{t("apps.newApp")}</LinkBtn>}
                >
                  {canAdd ? t("apps.empty") : t("screenStates.readOnly")}
                </EmptyState>
              ) : scoped.length === 0 ? (
                <EmptyState icon={SearchX} title={t("common.noResults")}>
                  {t("common.noneInScope")}
                </EmptyState>
              ) : (
                <EmptyState
                  icon={SearchX}
                  title={t("common.noResults")}
                  action={<Btn variant="ghost" onClick={() => { setQ(""); setSelectedTags([]); }}>{t("common.clearFilters")}</Btn>}
                >
                  {t("common.noResultsHint")}
                </EmptyState>
              ))}
          </ListCard>
          )}
        </>
      )}
    </div>
  );
}
