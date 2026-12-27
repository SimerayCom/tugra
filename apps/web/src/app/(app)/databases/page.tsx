"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Database } from "lucide-react";
import { api, databaseIconUrl } from "../../../lib/api";
import { dbColor, dbStatusLabel, engineLabel } from "../../../lib/databases";
import { useT } from "../../../i18n/provider";
import { Btn, EmptyState, LinkBtn, Spinner, StatusPill } from "../../../components/ui";
import { DataTable, type DataTableColumn } from "../../../components/data-table";
import { ListCard } from "../../../components/list";
import { PageTitle } from "../../../components/page-header";
import { SortBar } from "../../../components/sort-bar";
import { sortDatabases, toggleSort, defaultDbSortDir, readListSort, saveListSort, type DbSortKey, type SortState } from "../../../lib/list-sort";
import { ErrorState } from "../../../components/error-state";
import { TagChips, TagFilter, userTags } from "../../../components/tags";
import { TextInput } from "../../../components/form";
import { ENGINE_LOGO } from "../../../lib/template-icons";
import { ResourceIcon } from "../../../components/resource-icon";
import { scopeByTeam } from "../../../lib/team-scope";
import { TeamBadge, useTeamContext, useTeamScope } from "../../../components/team-scope";
import { TeamGroups } from "../../../components/team-groups";
import { ProjectDot } from "../../../components/project-dot";
import { writableIds } from "../../../lib/fleet";
import { DatabasesTabs } from "../../../components/backups/databases-tabs";
import { RestoreTestNotice } from "../../../components/backups/restore-test-notice";
import { BackupBulkModal } from "../../../components/backup-bulk-modal";
import { useCan } from "../../../hooks/useCan";
import type { Database as DatabaseRow } from "../../../lib/types";
import { CheckInput } from "@/components/native-controls";

