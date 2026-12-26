"use client";

import { usableDestinations } from "../../../../lib/destinations";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Trash2, Eraser, LayoutDashboard, ScrollText, Activity, DatabaseBackup, Settings2, Rocket, RotateCw, Play, Square, Terminal, Pencil, Copy, X, Database as DatabaseIcon, CloudUpload } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, databaseIconUrl } from "../../../../lib/api";
import { cropToPngBase64 } from "../../../../lib/icon";
import { ICON_ACCEPT, svgErrorKey } from "../../../../lib/svg-icon";
import { Menu } from "../../../../components/menu";
import { dbColor, engineLabel, fromDatetimeLocal, isDbTransitional, pitrAvailable, pitrPickerBounds, pitrState, toDatetimeLocal } from "../../../../lib/databases";
import type { Database, DestType, PitrState } from "../../../../lib/types";
import { backupColor, formatSize, lastErrorLine, restoreColor } from "../../../../lib/backups";
import { BackupRunModal } from "../../../../components/backup-run-modal";
import { BackupPolicyCard } from "../../../../components/backups/backup-policy-card";
import { scheduleFromFields, scheduleToFields, type ScheduleValue } from "../../../../components/backups/schedule-field";
import { retentionFromFields, retentionToFields, type RetentionValue } from "../../../../components/backups/retention-fields";
import { ErrorState } from "../../../../components/error-state";
import { resourceBreadcrumb } from "../../../../lib/breadcrumb";
import { useTabState } from "../../../../hooks/useTabState";
import { CopyRow } from "../../../../components/copy-row";
import { useT } from "../../../../i18n/provider";
import { ActivitySpinner, Btn, Card, EmptyState, SectionCard, Spinner } from "../../../../components/ui";
import { IconKeyPicker } from "../../../../components/icon-key-picker";
import { ResourceIcon } from "../../../../components/resource-icon";
import { ENGINE_LOGO } from "../../../../lib/template-icons";
import { PageHeader } from "../../../../components/page-header";
import { useProjectColor } from "../../../../components/project-dot";
import { ScopedTeamBadge, useTeamContext } from "../../../../components/team-scope";
import { LiveLogsCard } from "../../../../components/live-logs-card";
import { AppMetricsCard } from "../../../../components/app-metrics-card";
import { Tabs } from "../../../../components/tabs-nav";
import { EnvironmentCard } from "../../../../components/environment-card";
import { EnvCard } from "../../../../components/env-card";
import { DbConfigFileCard } from "../../../../components/db-config-file-card";
import { TagsCard } from "../../../../components/tags";
import { RenameModal } from "../../../../components/rename-modal";
import { TerminalPanel } from "../../../../components/terminal-panel";
import { useConfirm } from "../../../../components/confirm";
import { useToast } from "../../../../components/toast";
import { OpProgress } from "../../../../components/progress-view";
import { Modal } from "../../../../components/modal";
import { Select } from "../../../../components/form";
import { BlockedNote } from "../../../../components/cta-parts";
import { blockTag, serverBlock } from "../../../../lib/cta-readiness";
import { compatibleRestoreTargets } from "../../../../lib/restore";
import { formatDateTime, formatUtc } from "../../../../lib/format-time";
import { useTimeZone } from "../../../../components/time-zone";

