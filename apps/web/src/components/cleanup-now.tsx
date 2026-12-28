"use client";

import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, api } from "../lib/api";
import { formatDateTime } from "../lib/format-time";
import { formatBytes } from "../lib/import";
import { runResult } from "../lib/fleet-run";
import type { CleanupPreview, CleanupRunResult, ServerView } from "../lib/types";
import { useT } from "../i18n/provider";
import { Btn } from "./ui";
import { ProgressRun, useFleetJob } from "./progress-run";
import { RadioInput } from "@/components/native-controls";

const panel: React.CSSProperties = { border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12, margin: "8px 0 0", background: "var(--c-el)", fontSize: 12, color: "var(--c-tx2)" };
const actions: React.CSSProperties = { display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 };

/** Which unused volumes go, or why none does. */
function PreviewVolumes({ volumes }: { volumes: NonNullable<CleanupPreview["volumes"]> }) {
  const t = useT();
  if (volumes.state !== "listed") return <p style={{ margin: "6px 0 0" }}>{t(`servers.cleanupVolumesKept_${volumes.state}`)}</p>;
  if (volumes.candidates.length === 0) return null;
  const more = volumes.total - volumes.candidates.length;
  return (
    <>
      <details style={{ margin: "6px 0 0" }}>
        <summary style={{ cursor: "pointer" }}>{t("servers.cleanupVolumesShow", { count: volumes.candidates.length })}</summary>
        <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, maxHeight: 240, overflowY: "auto" }}>
          {volumes.candidates.map((v) => (
            <li key={v.name} style={{ padding: "2px 0", overflowWrap: "anywhere" }}>
              <code>{v.name}</code> <span style={{ color: "var(--c-tx3)" }}>{t("servers.cleanupVolumeMade", { time: formatDateTime(v.createdAt) })}</span>
            </li>
          ))}
        </ul>
      </details>
      {more > 0 && <p style={{ margin: "4px 0 0", color: "var(--c-tx3)" }}>{t("servers.cleanupVolumesMore", { count: more })}</p>}
    </>
  );
}

/** The preview's lines: what goes, how much of it, and the total. */
function PreviewList({ preview }: { preview: CleanupPreview }) {
  const t = useT();
  return (
    <>
      <ul style={{ listStyle: "none", margin: "8px 0 0", padding: 0 }}>
        {preview.items.map((i) => (
          <li key={i.kind} style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", padding: "2px 0" }}>
            <span>
              {t(`servers.cleanupKind_${i.kind}`, { gb: preview.cacheKeepGb, mb: preview.journalKeepMb })}
              {i.count !== null ? ` · ${t("servers.cleanupItemCount", { count: i.count })}` : ""}
            </span>
            <span>{i.bytes === null ? t("servers.cleanupUnknownSize") : formatBytes(i.bytes)}</span>
          </li>
        ))}
      </ul>
      {preview.volumes && <PreviewVolumes volumes={preview.volumes} />}
      <p style={{ margin: "8px 0 0", fontWeight: 600, color: "var(--c-tx)" }}>{t("servers.cleanupPreviewTotal", { size: formatBytes(preview.totalBytes) })}</p>
      <p style={{ margin: "4px 0 0", color: "var(--c-tx3)" }}>{t("servers.cleanupPreviewNote")}</p>
    </>
  );
}

/**
 * "Clean up now" with a look first: the button asks the server what would be removed, and nothing goes until the person confirms. It also
 * holds the server's mode (automatic or ask first) and the scheduled cleanup that waits for approval. `primary` = cleaning is the next thing to
 * do; `onPanel` hears when a list with its own confirm button is open, so that the screen keeps one main button.
 */
