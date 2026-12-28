"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { bulkSummary } from "../lib/bulk";
import { useT } from "../i18n/provider";
import type { FleetJobItem, FleetPatchApplyRow, FleetPatchCheckRow, ServerView } from "../lib/types";
import { useConfirm } from "./confirm";
import { Modal } from "./modal";
import { ProgressRun, useFleetJob, type RunResult } from "./progress-run";
import { Btn } from "./ui";
import { CheckInput } from "@/components/native-controls";

/**
 * Check + apply OS package updates across many selected servers at once (fleet op). Both steps run as a background job in the hub:
 * the request answers at once and this window follows the job live (one line per server), so a long fleet never hits a proxy
 * timeout, and closing the window or reloading the page does not stop it (reopening shows the same job). Each server is role-gated
 * in its own team on the server side; non-writable ones are skipped. It never restarts a server.
 */
export function PatchBulkModal({
  servers,
  selectedIds,
  onClose,
}: {
  servers: ServerView[];
  selectedIds: string[];
  onClose: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const sum = bulkSummary(servers, new Set(selectedIds));
  const nameOf = (id: string) => servers.find((s) => s.id === id)?.name ?? id;
  const confirm = useConfirm();
  // Default: leave the container engine out, so no app on any selected server restarts. Unticking it is confirmed.
  const [keepApps, setKeepApps] = useState(true);
  // the scope the last apply ran with, kept with the job so the summary can say what was left out on purpose
  const [appliedScope, setAppliedScope] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem("tugra.fleetJob.patch-apply.scope");
    } catch {
      return null;
    }
  });
  const checkJob = useFleetJob<FleetPatchCheckRow>("patch-check");
  const applyJob = useFleetJob<FleetPatchApplyRow>("patch-apply");

  const startCheck = useMutation({ mutationFn: () => api.startCheckUpdatesJob(selectedIds), onSuccess: (j) => checkJob.begin(j) });
  const startApply = useMutation({
    mutationFn: () => api.startUpgradeAllJob(selectedIds, keepApps ? "except-engine" : "all"),
    onSuccess: (j) => {
      const scope = keepApps ? "except-engine" : "all";
      try {
        window.localStorage.setItem("tugra.fleetJob.patch-apply.scope", scope);
      } catch {
        /* ignore */
      }
      setAppliedScope(scope);
      applyJob.begin(j);
      void qc.invalidateQueries({ queryKey: ["servers"] });
    },
  });
  const runApply = async () => {
    if (!keepApps) {
      const ok = await confirm({
        title: t("bulk.patchRestartConfirmTitle"),
        body: t("bulk.patchRestartConfirm", { n: sum.writable }),
        confirmLabel: t("bulk.patchRestartConfirmButton"),
        danger: true,
      });
      if (!ok) return;
    }
    startApply.mutate();
  };

  const checkResult = (it: FleetJobItem<FleetPatchCheckRow>): RunResult => {
    const r = it.result;
    if (!r || !("online" in r)) return { text: t("bulk.checkError"), tone: "warn", detail: (r as { error?: string } | undefined)?.error };
    if (!r.online) return { text: t("bulk.offline"), tone: "warn" };
    if (r.error || r.updates?.checkFailed) return { text: t("bulk.checkError"), tone: "warn", detail: r.error?.slice(0, 300) };
    const base = r.updates?.count ? t("bulk.updatesAvailable", { n: r.updates.count }) : t("bulk.upToDate");
    const security = r.updates?.securityCount;
    const flags = [security ? t("bulk.updatesSecurity", { n: security }) : null, r.updates?.dpkgInterrupted ? t("bulk.dpkgInterrupted") : null, r.updates?.rebootRequired ? t("bulk.rebootRequired") : null].filter(Boolean);
    return { text: flags.length ? [base, ...flags].join(" · ") : base, tone: r.updates?.dpkgInterrupted ? "warn" : r.updates?.count ? "ok" : "muted" };
  };
  const applyResult = (it: FleetJobItem<FleetPatchApplyRow>): RunResult => {
    const r = it.result;
    if (!r || !("online" in r)) return { text: t("bulk.failed"), tone: "bad", detail: (r as { error?: string } | undefined)?.error };
    if (!r.online) return { text: t("bulk.offline"), tone: "warn" };
    if (r.error) return { text: t("bulk.checkError"), tone: "warn", detail: r.error.slice(0, 300) };
    if (r.servicesDown?.length) return { text: t("bulk.servicesDown", { list: r.servicesDown.join(", ") }), tone: "bad" };
    const restarted = r.servicesRestarted?.length ? t("bulk.servicesRestarted", { list: r.servicesRestarted.join(", ") }) : undefined;
    return r.exitCode === 0 ? { text: t("bulk.applied"), tone: "ok", detail: restarted } : { text: t("bulk.failed"), tone: "bad", detail: restarted };
  };

  const errorText = (e: unknown): string => {
    // never a raw "HTTP 524": a gateway or hub hiccup reads as what it is
    if (e instanceof ApiError && (e.status >= 500 || e.status === 0)) return t("progressRun.hubBusy");
    return (e as Error)?.message ?? "";
  };

  const check = checkJob.job;
  const apply = applyJob.job;
  const checkTotals = check?.finishedAt
    ? {
        updates: check.items.reduce((n, i) => n + (i.result?.updates?.count ?? 0), 0),
        security: check.items.reduce((n, i) => n + (i.result?.updates?.securityCount ?? 0), 0),
        securityUnknown: check.items.filter((i) => !!i.result?.updates?.count && i.result.updates.securityCount == null).length,
        reboot: check.items.filter((i) => i.result?.updates?.rebootRequired).length,
      }
    : null;

  return (
    <Modal
      ariaLabel={t("bulk.patchTitle", { n: selectedIds.length })}
      onClose={onClose}
      zIndex={9000}
      backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "10vh" }}
      cardStyle={{ width: 580, maxWidth: "92vw", background: "var(--c-sb)", padding: 20 }}
    >
      <h2 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 6px" }}>{t("bulk.patchTitle", { n: selectedIds.length })}</h2>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("bulk.patchHint")}</p>

      {apply ? (
        <div>
          <ProgressRun
            job={apply}
            nameOf={nameOf}
            resultOf={applyResult}
            footer={
              apply.finishedAt && apply.items.some((i) => i.result?.exitCode === 0) ? (
                <div role="note" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-am)", margin: "12px 0 0" }}>{t("bulk.rebootHint")}</div>
              ) : null
            }
          />
          {apply.finishedAt && apply.kind === "patch-apply" && appliedScope === "except-engine" && (
            <div role="note" data-testid="patch-engine-left" style={{ fontSize: 12, color: "var(--c-am)", margin: "10px 0 0" }}>{t("bulk.patchEngineLeft")}</div>
          )}
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t("progressRun.keepsRunning")}</p>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
            {apply.finishedAt && <Btn variant="ghost" onClick={() => { applyJob.forget(); checkJob.forget(); }}>{t("progressRun.newRun")}</Btn>}
            <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
          </div>
        </div>
      ) : (
        <>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 12 }}>{t("bulk.summary", { writable: sum.writable, skipped: sum.skipped })}</div>

          {check && (
            <div style={{ marginBottom: 14 }}>
              <ProgressRun job={check} nameOf={nameOf} resultOf={checkResult} />
              {checkTotals && (
                <div data-testid="patch-check-summary" style={{ fontSize: 12, marginTop: 8 }}>
                  {t("progressRun.patchSummary", { updates: checkTotals.updates, reboot: checkTotals.reboot })}
                  {checkTotals.updates > 0 && (checkTotals.security > 0 || checkTotals.securityUnknown === 0) && <> {t("bulk.securityTotal", { n: checkTotals.security })}</>}
                  {checkTotals.securityUnknown > 0 && <> {t("bulk.securityUnknown", { n: checkTotals.securityUnknown })}</>}
                </div>
              )}
            </div>
          )}

          <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12, marginBottom: 12, cursor: "pointer" }}>
            <CheckInput checked={keepApps} onChange={(e) => setKeepApps(e.target.checked)} style={{ marginTop: 2 }} />
            <span>
              <span style={{ fontWeight: 600 }}>{t("bulk.patchKeepApps")}</span>
              <span style={{ display: "block", color: keepApps ? "var(--c-tx3)" : "var(--c-am)" }}>{t(keepApps ? "bulk.patchKeepAppsHint" : "bulk.patchRestartWarn")}</span>
              {keepApps && <span style={{ display: "block", color: "var(--c-tx3)" }}>{t("bulk.patchHalfConfiguredHint")}</span>}
            </span>
          </label>

          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
            <Btn variant="ghost" type="button" onClick={onClose}>{t("bulk.close")}</Btn>
            <Btn variant="ghost" type="button" onClick={() => startCheck.mutate()} disabled={startCheck.isPending || (!!check && !check.finishedAt) || sum.writable === 0}>
              {check && !check.finishedAt ? t("progressRun.checking") : t("bulk.checkUpdates")}
            </Btn>
            <Btn type="button" onClick={() => void runApply()} disabled={startApply.isPending || sum.writable === 0}>
              {startApply.isPending ? t("bulk.applying") : t("bulk.applyUpdates")}
            </Btn>
          </div>
          {(startCheck.isError || startApply.isError) && (
            <div role="alert" style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{errorText(startCheck.error || startApply.error)}</div>
          )}
        </>
      )}
    </Modal>
  );
}