export default function DatabaseDetailPage() {
  const t = useT();
  const id = String(useParams().id);
  const qc = useQueryClient();
  const router = useRouter();
  const confirm = useConfirm();
  const toast = useToast();

  const { data: db, isLoading, isError, refetch } = useQuery({
    queryKey: ["database", id],
    queryFn: () => api.getDatabase(id),
    // Poll fast while the database is on its way to RUNNING so the UI feels live.
    refetchInterval: (q) => (q.state.data && isDbTransitional(q.state.data.status) ? 1500 : 5000),
  });
  const projectColor = useProjectColor(db?.projectId);
  const { crumb: teamCrumbFor } = useTeamContext();

  const { data: backups = [] } = useQuery({
    queryKey: ["backups", id],
    queryFn: () => api.listBackups(id),
    refetchInterval: 5000,
  });
  // Storage meter: computed server-side over EVERY SUCCESS backup (the list above is only the newest 50, so a
  // sum over it would under-report). Keyed on the budget/retention so a saved schedule refreshes it; prefix
  // ["backups", id] also lets invalidateBackups() refresh it after a run/delete.
  const { data: usage } = useQuery({
    queryKey: ["backups", id, "usage", db?.backupMaxSizeGb ?? null, db?.backupRetention ?? null, db?.backupRetentionDays ?? null],
    queryFn: () => api.getBackupUsage(id),
    enabled: !!db?.canWrite && !!db?.backupSupported,
    refetchInterval: 15000,
  });
  const { data: destinations = [] } = useQuery({
    queryKey: ["destinations"],
    queryFn: () => api.listDestinations(),
  });
  const { data: restores = [] } = useQuery({
    queryKey: ["restores", id],
    queryFn: () => api.listRestores(id),
    enabled: !!db?.canWrite, // writer-only endpoint (errorTail may hold output)
    // A point-in-time replay runs for minutes to hours in the background — keep the history live while one runs.
    refetchInterval: (q) => (q.state.data?.some((r) => r.status === "RUNNING") ? 5000 : false),
  });
  const pitrRunning = restores.some((r) => r.kind === "PITR" && r.status === "RUNNING");

  const invalidate = () => qc.invalidateQueries({ queryKey: ["database", id] });
  const invalidateBackups = () => qc.invalidateQueries({ queryKey: ["backups", id] });
  const invalidateRestores = () => qc.invalidateQueries({ queryKey: ["restores", id] });
  const errMsg = (e: unknown) => (e instanceof Error && e.message ? e.message : t("databases.actionFailed"));
  const provision = useMutation({ mutationFn: () => api.provisionDatabase(id), onSuccess: invalidate, onError: (e) => toast(errMsg(e), "error") });
  const stop = useMutation({ mutationFn: () => api.stopDatabase(id), onSuccess: invalidate, onError: (e) => toast(errMsg(e), "error") });
  const [renameOpen, setRenameOpen] = useState(false);
  const rename = useMutation({
    mutationFn: (name: string) => api.renameDatabase(id, name),
    onSuccess: () => { setRenameOpen(false); invalidate(); },
    onError: (e) => toast(errMsg(e), "error"),
  });
  // Read at mutate() time via a stable ref so the keep-volume choice survives the async confirm handler.
  const keepVolume = useRef(false);
  const del = useMutation({
    mutationFn: () => api.deleteDatabase(id, keepVolume.current),
    onSuccess: () => router.replace("/databases"),
    onError: (e) => toast(errMsg(e), "error"),
  });
  // Shared by the header "…" menu and the Settings > Danger-zone card, so the typed-name guard and
  // the keep-volume opt-in live in one place.
  const confirmAndDelete = async () => {
    if (!db || del.isPending) return; // guard both entry points (header "…" menu + Settings Danger-zone card) against a double-fire
    keepVolume.current = false;
    if (await confirm({ title: t("databases.delete"), body: t("databases.deleteConfirm"), danger: true, confirmText: db.name, checkbox: { label: t("databases.keepVolume"), ref: keepVolume } })) del.mutate();
  };
  const reset = useMutation({
    mutationFn: (name: string) => api.resetDatabase(id, name),
    onSuccess: (d) => toast(d.status === "RUNNING" ? t("databases.resetDone") : t("databases.resetNotStarted"), d.status === "RUNNING" ? "success" : "error"),
    onError: (e) => toast(errMsg(e), "error"),
    onSettled: invalidate,
  });
  const confirmAndReset = async () => {
    if (!db || reset.isPending) return;
    const last = backups.find((b) => b.status === "SUCCESS");
    const backup = !db.backupSupported ? "" : `\n\n${last ? t("databases.resetLastBackup", { time: formatDateTime(last.createdAt) }) : t("databases.resetNoBackup")}`;
    if (await confirm({ title: t("databases.resetTitle"), body: `${t("databases.resetConfirm")}${backup}`, danger: true, confirmLabel: t("databases.resetAction"), confirmText: db.name })) reset.mutate(db.name);
  };
  // backupNow returns once the run has finished: report the outcome (a FAILED run is a 201, not an HTTP error).
  const backupNow = useMutation({
    mutationFn: () => api.backupNow(id),
    onSuccess: (b) => {
      invalidateBackups();
      toast(b.status === "FAILED" ? t("databases.backupFailedToast") : t("databases.backupDone"), b.status === "FAILED" ? "error" : "success");
    },
    onError: (e) => toast(errMsg(e), "error"),
  });
  // Restore-verify drill: provisions a throwaway, restores the latest backup into it, attests the result. A
  // SUCCESS proves the backup restores; a FAILED attestation (the drill ran, the backup is bad) is surfaced as
  // an error toast, while an offline agent / no-backup surfaces via errMsg.
  const verifyLatest = useMutation({
    mutationFn: () => api.verifyLatestBackup(id),
    onSuccess: (r) => toast(r.status === "SUCCESS" ? t("databases.verifyPassed") : t("databases.verifyFailedToast"), r.status === "SUCCESS" ? "success" : "error"),
    onError: (e) => toast(errMsg(e), "error"),
    onSettled: invalidateRestores,
  });
  const [cloneOpen, setCloneOpen] = useState(false);
  const clone = useMutation({
    mutationFn: (name: string) => api.cloneDatabase(id, { name }),
    onSuccess: (res) => {
      setCloneOpen(false);
      for (const w of res.warnings) toast(t(`databases.cloneWarn_${w}`), "info");
      router.push(`/databases/${res.id}`);
    },
    onError: (e) => toast(errMsg(e), "error"),
  });
  const restore = useMutation({
    mutationFn: (bid: string) => api.restoreBackup(id, bid),
    onSuccess: () => toast(t("databases.restoreSucceeded"), "success"),
    onError: () => toast(t("databases.restoreFailed"), "error"),
    onSettled: invalidateRestores,
  });
  const delBackup = useMutation({ mutationFn: (bid: string) => api.deleteBackup(id, bid), onSuccess: invalidateBackups, meta: { successMessage: t("common.deleted") } });
  // Migrator export: a presigned migration URL for an S3 DB backup (feed it to import-from-URL elsewhere).
  const [exported, setExported] = useState<{ id: string; url: string } | null>(null);
  const exportUrl = useMutation({
    mutationFn: (bid: string) => api.exportDatabaseBackupUrl(id, bid),
    onSuccess: (res, bid) => setExported({ id: bid, url: res.url }),
    onError: () => toast(t("databases.exportFailed"), "error"),
  });
  const { data: allDatabases = [] } = useQuery({ queryKey: ["databases"], queryFn: () => api.listDatabases() });
  // Run-detail modal: keep only the id so the open modal tracks the polled row (e.g. RUNNING → FAILED).
  const [runDetailId, setRunDetailId] = useState<string | null>(null);
  const runDetail = backups.find((b) => b.id === runDetailId) ?? null;
  const [restoreToBackup, setRestoreToBackup] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState("");
  const restoreToMut = useMutation({
    mutationFn: ({ backupId, targetId }: { backupId: string; targetId: string }) => api.restoreBackupTo(id, backupId, targetId),
    onSuccess: () => { setRestoreToBackup(null); setRestoreTarget(""); toast(t("databases.restoreSucceeded"), "success"); },
    onError: () => toast(t("databases.restoreFailed"), "error"),
    onSettled: invalidateRestores,
  });
  const tags = useMutation({ mutationFn: (next: string[]) => api.setDatabaseTags(id, next), onSuccess: invalidate, meta: { successMessage: t("common.saved") } });

  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedule, setSchedule] = useState<ScheduleValue>(scheduleFromFields(null, null));
  const [retention, setRetention] = useState<RetentionValue>(retentionFromFields(null, null, null));
  const [importUrl, setImportUrl] = useState("");
  const [importGzip, setImportGzip] = useState(true);
  const [importKey, setImportKey] = useState("");
  const importMut = useMutation({
    mutationFn: () => api.importDatabaseFromUrl(id, { url: importUrl.trim(), gzip: importGzip, encrypted: !!importKey.trim(), encryptionKey: importKey.trim() || undefined }),
    onSuccess: () => { setImportUrl(""); setImportKey(""); toast(t("databases.restoreSucceeded"), "success"); invalidate(); },
    onError: () => toast(t("databases.restoreFailed"), "error"),
    onSettled: invalidateRestores,
  });
  const [destinationId, setDestinationId] = useState("");
  const [verifyEnabled, setVerifyEnabled] = useState(false);
  const [verifyInterval, setVerifyInterval] = useState("24");
  const [verifyCron, setVerifyCron] = useState("");
  useEffect(() => {
    if (db) {
      setSchedEnabled(db.backupEnabled);
      setSchedule(scheduleFromFields(db.backupIntervalHours, db.backupCron));
      setRetention(retentionFromFields(db.backupRetention, db.backupRetentionDays, db.backupMaxSizeGb));
      setDestinationId(db.backupDestinationId ?? "");
      setVerifyEnabled(db.verifyEnabled);
      setVerifyInterval(String(db.verifyIntervalHours ?? 24));
      setVerifyCron(db.verifyCron ?? "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db?.id]);
  const saveSchedule = useMutation({
    mutationFn: () => {
      const sch = scheduleToFields(schedule);
      const r = retentionToFields(retention);
      return api.setBackupConfig(id, {
        enabled: schedEnabled,
        // The inactive mode sends null for its field (cron wins server-side); the interval DTO takes a number.
        intervalHours: sch.intervalHours ?? (Number(schedule.hours) || 24),
        cron: sch.cron,
        retention: r.retention ?? 7,
        retentionDays: r.retentionDays,
        maxSizeGb: r.maxSizeGb,
        destinationId: destinationId || null,
      });
    },
    onSuccess: invalidate,
    meta: { successMessage: t("databases.backupPolicySaved") },
  });
  const saveVerify = useMutation({
    mutationFn: () =>
      api.setVerifyConfig(id, {
        enabled: verifyEnabled,
        intervalHours: Number(verifyInterval) || 24,
        cron: verifyCron.trim() || null,
      }),
    onSuccess: () => { toast(t("databases.verifyScheduleSaved"), "success"); invalidate(); },
    onError: () => toast(t("databases.verifyScheduleFailed"), "error"),
  });

  const tabDefs = [
    { key: "overview", label: t("databases.tabOverview"), icon: LayoutDashboard },
    ...(db?.canWrite && db?.status !== "NEW" ? [{ key: "logs", label: t("databases.tabLogs"), icon: ScrollText }] : []),
    ...(db?.status !== "NEW" ? [{ key: "metrics", label: t("databases.tabMetrics"), icon: Activity }] : []),
    { key: "backups", label: t("databases.tabBackups"), icon: DatabaseBackup },
    ...(db?.canWrite ? [{ key: "settings", label: t("databases.tabSettings"), icon: Settings2 }, { key: "shell", label: t("databases.tabShell"), icon: Terminal }] : []),
  ];
  const [tab, setTab] = useTabState("overview", tabDefs.map((d) => d.key));

  if (isError && !db) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => refetch()} /></div>;
  if (isLoading || !db) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageHeader
        breadcrumb={resourceBreadcrumb({ projectId: db.projectId, projectName: db.projectName, projectColor, team: teamCrumbFor(db.teamId), environmentId: db.environmentId, environmentName: db.environmentName, name: db.name, projectsLabel: t("nav.projects"), fallbackLabel: t("nav.databases"), fallbackHref: "/databases" })}
        title={db.name}
        badge={<ScopedTeamBadge teamId={db.teamId} />}
        status={{ label: provision.isPending && db.status === "NEW" ? "PROVISIONING" : db.status, color: dbColor(provision.isPending ? "PROVISIONING" : db.status) }}
        actions={
          db.canWrite ? (
            <>
              <Btn icon={db.status === "RUNNING" ? RotateCw : db.status === "STOPPED" ? Play : Rocket} iconTone={db.status === "RUNNING" ? "warn" : "success"} loading={provision.isPending} onClick={() => provision.mutate()}>
                {provision.isPending
                  ? t("databases.provisioning")
                  : db.status === "RUNNING" ? t("databases.restart")
                  : db.status === "STOPPED" ? t("databases.start")
                  : db.status === "FAILED" ? t("databases.retryProvision")
                  : t("databases.provision")}
              </Btn>
              <Btn icon={Square} variant="dangerGhost" loading={stop.isPending} disabled={db.status !== "RUNNING"} onClick={async () => { if (await confirm({ body: t("databases.stopConfirm"), danger: true })) stop.mutate(); }}>{t("databases.stop")}</Btn>
              <Btn icon={Terminal} variant="ghost" onClick={() => setTab("shell")}>{t("databases.openShell")}</Btn>
              <Menu
                label={t("databases.more")}
                items={[
                  { key: "rename", label: t("databases.rename"), icon: Pencil, onSelect: () => setRenameOpen(true) },
                  { key: "clone", label: t("databases.clone"), icon: Copy, onSelect: () => setCloneOpen(true) },
                  { key: "delete", label: t("databases.delete"), icon: Trash2, danger: true, onSelect: () => void confirmAndDelete() },
                ]}
              />
            </>
          ) : undefined
        }
      >
        <p className="mono" style={{ color: "var(--c-tx3)", fontSize: 13, margin: 0 }}>
          {engineLabel(db.engine)} · {db.version} · :{db.port}{db.hostPort ? ` → host :${db.hostPort}` : ""}
        </p>
      </PageHeader>

      {db.dataLayoutWarning === "pg_anonymous_volume" && (
        <Card style={{ padding: 12, marginBottom: 12, borderColor: "var(--c-am)" }}>
          <div role="alert" style={{ fontSize: 13 }}>
            <strong>{t("databases.dataLayoutTitle")}</strong> {t("databases.dataLayoutBody")}
          </div>
        </Card>
      )}

      <DatabaseIconCard id={id} iconUpdatedAt={db.iconUpdatedAt} iconKey={db.iconKey ?? null} image={db.image} engine={db.engine} canWrite={db.canWrite} onChanged={invalidate} />

      {renameOpen && (
        <RenameModal
          current={db.name}
          title={t("databases.rename")}
          pending={rename.isPending}
          onClose={() => setRenameOpen(false)}
          onSave={(name) => rename.mutate(name)}
        />
      )}
      {cloneOpen && (
        <RenameModal
          current={`${db.name.slice(0, 53)} (copy)`}
          title={t("databases.cloneTitle")}
          hint={t("databases.cloneHint")}
          saveLabel={t("databases.clone")}
          maxLength={60}
          pending={clone.isPending}
          onClose={() => setCloneOpen(false)}
          onSave={(name) => clone.mutate(name)}
        />
      )}
      {runDetail && (
        <BackupRunModal
          run={runDetail}
          destinationName={destinations.find((d) => d.id === runDetail.destinationId)?.name ?? null}
          exportUrl={(bid) => api.exportDatabaseBackupUrl(id, bid)}
          onClose={() => setRunDetailId(null)}
        />
      )}
      {restoreToBackup && (
        <Modal onClose={() => setRestoreToBackup(null)} width={420} ariaLabel={t("databases.restoreToTitle")}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>{t("databases.restoreToTitle")}</div>
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{t("databases.restoreToConfirm")}</p>
          <Select
            value={restoreTarget}
            onChange={setRestoreTarget}
            placeholder={t("databases.restoreToTarget")}
            options={compatibleRestoreTargets(allDatabases, db).map((d) => ({ value: d.id, label: d.name }))}
          />
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
            <Btn variant="ghost" onClick={() => setRestoreToBackup(null)}>{t("common.cancel")}</Btn>
            <Btn variant="danger" disabled={!restoreTarget || restoreToMut.isPending} onClick={() => restoreToMut.mutate({ backupId: restoreToBackup, targetId: restoreTarget })}>
              {restoreToMut.isPending ? "…" : t("databases.restore")}
            </Btn>
          </div>
        </Modal>
      )}

      <Tabs active={tab} onChange={setTab} tabs={tabDefs} />

      {tab === "shell" && db.canWrite && (
        <TerminalPanel
          target={{ database: id }}
          unavailableReason={db.status !== "RUNNING" ? t("databases.shellDisabledHint") : undefined}
          height={520}
        />
      )}

      {tab === "overview" && (
        provision.isPending || (isDbTransitional(db.status) && !db.connectionUri && db.status !== "NEW") ? (
          <Card style={{ padding: 16 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
              <Spinner />
              <div style={{ fontWeight: 600 }}>{t("databases.provisioningCardTitle")}</div>
            </div>
            <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: 0 }}>{t("databases.provisioningCardBody")}</p>
          </Card>
        ) : db.canWrite && db.connectionUri ? (
          <SectionCard title={t("databases.connection")} desc={t("databases.connectionDesc")} style={{ marginBottom: 0 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <CopyRow label={t("databases.uri")} value={db.connectionUri} copy={t("databases.copy")} secret />
              {db.internalHost && <CopyRow label={t("databases.host")} value={db.internalHost} copy={t("databases.copy")} />}
              {db.username && <CopyRow label={t("databases.username")} value={db.username} copy={t("databases.copy")} />}
              {db.password && <CopyRow label={t("databases.password")} value={db.password} copy={t("databases.copy")} secret />}
              {db.database && <CopyRow label={t("databases.database")} value={db.database} copy={t("databases.copy")} />}
            </div>
            {db.publicUri ? (
              <div style={{ marginTop: 16, paddingTop: 16, borderTop: "1px solid var(--c-bd)" }}>
                <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 4 }}>{t("databases.publicConnection")}</div>
                <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{t("databases.publicConnectionDesc")}</p>
                <CopyRow label={t("databases.uriPublic")} value={db.publicUri} copy={t("databases.copy")} secret />
              </div>
            ) : db.hostPort ? (
              <p style={{ margin: "16px 0 0", paddingTop: 16, borderTop: "1px solid var(--c-bd)", fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>
                {t("databases.publicPortNoIp", { port: db.hostPort })}
              </p>
            ) : null}
          </SectionCard>
        ) : (
          <Card style={{ padding: 16 }}><EmptyState>{t("databases.connectionPending")}</EmptyState></Card>
        )
      )}

      {tab === "logs" && db.canWrite && (
        <LiveLogsCard basePath={`/databases/${id}`} title={t("databases.tabLogs")} />
      )}

      {tab === "metrics" && <AppMetricsCard id={id} kind="database" />}

      {tab === "settings" && db.canWrite && (
        <>
          <EnvironmentCard kind="database" id={id} environmentId={db.environmentId} />
          <div style={{ marginTop: 16 }}>
            <DbServerCard id={id} teamId={db.teamId} serverId={db.serverId} status={db.status} provisioning={provision.isPending} />
          </div>
          <div style={{ marginTop: 16 }}>
            <DbLimitsCard id={id} healthCmd={db.healthCmd} memoryMb={db.memoryMb} cpus={db.cpus} />
          </div>
          <div style={{ marginTop: 16 }}>
            <EnvCard
              id={id}
              canWrite={db.canWrite}
              title={t("databases.env")}
              desc={t("databases.envDesc")}
              redeployHint={t("databases.envRedeploy")}
              fetchEnv={() => api.getDatabaseEnv(id)}
              saveEnv={(env) => api.setDatabaseEnv(id, env)}
              queryKey={["dbEnv", id]}
              relatedKey={["database", id]}
            />
          </div>
          {db.configFileSupported && (
            <div style={{ marginTop: 16 }}>
              <DbConfigFileCard id={id} name={db.name} engine={db.engine} status={db.status} supported={db.configFileSupported} redeploying={provision.isPending} onRedeploy={() => provision.mutate()} />
            </div>
          )}
          <div style={{ marginTop: 16 }}>
            <DbVolumesCard id={id} volumes={db.volumes} />
          </div>
          <div style={{ marginTop: 16 }}>
            <DbPublicPortCard id={id} hostPort={db.hostPort} />
          </div>
          <div style={{ marginTop: 16 }}>
            <TagsCard tags={db.tags} canWrite={db.canWrite} onSave={(next) => tags.mutate(next)} saving={tags.isPending} />
          </div>
          {db.status !== "NEW" && (
            <div style={{ marginTop: 16 }}>
              <SectionCard title={t("databases.resetTitle")} desc={t("databases.resetDesc")} style={{ marginBottom: 0, borderColor: "var(--c-r)" }}>
                <Btn icon={Eraser} variant="dangerGhost" loading={reset.isPending} disabled={db.pitrEnabled || isDbTransitional(db.status)} onClick={() => void confirmAndReset()}>{t("databases.resetAction")}</Btn>
                {db.pitrEnabled && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("databases.resetPitr")}</p>}
              </SectionCard>
            </div>
          )}
          <div style={{ marginTop: 16 }}>
            <SectionCard title={t("databases.dangerDeleteTitle")} desc={t("databases.dangerDeleteDesc")} style={{ marginBottom: 0, borderColor: "var(--c-r)" }}>
              <Btn icon={Trash2} variant="dangerGhost" loading={del.isPending} onClick={() => void confirmAndDelete()}>{t("databases.delete")}</Btn>
            </SectionCard>
          </div>
        </>
      )}

      {tab === "backups" && db.canWrite && !db.backupSupported && (
        <Card style={{ padding: 16, color: "var(--c-tx3)", fontSize: 13 }}>
          {t("databases.backupUnsupported")}
        </Card>
      )}

      {tab === "backups" && db.canWrite && pitrAvailable(db) && (
        <div style={{ marginBottom: 16 }}>
          <DbPitrCard id={id} db={db} running={pitrRunning} destinationType={destinations.find((d) => d.id === db.backupDestinationId)?.type} />
        </div>
      )}

      {tab === "backups" && db.canWrite && db.backupSupported && (
        <SectionCard
          title={t("databases.backups")}
          desc={t("databases.backupsDesc")}
          style={{ marginBottom: 0 }}
          right={
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Btn variant="ghost" onClick={() => verifyLatest.mutate()} loading={verifyLatest.isPending} title={t("databases.verifyLatestHint")}>
                {verifyLatest.isPending ? t("databases.verifying") : t("databases.verifyLatest")}
              </Btn>
              <Btn onClick={() => backupNow.mutate()} disabled={backupNow.isPending}>
                {backupNow.isPending ? t("databases.backingUp") : t("databases.backupNow")}
              </Btn>
            </div>
          }
        >
          {/* runs keep going in the hub: their rows bring the live view back after a reload */}
          {(backupNow.isPending || backups.some((b) => b.status === "RUNNING")) && (
            <OpProgress title={t("progressRun.backupRunning")} since={backups.find((b) => b.status === "RUNNING")?.createdAt ?? backupNow.submittedAt} />
          )}
          {(restore.isPending || restoreToMut.isPending || importMut.isPending || restores.some((r) => r.kind !== "PITR" && r.status === "RUNNING")) && (
            <OpProgress
              title={t("progressRun.restoreRunning")}
              since={restores.find((r) => r.kind !== "PITR" && r.status === "RUNNING")?.createdAt ?? [restore, restoreToMut, importMut].find((m) => m.isPending)?.submittedAt}
            />
          )}

          <BackupPolicyCard
            enabled={schedEnabled}
            onEnabled={setSchedEnabled}
            schedule={schedule}
            onSchedule={setSchedule}
            retention={retention}
            onRetention={setRetention}
            destinationId={destinationId}
            onDestination={setDestinationId}
            // WAL cannot go to SFTP, so the hub keeps a database with point-in-time recovery off it
            destinations={usableDestinations(destinations, db.teamId).filter((d) => !db.pitrEnabled || d.type !== "SFTP")}
            destinationNote={db.pitrEnabled && usableDestinations(destinations, db.teamId).some((d) => d.type === "SFTP") ? t("databases.pitrNoSftpChoice") : undefined}
            usage={usage ? [usage] : undefined}
            onSave={() => saveSchedule.mutate()}
            saving={saveSchedule.isPending}
            error={saveSchedule.isError ? (saveSchedule.error as Error).message : null}
          />

          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14, paddingBottom: 14, borderBottom: "1px solid var(--c-bd)" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx2)" }} title={t("databases.verifyScheduleHint")}>
              <input type="checkbox" checked={verifyEnabled} onChange={(e) => setVerifyEnabled(e.target.checked)} />
              {t("databases.verifySchedule")}
            </label>
            <label style={{ fontSize: 12, color: "var(--c-tx3)", display: "flex", alignItems: "center", gap: 6 }}>
              {t("databases.every")}
              <input style={fieldSm} type="number" min={12} value={verifyInterval} onChange={(e) => setVerifyInterval(e.target.value)} disabled={!!verifyCron.trim()} />
            </label>
            <label style={{ fontSize: 12, color: "var(--c-tx3)", display: "flex", alignItems: "center", gap: 6 }} title={t("databases.verifyCronHint")}>
              {t("databases.backupCron")}
              <input style={{ ...fieldSm, width: 120 }} value={verifyCron} onChange={(e) => setVerifyCron(e.target.value)} placeholder="0 4 * * 0" />
            </label>
            <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>
              {t("databases.lastVerified")}: {db.lastVerifiedAt ? formatDateTime(db.lastVerifiedAt) : t("databases.neverVerified")}
            </span>
            <Btn variant="ghost" onClick={() => saveVerify.mutate()} disabled={saveVerify.isPending}>{t("databases.save")}</Btn>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {backups.map((b) => (
              <div key={b.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: backupColor(b.status) }}>{b.status}</span>
                  <span className="mono" style={{ fontSize: 11, color: "var(--c-tx3)", flex: 1 }}>{b.filename}</span>
                  <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{formatSize(b.sizeBytes)}</span>
                  <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{formatDateTime(b.createdAt)}</span>
                  <button onClick={() => setRunDetailId(b.id)} style={linkBtn}>{t("databases.runDetails")}</button>
                  {b.destinationType === "S3" && b.status === "SUCCESS" && (
                    <button onClick={() => exportUrl.mutate(b.id)} disabled={exportUrl.isPending} title={t("databases.exportHint")} style={{ ...linkBtn, color: "var(--c-a)" }}>
                      {exportUrl.isPending && exportUrl.variables === b.id ? "…" : t("databases.exportUrl")}
                    </button>
                  )}
                  <button
                    onClick={async () => { if (await confirm({ body: t("databases.restoreConfirm"), danger: true })) restore.mutate(b.id); }}
                    style={linkBtn}
                  >
                    {t("databases.restore")}
                  </button>
                  {b.status === "SUCCESS" && db.canWrite && compatibleRestoreTargets(allDatabases, db).length > 0 && (
                    <button onClick={() => { setRestoreTarget(""); setRestoreToBackup(b.id); }} style={linkBtn}>{t("databases.restoreTo")}</button>
                  )}
                  <button aria-label={t("common.delete")} onClick={async () => { if (await confirm({ body: t("common.deleteNamedConfirm", { name: b.filename }), danger: true })) delBackup.mutate(b.id); }} disabled={delBackup.isPending && delBackup.variables === b.id} aria-busy={(delBackup.isPending && delBackup.variables === b.id) || undefined} style={{ ...linkBtn, color: "var(--c-r)", display: "inline-flex", alignItems: "center" }}>{delBackup.isPending && delBackup.variables === b.id ? <ActivitySpinner /> : <Trash2 size={14} />}</button>
                </div>
                {b.status === "FAILED" && (
                  // A failed row must say WHY (not look empty): the last line of the scrubbed output, full text in the modal.
                  <div className="mono" title={b.errorTail ?? undefined} style={{ padding: "0 12px", fontSize: 11, color: "var(--c-r)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {lastErrorLine(b.errorTail) ?? t("databases.runNoReason")}
                  </div>
                )}
                {exported?.id === b.id && (
                  <div style={{ padding: "0 4px 4px" }}>
                    <CopyRow label={t("databases.exportUrl")} value={exported.url} copy={t("databases.copy")} secret />
                    <div style={{ fontSize: 11, color: "var(--c-tx3)", marginTop: 2 }}>{t("databases.exportExpiry")}</div>
                  </div>
                )}
              </div>
            ))}
            {backups.length === 0 && <div style={{ color: "var(--c-tx3)", fontSize: 13 }}>{t("databases.noBackups")}</div>}
          </div>

          <div style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--c-bd)" }}>
            <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 4 }}>{t("databases.import")}</div>
            <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 10px" }}>{t("databases.importDesc")}</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input style={{ ...fieldSm, width: 320, flex: "1 1 280px" }} placeholder={t("databases.importUrl")} aria-label={t("databases.importUrl")} value={importUrl} onChange={(e) => setImportUrl(e.target.value)} />
              <input style={{ ...fieldSm, width: 160 }} type="password" placeholder={t("databases.importKey")} aria-label={t("databases.importKey")} value={importKey} onChange={(e) => setImportKey(e.target.value)} />
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx2)" }}>
                <input type="checkbox" checked={importGzip} onChange={(e) => setImportGzip(e.target.checked)} />
                {t("databases.importGzip")}
              </label>
              <Btn onClick={async () => { if (importUrl.trim() && await confirm({ body: t("databases.importConfirm"), danger: true })) importMut.mutate(); }} disabled={importMut.isPending || !importUrl.trim()}>
                {importMut.isPending ? "…" : t("databases.importRun")}
              </Btn>
            </div>
          </div>

          {restores.length > 0 && (
            <div style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--c-bd)" }}>
              <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 8 }}>{t("databases.restoreHistory")}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {restores.map((r) => (
                  <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: restoreColor(r.status) }}>{r.status}</span>
                    <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{t(`databases.restoreKind_${r.kind}`)}</span>
                    {r.kind === "PITR" && r.targetTime && (
                      <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{t("databases.pitrRestoredAt", { time: formatDateTime(r.targetTime) })}</span>
                    )}
                    <span style={{ fontSize: 11, color: "var(--c-tx3)", flex: 1 }}>{formatDateTime(r.createdAt)}</span>
                    {r.kind === "PITR" && r.status === "SUCCESS" && r.targetDatabaseId && r.targetDatabaseId !== id && (
                      <a href={`/databases/${r.targetDatabaseId}`} style={{ fontSize: 11, color: "var(--c-a)" }}>{t("databases.pitrOpenRestored")}</a>
                    )}
                    {r.status === "SUCCESS" && r.note?.startsWith("legacy_unverified:") && (
                      <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{t("databases.restoreLegacyNote", { count: r.note.split(":")[1] })}</span>
                    )}
                    {r.status === "FAILED" && r.errorTail && (
                      <span className="mono" title={r.errorTail} style={{ fontSize: 11, color: "var(--c-r)", maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {r.errorTail.trim().split("\n").pop()}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </SectionCard>
      )}
    </div>
  );
}

const fieldSm: React.CSSProperties = {
  width: 64,
  padding: "5px 8px",
  background: "var(--c-el)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  color: "var(--c-tx)",
  fontSize: 12,
  fontFamily: "inherit",
};

const linkBtn: React.CSSProperties = {
  background: "transparent",
  border: "none",
  color: "var(--c-lapis)",
  fontSize: 12,
  cursor: "pointer",
  fontFamily: "inherit",
};

const limField: React.CSSProperties = {
  padding: "6px 8px",
  background: "var(--c-el)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  color: "var(--c-tx)",
  fontSize: 12,
  fontFamily: "inherit",
};

/**
 * PITR (point-in-time recovery) switch for a Postgres database. Enable is a restart-class action (the hub
 * recreates the container with WAL archiving on, verifies it end to end and auto-rolls back on failure), so it is
 * a confirmed button, not a draft setting. Disable drains un-shipped WAL first; discarding it is an explicit opt-in.
 * The ARMING state (flag on, not yet verified — e.g. the hub restarted mid-enable) offers "finish enabling".
 */
function DbPitrCard({ id, db, running, destinationType }: { id: string; db: Database; running: boolean; destinationType?: DestType }) {
  const t = useT();
  const zone = useTimeZone();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [purge, setPurge] = useState(false);
  const { data: status, isError: statusError } = useQuery({
    queryKey: ["pitr", id],
    queryFn: () => api.getDatabasePitr(id),
    refetchInterval: (q) => (q.state.data?.state === "ARMING" ? 2000 : 10000),
  });
  const state: PitrState = status?.state ?? pitrState(db);
  const errMsg = (e: unknown) => (e instanceof Error && e.message ? e.message : t("databases.actionFailed"));
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["pitr", id] });
    qc.invalidateQueries({ queryKey: ["database", id] });
  };
  const set = useMutation({
    // purgeSpool is an explicit, irreversible opt-in: only ever sent for a disable from ACTIVE (the only state that
    // shows the checkbox), never carried over from a stale tick.
    mutationFn: (enabled: boolean) => api.setDatabasePitr(id, enabled ? { enabled } : { enabled, purgeSpool: state === "ACTIVE" && purge }),
    onSuccess: (s) => {
      qc.setQueryData(["pitr", id], s); // no stale flicker until the next poll
      toast(s.enabled ? t("databases.pitrEnabled") : t("databases.pitrDisabled"), "success");
    },
    onError: (e) => toast(errMsg(e), "error"),
    onSettled: () => {
      setPurge(false);
      invalidate();
    },
  });
  // The base-backup call is SYNCHRONOUS (it returns the finished row), so the toast must follow its outcome.
  const base = useMutation({
    mutationFn: () => api.baseBackupNow(id),
    onSuccess: (r) => {
      if (r.status === "FAILED") toast(t("databases.pitrBaseFailed"), "error");
      else if (r.status === "RUNNING") toast(t("databases.pitrBaseStarted"), "success");
      else toast(t("databases.pitrBaseDone"), "success");
    },
    onError: (e) => toast(errMsg(e), "error"),
    onSettled: invalidate,
  });
  // Scheduled base backups (the PITR anchors): a local draft of the stored schedule, saved explicitly. The form
  // re-seeds from the row whenever it changes elsewhere (another tab / a save), never while the user is typing.
  const [baseDraft, setBaseDraft] = useState<{ enabled: boolean; hours: string; cron: string }>({
    enabled: db.baseBackupEnabled,
    hours: String(db.baseBackupIntervalHours ?? 24),
    cron: db.baseBackupCron ?? "",
  });
  const baseHoursInt = Math.round(Number(baseDraft.hours));
  const baseDirty =
    baseDraft.enabled !== db.baseBackupEnabled ||
    (baseDraft.enabled && baseDraft.cron.trim() !== (db.baseBackupCron ?? "")) ||
    (baseDraft.enabled && !baseDraft.cron.trim() && baseHoursInt !== (db.baseBackupIntervalHours ?? 24));
  const baseKey = `${db.baseBackupEnabled}|${db.baseBackupIntervalHours ?? ""}|${db.baseBackupCron ?? ""}`;
  const baseDirtyRef = useRef(baseDirty);
  baseDirtyRef.current = baseDirty;
  useEffect(() => {
    // Re-seed only when the user is not mid-edit (own save → draft equals the row → not dirty → harmless).
    if (!baseDirtyRef.current) setBaseDraft({ enabled: db.baseBackupEnabled, hours: String(db.baseBackupIntervalHours ?? 24), cron: db.baseBackupCron ?? "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseKey]);
  const baseSchedule = useMutation({
    mutationFn: () => {
      // Disabling sends only the switch (the hidden inputs are not part of the request).
      if (!baseDraft.enabled) return api.setBaseBackupConfig(id, { enabled: false });
      const cron = baseDraft.cron.trim();
      return api.setBaseBackupConfig(id, {
        enabled: true,
        ...(Number.isFinite(baseHoursInt) && baseHoursInt > 0 ? { intervalHours: baseHoursInt } : {}),
        cron: cron ? cron : null,
      });
    },
    onSuccess: () => {
      toast(t("databases.pitrBaseScheduleSaved"), "success");
      setBaseDraft((d) => ({ ...d, hours: Number.isFinite(baseHoursInt) && baseHoursInt > 0 ? String(baseHoursInt) : d.hours, cron: d.cron.trim() }));
    },
    onError: (e) => toast(`${t("databases.pitrBaseScheduleFailed")}: ${errMsg(e)}`, "error"),
    onSettled: () => qc.invalidateQueries({ queryKey: ["database", id] }),
  });
  // Point-in-time restore: the recoverable window (approximate bounds) + a picker modal. The restore is ASYNC on the
  // hub (202) — progress shows in the restore history (kind "Point in time") and on the new database's page.
  const { data: win, isError: winError, isLoading: winLoading } = useQuery({
    queryKey: ["pitr-window", id],
    queryFn: () => api.getPitrWindow(id),
    enabled: state === "ACTIVE",
    refetchInterval: 60_000,
  });
  const bounds = win ? pitrPickerBounds(win) : null;
  // The modal works on a SNAPSHOT of the window taken when it opened: a 60s refetch (or a transient empty window)
  // must never unmount it mid-edit or move the bounds under the user's cursor.
  const [snap, setSnap] = useState<{ earliest: string; latest: string; min: string; max: string } | null>(null);
  const [pickTime, setPickTime] = useState("");
  const [pickName, setPickName] = useState("");
  const restore = useMutation({
    mutationFn: (input: { targetTime: string; name?: string }) => api.pitrRestoreToTime(id, input),
    onSuccess: () => {
      toast(t("databases.pitrRestoreStarted"), "success");
      setSnap(null);
      qc.invalidateQueries({ queryKey: ["restores", id] });
    },
    // The hub's message (422 "not recoverable: earliest/latest…", 409 "already running") is shown INLINE in the
    // modal; the window may have moved, so refresh it for the next attempt.
    onError: () => qc.invalidateQueries({ queryKey: ["pitr-window", id] }),
  });
  const openPicker = () => {
    if (!bounds || !win?.earliest || !win?.latest) return;
    restore.reset(); // never reopen on a previous attempt's error
    setSnap({ earliest: win.earliest, latest: win.latest, min: bounds.min, max: bounds.max });
    setPickTime(bounds.initial);
    setPickName("");
  };
  const picked = fromDatetimeLocal(pickTime);
  const submitPick = () => {
    // Validate against the ORIGINAL instants, not re-parsed local strings (no second-rounding drift).
    if (!snap || !picked || picked < new Date(snap.earliest) || picked > new Date(snap.latest)) return toast(t("databases.pitrRestoreInvalidTime"), "error");
    restore.mutate({ targetTime: picked.toISOString(), ...(pickName.trim() ? { name: pickName.trim().slice(0, 60) } : {}) });
  };
  // A stale inline error (e.g. "already in progress") must not outlive the state it described.
  const resetSet = set.reset;
  useEffect(() => {
    resetSet();
  }, [state, resetSet]);
  // Every transition restarts the database (resume re-verifies; disabling an ARMING row rolls back) — confirm all.
  const enable = async () => {
    if (!(await confirm({ body: t(state === "ARMING" ? "databases.pitrResumeConfirm" : "databases.pitrEnableConfirm") }))) return;
    set.mutate(true);
  };
  const disable = async () => {
    const purging = state === "ACTIVE" && purge;
    if (!(await confirm({ body: t(purging ? "databases.pitrDisablePurgeConfirm" : "databases.pitrDisableConfirm"), danger: true }))) return;
    set.mutate(false);
  };
  const stateColor = state === "ACTIVE" ? "var(--c-g)" : state === "ARMING" ? "var(--c-run)" : "var(--c-tx3)";
  const stateLabel = state === "ACTIVE" ? t("databases.pitrStateActive") : state === "ARMING" ? t("databases.pitrStateArming") : t("databases.pitrStateOff");
  const busyLabel = set.isPending ? (set.variables ? t("databases.pitrEnabling") : t("databases.pitrDisabling")) : null;
  // the destination row answers at once; the polled status is the fallback
  const destType = destinationType ?? status?.destinationType;
  const sftp = destType === "SFTP";
  const destLabel = destType ? t(destType === "LOCAL" ? "databases.pitrDestLocal" : sftp ? "databases.pitrDestSftp" : "databases.pitrDestS3") : null;
  return (
    <SectionCard
      title={t("databases.pitrTitle")}
      desc={t("databases.pitrDesc")}
      style={{ marginBottom: 0 }}
      right={
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {state !== "ACTIVE" && (
            <Btn onClick={enable} loading={set.isPending && set.variables === true} disabled={set.isPending || sftp}>
              {busyLabel && set.variables ? busyLabel : state === "ARMING" ? t("databases.pitrResume") : t("databases.pitrEnable")}
            </Btn>
          )}
          {state === "ACTIVE" && (
            <Btn
              variant="ghost"
              onClick={openPicker}
              disabled={!bounds || running || set.isPending || restore.isPending}
              title={running ? t("databases.pitrRunningHint") : bounds ? undefined : t("databases.pitrWindowNone")}
            >
              {t("databases.pitrRestore")}
            </Btn>
          )}
          {state !== "OFF" && (
            <Btn variant="dangerGhost" onClick={disable} loading={set.isPending && set.variables === false} disabled={set.isPending}>
              {busyLabel && !set.variables ? busyLabel : t("databases.pitrDisable")}
            </Btn>
          )}
        </div>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 13 }}>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", color: "var(--c-tx2)" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span aria-hidden style={{ width: 8, height: 8, borderRadius: 999, background: stateColor }} />
            <span style={{ color: stateColor, fontWeight: 600 }}>{stateLabel}</span>
          </span>
          {state === "ACTIVE" && status?.enabledAt && <span>{t("databases.pitrEnabledSince", { date: formatDateTime(status.enabledAt) })}</span>}
          {destLabel && <span style={{ color: "var(--c-tx3)" }}>{t("databases.pitrDestination", { type: destLabel })}</span>}
        </div>
        {state === "ARMING" && <div role="status" style={{ color: "var(--c-run)" }}>{t("databases.pitrArmingHint")}</div>}
        {statusError && !status && <div role="status" style={{ color: "var(--c-am)" }}>{t("databases.pitrStatusUnavailable")}</div>}
        {sftp && <div role="status" style={{ color: "var(--c-am)" }}>{t("databases.pitrNoSftp")}</div>}
        {destType === "LOCAL" && (
          // Shown in every state: the user should know BEFORE enabling that WAL would stay on the same disk.
          <div role="status" style={{ color: "var(--c-am)" }}>{t("databases.pitrLocalWarning")}</div>
        )}
        {state === "ACTIVE" && status?.needsBaseBackup && (
          <div role="status" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", color: "var(--c-am)" }}>
            <span>{t("databases.pitrNeedsBase")}</span>
            <Btn variant="ghost" onClick={() => base.mutate()} loading={base.isPending} disabled={base.isPending || set.isPending}>
              {t("databases.pitrTakeBase")}
            </Btn>
          </div>
        )}
        {state === "ACTIVE" && (
          <label style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--c-tx2)" }} title={t("databases.pitrPurgeSpoolHint")}>
            <input type="checkbox" checked={purge} onChange={(e) => setPurge(e.target.checked)} disabled={set.isPending} />
            {t("databases.pitrPurgeSpool")}
          </label>
        )}
        {set.isError && <div role="alert" style={{ color: "var(--c-r)" }}>{errMsg(set.error)}</div>}
        <div style={{ color: "var(--c-tx3)", fontSize: 11 }}>{t("backups.walNotCounted")}</div>
        {state === "ACTIVE" && (
          <div style={{ color: "var(--c-tx3)" }}>
            {running
              ? t("databases.pitrRunningHint")
              : winLoading
                ? t("databases.pitrWindowLoading")
                : bounds && win?.earliest && win?.latest
                  ? t("databases.pitrWindow", { from: formatDateTime(win.earliest), to: formatDateTime(win.latest) })
                  : win?.reason
                    ? `${t("databases.pitrWindowNone")} — ${t(`databases.pitrWindowReason_${win.reason}`)}`
                    : winError
                      ? t("databases.pitrWindowUnavailable")
                      : t("databases.pitrWindowNone")}
          </div>
        )}
        {(state === "ACTIVE" || db.baseBackupEnabled) && (
          // Also shown for a leftover enabled schedule while PITR is off, so it can always be switched off here.
          <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 6, borderTop: "1px solid var(--c-bd)" }}>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--c-tx2)", fontWeight: 600 }} title={t("databases.pitrBaseScheduleHint")}>
                <input
                  type="checkbox"
                  checked={baseDraft.enabled}
                  onChange={(e) => setBaseDraft((d) => ({ ...d, enabled: e.target.checked }))}
                  disabled={baseSchedule.isPending}
                />
                {t("databases.pitrBaseSchedule")}
              </label>
              <span style={{ color: "var(--c-tx3)" }}>
                {db.baseBackupEnabled
                  ? t("databases.pitrBaseScheduleActive", {
                      when: db.baseBackupCron
                        ? t("databases.pitrBaseScheduleCron", { cron: db.baseBackupCron })
                        : t("databases.pitrBaseEvery", { hours: db.baseBackupIntervalHours ?? 24 }),
                    })
                  : t("databases.pitrBaseScheduleOff")}
              </span>
            </div>
            {baseDraft.enabled && (
              <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--c-tx2)" }}>
                  {t("databases.pitrBaseEveryLabel")}
                  <input
                    style={{ ...limField, width: 110 }}
                    type="number"
                    min={6}
                    max={720}
                    step={1}
                    value={baseDraft.hours}
                    onChange={(e) => setBaseDraft((d) => ({ ...d, hours: e.target.value }))}
                    disabled={baseSchedule.isPending || !!baseDraft.cron.trim()}
                    aria-label={t("databases.pitrBaseEveryLabel")}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--c-tx2)" }} title={t("databases.pitrBaseCronHint")}>
                  {t("databases.pitrBaseCron")}
                  <input
                    style={{ ...limField, width: 160 }}
                    className="mono"
                    placeholder="0 2 * * *"
                    value={baseDraft.cron}
                    onChange={(e) => setBaseDraft((d) => ({ ...d, cron: e.target.value }))}
                    disabled={baseSchedule.isPending}
                    aria-label={t("databases.pitrBaseCron")}
                  />
                </label>
              </div>
            )}
            {baseDirty && (
              <div>
                <Btn variant="ghost" onClick={() => baseSchedule.mutate()} loading={baseSchedule.isPending} disabled={baseSchedule.isPending}>
                  {t("common.save")}
                </Btn>
              </div>
            )}
            <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: 0 }}>{t("databases.pitrBaseScheduleHint")}</p>
          </div>
        )}
      </div>
      {snap && (
        <Modal onClose={() => !restore.isPending && setSnap(null)} ariaLabel={t("databases.pitrRestoreTitle")} width={520}>
          <div style={{ padding: 20, display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: 15, fontWeight: 600 }}>{t("databases.pitrRestoreTitle")}</div>
            <p style={{ fontSize: 12, color: "var(--c-tx2)", margin: 0 }}>{t("databases.pitrRestoreDesc")}</p>
            <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
              {t("databases.pitrWindow", { from: formatDateTime(snap.earliest), to: formatDateTime(snap.latest) })}
            </div>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--c-tx2)" }}>
              {t("databases.pitrTargetTime", { zone })}
              <input
                style={limField}
                type="datetime-local"
                step="1"
                min={snap.min}
                max={snap.max}
                value={pickTime}
                onChange={(e) => setPickTime(e.target.value)}
                aria-label={t("databases.pitrTargetTime", { zone })}
                disabled={restore.isPending}
              />
            </label>
            {/* The exact instant that will be sent (UTC) — removes any local-time / DST ambiguity before committing. */}
            {picked && <div className="mono" style={{ fontSize: 11, color: "var(--c-tx3)" }}>{t("databases.pitrPickedInstant", { utc: formatUtc(picked, { seconds: true }) })}</div>}
            <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: 0 }}>{t("databases.pitrTargetTimeHint")}</p>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--c-tx2)" }}>
              {t("databases.pitrNewName")}
              <input
                style={limField}
                placeholder={t("databases.pitrNewNameHint", { name: db.name })}
                aria-label={t("databases.pitrNewName")}
                value={pickName}
                maxLength={60}
                onChange={(e) => setPickName(e.target.value)}
                disabled={restore.isPending}
              />
            </label>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <Btn variant="ghost" onClick={() => setSnap(null)} disabled={restore.isPending}>{t("common.cancel")}</Btn>
              <Btn onClick={submitPick} loading={restore.isPending} disabled={restore.isPending || !pickTime}>{t("databases.pitrRestoreConfirm")}</Btn>
            </div>
            {restore.isError && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{errMsg(restore.error)}</div>}
          </div>
        </Modal>
      )}
    </SectionCard>
  );
}

