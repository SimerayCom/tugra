"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../../lib/api";
import { useT } from "../../../../../i18n/provider";
import { formatDateTime } from "../../../../../lib/format-time";
import { testTimeFields, testTimeFrom, type RestoreTestSetting, type TeamRestoreTests } from "../../../../../lib/restore-tests";
import { scopeByTeam } from "../../../../../lib/team-scope";
import { TestTimeField } from "../../../../../components/backups/test-time-field";
import { useRestoreTests } from "../../../../../components/backups/restore-test-notice";
import { useConfirm } from "../../../../../components/confirm";
import { ErrorState } from "../../../../../components/error-state";
import { Checkbox, ConfigCard } from "../../../../../components/form";
import { PageHeader } from "../../../../../components/page-header";
import { SkeletonTable } from "../../../../../components/skeleton";
import { StaleNote } from "../../../../../components/stale-note";
import { NoteBox } from "../../../../../components/status-parts";
import { useTeamScope } from "../../../../../components/team-scope";
import { Badge, EmptyState, LinkBtn } from "../../../../../components/ui";

export default function RestoreTestsPage() {
  const t = useT();
  const { teamId } = useTeamScope();
  const settings = useRestoreTests();
  const { data } = settings;
  const teams = scopeByTeam(data ?? [], teamId);
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 860 }}>
      <PageHeader
        breadcrumb={[{ label: t("nav.databases"), href: "/databases" }, { label: t("restoreTests.title") }]}
        title={t("restoreTests.title")}
      >
        <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--c-tx3)" }}>{t("restoreTests.subtitle")}</p>
      </PageHeader>
      <StaleNote query={settings} />
      {!data ? (
        settings.isError ? <ErrorState title={t("restoreTests.loadFailed")} error={settings.error} onRetry={() => settings.refetch()} /> : <SkeletonTable rows={4} />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <NoteBox>{t("restoreTests.cost")}</NoteBox>
          {teams.map((team) => <TeamCard key={team.teamId} team={team} named={data.length > 1} />)}
        </div>
      )}
    </div>
  );
}

function TeamCard({ team, named }: { team: TeamRestoreTests; named: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [enabled, setEnabled] = useState(team.enabled);
  const [time, setTime] = useState(() => testTimeFrom(team.cron));
  const fields = testTimeFields(time);
  const save = useMutation({
    mutationFn: () => api.setTeamRestoreTests({ teamId: team.teamId, enabled, cron: fields!.cron }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["restoreTests"] }),
    meta: { successMessage: t("restoreTests.saved") },
  });
  const submit = async () => {
    if (team.enabled && !enabled && !(await confirm({ body: t("restoreTests.offConfirm") }))) return;
    save.mutate();
  };
  const body = (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Checkbox checked={enabled} onChange={setEnabled} disabled={!team.canWrite} label={t("restoreTests.switch")} />
      {enabled && <TestTimeField value={time} onChange={setTime} autoLabel={t("restoreTests.every.auto")} disabled={!team.canWrite} />}
      {team.enabled && team.nextRun && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("restoreTests.nextRun", { when: formatDateTime(team.nextRun) })}</span>}
      {!team.canWrite && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("screenStates.readOnly")}</span>}
      <Databases rows={team.databases} canAdd={team.canWrite} />
    </div>
  );
  return (
    <ConfigCard
      title={named ? team.teamName : t("restoreTests.cardTitle")}
      dirty={team.canWrite && (enabled !== team.enabled || (enabled && fields?.cron !== team.cron))}
      saving={save.isPending}
      saveDisabled={!team.canWrite || !fields}
      onSave={submit}
    >
      {body}
    </ConfigCard>
  );
}

/** What each database does: follows the team, or made its own choice. The choice is changed on the database's page. */
function Databases({ rows, canAdd }: { rows: RestoreTestSetting[]; canAdd: boolean }) {
  const t = useT();
  if (!rows.length) return <EmptyState title={t("restoreTests.noDatabases")} action={canAdd ? <LinkBtn variant="ghost" href="/resources/new?kind=database">{t("databases.newDatabase")}</LinkBtn> : undefined} />;
  return (
    <ul style={{ margin: 0, padding: 0 }} aria-label={t("restoreTests.databases")}>
      {rows.map((d) => (
        <li key={d.databaseId} style={{ listStyle: "none", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", padding: "10px 0", borderTop: "1px solid var(--c-bd)", fontSize: 13 }}>
          <Link href={`/databases/${d.databaseId}?tab=backups`} className="tg-link" style={{ flex: "1 1 160px", minWidth: 0, overflowWrap: "anywhere" }}>{d.name}</Link>
          <Badge>{t(`restoreTests.mode.${d.mode}`)}</Badge>
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{d.nextRun ? t("restoreTests.nextRun", { when: formatDateTime(d.nextRun) }) : t("restoreTests.notTested")}</span>
        </li>
      ))}
    </ul>
  );
}