export default function DatabasesPage() {
  const t = useT();
  const { teamId } = useTeamScope();
  const canAdd = useCan("databases");
  const { teams, show: showTeam } = useTeamContext();
  const { data: databases = [], isLoading, isError, refetch } = useQuery({
    queryKey: ["databases"],
    queryFn: () => api.listDatabases(),
    refetchInterval: 8000,
  });

  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const scoped = scopeByTeam(databases, teamId);
  const allTags = [...new Set(scoped.flatMap((d) => userTags(d.tags)))].sort();
  const ql = q.trim().toLowerCase();
  const [sort, setSort] = useState<SortState<DbSortKey>>(null);
  // Load the choice after mount so SSR and hydration match.
  useEffect(() => setSort(readListSort<DbSortKey>("databases", ["name", "status", "created"])), []);
  const filtered = scoped.filter(
    (d) => selectedTags.every((tag) => userTags(d.tags).includes(tag)) && (ql === "" || d.name.toLowerCase().includes(ql) || engineLabel(d.engine).toLowerCase().includes(ql)),
  );
  const visible = sort ? sortDatabases(filtered, sort.key, sort.dir) : filtered;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showBackup, setShowBackup] = useState(false);
  const writable = writableIds(visible, selected);
  const skipped = selected.size - writable.length;
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const columns: DataTableColumn<DatabaseRow>[] = [
    {
      id: "select",
      label: "",
      wide: true,
      pick: true,
      width: 36,
      header: <span className="sr-only">{t("databases.selectColumn")}</span>,
      cell: (d) => {
        const selectable = d.canWrite && d.backupSupported;
        return (
          // The label fills its corner of the row: a click that just misses the box must not open the database.
          <label className="relative z-1 -m-2 inline-flex min-h-9 min-w-9 items-center justify-center p-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
            <CheckInput
              disabled={!selectable}
              checked={selected.has(d.id)}
              onChange={() => toggle(d.id)}
              aria-label={t("servers.selectRow", { name: d.name })}
              title={selectable ? "" : t("databases.backupUnsupported")}
            />
          </label>
        );
      },
    },
    {
      id: "name",
      label: t("apps.sortName"),
      wide: true,
      cell: (d) => (
        // The link covers the whole row, so opening it in a new tab works from anywhere in it.
        <Link href={`/databases/${d.id}`} className="tg-row-cover flex min-w-0 items-center gap-3 text-foreground no-underline">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-(--c-tile)">
            <ResourceIcon
              iconUrl={databaseIconUrl(d.id, d.iconUpdatedAt)}
              iconKey={d.iconKey}
              image={d.image}
              brand={{ logo: ENGINE_LOGO[d.engine], slug: d.engine }}
              name={engineLabel(d.engine)}
              size={18}
              fallback={null}
            />
          </span>
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {d.name}
              <TagChips tags={d.tags} />
            </span>
            <span className="block text-xs text-(--c-tx3)">{engineLabel(d.engine)} · {d.version}</span>
          </span>
        </Link>
      ),
    },
    ...(showTeam ? [{ id: "team", label: t("servers.team"), cell: (d: DatabaseRow) => <TeamBadge teamId={d.teamId} teams={teams} /> }] : []),
    {
      id: "project",
      label: t("apps.sortProject"),
      cell: (d) =>
        d.projectName && (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <ProjectDot projectId={d.projectId} />
            {d.projectName} / {d.environmentName}
          </span>
        ),
    },
    { id: "status", label: t("apps.sortStatus"), cell: (d) => <StatusPill label={dbStatusLabel(t, d.status)} color={dbColor(d.status)} /> },
  ];

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageTitle
        title={t("databases.title")}
        subtitle={t("databases.subtitle")}
        actions={canAdd && <LinkBtn href="/resources/new?kind=database">{t("databases.newDatabase")}</LinkBtn>}
      />

      <DatabasesTabs active="list" />
      <RestoreTestNotice />

      {isError && databases.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <Spinner />
      ) : (
        <>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
            <TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("databases.searchDatabases")} aria-label={t("databases.searchDatabases")} style={{ maxWidth: 260 }} />
            <SortBar
              options={[
                { key: "name", label: t("apps.sortName") },
                { key: "status", label: t("apps.sortStatus") },
                { key: "created", label: t("projects.sortCreated") },
              ]}
              sort={sort}
              onSort={(key) => {
                const next = toggleSort(sort, key, defaultDbSortDir(key));
                setSort(next);
                saveListSort("databases", next);
              }}
            />
            <TagFilter inline all={allTags} selected={selectedTags} onChange={setSelectedTags} />
          </div>
          {visible.length > 0 && (
          <TeamGroups
            items={visible}
            teams={teams}
            grouped={showTeam}
            render={(rows) => (
              <DataTable label={t("databases.title")} columns={columns} rows={rows} rowKey={(d) => d.id} rowClassName="row-link" />
            )}
          />
          )}
          {visible.length === 0 && (
          <ListCard>
              <EmptyState
                icon={Database}
                title={t("databases.emptyTitle")}
                action={canAdd && <LinkBtn href="/resources/new?kind=database">{t("databases.newDatabase")}</LinkBtn>}
              >
                {canAdd ? t("databases.empty") : t("screenStates.readOnly")}
              </EmptyState>
          </ListCard>
          )}

          {selected.size > 0 && (
            <div style={{ position: "sticky", bottom: 16, marginTop: 16, display: "flex", alignItems: "center", gap: 12, padding: "10px 16px", background: "var(--c-sb)", border: "1px solid var(--c-a)", borderRadius: "var(--r2)", boxShadow: "0 10px 30px rgba(0,0,0,0.4)" }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>
                {t("servers.selected", { n: writable.length })}
                {skipped > 0 && <span style={{ color: "var(--c-tx3)", fontWeight: 400 }}> {t("servers.skipped", { n: skipped })}</span>}
              </span>
              <div style={{ flex: 1 }} />
              <Btn onClick={() => setShowBackup(true)} disabled={writable.length === 0}>{t("bulk.applyBackup")}</Btn>
            </div>
          )}
          {showBackup && (
            <BackupBulkModal databases={visible} selectedIds={[...selected]} onClose={() => setShowBackup(false)} />
          )}
        </>
      )}
    </div>
  );
}
