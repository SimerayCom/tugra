"use client";

import { usableDestinations } from "../../../../lib/destinations";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { BackupRunModal } from "../../../../components/backup-run-modal";
import { useConfirm } from "../../../../components/confirm";
import { useToast } from "../../../../components/toast";
import { FollowedRun, useFollowedRun } from "../../../../components/followed-run";
import { OpProgress } from "../../../../components/progress-view";
import { BackupPolicyCard } from "../../../../components/backups/backup-policy-card";
import { ComposeDumpsEditor } from "../../../../components/backups/compose-dumps-editor";
import { VolumePolicyTable, type PolicyVolume } from "../../../../components/backups/volume-policy-table";
import { scheduleFromFields, scheduleToFields, type ScheduleValue } from "../../../../components/backups/schedule-field";
import { retentionFromFields, retentionToFields, type RetentionValue } from "../../../../components/backups/retention-fields";
import { CopyRow } from "../../../../components/copy-row";
import { IconBtn } from "../../../../components/icon-btn";
import { TextBtn } from "@/components/choice";
import { Button } from "@/components/shadcn/button";
import { cn } from "@/lib/cn";
import { ActivitySpinner, Btn, SectionCard } from "../../../../components/ui";
import { useT } from "../../../../i18n/provider";
import { api, ApiError } from "../../../../lib/api";
import { appRestartKey, mayBeDown } from "../../../../lib/app-restart";
import { backupColor, formatSize, lastErrorLine } from "../../../../lib/backups";
import { type AppVolume, type HostMount } from "../../../../lib/types";
import { envField, volField } from "./app-detail-shared";
import { formatDateTime } from "../../../../lib/format-time";
import { CheckInput, NativeSelect } from "@/components/native-controls";

/** A backup file the hub wrote for a compose database dump (volume-backup-script dumpBackupFilename), never a volume's archive. */
export function isDumpBackupFile(filename: string): boolean {
  return /\.dump\.gz(\.gpg)?$/.test(filename);
}

export function VolumesCard({ id, volumes }: { id: string; volumes: AppVolume[] }) {
  const t = useT();
  const qc = useQueryClient();
  const [rows, setRows] = useState<AppVolume[]>(volumes.length ? volumes : []);
  const save = useMutation({
    mutationFn: (accepted?: { acknowledgeDataLeftBehind: true }) =>
      api.setAppVolumes(
        id,
        rows.filter((r) => r.name.trim() && r.path.trim()),
        accepted,
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  // The hub refuses volumes a clustered app may have left on another server; going on takes a second, explicit press.
  const leftBehind = save.error instanceof ApiError && save.error.code === "data_left_behind" ? save.error : null;
  const dataServer = typeof leftBehind?.data?.server === "string" ? leftBehind.data.server : null;
  const setRow = (i: number, patch: Partial<AppVolume>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <SectionCard title={t("apps.volumes")} desc={t("apps.volumesDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {rows.map((r, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input style={{ ...envField, flex: "0 1 160px", minWidth: 0 }} placeholder={t("apps.volumeName")} value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} aria-label={t("apps.volumeName")} />
            <input style={{ ...envField, flex: "1 1 150px", minWidth: 0 }} placeholder={t("apps.volumePath")} value={r.path} onChange={(e) => setRow(i, { path: e.target.value })} aria-label={t("apps.volumePath")} />
            <IconBtn label={t("common.remove")} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
              <X size={14} />
            </IconBtn>
          </div>
        ))}
        <div style={{ display: "flex", gap: 8 }}>
          <Btn variant="ghost" onClick={() => setRows((rs) => [...rs, { name: "", path: "" }])}>{t("apps.addVolume")}</Btn>
          <div style={{ flex: 1 }} />
          <Btn onClick={() => save.mutate(undefined)} disabled={save.isPending}>{t("apps.save")}</Btn>
        </div>
      </div>
      {leftBehind && (
        <div role="alert" style={{ marginTop: 10, padding: 10, border: "1px solid var(--c-am)", borderRadius: "var(--r1)", fontSize: 12, color: "var(--c-tx)" }}>
          <strong>{t("apps.volumesDataTitle")}</strong>
          <p style={{ margin: "4px 0" }}>{dataServer ? t("apps.volumesDataOn", { server: dataServer }) : t("apps.volumesDataUnsure")}</p>
          <p style={{ margin: "4px 0 8px", color: "var(--c-tx3)" }}>{t(dataServer ? "apps.volumesDataHow" : "apps.volumesDataUnsureHow")}</p>
          <Btn variant="danger" onClick={() => save.mutate({ acknowledgeDataLeftBehind: true })} disabled={save.isPending}>{t("apps.volumesDataGoOn")}</Btn>
        </div>
      )}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envRedeploy")}</div>}
    </SectionCard>
  );
}

export function HostMountsCard({ id, hostMounts }: { id: string; hostMounts: HostMount[] }) {
  const t = useT();
  const qc = useQueryClient();
  const [rows, setRows] = useState<HostMount[]>(hostMounts.length ? hostMounts : []);
  const save = useMutation({
    mutationFn: () =>
      api.setAppHostMounts(
        id,
        rows.filter((r) => r.hostPath.trim() && r.containerPath.trim()),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const setRow = (i: number, patch: Partial<HostMount>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <SectionCard title={t("apps.hostMounts")} desc={t("apps.hostMountsDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {rows.map((r, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input style={{ ...envField, flex: 1, minWidth: 150 }} placeholder={t("apps.hostMountHostPath")} value={r.hostPath} onChange={(e) => setRow(i, { hostPath: e.target.value })} aria-label={t("apps.hostMountHostPath")} />
            <span style={{ color: "var(--c-tx3)" }}>→</span>
            <input style={{ ...envField, flex: 1, minWidth: 150 }} placeholder={t("apps.hostMountContainerPath")} value={r.containerPath} onChange={(e) => setRow(i, { containerPath: e.target.value })} aria-label={t("apps.hostMountContainerPath")} />
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--c-tx2)" }}>
              <CheckInput checked={r.readOnly !== false} onChange={(e) => setRow(i, { readOnly: e.target.checked })} />
              {t("apps.hostMountReadOnly")}
            </label>
            <IconBtn label={t("common.remove")} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
              <X size={14} />
            </IconBtn>
          </div>
        ))}
        <div style={{ display: "flex", gap: 8 }}>
          <Btn variant="ghost" onClick={() => setRows((rs) => [...rs, { hostPath: "", containerPath: "", readOnly: true }])}>{t("apps.addHostMount")}</Btn>
          <div style={{ flex: 1 }} />
          <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("apps.save")}</Btn>
        </div>
      </div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 10, lineHeight: 1.5 }}>{t("apps.hostMountsHint")}</p>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envRedeploy")}</div>}
    </SectionCard>
  );
}

