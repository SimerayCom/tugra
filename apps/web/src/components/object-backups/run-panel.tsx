"use client";

import { useT } from "../../i18n/provider";
import { relativeTime } from "../../lib/fleet";
import { formatNumber } from "../../lib/format";
import { errorKey, issueKey, progressPct, statusKey, statusTone } from "../../lib/object-backup";
import type { ObkRunView } from "../../lib/types";
import { BucketResults } from "./bucket-results";
import { ProgressBar } from "../progress-view";

/** One run: status, who started it, live progress while it runs, the fixed-code reason when it failed, and its per-bucket results. */
export function RunPanel({ run }: { run: ObkRunView }) {
  const t = useT();
  const pct = progressPct(run.stats);
  const prog = run.stats?.progress ?? null;
  const err = run.error ? errorKey(run.error) : null;
  const restore = run.stats?.restore ?? null;
  return (
    <div data-testid={`obk-run-${run.id}`} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "baseline" }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: statusTone(run.status) }}>{t(statusKey(run.status))}</span>
        <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>
          {run.kind === "RESTORE" ? t("objectBackups.detail.kind.RESTORE") : t("objectBackups.detail.kind.BACKUP")} · {run.trigger === "manual" ? t("objectBackups.detail.trigger.manual") : t("objectBackups.detail.trigger.schedule")}
        </span>
        <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>
          {t("objectBackups.detail.started")} {relativeTime(run.startedAt, t)}
          {run.finishedAt ? ` · ${t("objectBackups.detail.finished")} ${relativeTime(run.finishedAt, t)}` : ""}
        </span>
      </div>
      {run.status === "RUNNING" && (
        <div role="status" aria-live="polite">
          {prog ? (
            <>
              <div style={{ fontSize: 12, color: "var(--c-tx2)", marginBottom: 4 }}>{t("objectBackups.detail.progress", { bucket: prog.bucket, done: formatNumber(prog.done), total: formatNumber(prog.total) })}</div>
              <ProgressBar value={pct ?? 0} max={100} color="var(--c-run)" fillTestId="obk-progress-bar" label={t("objectBackups.detail.progress", { bucket: prog.bucket, done: formatNumber(prog.done), total: formatNumber(prog.total) })} />
            </>
          ) : (
            <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("objectBackups.detail.progressWaiting")}</div>
          )}
        </div>
      )}
      {err && (
        <div role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>
          {t(err.key, err.vars)}
        </div>
      )}
      {run.stats?.issues.map((code) => {
        const k = issueKey(code);
        return k ? (
          <div key={code} role="alert" style={{ fontSize: 12, color: "var(--c-am)" }}>
            {t(k)}
          </div>
        ) : null;
      })}
      {restore && <div style={{ fontSize: 12, color: restore.failed > 0 ? "var(--c-am)" : "var(--c-g)" }}>{t("objectBackups.restore.result", { restored: formatNumber(restore.restored), skipped: formatNumber(restore.skipped), failed: formatNumber(restore.failed), total: formatNumber(restore.total) })}</div>}
      <BucketResults buckets={run.stats?.buckets ?? []} />
    </div>
  );
}
