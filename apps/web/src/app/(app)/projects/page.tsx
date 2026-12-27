"use client";

import Link from "next/link";
import { useGuardedPush } from "../../../hooks/useUnsavedChanges";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderTree, Plus, Settings } from "lucide-react";
import { api, projectIconUrl } from "../../../lib/api";
import { useT } from "../../../i18n/provider";
import { Badge, Btn, Card, EmptyState } from "../../../components/ui";
import { ListCard, ListRow } from "../../../components/list";
import { PageTitle } from "../../../components/page-header";
import { SkeletonTable } from "../../../components/skeleton";
import { ErrorState } from "../../../components/error-state";
import { EntityTile } from "../../../components/entity-identity";
import { TeamBadge, useTeamContext, useTeamScope } from "../../../components/team-scope";
import { TeamPicker } from "../../../components/team-picker";
import { TeamGroups } from "../../../components/team-groups";
import { EmptyDefaultsCard } from "../../../components/empty-defaults-card";
import { SortBar } from "../../../components/sort-bar";
import { ViewSwitch } from "../../../components/view-switch";
import { readListView, saveListView, type ListView } from "../../../lib/list-view";
import { clickedInteractive } from "../../../lib/row-nav";
import type { Project } from "../../../lib/types";
import { sortProjects, toggleSort, defaultProjectSortDir, readListSort, saveListSort, type ProjectSortKey, type SortState } from "../../../lib/list-sort";
import { scopeByTeam, defaultTeamId, teamAllows } from "../../../lib/team-scope";
import { useCan } from "../../../hooks/useCan";

const field: React.CSSProperties = {
  padding: "8px 10px",
  background: "var(--c-el)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  color: "var(--c-tx)",
  fontSize: 13,
  fontFamily: "inherit",
};

const rowChip: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  fontSize: 12,
  fontWeight: 600,
  color: "var(--c-a)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  padding: "5px 10px",
  textDecoration: "none",
  flexShrink: 0,
};

const total = (p: Project, key: "appCount" | "dbCount" | "statusCount" | "runningCount" | "failedCount") => p.environments.reduce((n, e) => n + (e[key] ?? 0), 0);

/** One badge for the whole project: what failed first, else how much of it runs. Nothing when nothing was deployed yet, or on an older hub. */
function ProjectStatus({ project: p }: { project: Project }) {
  const t = useT();
  const all = total(p, "statusCount");
  if (all === 0) return null;
  const failed = total(p, "failedCount");
  const running = total(p, "runningCount");
  if (failed > 0) return <Badge tone="danger">{t("projects.statusFailed", { n: failed })}</Badge>;
  if (running === all) return <Badge tone="ok">{t("projects.statusRunning")}</Badge>;
  return <Badge tone={running ? "warn" : "muted"}>{running ? t("projects.statusPartly", { n: running, total: all }) : t("projects.statusStopped")}</Badge>;
}