function DbLimitsCard({ id, healthCmd, memoryMb, cpus }: { id: string; healthCmd: string | null; memoryMb: number | null; cpus: number | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [hc, setHc] = useState(healthCmd ?? "");
  const [mem, setMem] = useState(memoryMb != null ? String(memoryMb) : "");
  const [cpu, setCpu] = useState(cpus != null ? String(cpus) : "");
  const save = useMutation({
    mutationFn: () =>
      api.setDatabaseLimits(id, {
        healthCmd: hc.trim() || null,
        memoryMb: mem ? Number(mem) : null,
        cpus: cpu ? Number(cpu) : null,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["database", id] }),
  });
  return (
    <SectionCard title={t("databases.limits")} desc={t("databases.limitsDesc")} style={{ marginBottom: 0 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input style={{ ...limField, flex: "1 1 100%" }} placeholder={t("databases.healthCmd")} aria-label={t("databases.healthCmd")} value={hc} onChange={(e) => setHc(e.target.value)} />
        <input style={{ ...limField, width: 150 }} type="number" placeholder={t("databases.memoryMb")} aria-label={t("databases.memoryMb")} value={mem} onChange={(e) => setMem(e.target.value)} />
        <input style={{ ...limField, width: 130 }} type="number" step="0.1" placeholder={t("databases.cpus")} aria-label={t("databases.cpus")} value={cpu} onChange={(e) => setCpu(e.target.value)} />
        <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("databases.save")}</Btn>
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("databases.limitsRedeploy")}</div>}
    </SectionCard>
  );
}