export function CleanupNow({ server, primary = true, onPanel }: { server: ServerView; primary?: boolean; onPanel?: (open: boolean) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const id = server.id;
  const online = server.status === "ONLINE";
  const state = useQuery({ queryKey: ["server-cleanup-state", id], queryFn: () => api.cleanupState(id), retry: false, refetchInterval: 60_000 });
  const preview = useMutation({ mutationFn: () => api.cleanupPreview(id) });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["server-cleanup-state", id] });
    qc.invalidateQueries({ queryKey: ["server", id] });
    qc.invalidateQueries({ queryKey: ["server-disk-usage", id] });
    qc.invalidateQueries({ queryKey: ["metrics", id] });
    qc.invalidateQueries({ queryKey: ["server-events", id] });
  };
  // The hub runs it in the background: leaving the page does not stop it, and coming back finds it again.
  const { job, begin, forget } = useFleetJob<CleanupRunResult>(`cleanup:${id}`);
  const run = useMutation({
    mutationFn: (approve: string | null) => api.startCleanup(id, approve ?? undefined),
    onSuccess: (started) => {
      begin(started);
      preview.reset();
    },
    // the list is no longer the one the hub kept (someone else looked, or a setting changed): show the present one
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409 && e.code !== "server_busy" && preview.data) preview.mutate();
    },
    onSettled: refresh,
  });
  const cleaning = run.isPending || (!!job && !job.finishedAt);
  const endedAt = job?.finishedAt;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (endedAt) refreshRef.current();
  }, [endedAt]);
  const dismiss = useMutation({ mutationFn: () => api.dismissCleanup(id), onSettled: refresh });
  const mode = useMutation({ mutationFn: (askFirst: boolean) => api.setCleanupConfig(id, { enabled: server.cleanupEnabled, askFirst }), onSettled: refresh });
  // The settings decide what a cleanup removes: a list shown before they changed no longer tells the truth, and the hub drops a waiting one.
  const settings = `${server.cleanupVolumes}|${server.cleanupCacheKeepGb}|${server.cleanupJournalKeepMb}`;
  const resetPreview = preview.reset;
  useEffect(() => {
    resetPreview();
    void qc.invalidateQueries({ queryKey: ["server-cleanup-state", id] });
  }, [settings, id, qc, resetPreview]);
  const waiting = state.data?.waiting ?? null;
  const deferred = state.data?.deferred;
  const askFirst = mode.isPending ? mode.variables : (state.data?.askFirst ?? false);
  const removesVolumes = (p: CleanupPreview) => p.items.some((i) => i.kind === "volumes" && i.count !== 0);
  // volumes go only with the list that names them; without any on it there is nothing to hold the run to
  const approvalOf = (p: CleanupPreview) => (p.volumes?.candidates.length ? p.preparedAt : null);
  const offlineTitle = online ? undefined : t("servers.cleanOffline");
  const failed = mode.error ?? dismiss.error;
  const panelOpen = !!preview.data || !!waiting || (preview.isError && online);
  const onPanelRef = useRef(onPanel);
  onPanelRef.current = onPanel;
  useEffect(() => onPanelRef.current?.(panelOpen), [panelOpen]);

  return (
    <div style={{ margin: "0 0 12px" }}>
      <Btn
        className="phone-wide"
        variant={primary && !panelOpen ? "primary" : "ghost"}
        onClick={() => {
          run.reset();
          preview.mutate();
        }}
        disabled={!online || cleaning}
        loading={preview.isPending}
        title={offlineTitle}
      >
        {cleaning ? t("servers.cleaning") : t("servers.cleanNow")}
      </Btn>
      {job && (
        <div style={{ margin: "8px 0" }}>
          <ProgressRun
            job={job}
            nameOf={() => server.name}
            resultOf={(it) => runResult(t, "cleanup", it)}
            title={t("progressRun.cleanupRunning")}
            footer={
              job.finishedAt ? (
                <Btn variant="ghost" onClick={forget}>{t("bulk.close")}</Btn>
              ) : (
                <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "8px 0 0" }}>{t("progressRun.keepsRunning")}</p>
              )
            }
          />
        </div>
      )}
      <div role="status" aria-live="polite">
        {preview.isPending && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "6px 0 0" }}>{t("servers.cleanupPreviewing")}</p>}
        {preview.isError && <p style={{ fontSize: 12, color: "var(--c-r)", margin: "6px 0 0" }}>{t("servers.cleanupPreviewFailed", { error: (preview.error as Error).message })}</p>}
        {/* a full or slow disk can fail the look first; that must not stop the cleanup it needs */}
        {preview.isError && online && (
          <>
            {server.cleanupVolumes && <p style={{ fontSize: 12, margin: "6px 0 0", color: "var(--c-tx2)" }}>{t("servers.cleanupVolumesNoList")}</p>}
            <div style={actions}>
              <Btn onClick={() => run.mutate(null)} disabled={cleaning} loading={run.isPending}>{t("servers.cleanupWithoutPreview")}</Btn>
            </div>
          </>
        )}
        {run.isError && <p style={{ fontSize: 12, margin: "6px 0 0", color: "var(--c-r)" }}>{`${t("servers.cleanFailed")}: ${(run.error as Error).message}`}</p>}
      </div>

      {deferred && !cleaning && <p style={{ fontSize: 12, color: "var(--c-tx2)", margin: "6px 0 0" }}>{t(`servers.cleanupDeferred_${deferred.reason}`, { time: formatDateTime(deferred.at) })}</p>}

      {preview.data && (
        <section aria-label={t("servers.cleanupPreviewTitle")} style={panel}>
          <strong style={{ color: "var(--c-tx)" }}>{t("servers.cleanupPreviewTitle")}</strong>
          <PreviewList preview={preview.data} />
          {removesVolumes(preview.data) && <p style={{ margin: "6px 0 0", color: "var(--c-r)" }}>{t("servers.cleanConfirmVolumes")}</p>}
          <div style={actions}>
            <Btn variant={removesVolumes(preview.data) ? "danger" : "primary"} onClick={() => run.mutate(approvalOf(preview.data))} disabled={!online || cleaning} loading={run.isPending}>
              {t("servers.cleanupConfirm")}
            </Btn>
            <Btn variant="ghost" onClick={() => preview.reset()} disabled={run.isPending}>
              {t("common.cancel")}
            </Btn>
          </div>
        </section>
      )}

      {waiting && !preview.data && (
        <section aria-label={t("servers.cleanupApprove")} style={{ ...panel, borderColor: "var(--c-am)" }}>
          <strong style={{ color: "var(--c-tx)" }}>{t("servers.cleanupWaiting", { time: formatDateTime(waiting.preparedAt) })}</strong>
          <PreviewList preview={waiting} />
          {removesVolumes(waiting) && <p style={{ margin: "6px 0 0", color: "var(--c-r)" }}>{t("servers.cleanConfirmVolumes")}</p>}
          <div style={actions}>
            <Btn variant={removesVolumes(waiting) ? "danger" : "primary"} onClick={() => run.mutate(waiting.preparedAt)} disabled={!online || cleaning} loading={run.isPending} title={offlineTitle}>
              {t("servers.cleanupApprove")}
            </Btn>
            <Btn variant="ghost" onClick={() => dismiss.mutate()} disabled={run.isPending} loading={dismiss.isPending}>
              {t("servers.cleanupDismiss")}
            </Btn>
          </div>
        </section>
      )}

      {state.data && (
        <fieldset style={{ border: 0, margin: "10px 0 0", padding: 0, fontSize: 13, color: "var(--c-tx2)" }}>
          <legend style={{ fontSize: 12, color: "var(--c-tx3)", padding: 0, marginBottom: 4 }}>{t("servers.cleanupModeLegend")}</legend>
          {([false, true] as const).map((ask) => (
            <label key={String(ask)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 0" }}>
              <RadioInput name={`cleanup-mode-${id}`} checked={askFirst === ask} onChange={() => mode.mutate(ask)} disabled={mode.isPending} />
              {t(ask ? "servers.cleanupModeAsk" : "servers.cleanupModeAuto")}
            </label>
          ))}
        </fieldset>
      )}
      {failed && <p role="alert" style={{ fontSize: 12, color: "var(--c-r)", margin: "6px 0 0" }}>{(failed as Error).message}</p>}
    </div>
  );
}
