"use client";

import { useT } from "../../i18n/provider";
import { Btn, SectionCard } from "../ui";
import { ProgressBar, ProgressView } from "../progress-view";
import { fmtBytes } from "../../lib/fleet";
import { bucketPct, nextActions, objectMigrationProgress, overallPct } from "../../lib/object-migration";
import type { ObjectBucketStatus, ObjectBucketView, ObjectMigrationView } from "../../lib/types";
import { CheckInput } from "@/components/native-controls";

/** Literal keys so static key-usage checks keep working. */
const BUCKET_STATUS_KEY: Record<ObjectBucketStatus, string> = {
  PENDING: "objectMigration.bucketStatus.PENDING",
  QUEUED: "objectMigration.bucketStatus.QUEUED",
  SEEDING: "objectMigration.bucketStatus.SEEDING",
  SEEDED: "objectMigration.bucketStatus.SEEDED",
  FINALIZING: "objectMigration.bucketStatus.FINALIZING",
  FINAL: "objectMigration.bucketStatus.FINAL",
  VERIFIED: "objectMigration.bucketStatus.VERIFIED",
  DIFFERS: "objectMigration.bucketStatus.DIFFERS",
  FAILED: "objectMigration.bucketStatus.FAILED",
};
const ERROR_KEY: Record<string, string> = {
  "access-denied": "objectMigration.error.access-denied",
  "no-such-bucket": "objectMigration.error.no-such-bucket",
  unreachable: "objectMigration.error.unreachable",
  signature: "objectMigration.error.signature",
  quota: "objectMigration.error.quota",
  timeout: "objectMigration.error.timeout",
  "run-failed": "objectMigration.error.run-failed",
  "mirror-failed": "objectMigration.error.mirror-failed",
  "mirror-errors": "objectMigration.error.mirror-errors",
  "helper-missing": "objectMigration.error.helper-missing",
  "verify-failed": "objectMigration.error.verify-failed",
  "history-differs": "objectMigration.error.history-differs",
  "history-failed": "objectMigration.error.history-failed",
  "dst-no-lock": "objectMigration.error.dst-no-lock",
  "lock-not-carried": "objectMigration.error.lock-not-carried",
  "lock-expired": "objectMigration.error.lock-expired",
  "history-marker": "objectMigration.error.history-marker",
};
const statusColor = (s: ObjectBucketStatus): string => (s === "FAILED" || s === "DIFFERS" ? "var(--c-r)" : s === "SEEDED" || s === "FINAL" || s === "VERIFIED" ? "var(--c-g)" : s === "PENDING" ? "var(--c-tx3)" : "var(--c-run)");

/** One line about the full content check of a bucket; null when it has not run since the last copy. */
function contentLine(b: ObjectBucketView, t: ReturnType<typeof useT>): { text: string; color: string } | null {
  const n = b.contentChecked ?? 0;
  const bad = b.contentMismatched ?? 0;
  switch (b.contentStatus) {
    case "QUEUED":
      return { text: t("objectMigration.content.queued"), color: "var(--c-tx3)" };
    case "RUNNING":
      if (b.history) return { text: t("objectMigration.history.checking", { n }), color: "var(--c-run)" };
      return { text: b.srcObjects ? t("objectMigration.content.runningOf", { n, total: b.srcObjects }) : t("objectMigration.content.running", { n }), color: "var(--c-run)" };
    case "CLEAN":
      return { text: t(b.history ? "objectMigration.history.clean" : "objectMigration.content.clean", { n }), color: "var(--c-g)" };
    case "DIFFERS":
      return { text: t(b.history ? "objectMigration.history.differs" : "objectMigration.content.differs", { bad, n }), color: "var(--c-r)" };
    case "FAILED":
      return { text: (b.contentUnread ?? 0) > 0 ? t("objectMigration.content.unread", { n: b.contentUnread ?? 0 }) : t("objectMigration.content.failed"), color: "var(--c-r)" };
    default:
      return null;
  }
}

export interface PhaseHandlers {
  onSeed: () => void;
  onFinal: () => void;
  onVerify: () => void;
  onVerifyContent: () => void;
  onCancel: () => void;
  mergeAck: boolean;
  onMergeAck: (v: boolean) => void;
  needsMergeAck: boolean;
  busy: boolean;
  /** The call that is running now (so its button shows progress); other buttons stay locked through `busy`. */
  running?: "seed" | "verify" | "content" | "cancel" | null;
}