function DbPublicPortCard({ id, hostPort }: { id: string; hostPort: number | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [port, setPort] = useState(hostPort != null ? String(hostPort) : "");
  const save = useMutation({
    mutationFn: () => api.setDatabasePort(id, port.trim() ? Number(port) : null),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["database", id] }),
  });
  return (
    <SectionCard title={t("databases.publicPort")} desc={t("databases.publicPortDesc")} style={{ marginBottom: 0 }}>
      <p style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 12px" }}>
        {hostPort != null ? t("databases.publicPortExposed", { port: hostPort }) : t("databases.publicPortInternal")}
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input style={{ ...limField, width: 150 }} type="number" placeholder={t("databases.publicPortField")} aria-label={t("databases.publicPortField")} value={port} onChange={(e) => setPort(e.target.value)} />
        <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("databases.save")}</Btn>
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("databases.publicPortRedeploy")}</div>}
    </SectionCard>
  );
}

type DbVolume = { name: string; path: string };

/** Extra persistent volumes for a database (name + absolute container path). The real docker volume name is
 *  derived server-side per-database; the managed data volume cannot be reused. Mirrors the app VolumesCard. */
function DbVolumesCard({ id, volumes }: { id: string; volumes: DbVolume[] }) {
  const t = useT();
  const qc = useQueryClient();
  const [rows, setRows] = useState<DbVolume[]>(volumes);
  const save = useMutation({
    mutationFn: () => api.setDatabaseVolumes(id, rows.filter((r) => r.name.trim() && r.path.trim())),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["database", id] }),
  });
  const setRow = (i: number, patch: Partial<DbVolume>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <SectionCard title={t("databases.volumes")} desc={t("databases.volumesDesc")} style={{ marginBottom: 0 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {rows.map((r, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input style={{ ...limField, width: 160 }} placeholder={t("databases.volumeName")} aria-label={t("databases.volumeName")} value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} spellCheck={false} autoComplete="off" />
            <input style={{ ...limField, flex: 1 }} placeholder={t("databases.volumePath")} aria-label={t("databases.volumePath")} value={r.path} onChange={(e) => setRow(i, { path: e.target.value })} spellCheck={false} autoComplete="off" />
            <button
              onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
              aria-label={t("common.remove")}
              style={{ background: "transparent", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx3)", cursor: "pointer", padding: "4px 9px", fontFamily: "inherit", display: "inline-flex", alignItems: "center" }}
            >
              <X size={14} />
            </button>
          </div>
        ))}
        <div style={{ display: "flex", gap: 8 }}>
          <Btn variant="ghost" onClick={() => setRows((rs) => [...rs, { name: "", path: "" }])}>{t("databases.addVolume")}</Btn>
          <div style={{ flex: 1 }} />
          <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("databases.save")}</Btn>
        </div>
      </div>
      {save.isError && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{t("databases.volumesSaveFailed")}</div>}
      {save.isSuccess && <div role="status" style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("databases.volumesRedeploy")}</div>}
    </SectionCard>
  );
}

