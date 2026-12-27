"use client";

import { runResult } from "../lib/fleet-run";
import type { FleetJob } from "../lib/types";
import { useT } from "../i18n/provider";
import { ProgressRun } from "./progress-run";
import { Btn, Card } from "./ui";

/** The live view of a bulk server scan; it stays as the summary until it is closed. */
export function ScanProgress({ job, nameOf, onClose }: { job: FleetJob; nameOf: (id: string) => string; onClose: () => void }) {
  const t = useT();
  return (
    <Card style={{ marginTop: 16, padding: 14 }}>
      <ProgressRun
        job={job}
        nameOf={nameOf}
        resultOf={(it) => runResult(t, job.kind, it)}
        footer={
          job.finishedAt ? (
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
              <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
            </div>
          ) : (
            <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "8px 0 0" }}>{t("progressRun.keepsRunning")}</p>
          )
        }
      />
    </Card>
  );
}