export default function ProjectsPage() {
  const t = useT();
  const push = useGuardedPush();
  const qc = useQueryClient();
  const { teamId: scope } = useTeamScope();
  const { data: projects = [], isLoading, isError, refetch } = useQuery({ queryKey: ["projects"], queryFn: () => api.listProjects() });
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const { show: showTeam } = useTeamContext();

  const [name, setName] = useState("");
  // List follows the global scope (filter); create needs a concrete target team.
  const scoped = scopeByTeam(projects, scope);
  const [sort, setSort] = useState<SortState<ProjectSortKey>>(null);
  const visible = sort ? sortProjects(scoped, sort.key, sort.dir) : scoped;
  // Load the choice after mount so SSR and hydration match.
  const [view, setView] = useState<ListView>("rows");
  useEffect(() => setView(readListView("projects")), []);
  useEffect(() => setSort(readListSort<ProjectSortKey>("projects", ["name", "resources", "created"])), []);
  const [createTeam, setCreateTeam] = useState("");
  const writable = teams.filter((tm) => teamAllows(tm, "projects"));
  const target = createTeam || defaultTeamId(scope, writable);
  const canAdd = useCan("projects");
  const canImport = useCan("apps:config");
  useEffect(() => setCreateTeam(""), [scope]);
  const create = useMutation({
    mutationFn: (projectName: string) => api.createProject(target, projectName),
    onSuccess: () => {
      setName("");
      setCreateTeam("");
      qc.invalidateQueries({ queryKey: ["projects"] });
    },
  });
  // Quick path for a team with no project yet: the project is named after the team, never "Default".
  const targetTeamName = teams.find((tm) => tm.id === target)?.name ?? "";

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageTitle title={t("projects.title")} subtitle={t("projects.subtitle")} />

      <EmptyDefaultsCard />

      {canAdd && <Card style={{ padding: 16, marginBottom: 20 }}>
        <form
          onSubmit={(e) => { e.preventDefault(); create.mutate(name); }}
          style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
        >
          <input style={{ ...field, minHeight: 44, flex: 1, minWidth: 160 }} placeholder={t("projects.name")} aria-label={t("projects.name")} value={name} onChange={(e) => setName(e.target.value)} required />
          {writable.length > 1 && (
            <div style={{ flex: "0 1 200px", minWidth: 140 }}>
              <TeamPicker value={target} teams={writable} onChange={setCreateTeam} ariaLabel={t("common.team")} />
            </div>
          )}
          <Btn type="submit" disabled={create.isPending || !target} className="min-h-11">
            {create.isPending ? "…" : t("projects.create")}
          </Btn>
        </form>
        {create.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(create.error as Error).message}</div>}
      </Card>}

      {isError && projects.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <SkeletonTable detailed />
      ) : (
        <>
        {projects.length > 0 && (
          <div style={{ marginBottom: 12, display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
            {projects.length > 1 ? <SortBar
              options={[
                { key: "name", label: t("projects.sortName") },
                { key: "resources", label: t("projects.sortResources") },
                { key: "created", label: t("projects.sortCreated") },
              ]}
              sort={sort}
              onSort={(key) => {
                const next = toggleSort(sort, key, defaultProjectSortDir(key));
                setSort(next);
                saveListSort("projects", next);
              }}
            /> : <span />}
            <ViewSwitch view={view} onChange={(v) => { setView(v); saveListView("projects", v); }} />
          </div>
        )}
        {visible.length > 0 ? (
          <TeamGroups
            items={visible}
            teams={teams}
            grouped={showTeam}
            render={(rows) => view === "cards" ? (
              <div data-testid="project-cards" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 260px), 1fr))", gap: 12 }}>
                {rows.map((p) => (
                  // As in the rows: the whole card navigates on click, the name link is the keyboard path.
                  <div
                    key={p.id}
                    className="tg-row"
                    onClick={(e) => { if (!clickedInteractive(e)) push(`/projects/${p.id}`); }}
                    style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", padding: 16, display: "flex", flexDirection: "column", gap: 12, cursor: "pointer", minWidth: 0 }}
                  >
                    <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                      <EntityTile color={p.color} size={44} iconUrl={projectIconUrl(p.id, p.iconUpdatedAt)} fallback={<FolderTree size={20} color="currentColor" aria-hidden />} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <Link href={`/projects/${p.id}`} style={{ fontWeight: 600, fontSize: 14, color: "var(--c-tx)", textDecoration: "none", overflowWrap: "anywhere" }}>{p.name}</Link>
                        <div style={{ marginTop: 4, display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <ProjectStatus project={p} />
                          {showTeam && <TeamBadge teamId={p.teamId} teams={teams} />}
                        </div>
                      </div>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
                      {[t("projects.envCount", { n: p.environments.length }), t("projects.appCount", { n: total(p, "appCount") }), t("projects.dbCount", { n: total(p, "dbCount") })].join(" · ")}
                    </div>
                    <div style={{ marginTop: "auto" }}>
                      <Link href={`/resources/new?project=${p.id}&env=${p.environments[0]?.id ?? ""}`} data-slot="button" style={rowChip}><Plus size={13} /> {t("dashboard.addResource")}</Link>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <ListCard>
                {rows.map((p, i) => {
                  return (
                    // Whole row navigates on click; the name link below is the keyboard path, so no extra tab stop.
                    <ListRow key={p.id} index={i} onClick={() => push(`/projects/${p.id}`)} tabbable={false} style={{ flexWrap: "wrap" }}>
                      <EntityTile color={p.color} size={36} iconUrl={projectIconUrl(p.id, p.iconUpdatedAt)} fallback={<FolderTree size={18} color="currentColor" aria-hidden />} />
                      {/* On a phone the two links move under the name instead of squeezing it. */}
                      <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                        <Link href={`/projects/${p.id}`} style={{ fontWeight: 600, fontSize: 14, color: "var(--c-tx)", textDecoration: "none" }}>{p.name}</Link>
                        <div style={{ display: "flex", gap: 6, marginTop: 4, flexWrap: "wrap" }}>
                          <Badge>{t("projects.envCount", { n: p.environments.length })}</Badge>
                          <Badge>{t("projects.appCount", { n: total(p, "appCount") })}</Badge>
                          <Badge>{t("projects.dbCount", { n: total(p, "dbCount") })}</Badge>
                          <ProjectStatus project={p} />
                          {showTeam && <TeamBadge teamId={p.teamId} teams={teams} />}
                        </div>
                      </div>
                      <Link href={`/resources/new?project=${p.id}&env=${p.environments[0]?.id ?? ""}`} data-slot="button" style={rowChip}><Plus size={13} /> {t("dashboard.addResource")}</Link>
                      <Link href={`/projects/${p.id}`} data-slot="button" style={rowChip}><Settings size={13} /> {t("dashboard.settings")}</Link>
                    </ListRow>
                  );
                })}
              </ListCard>
            )}
          />
        ) : (
          <ListCard>
            {/* An empty team (or a brand-new account) is a first run: one clear next step, or bring existing work over. */}
            <EmptyState
              icon={FolderTree}
              title={t("projects.firstTitle")}
              action={(canAdd || canImport) &&
                <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
                  {canAdd && target && targetTeamName && (
                    <Btn onClick={() => create.mutate(targetTeamName)} loading={create.isPending} style={{ minHeight: 44 }}>
                      {t("projects.firstQuick", { name: targetTeamName })}
                    </Btn>
                  )}
                  {canImport && <Link href="/import" style={{ ...rowChip, minHeight: 44, padding: "0 14px", fontSize: 13 }}>{t("projects.firstImport")}</Link>}
                </div>
              }
            >
              {canAdd || canImport ? t("projects.first") : t("screenStates.readOnly")}
            </EmptyState>
          </ListCard>
        )}
        </>
      )}
    </div>
  );
}
