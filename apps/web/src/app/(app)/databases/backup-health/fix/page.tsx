"use client";

import Link from "next/link";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../../lib/api";
import { usableDestinations } from "../../../../../lib/destinations";
import type { BackupFixResult } from "../../../../../lib/backup-health";
import { testTimeFields, testTimeFrom } from "../../../../../lib/restore-tests";
import { useT } from "../../../../../i18n/provider";
import { BACKUP_HEALTH_PATH } from "../../../../../components/backups/databases-tabs";
import { TestTimeField } from "../../../../../components/backups/test-time-field";
import { ErrorState } from "../../../../../components/error-state";
import { Field, Select } from "../../../../../components/form";
import { PageHeader } from "../../../../../components/page-header";
import { SkeletonTable } from "../../../../../components/skeleton";
import { StaleNote } from "../../../../../components/stale-note";
import { NoteBox, SeverityMark } from "../../../../../components/status-parts";
import { Btn, EmptyState, LinkBtn, SectionCard } from "../../../../../components/ui";

const KEEP = "";

export default function FixBackupsPage() {
  const t = useT();
  const qc = useQueryClient();
  const ids = [...new Set((useSearchParams().get("ids") ?? "").split(",").filter(Boolean))];
  const health = useQuery({ queryKey: ["backupHealth"], queryFn: () => api.getBackupHealth() });
  const { data } = health;
  const { data: allDestinations = [], isSuccess: destinationsRead, isError: noDestinations } = useQuery({ queryKey: ["destinations"], queryFn: () => api.listDestinations() });
  const [time, setTime] = useState(() => testTimeFrom(null));
  const [destinationId, setDestinationId] = useState(KEEP);
  const rows = (data?.databases ?? []).filter((d) => ids.includes(d.databaseId) && d.canWrite && d.state !== "not_supported");
  // only what every selected database may be backed up to
  const teams = [...new Set(rows.map((r) => r.teamId))];
  const destinations = allDestinations.filter((d) => teams.every((team) => usableDestinations([d], team).length));
  const fields = testTimeFields(time, 1);
  const newTime = time.frequency !== "auto";
  const changes = newTime || destinationId !== KEEP;
  const apply = useMutation({
    mutationFn: () => api.fixBackups({ databaseIds: rows.map((r) => r.databaseId), ...(newTime ? { schedule: fields! } : {}), ...(destinationId !== KEEP ? { destinationId } : {}) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["backupHealth"] }); qc.invalidateQueries({ queryKey: ["databases"] }); },
  });
  const results = apply.data;
  const nameOf = new Map((data?.databases ?? []).map((d) => [d.databaseId, d.name]));
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 860 }}>
      <PageHeader
        breadcrumb={[{ label: t("nav.databases"), href: "/databases" }, { label: t("backupHealth.title"), href: BACKUP_HEALTH_PATH }, { label: t("backupHealth.fixCrumb") }]}
        title={t("backupHealth.fixTitle", { n: results?.length ?? rows.length })}
      />
      {!results && <StaleNote query={health} />}
      {results ? (
        <SectionCard title={t("backupHealth.fixResults")}>
          <ul style={{ margin: 0, padding: 0 }} aria-label={t("backupHealth.fixResults")}>
            {results.map((r) => (
              <li key={r.databaseId} style={{ listStyle: "none", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", padding: "10px 0", borderTop: "1px solid var(--c-bd)", fontSize: 13 }}>
                <SeverityMark severity={r.ok ? "ok" : "danger"} label={t(r.ok ? "backupHealth.changed" : "backupHealth.notChanged")} />
                <span style={{ fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" }}>{nameOf.get(r.databaseId) ?? r.databaseId}</span>
                {!r.ok && <span style={{ color: "var(--c-tx2)", minWidth: 0, overflowWrap: "anywhere" }}>{why(t, r)}</span>}
              </li>
            ))}
          </ul>
          <div style={{ marginTop: 14 }}><LinkBtn href={BACKUP_HEALTH_PATH}>{t("backupHealth.back")}</LinkBtn></div>
        </SectionCard>
      ) : !data ? (
        health.isError ? <ErrorState title={t("backupHealth.loadFailed")} error={health.error} onRetry={() => health.refetch()} /> : <SkeletonTable rows={4} />
      ) : !rows.length ? (
        <EmptyState title={t("backupHealth.fixNone")} action={<LinkBtn variant="ghost" href={BACKUP_HEALTH_PATH}>{t("backupHealth.back")}</LinkBtn>} />
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (changes && (!newTime || fields)) apply.mutate(); }} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <SectionCard title={t("backupHealth.schedule")}>
            <TestTimeField value={time} onChange={setTime} autoLabel={t("backupHealth.keep")} allowHours minHours={1} />
          </SectionCard>
          <SectionCard title={t("backupHealth.destination")}>
            <Field label={t("backupHealth.destinationLabel")}>
              <Select value={destinationId} onChange={setDestinationId} options={[{ value: KEEP, label: t("backupHealth.keep") }, ...destinations.map((d) => ({ value: d.id, label: d.name }))]} />
            </Field>
            {noDestinations && <p role="alert" style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-r)" }}>{t("backupHealth.destinationsUnread")}</p>}
            {destinationsRead && !destinations.length && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("backupHealth.noDestinations")} <Link href="/destinations" className="tg-link">{t("backupHealth.addDestination")}</Link></p>}
          </SectionCard>
          <SectionCard title={t("backupHealth.databases")}>
            <ul style={{ margin: 0, padding: 0 }} aria-label={t("backupHealth.databases")}>
              {rows.map((r) => <li key={r.databaseId} style={{ listStyle: "none", padding: "8px 0", borderTop: "1px solid var(--c-bd)", fontSize: 13, overflowWrap: "anywhere" }}>{r.name}{r.serverName ? ` · ${r.serverName}` : ""}</li>)}
            </ul>
          </SectionCard>
          {apply.isError && <NoteBox tone="danger">{(apply.error as Error).message}</NoteBox>}
          <div className="tg-bottom-bar"><Btn type="submit" loading={apply.isPending} disabled={!changes || (newTime && !fields)}>{t("backupHealth.apply")}</Btn></div>
        </form>
      )}
    </div>
  );
}

function why(t: ReturnType<typeof useT>, r: BackupFixResult): string {
  return r.error === "refused" && r.message ? r.message : t(`backupHealth.fixError.${r.error === "denied" ? "denied" : "failed"}`);
}