/** Move a database to another server in the same team. Safe only before first deploy (status NEW): a
 *  provisioned database's data lives in a volume on its current server and can't cross servers, so the move
 *  is locked with a hint to back up + restore to a new database on the target instead. */
function DbServerCard({ id, teamId, serverId, status, provisioning }: { id: string; teamId: string; serverId: string; status: string; provisioning: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const { data: servers = [] } = useQuery({ queryKey: ["servers", teamId], queryFn: () => api.listServers({ teamId }) });
  const [target, setTarget] = useState(serverId);
  // Only a NEW database can move, and never while a deploy is in flight (it stays NEW client-side until the
  // provision call returns, but the server has already claimed it PROVISIONING — the API would refuse).
  const movable = status === "NEW" && !provisioning;
  const move = useMutation({
    mutationFn: () => api.moveDatabaseToServer(id, target),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["database", id] }),
  });
  // A target that cannot receive the database later is listed but off, with the reason in its label.
  const options = servers.map((s) => {
    if (s.id === serverId) return { value: s.id, label: `${s.name} ${t("databases.moveServerCurrent")}` };
    const b = serverBlock(s, ["database"]);
    return { value: s.id, label: b ? `${s.name} (${blockTag(t, b)})` : s.name, disabled: !!b };
  });
  const targetBlock = (() => {
    const s = target !== serverId ? servers.find((x) => x.id === target) : undefined;
    return s ? serverBlock(s, ["database"]) : null;
  })();
  return (
    <SectionCard title={t("databases.moveServerTitle")} desc={t("databases.moveServerDesc")} style={{ marginBottom: 0 }}>
      {!movable && <p style={{ fontSize: 12, color: "var(--c-am)", margin: "0 0 12px" }}>{t("databases.moveServerLocked")}</p>}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <Select value={target} onChange={setTarget} options={options} ariaLabel={t("databases.moveServerTitle")} disabled={!movable || move.isPending} />
        <Btn onClick={() => move.mutate()} disabled={!movable || move.isPending || target === serverId}>{t("databases.moveServerAction")}</Btn>
      </div>
      {servers.length <= 1 && <p style={{ fontSize: 12, color: "var(--c-am)", margin: "8px 0 0" }}>{t("servers.cta.noOtherServer")} <Link href="/servers/new" style={{ color: "var(--c-lapis)" }}>{t("servers.cta.addServer")}</Link></p>}
      {targetBlock && <BlockedNote block={targetBlock} serverId={target} style={{ display: "block", marginTop: 8 }} />}
      {move.isError && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{move.error instanceof Error && move.error.message ? move.error.message : t("databases.actionFailed")}</div>}
      {move.isSuccess && <div role="status" style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("databases.moveServerDone")}</div>}
    </SectionCard>
  );
}

