"use client";

import { useT } from "../i18n/provider";
import { ProgressView, type ProgressItem } from "./progress-view";
import type { ScanReport } from "./scan-bulk";
import { Btn, Card } from "./ui";

/** The live view of a bulk server scan. The scan is driven by this page, so it says so while it runs. */
export function ScanProgress({ report, onClose }: { report: ScanReport; onClose: () => void }) {
  const t = useT();
  const ended = report.lines.filter((l) => l.state === "done" || l.state === "failed").length;
  return (
    <Card style={{ marginTop: 16, padding: 14 }}>
      <ProgressView
        data={{
          items: report.lines.map((l): ProgressItem => ({
            ...l,
            result: l.state === "done" ? { text: t("progressRun.scanned"), tone: "ok" } : l.state === "failed" ? { text: t("progressRun.state_failed"), tone: "bad", detail: l.error } : null,
          })),
          total: report.lines.length,
          done: ended,
          failed: report.lines.filter((l) => l.state === "failed").length,
          startedAt: report.startedAt,
          finishedAt: report.finishedAt,
        }}
        footer={
          report.finishedAt ? (
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
              <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
            </div>
          ) : (
            <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "8px 0 0" }}>{t("progressRun.scanStaysOpen")}</p>
          )
        }
      />
    </Card>
  );
}
