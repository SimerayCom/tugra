"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Database } from "lucide-react";
import { api, databaseIconUrl } from "../../../lib/api";
import { dbColor, dbStatusLabel, engineLabel } from "../../../lib/databases";
import { useT } from "../../../i18n/provider";
import { Btn, EmptyState, Spinner, StatusPill } from "../../../components/ui";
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

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12, marginBottom: 22 }}>
        <div style={{ flex: 1 }}>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: "0 0 4px" }}>{t("databases.title")}</h1>
          <p style={{ color: "var(--c-tx3)", fontSize: 14, margin: 0 }}>{t("databases.subtitle")}</p>
        </div>
        {canAdd && <Link href="/resources/new?kind=database" style={{ background: "var(--c-a)", color: "var(--c-on-a)", fontWeight: 600, fontSize: 13, padding: "9px 14px", borderRadius: "var(--r1)", textDecoration: "none" }}>
          {t("databases.newDatabase")}
        </Link>}
      </div>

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
            <TagFilter all={allTags} selected={selectedTags} onChange={setSelectedTags} />
          </div>
          {visible.length > 0 && (
          <TeamGroups
            items={visible}
            teams={teams}
            grouped={showTeam}
            render={(rows) => (
              <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", overflow: "hidden" }}>
                  {rows.map((d) => {
                    const selectable = d.canWrite && d.backupSupported;
                    return (
                    <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderTop: "1px solid var(--c-bd)" }}>
                      <input
                        type="checkbox"
                        disabled={!selectable}
                        checked={selected.has(d.id)}
                        onChange={() => toggle(d.id)}
                        title={selectable ? "" : t("databases.backupUnsupported")}
                        style={{ flexShrink: 0 }}
                      />
                      <Link href={`/databases/${d.id}`} style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0, textDecoration: "none", color: "var(--c-tx)" }}>
                        <span style={{ width: 36, height: 36, borderRadius: 8, background: "var(--c-tile)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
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
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 14, display: "flex", alignItems: "center", gap: 8 }}>
                            {d.name}
                            <TagChips tags={d.tags} />
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: "var(--c-tx3)" }}>{engineLabel(d.engine)} · {d.version}</div>
                        </div>
                        {showTeam && <TeamBadge teamId={d.teamId} teams={teams} />}
                        {d.projectName && (
                          <span style={{ fontSize: 12, color: "var(--c-tx3)", whiteSpace: "nowrap", flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 5 }}>
                          <ProjectDot projectId={d.projectId} />
                            {d.projectName} / {d.environmentName}
                          </span>
                        )}
                        <StatusPill label={dbStatusLabel(t, d.status)} color={dbColor(d.status)} />
                      </Link>
                    </div>
                    );
                  })}
              </div>
            )}
          />
          )}
          {visible.length === 0 && (
          <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", overflow: "hidden" }}>
              <EmptyState
                icon={Database}
                title={t("databases.emptyTitle")}
                action={canAdd && <Link href="/resources/new?kind=database"><Btn>{t("databases.newDatabase")}</Btn></Link>}
              >
                {canAdd ? t("databases.empty") : t("screenStates.readOnly")}
              </EmptyState>
          </div>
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
