"use client";

import { AlarmClock, CheckCircle2, CircleDashed, PauseCircle, TriangleAlert, XCircle } from "lucide-react";
import { useT } from "../i18n/provider";
import { jobColor, type JobStatus } from "../lib/job-ping";

const ICON = { waiting: CircleDashed, up: CheckCircle2, late: AlarmClock, down: XCircle, failed: TriangleAlert, paused: PauseCircle } as const;

/** Color, icon and word: the state is never carried by color alone. */
export function JobPingStatus({ status, size = 14 }: { status: JobStatus; size?: number }) {
  const t = useT();
  const Icon = ICON[status];
  return (
    <span data-testid="job-status" style={{ display: "inline-flex", alignItems: "center", gap: 5, color: jobColor(status), fontWeight: 600, fontSize: size - 2 }}>
      <Icon size={size} aria-hidden style={{ flexShrink: 0 }} />
      {t(`monitors.job.status_${status}`)}
    </span>
  );
}
