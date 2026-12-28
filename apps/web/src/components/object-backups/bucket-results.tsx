"use client";

import { useT } from "../../i18n/provider";
import { fmtBytes } from "../../lib/fleet";
import { formatNumber } from "../../lib/format";
import { bucketStatusKey, bucketVerdict, countsMatch, issueKey, mcErrorKey } from "../../lib/object-backup";
import type { ObkBucketStat } from "../../lib/types";

const tone = (v: "ok" | "partial" | "failed"): string => (v === "ok" ? "var(--c-g)" : v === "failed" ? "var(--c-r)" : "var(--c-am)");

/**
 * Per-bucket verification of one backup run, as stacked cards (readable on a phone, no wide table): what the source holds, what the
 * backup holds, what this run changed, and whether the decrypted sample matched. Counts and fixed codes only, never an object key.
 */
export function BucketResults({ buckets }: { buckets: ObkBucketStat[] }) {
  const t = useT();
  if (buckets.length === 0) return null;
  return (
    <div data-testid="obk-bucket-results" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 8 }}>
      {buckets.map((b) => {
        const v = bucketVerdict(b);
        const errKey = b.errorCode ? mcErrorKey(b.errorCode) : null;
        return (
          <div key={b.bucket} data-testid={`obk-bucket-${b.bucket}`} style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
              <span className="mono" style={{ fontSize: 13, fontWeight: 600, wordBreak: "break-all" }}>{b.bucket}</span>
              <span style={{ fontSize: 12, fontWeight: 700, color: tone(v), marginLeft: "auto" }}>{t(bucketStatusKey(v))}</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--c-tx2)" }}>
              {t("objectBackups.table.source")}: {t("objectBackups.table.objects", { n: formatNumber(b.srcObjects) })} · {fmtBytes(b.srcBytes)}
            </div>
            <div style={{ fontSize: 12, color: "var(--c-tx2)" }}>
              {t("objectBackups.table.backup")}: {t("objectBackups.table.objects", { n: formatNumber(b.manifestObjects) })} · {fmtBytes(b.manifestBytes)}
              {countsMatch(b) && <span style={{ color: "var(--c-g)" }}> · {t("objectBackups.table.countsMatch")}</span>}
            </div>
            <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
              {t("objectBackups.table.uploaded")} {formatNumber(b.uploaded)} ({fmtBytes(b.uploadedBytes)}) · {t("objectBackups.table.removed")} {formatNumber(b.deleted)} · {t("objectBackups.table.failed")} {formatNumber(b.failed)}
            </div>
            <div style={{ fontSize: 12, color: b.verified.sampled > 0 && b.verified.ok === b.verified.sampled ? "var(--c-g)" : "var(--c-tx3)" }}>
              {b.verified.sampled > 0 ? t("objectBackups.table.sample", { ok: b.verified.ok, n: b.verified.sampled }) : t("objectBackups.table.noSample")}
            </div>
            {b.manifestState === "missing" && <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("objectBackups.table.wasMissing")}</div>}
            {b.issues.map((code) => {
              const k = issueKey(code);
              return (
                <div key={code} role="alert" style={{ fontSize: 12, color: "var(--c-am)" }}>
                  {k ? t(k) : code}
                </div>
              );
            })}
            {errKey && <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t(errKey)}</div>}
          </div>
        );
      })}
    </div>
  );
}