/** A database's custom icon: a square PNG (write-gated), shown with a database fallback. Mirrors the app/
 *  project/team icon cards — the browser center-crops to a small PNG before upload to fit the 64KB cap. */
function DatabaseIconCard({ id, iconUpdatedAt, iconKey, image, engine, canWrite, onChanged }: { id: string; iconUpdatedAt: string | null; iconKey: string | null; image?: string; engine: string; canWrite: boolean; onChanged: () => void }) {
  const t = useT();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [processing, setProcessing] = useState(false);
  const url = databaseIconUrl(id, iconUpdatedAt);

  const save = useMutation({
    mutationFn: (data: string) => api.setDatabaseIcon(id, data),
    onSuccess: () => { onChanged(); toast(t("databases.iconUploaded"), "success"); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("databases.iconFailed"), "error"),
  });
  const pick = useMutation({
    mutationFn: (key: string | null) => api.setDatabaseIconKey(id, key),
    onSuccess: () => { onChanged(); toast(t("pickers.icon.saved"), "success"); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("pickers.icon.failed"), "error"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteDatabaseIcon(id),
    onSuccess: () => { onChanged(); toast(t("databases.iconRemoved"), "success"); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("databases.iconFailed"), "error"),
  });

  const onPick = async (file: File) => {
    setProcessing(true);
    try {
      let data = "";
      for (const side of [128, 96, 64]) {
        data = await cropToPngBase64(file, side);
        if (data.length * 0.75 <= 64 * 1024) break;
      }
      if (data.length * 0.75 > 64 * 1024) { toast(t("databases.iconTooLarge"), "error"); return; }
      save.mutate(data);
    } catch (e) {
      toast(t(svgErrorKey(e) ?? "databases.iconReadFailed"), "error");
    } finally {
      setProcessing(false);
    }
  };

  if (!canWrite && !url) return null; // nothing to show a read-only member with no icon

  const busy = processing || save.isPending || remove.isPending || pick.isPending;
  return (
    <Card style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
        <span style={{ width: 48, height: 48, borderRadius: 12, background: "var(--c-el)", border: "1px solid var(--c-bd)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, overflow: "hidden" }}>
          <ResourceIcon
            iconUrl={url}
            iconKey={iconKey}
            image={image}
            brand={ENGINE_LOGO[engine] ? { logo: ENGINE_LOGO[engine], slug: engine } : null}
            name={engine}
            size={32}
            fallback={<DatabaseIcon size={22} color="var(--c-tx3)" />}
          />
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: 14 }}>{t("databases.iconTitle")}</div>
          <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("databases.iconHint")}</div>
        </div>
        {canWrite && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Btn variant="ghost" icon={CloudUpload} onClick={() => fileRef.current?.click()} disabled={busy}>
              {busy ? "…" : url ? t("databases.iconReplace") : t("databases.iconUpload")}
            </Btn>
            {url && <Btn variant="ghost" icon={Trash2} onClick={() => remove.mutate()} disabled={busy}>{t("databases.iconRemove")}</Btn>}
          </div>
        )}
      </div>
      {canWrite && (
        <div style={{ marginTop: 16 }}>
          <IconKeyPicker value={iconKey} onChange={(k) => pick.mutate(k)} disabled={busy} hasUpload={!!url} />
        </div>
      )}
      <input ref={fileRef} type="file" accept={ICON_ACCEPT} style={{ display: "none" }}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void onPick(f); }} />
    </Card>
  );
}