/** Seed / final / verify / cancel buttons + per-bucket progress bars, status, the verify result and the last classified error. */
export function PhasePanel({ m, h }: { m: ObjectMigrationView; h: PhaseHandlers }) {
  const t = useT();
  const act = nextActions(m);
  const selected = m.buckets.filter((b) => b.selected);
  const total = overallPct(m);
  const progress = objectMigrationProgress(m);
  const queued = selected.some((b) => b.status === "QUEUED");
  return (
    <SectionCard title={t("objectMigration.title")} style={{ padding: 16, marginBottom: 0 }}>
      {h.needsMergeAck && (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, color: "var(--c-am)", marginBottom: 10 }}>
          <CheckInput checked={h.mergeAck} onChange={(e) => h.onMergeAck(e.target.checked)} style={{ marginTop: 3 }} />
          {t("objectMigration.phase.mergeAck")}
        </label>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <Btn onClick={h.onSeed} disabled={!act.seed || h.busy || (h.needsMergeAck && !h.mergeAck)} loading={h.running === "seed"}>{m.status === "FAILED" || m.status === "SEEDED" ? t("objectMigration.phase.resume") : t("objectMigration.phase.seed")}</Btn>
        <Btn variant="ghost" onClick={h.onFinal} disabled={!act.final || h.busy}>{t("objectMigration.phase.final")}</Btn>
        <Btn variant="ghost" onClick={h.onVerify} disabled={!act.verify || h.busy} loading={h.running === "verify"}>{t("objectMigration.phase.verify")}</Btn>
        {(act.verifyContent || h.running === "content") && <Btn variant="ghost" onClick={h.onVerifyContent} disabled={h.busy} loading={h.running === "content"}>{t("objectMigration.phase.verifyContent")}</Btn>}
        {act.cancel && <Btn variant="ghost" onClick={h.onCancel} disabled={h.busy} loading={h.running === "cancel"}>{t("objectMigration.phase.cancel")}</Btn>}
      </div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{t("objectMigration.phase.seedHint")} {t("objectMigration.phase.finalHint")}{act.verifyContent ? ` ${t("objectMigration.phase.verifyContentHint")}` : ""}</p>
      {progress && <ProgressView data={progress} summaryOnly bar={total !== null ? { value: total, max: 100 } : undefined} />}
      {queued && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 8px" }}>{t("objectMigration.phase.retrying")}</p>}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {selected.map((b) => {
          const pct = bucketPct(b);
          const content = contentLine(b, t);
          return (
            <div key={b.srcBucket} style={{ borderBottom: "1px solid var(--c-bd)", paddingBottom: 8 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline", fontSize: 12 }}>
                <span className="mono" style={{ fontWeight: 600, wordBreak: "break-all" }}>{b.srcBucket}{b.dstBucket !== b.srcBucket ? ` -> ${b.dstBucket}` : ""}</span>
                <span style={{ color: statusColor(b.status), fontWeight: 600 }}>{t(BUCKET_STATUS_KEY[b.status])}</span>
                {pct !== null && <span style={{ color: "var(--c-tx3)" }}>{pct}%</span>}
                {b.history && b.doneObjects !== null && (b.status === "SEEDING" || b.status === "FINALIZING") && <span style={{ color: "var(--c-tx3)" }}>{t("objectMigration.history.progress", { n: b.doneObjects })}</span>}
                {!b.history && b.doneBytes !== null && b.srcBytes !== null && (b.status === "SEEDING" || b.status === "FINALIZING") && <span style={{ color: "var(--c-tx3)" }}>{fmtBytes(b.doneBytes)} / {fmtBytes(b.srcBytes)}</span>}
              </div>
              {pct !== null && (b.status === "SEEDING" || b.status === "FINALIZING") && (
                <ProgressBar value={pct} max={100} label={b.srcBucket} height={5} track="var(--c-sur)" color="var(--c-run)" style={{ marginTop: 4 }} />
              )}
              {b.lastError && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 3 }}>{t(ERROR_KEY[b.lastError] ?? "objectMigration.error.mirror-failed")}</div>}
              {b.diffMissing !== null && (
                <div style={{ fontSize: 12, marginTop: 3, color: b.diffMissing === 0 && b.diffDiffer === 0 ? "var(--c-g)" : "var(--c-am)" }}>
                  {b.diffMissing === 0 && b.diffDiffer === 0 ? t("objectMigration.verify.ok") : `${t("objectMigration.verify.missing", { n: b.diffMissing })} - ${t("objectMigration.verify.differ", { n: b.diffDiffer ?? 0 })}`}
                  {(b.diffExtra ?? 0) > 0 ? ` - ${t("objectMigration.verify.extra", { n: b.diffExtra ?? 0 })}` : ""}
                </div>
              )}
              {b.sampleChecked != null && (
                <div style={{ fontSize: 12, marginTop: 2, color: b.sampleChecked === 0 ? "var(--c-tx3)" : (b.sampleMismatched ?? 0) === 0 ? "var(--c-g)" : "var(--c-r)" }}>
                  {b.sampleChecked === 0
                    ? t("objectMigration.verify.contentNone")
                    : (b.sampleMismatched ?? 0) === 0
                    ? t("objectMigration.verify.contentOk", { n: b.sampleChecked })
                    : t("objectMigration.verify.contentDiffer", { bad: b.sampleMismatched ?? 0, n: b.sampleChecked })}
                </div>
              )}
              {content && <div style={{ fontSize: 12, marginTop: 2, color: content.color }}>{content.text}</div>}
            </div>
          );
        })}
      </div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t("objectMigration.verify.keysSizesOnly")}</p>
    </SectionCard>
  );
}