export function VolumeBackupsCard({ id, volumes, teamId, clustered, composeServices }: { id: string; volumes: PolicyVolume[]; teamId?: string; /** Runs in a Swarm cluster: its volume is copied while it runs, and restored only while it is stopped. */ clustered?: boolean; /** Set for a compose app: its services, for its database dumps. */ composeServices?: string[] }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const { data: backups = [] } = useQuery({ queryKey: ["volBackups", id], queryFn: () => api.listVolumeBackups(id), refetchInterval: 5000 });
  const { data: destinations = [] } = useQuery({ queryKey: ["destinations"], queryFn: () => api.listDestinations() });
  // The schedule/retention/policies/usage come from GET volume-backups/config (not the Application view).
  const { data: cfg } = useQuery({ queryKey: ["volBackupConfig", id], queryFn: () => api.getVolumeBackupConfig(id) });
  const [sched, setSched] = useState(false);
  const [schedule, setSchedule] = useState<ScheduleValue>(scheduleFromFields(null, null));
  const [retention, setRetention] = useState<RetentionValue>(retentionFromFields(null, null, null));
  const [dest, setDest] = useState("");
  // stop the containers that mount a volume while it is copied (a consistent copy; the app is down meanwhile)
  const [quiesce, setQuiesce] = useState(false);
  // ... and start them again once the volume is copied on the server's disk: the upload reads that copy
  const [localCopy, setLocalCopy] = useState(false);
  // Hydrate the form ONCE per app. A later refetch (window focus, or a per-volume policy save invalidating this
  // query) must not overwrite the operator's unsaved schedule/retention/destination edits; the card's own save
  // leaves the form already holding the saved values.
  const hydratedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!cfg || hydratedFor.current === id) return;
    hydratedFor.current = id;
    setSched(cfg.enabled);
    setSchedule(scheduleFromFields(cfg.intervalHours, cfg.cron));
    setRetention(retentionFromFields(cfg.retention, cfg.retentionDays, cfg.maxSizeGb));
    setDest(cfg.destinationId ?? "");
    setQuiesce(cfg.quiesce === "stop" || cfg.quiesce === "snapshot");
    setLocalCopy(cfg.quiesce === "snapshot");
  }, [cfg, id]);
  const invalidate = () => qc.invalidateQueries({ queryKey: ["volBackups", id] });
  // The backup call returns once the run has finished, so the toast reports the outcome (a FAILED run is not an HTTP error).
  const backupNow = useMutation({
    mutationFn: () => api.volumeBackupNow(id),
    onSuccess: (runs) => {
      invalidate();
      if (runs.some((r) => r.status === "FAILED")) toast(t("apps.volBackupFailed"), "error");
      else toast(t("apps.volBackupDone"), "success");
    },
  });
  // Restore overwrites the volume and only returns when the agent is done: announce the start, then the end, and
  // keep every Restore button locked while it runs so a second click can never fire a second overwrite.
  const restoreRun = useFollowedRun(`volume.restore:${id}`);
  const importRun = useFollowedRun(`volume.import:${id}`);
  const restore = useMutation({
    mutationFn: ({ bid }: { bid: string; dump: boolean }) => api.restoreVolumeBackup(id, bid, restoreRun.begin()),
    onMutate: ({ dump }) => { toast(t(dump ? "apps.dumpRestoreStarted" : "apps.volRestoreStarted"), "info"); },
    onSuccess: (_r, { dump }) => {
      restoreRun.forget();
      toast(t(dump ? "apps.dumpRestoreDone" : "apps.volRestoreDone"), "success");
    },
    onError: restoreRun.refused,
    onSettled: invalidate,
  });
  // A compose database dump is told by its file (the hub writes `<ts>.dump.gz[.gpg]` for a dump, never for a volume: a volume may
  // itself be named `dump-…`); restoring it loads it into the RUNNING database, not into a volume, so it has its own texts.
  const restoreBackup = async (bid: string, filename: string) => {
    if (restore.isPending) return;
    const dump = isDumpBackupFile(filename);
    const body = dump ? t("apps.dumpRestoreConfirm") : t(clustered ? "apps.volRestoreConfirmCluster" : "apps.volRestoreConfirm");
    if (!(await confirm({ body, danger: true }))) return;
    if (restore.isPending) return; // a second confirm may have resolved while the first restore was already running
    restore.mutate({ bid, dump });
  };
  const del = useMutation({ mutationFn: (bid: string) => api.deleteVolumeBackup(id, bid), onSuccess: invalidate, meta: { successMessage: t("common.deleted") } });
  // Migrator export: a presigned migration URL for an S3 backup (feed it to import-from-URL elsewhere).
  const [exported, setExported] = useState<{ id: string; url: string } | null>(null);
  const exportUrl = useMutation({
    mutationFn: (bid: string) => api.exportVolumeBackupUrl(id, bid),
    onSuccess: (res, bid) => setExported({ id: bid, url: res.url }),
  });
  // Run-detail modal: keep only the id so the open modal tracks the polled row (e.g. RUNNING → FAILED).
  const [runDetailId, setRunDetailId] = useState<string | null>(null);
  const runDetail = backups.find((b) => b.id === runDetailId) ?? null;
  // a run keeps going in the hub: its row brings the live view back after a reload
  const running = backups.find((b) => b.status === "RUNNING");
  const save = useMutation({
    mutationFn: () => {
      const r = retentionToFields(retention);
      return api.setVolumeBackupConfig(id, { enabled: sched, ...scheduleToFields(schedule), retention: r.retention ?? 7, retentionDays: r.retentionDays, maxSizeGb: r.maxSizeGb, destinationId: dest || null, quiesce: quiesce ? (localCopy ? "snapshot" : "stop") : "none" });
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["app", id] }); qc.invalidateQueries({ queryKey: ["volBackupConfig", id] }); },
    meta: { successMessage: t("apps.saved") },
  });

  // Migrator data-pull: import a volume's data from an external staged tar(.gz) URL (overwrites the volume).
  const [showImport, setShowImport] = useState(false);
  const [impVol, setImpVol] = useState(volumes[0]?.name ?? "");
  const [impUrl, setImpUrl] = useState("");
  const [impGzip, setImpGzip] = useState(true);
  const [impEnc, setImpEnc] = useState(false);
  const [impKey, setImpKey] = useState("");
  const importMut = useMutation({
    mutationFn: () =>
      api.importVolumeFromUrl(id, {
        volumeName: impVol,
        url: impUrl.trim(),
        gzip: impGzip,
        encrypted: impEnc,
        encryptionKey: impEnc ? impKey : undefined,
      }, importRun.begin()),
    onSuccess: () => { importRun.forget(); setShowImport(false); setImpUrl(""); setImpKey(""); invalidate(); },
    onError: importRun.refused,
  });

  return (
    <SectionCard
      title={t("apps.volBackups")}
      desc={t("apps.volBackupsDesc")}
      right={
        <>
          <Btn variant="ghost" onClick={() => setShowImport((v) => !v)}>{t("apps.volImport")}</Btn>
          <Btn onClick={() => backupNow.mutate()} disabled={backupNow.isPending}>
            {backupNow.isPending ? t("databases.backingUp") : t("databases.backupNow")}
          </Btn>
        </>
      }
    >
      <div role="note" style={{ fontSize: 12, color: "var(--c-am)", marginBottom: 12, lineHeight: 1.5 }}>
        {t("apps.volBackupsWarn")}
      </div>
      {(backupNow.isPending || running) && <OpProgress title={t("progressRun.backupRunning")} since={running?.createdAt ?? backupNow.submittedAt} />}
      <FollowedRun run={restoreRun} title={t("progressRun.restoreRunning")} pending={restore.isPending} />
      <FollowedRun run={importRun} title={t("progressRun.importRunning")} pending={importMut.isPending} />
      {runDetail && (
        <BackupRunModal
          run={runDetail}
          destinationName={destinations.find((d) => d.id === runDetail.destinationId)?.name ?? null}
          exportUrl={(bid) => api.exportVolumeBackupUrl(id, bid)}
          onClose={() => setRunDetailId(null)}
        />
      )}
      {showImport && (
        <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12, marginBottom: 14, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.volImportDesc")}</div>
          <label style={{ fontSize: 12, color: "var(--c-tx3)", display: "flex", alignItems: "center", gap: 6 }}>
            {t("apps.volImportVolume")}
            <NativeSelect style={{ ...volField, width: "auto" }} value={impVol} onChange={(e) => setImpVol(e.target.value)}>
              {volumes.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
            </NativeSelect>
          </label>
          <input style={{ ...volField, width: "100%" }} placeholder="https://…/volume.tar.gz" value={impUrl} onChange={(e) => setImpUrl(e.target.value)} aria-label={t("apps.volImportUrl")} />
          <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
            <label style={{ fontSize: 12, color: "var(--c-tx3)", display: "flex", alignItems: "center", gap: 6 }}>
              <CheckInput checked={impGzip} onChange={(e) => setImpGzip(e.target.checked)} /> {t("apps.volImportGzip")}
            </label>
            <label style={{ fontSize: 12, color: "var(--c-tx3)", display: "flex", alignItems: "center", gap: 6 }}>
              <CheckInput checked={impEnc} onChange={(e) => setImpEnc(e.target.checked)} /> {t("apps.volImportEncrypted")}
            </label>
            {impEnc && <input style={{ ...volField, flex: 1, minWidth: 160 }} type="password" placeholder={t("apps.volImportKey")} value={impKey} onChange={(e) => setImpKey(e.target.value)} aria-label={t("apps.volImportKey")} />}
          </div>
          <div style={{ fontSize: 12, color: "var(--c-am)" }}>{t("apps.volImportWarn")}</div>
          <div>
            <Btn
              onClick={async () => { if (await confirm({ body: t("apps.volImportConfirm"), danger: true })) importMut.mutate(); }}
              disabled={importMut.isPending || !impVol || !impUrl.trim() || (impEnc && !impKey)}
            >
              {importMut.isPending ? "…" : t("apps.volImportRun")}
            </Btn>
          </div>
          {importMut.isError && <div style={{ color: "var(--c-r)", fontSize: 12 }}>{(importMut.error as Error).message}</div>}
        </div>
      )}

      <BackupPolicyCard
        enabled={sched}
        onEnabled={setSched}
        schedule={schedule}
        onSchedule={setSchedule}
        retention={retention}
        onRetention={setRetention}
        destinationId={dest}
        onDestination={setDest}
        destinations={usableDestinations(destinations, teamId)}
        usage={cfg?.usage}
        minGapHours={1}
        onSave={() => save.mutate()}
        saving={save.isPending}
        error={save.isError ? (save.error as Error).message : null}
      >
        {!clustered && <div style={{ display: "grid", gap: 2 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)", minHeight: 32 }}>
            <CheckInput checked={quiesce} onChange={(e) => setQuiesce(e.target.checked)} />
            {t("apps.volBackupQuiesce")}
          </label>
          <span style={{ fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t("apps.volBackupQuiesceDesc")}</span>
          {quiesce && (
            <>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)", minHeight: 32 }}>
                <CheckInput checked={localCopy} onChange={(e) => setLocalCopy(e.target.checked)} />
                {t("apps.volBackupLocalCopy")}
              </label>
              <span style={{ fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t("apps.volBackupLocalCopyDesc")}</span>
            </>
          )}
        </div>}
        <VolumePolicyTable appId={id} volumes={volumes} policies={cfg?.policies ?? []} />
      </BackupPolicyCard>

      {composeServices && <ComposeDumpsEditor appId={id} dumps={cfg?.composeDumps ?? []} services={composeServices} />}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {backups.map((b) => (
          <div key={b.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: backupColor(b.status) }}>{b.status}</span>
              <span className="mono" style={{ fontSize: 12, color: "var(--c-tx2)", width: 90 }}>{b.volumeName}</span>
              <span style={{ fontSize: 12, color: "var(--c-tx3)", flex: 1 }}>{formatSize(b.sizeBytes)}</span>
              <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{formatDateTime(b.createdAt)}</span>
              <TextBtn onClick={() => setRunDetailId(b.id)} className="text-xs text-(--c-tx2)">{t("databases.runDetails")}</TextBtn>
              {b.destinationType === "S3" && b.status === "SUCCESS" && (
                <TextBtn onClick={() => exportUrl.mutate(b.id)} disabled={exportUrl.isPending} title={t("apps.volExportHint")} className="text-xs text-(--c-a)">
                  {exportUrl.isPending && exportUrl.variables === b.id ? "…" : t("apps.volExportUrl")}
                </TextBtn>
              )}
              <TextBtn
                onClick={() => void restoreBackup(b.id, b.filename)}
                disabled={restore.isPending}
                aria-busy={restore.isPending && restore.variables?.bid === b.id}
                className={cn("text-xs disabled:cursor-default", restore.variables?.bid === b.id && "disabled:opacity-100")}
              >
                {restore.isPending && restore.variables?.bid === b.id ? t("apps.volRestoring") : t("databases.restore")}
              </TextBtn>
              <Button variant="ghost" size="icon" aria-label={t("common.delete")} aria-busy={(del.isPending && del.variables === b.id) || undefined} disabled={del.isPending && del.variables === b.id} onClick={async () => { if (await confirm({ body: t("common.deleteNamedConfirm", { name: formatDateTime(b.createdAt) }), danger: true })) del.mutate(b.id); }} className="cursor-pointer text-(--c-r)">{del.isPending && del.variables === b.id ? <ActivitySpinner /> : <X size={14} />}</Button>
            </div>
            {b.status === "FAILED" && (
              // A failed row must say WHY (not look empty): the last line of the scrubbed output, full text in the modal.
              <div className="mono" title={b.errorTail ?? undefined} style={{ padding: "0 12px", fontSize: 12, color: "var(--c-r)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {lastErrorLine(b.errorTail) ?? t("databases.runNoReason")}
              </div>
            )}
            {mayBeDown(b) && b.appRestart && (
              // its own line: the copy can be stored while the app that was stopped for it is still down
              <div style={{ padding: "0 12px", fontSize: 12, color: b.appRestart === "DOWN" ? "var(--c-r)" : "var(--c-am)", lineHeight: 1.5 }}>
                {b.copyExitCode === 0 ? `${t("databases.runCopyStored")}. ` : ""}{t(`databases.${appRestartKey(b.appRestart)}`)}
              </div>
            )}
            {exported?.id === b.id && (
              <div style={{ padding: "0 4px 4px" }}>
                <CopyRow label={t("apps.volExportUrl")} value={exported.url} copy={t("apps.copy")} secret />
                <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 2 }}>{t("apps.volExportExpiry")}</div>
              </div>
            )}
          </div>
        ))}
        {backups.length === 0 && <div style={{ color: "var(--c-tx3)", fontSize: 13 }}>{t("apps.noVolBackups")}</div>}
      </div>
      {restore.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(restore.error as Error).message}</div>}
      {exportUrl.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(exportUrl.error as Error).message}</div>}
    </SectionCard>
  );
}
